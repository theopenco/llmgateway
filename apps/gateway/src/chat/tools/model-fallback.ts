import { z } from "@hono/zod-openapi";

import { resolveChatApiOrigin } from "@/lib/api-origin.js";

import { logger, toError } from "@llmgateway/logger";

import { gatewayRoundDispatcher } from "./web-search-loop.js";

import type { Context } from "hono";

const modelChainBodySchema = z
	.object({ models: z.array(z.string()) })
	.passthrough();
type ModelChainBody = z.infer<typeof modelChainBodySchema>;

/** The body when it lists fallback `models`, else undefined. */
export function parseModelChain(body: unknown): ModelChainBody | undefined {
	if (typeof body !== "object" || body === null || !("models" in body)) {
		return undefined;
	}
	const parsed = modelChainBodySchema.safeParse(body);
	return parsed.success ? parsed.data : undefined;
}

const encoder = new TextEncoder();

/** Stream error types the gateway writes once every provider failed. */
const UPSTREAM_STREAM_ERROR_TYPES = new Set([
	"upstream_error",
	"upstream_timeout",
]);

function isEventStream(res: Response): boolean {
	return (
		res.headers.get("content-type")?.includes("text/event-stream") ?? false
	);
}

function isFallbackStatus(status: number): boolean {
	return status === 429 || status >= 500;
}

function isUpstreamFailureEvent(event: string): boolean {
	const lines = event.split("\n");
	if (!lines.includes("event: error")) {
		return false;
	}
	const data = lines
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.join("\n");
	try {
		const parsed: { error?: { type?: unknown } } = JSON.parse(data);
		return UPSTREAM_STREAM_ERROR_TYPES.has(String(parsed.error?.type));
	} catch {
		// Not the gateway's own JSON error event.
		return false;
	}
}

/**
 * Relays an SSE body. With `canFallBack`, comment lines (pings) pass through
 * and the first event is held: when it is an upstream failure, or the body
 * ends before any event, nothing is sent and false is returned so the caller
 * tries the next model. Returns true once the body was relayed.
 */
async function relayStream(
	body: ReadableStream<Uint8Array>,
	writer: WritableStreamDefaultWriter<Uint8Array>,
	canFallBack: boolean,
): Promise<boolean> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let deciding = canFallBack;
	let pending = "";
	let event = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			pending += decoder.decode(value, { stream: true });
			let newline = pending.indexOf("\n");
			while (deciding && newline !== -1) {
				const line = pending.slice(0, newline + 1);
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
				if (!event && line.startsWith(":")) {
					await writer.write(encoder.encode(line));
					continue;
				}
				event += line;
				if (line.trim() !== "") {
					continue;
				}
				if (isUpstreamFailureEvent(event)) {
					await reader.cancel();
					return false;
				}
				deciding = false;
				pending = event + pending;
			}
			if (!deciding && pending) {
				await writer.write(encoder.encode(pending));
				pending = "";
			}
		}
	} catch (error) {
		await reader.cancel(error);
		throw error;
	}
	if (deciding) {
		return false;
	}
	const tail = decoder.decode();
	if (tail) {
		await writer.write(encoder.encode(tail));
	}
	return true;
}

/**
 * OpenRouter-style ordered model fallback (`models`). Each model is an
 * internal `/v1/chat/completions` hop, so it gets the routing, provider
 * fallback, logging and billing of a direct request. The next model runs only
 * after a hop failed without output: a 429 or 5xx, or, when streaming, an
 * upstream error as the first event.
 */
export async function dispatchModelFallback(
	c: Context,
	body: ModelChainBody,
	requestId: string,
): Promise<Response> {
	const rest = { ...body };
	delete rest.models;
	const chain = [
		...new Set([
			...(typeof rest.model === "string" ? [rest.model] : []),
			...body.models,
		]),
	];
	const dispatch = gatewayRoundDispatcher(
		c,
		resolveChatApiOrigin(c),
		requestId,
	);
	let index = 0;
	const send = async () =>
		await dispatch(
			{ ...rest, model: chain[index] },
			{ "x-request-id": index === 0 ? requestId : `${requestId}-m${index}` },
		);
	const hasNext = () => index + 1 < chain.length && !c.req.raw.signal.aborted;

	let res = await send();
	while (!isEventStream(res) && isFallbackStatus(res.status) && hasNext()) {
		await res.body?.cancel();
		index++;
		res = await send();
	}
	if (!isEventStream(res)) {
		return res;
	}

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const relay = async () => {
		for (;;) {
			if (isEventStream(res) && res.body) {
				if (await relayStream(res.body, writer, hasNext())) {
					break;
				}
			} else if (isFallbackStatus(res.status) && hasNext()) {
				await res.body?.cancel();
			} else {
				// A later model failed before streaming: report it in the stream.
				await writer.write(
					encoder.encode(
						`event: error\ndata: ${await res.text()}\n\nevent: done\ndata: [DONE]\n\n`,
					),
				);
				break;
			}
			index++;
			res = await send();
		}
		await writer.close();
	};
	void relay().catch(async (error: unknown) => {
		if (!c.req.raw.signal.aborted) {
			logger.warn("Model fallback stream failed", {
				err: toError(error),
				requestId,
			});
		}
		await writer.abort(error);
	});
	return new Response(readable, { status: res.status, headers: res.headers });
}
