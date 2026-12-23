import { estimateTokensFromTextLength } from "@llmgateway/shared";

import type { ToolCall } from "./types.js";

/** The size of everything a stream delivered that is billed as output. */
export interface StreamedOutput {
	characters: number;
	imageTokens: number;
}

export function measureStreamedOutput(stream: {
	/** With refusals. */
	text: string;
	reasoning: string;
	toolCalls: readonly (Pick<ToolCall, "function"> | null | undefined)[] | null;
	imageByteSize: number;
}): StreamedOutput {
	let characters = stream.text.length + stream.reasoning.length;
	for (const call of stream.toolCalls ?? []) {
		if (call) {
			characters += call.function.name.length;
			characters += call.function.arguments?.length ?? 0;
		}
	}
	return {
		characters,
		imageTokens:
			stream.imageByteSize > 0
				? 258 + Math.ceil(stream.imageByteSize / 750)
				: 0,
	};
}

/** An output count of the provider and what had arrived with it. */
export interface StreamedOutputCount {
	tokens: number;
	delivered: StreamedOutput;
}

/**
 * The count to keep once a stream event reported `tokens`. A zero next to
 * delivered output is a placeholder, not a count of it.
 */
export function nextStreamedOutputCount(
	previous: StreamedOutputCount | null,
	tokens: number,
	delivered: StreamedOutput,
): StreamedOutputCount | null {
	const hasOutput = delivered.characters > 0 || delivered.imageTokens > 0;
	return tokens > 0 || !hasOutput ? { tokens, delivered } : previous;
}

/**
 * Output tokens billed for a stream the client canceled. The provider's last
 * count covers the output up to its event, and only what came after it is
 * estimated, so a final count is billed as reported. A count from before any
 * output (Anthropic opens with one) covers none of it: the larger of that count
 * and the estimate is billed.
 */
export function canceledStreamOutputTokens(stream: {
	lastCount: StreamedOutputCount | null;
	delivered: StreamedOutput;
	/** Limits the estimated part, for all choices together. */
	maxOutput: number;
}): number | null {
	const counted = stream.lastCount?.delivered;
	const tokens = stream.lastCount?.tokens ?? 0;
	const estimate =
		estimateTokensFromTextLength(
			stream.delivered.characters - (counted?.characters ?? 0),
		) +
		stream.delivered.imageTokens -
		(counted?.imageTokens ?? 0);
	if (!stream.lastCount && estimate === 0) {
		return null;
	}
	const isRunning =
		counted && (counted.characters > 0 || counted.imageTokens > 0);
	const output = isRunning ? tokens + estimate : estimate;
	return Math.max(tokens, Math.min(output, stream.maxOutput));
}
