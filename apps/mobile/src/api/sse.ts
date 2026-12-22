import { readableMessage } from "@/api/errors";
import { citationSources } from "@/api/sources";

import type { Source } from "@/api/sources";
import type { ReplyUsage } from "@llmgateway/shared/lounge-stream";

export interface CompletionDelta {
	content: string;
	reasoning: string;
	sources?: Source[];
	/** Addresses of pictures the model drew, usually data URLs. */
	images?: string[];
	usage?: ReplyUsage;
	usedModel?: string;
}

export class SSEDecoder {
	private buffer = "";
	public push(chunk: string): string[] {
		this.buffer += chunk;
		const frames = this.buffer.split(/\r?\n\r?\n/);
		this.buffer = frames.pop() ?? "";
		return frames.flatMap((frame) => {
			const lines = frame
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""));
			return lines.length ? [lines.join("\n")] : [];
		});
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}
function number(value: unknown) {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}
function imageUrls(value: unknown) {
	return (Array.isArray(value) ? value : []).flatMap((item: unknown) =>
		record(item) &&
		record(item.image_url) &&
		typeof item.image_url.url === "string"
			? [item.image_url.url]
			: [],
	);
}
function readUsage(value: unknown): ReplyUsage | undefined {
	if (!record(value)) {
		return undefined;
	}
	const details = record(value.prompt_tokens_details)
		? value.prompt_tokens_details
		: {};
	return {
		inputTokens: number(value.prompt_tokens),
		cachedInputTokens: number(details.cached_tokens),
		outputTokens: number(value.completion_tokens),
		totalCost: number(value.cost),
	};
}
export function parseDelta(payload: string): CompletionDelta | null {
	if (payload === "[DONE]") {
		return null;
	}
	const data: unknown = JSON.parse(payload);
	if (!record(data)) {
		throw new Error("Invalid response from the model.");
	}
	if (data.error) {
		throw new Error(
			record(data.error) && typeof data.error.message === "string"
				? readableMessage(data.error.message)
				: "The model could not complete this response.",
		);
	}
	const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
	const delta = record(choice) && record(choice.delta) ? choice.delta : {};
	const sources = citationSources(delta.annotations);
	const images = imageUrls(delta.images);
	const usage = readUsage(data.usage);
	const usedModel =
		record(data.metadata) && typeof data.metadata.used_model === "string"
			? data.metadata.used_model
			: undefined;
	return {
		...(sources.length && { sources }),
		...(images.length && { images }),
		...(usage && { usage }),
		...(usedModel && { usedModel }),
		content: typeof delta.content === "string" ? delta.content : "",
		reasoning:
			typeof delta.reasoning === "string"
				? delta.reasoning
				: typeof delta.reasoning_content === "string"
					? delta.reasoning_content
					: "",
	};
}
