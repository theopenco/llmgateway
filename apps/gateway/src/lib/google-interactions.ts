import { randomUUID } from "node:crypto";

import { fetchProvider, getMaxBufferedBytes } from "@/lib/fetch-provider.js";

import {
	createGoogleInteractionStreamConverter,
	fromGoogleInteraction,
	isGoogleInteractionsRequest,
	toGoogleInteractionsUrl,
} from "@llmgateway/actions";

import type { ProviderId, ProviderRequestBody } from "@llmgateway/models";

/** Re-frames a streamed interaction as `generateContent` server-sent events. */
export function interactionStreamToGenerateContent(): TransformStream<
	Uint8Array,
	Uint8Array
> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const maxLineBytes = getMaxBufferedBytes();
	const convert = createGoogleInteractionStreamConverter(
		randomUUID(),
		maxLineBytes,
	);
	// The line still being received, in parts, so that a long one is scanned and
	// joined once.
	let lineParts: string[] = [];
	let lineBytes = 0;

	const handleLine = (
		line: string,
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		const data = /^data:\s*(\{.*)$/.exec(line.trimEnd())?.[1];
		if (!data) {
			return;
		}
		for (const chunk of convert(JSON.parse(data) as Record<string, unknown>)) {
			controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
		}
	};

	return new TransformStream({
		transform(bytes, controller) {
			const lines = decoder.decode(bytes, { stream: true }).split("\n");
			const rest = lines.pop() ?? "";
			if (lines.length > 0) {
				lines[0] = lineParts.join("") + lines[0];
				lineParts = [];
				lineBytes = 0;
				lines.forEach((line) => handleLine(line, controller));
			}
			lineParts.push(rest);
			lineBytes += Buffer.byteLength(rest);
			if (lineBytes > maxLineBytes) {
				throw new Error("A streamed interaction event is too large");
			}
		},
		flush(controller) {
			handleLine(lineParts.join("") + decoder.decode(), controller);
		},
	});
}

/**
 * Translates a non-streamed interaction. A space, which JSON allows, goes out
 * with the first upstream byte: a model chain must not retry an answer that
 * breaks off after that, as the provider may already have charged for it.
 */
function interactionToGenerateContent(): TransformStream<
	Uint8Array,
	Uint8Array
> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const parts: string[] = [];

	return new TransformStream({
		transform(bytes, controller) {
			if (parts.length === 0) {
				controller.enqueue(encoder.encode(" "));
			}
			parts.push(decoder.decode(bytes, { stream: true }));
		},
		flush(controller) {
			const interaction = JSON.parse(
				parts.join("") + decoder.decode(),
			) as Record<string, unknown>;
			controller.enqueue(
				encoder.encode(JSON.stringify(fromGoogleInteraction(interaction))),
			);
		},
	});
}

/**
 * `fetchProvider` for a chat request. One prepared for Google's Interactions
 * API goes there, and its answer comes back in the `generateContent` shape.
 */
export async function fetchChatProvider(
	provider: ProviderId,
	requestBody: ProviderRequestBody | FormData,
	url: string,
	...rest: Parameters<typeof fetchProvider> extends [unknown, ...infer Rest]
		? Rest
		: never
): Promise<Response> {
	if (!isGoogleInteractionsRequest(provider, requestBody)) {
		return await fetchProvider(url, ...rest);
	}
	const response = await fetchProvider(toGoogleInteractionsUrl(url), ...rest);
	if (!response.ok || !response.body) {
		return response;
	}
	const init = {
		status: response.status,
		headers: response.headers,
	};
	if (response.headers.get("content-type")?.includes("text/event-stream")) {
		return new Response(
			response.body.pipeThrough(interactionStreamToGenerateContent()),
			init,
		);
	}
	return new Response(
		response.body.pipeThrough(interactionToGenerateContent()),
		init,
	);
}
