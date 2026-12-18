import { EventEmitter } from "node:events";

import { z } from "zod";

import { app } from "@/app.js";
import {
	createSseLineNormalizer,
	sseFrameData,
} from "@/chat/tools/extract-sse-event-data.js";
import { exceedsJsonDepth } from "@/lib/json-depth.js";

import { logger } from "@llmgateway/logger";

export const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_STREAM_BYTES = 16 * MAX_MESSAGE_BYTES;
const id = z.string().regex(/^[\w.:-]{1,64}$/);
const envelope = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("request"),
		id,
		path: z.enum(["/v1/chat/completions", "/v1/embeddings", "/v1/rerank"]),
		body: z.record(z.string(), z.unknown()),
	}),
	z.strictObject({ type: z.literal("cancel"), id }),
]);

type Frame = z.infer<typeof envelope>;
interface ResponseInfo {
	status: number;
	headers: Record<string, string>;
}
type Reply =
	| ({ type: "start" } & ResponseInfo)
	| ({ type: "response"; body: unknown } & ResponseInfo)
	| { type: "event"; data: string }
	| { type: "end" }
	| { type: "error"; code: string };
type Send = (frame: Reply) => Promise<void>;

export function parseFrame(text: string): Frame | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	const result = envelope.safeParse(value);
	return result.success && !exceedsJsonDepth(result.data) ? result.data : null;
}

function responseHeaders(headers: Headers) {
	const allowed: Record<string, string> = {};
	for (const name of [
		"content-type",
		"x-request-id",
		"retry-after",
		"ratelimit",
		"ratelimit-policy",
		"x-llmgateway-cache",
	]) {
		const value = headers.get(name);
		if (value !== null) {
			allowed[name] = value;
		}
	}
	return allowed;
}

async function forwardResponse(
	response: Response,
	signal: AbortSignal,
	send: Send,
): Promise<void> {
	const headers = responseHeaders(response.headers);
	const status = response.status;
	const stream = headers["content-type"]?.startsWith("text/event-stream");
	const reader = response.body?.getReader();
	if (!reader) {
		await send({ type: "response", status, headers, body: null });
		return;
	}
	const cancel = () => {
		void reader.cancel().catch(() => {
			logger.warn("Failed to cancel inference response reader");
		});
	};
	if (signal.aborted) {
		cancel();
		return;
	}
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (stream) {
			await send({ type: "start", status, headers });
		}
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const normalize = createSseLineNormalizer();
		let pending = "";
		let bytes = 0;
		let eventBytes = 0;
		let doneSeen = false;
		while (!signal.aborted) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			bytes += value.byteLength;
			if (bytes > (stream ? MAX_STREAM_BYTES : MAX_MESSAGE_BYTES)) {
				throw new RangeError("Response too large");
			}
			const chunk = decoder.decode(value, { stream: true });
			if (!stream) {
				pending += chunk;
				continue;
			}
			const offset = Math.max(0, pending.length - 1);
			const text = normalize(chunk);
			pending += text;
			eventBytes += Buffer.byteLength(text);
			let boundary = pending.indexOf("\n\n", offset);
			while (boundary >= 0 && !signal.aborted) {
				const event = pending.slice(0, boundary);
				const size = Buffer.byteLength(event);
				if (size > MAX_MESSAGE_BYTES) {
					throw new RangeError("Event too large");
				}
				eventBytes -= size + 2;
				const data = sseFrameData(event);
				pending = pending.slice(boundary + 2);
				if (data) {
					doneSeen ||= data === "[DONE]";
					await send({ type: "event", data });
				}
				boundary = pending.indexOf("\n\n");
			}
			const separatorBytes = pending.endsWith("\n") ? 1 : 0;
			if (eventBytes - separatorBytes > MAX_MESSAGE_BYTES) {
				throw new RangeError("Event too large");
			}
		}
		if (signal.aborted) {
			return;
		}
		pending += decoder.decode();
		if (stream) {
			await send(
				doneSeen &&
					pending
						.split("\n")
						.every((line) => line.startsWith(":") || !line.trim())
					? { type: "end" }
					: { type: "error", code: "incomplete_stream" },
			);
		} else {
			const body: unknown = headers["content-type"]?.includes("json")
				? JSON.parse(pending)
				: pending;
			await send({ type: "response", status, headers, body });
		}
	} catch (error) {
		cancel();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

export async function dispatchInference(
	frame: Extract<Frame, { type: "request" }>,
	headers: Record<string, string>,
	signal: AbortSignal,
	send: Send,
	sseProducers: Promise<void>[],
) {
	// Keep the same pod and organization slots as HTTP until the body settles.
	const inferenceResponse = new EventEmitter();
	const close = () => {
		inferenceResponse.emit("close");
	};
	signal.addEventListener("abort", close, { once: true });
	try {
		const response = await app.request(
			frame.path,
			{ method: "POST", headers, body: JSON.stringify(frame.body), signal },
			{ inferenceResponse, sseProducers },
		);
		await forwardResponse(response, signal, send);
	} finally {
		signal.removeEventListener("abort", close);
		// A late middleware may have registered its own one-shot cleanup after abort.
		close();
	}
}
