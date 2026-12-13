import { bufferedSseData } from "./extract-sse-event-data.js";

/**
 * TokenHub's Hy Image API documents a single JSON body but describes its
 * frames as SSE deltas, with the image in the last frame. Accept both: a
 * JSON object is returned as-is; for an SSE body the frame carrying the image
 * (or the error) wins, falling back to the last frame.
 */
interface TencentImageFrame {
	choices?: Array<{ delta?: { image?: { url?: unknown } } }>;
	error?: unknown;
	usage?: { total_tokens?: number };
	tokenhub_usage?: { total_tokens?: number };
}

export function readTencentImageBody(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed.startsWith("{")) {
		return JSON.parse(trimmed);
	}

	let last: TencentImageFrame | null = null;
	let result: TencentImageFrame | null = null;
	let usage: TencentImageFrame["usage"];
	let tokenhubUsage: TencentImageFrame["tokenhub_usage"];
	for (const data of bufferedSseData(trimmed)) {
		const frame = JSON.parse(data) as TencentImageFrame;
		last = frame;
		if (typeof frame.usage?.total_tokens === "number") {
			usage = frame.usage;
		}
		if (typeof frame.tokenhub_usage?.total_tokens === "number") {
			tokenhubUsage = frame.tokenhub_usage;
		}
		if (frame.choices?.[0]?.delta?.image?.url || frame.error) {
			result = frame;
		}
	}

	const frame = result ?? last;
	if (!frame) {
		throw new SyntaxError("Tencent image response contained no JSON frames");
	}
	return {
		...frame,
		usage: usage ?? frame.usage,
		tokenhub_usage: tokenhubUsage ?? frame.tokenhub_usage,
	};
}
