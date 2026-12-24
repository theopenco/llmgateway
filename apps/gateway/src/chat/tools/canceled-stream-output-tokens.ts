import { estimateTokensFromTextLength } from "@llmgateway/shared";

import type { ToolCall } from "./types.js";

/** The size of everything a stream delivered that is billed as output. */
export interface StreamedOutput {
	/** Characters of text and tool calls. */
	text: number;
	/** Characters of reasoning. */
	reasoning: number;
	imageTokens: number;
}

export function measureStreamedOutput(stream: {
	/** With refusals. */
	text: string;
	reasoning: string;
	toolCalls: readonly (Pick<ToolCall, "function"> | null | undefined)[] | null;
	imageCount: number;
	imageByteSize: number;
	/** The model's fixed number; the size decides without one. */
	tokensPerImage: number | undefined;
}): StreamedOutput {
	let text = stream.text.length;
	for (const call of stream.toolCalls ?? []) {
		if (call) {
			text += call.function.name.length;
			text += call.function.arguments?.length ?? 0;
		}
	}
	let imageTokens = 0;
	if (stream.imageCount > 0) {
		imageTokens =
			stream.tokensPerImage === undefined
				? 258 + Math.ceil(stream.imageByteSize / 750)
				: stream.imageCount * stream.tokensPerImage;
	}
	return { text, reasoning: stream.reasoning.length, imageTokens };
}

/**
 * The delivered output that a usage event with `reportedImageTokens` covers: no
 * more images than those tokens hold, but at least one, as sizes may differ from
 * the model's fixed number.
 */
export function outputCoveredByReport(
	delivered: StreamedOutput,
	reportedImageTokens: number | null,
	tokensPerImage: number | undefined,
): StreamedOutput {
	if (reportedImageTokens === null || !tokensPerImage) {
		return delivered;
	}
	const images = Math.max(1, Math.round(reportedImageTokens / tokensPerImage));
	return {
		...delivered,
		imageTokens: Math.min(delivered.imageTokens, images * tokensPerImage),
	};
}

/** What the provider counted so far and the delivered output it covers. */
export interface StreamedOutputCount {
	tokens: number;
	/** The part of `tokens` that is reasoning. */
	reasoningTokens: number;
	covered: StreamedOutput;
	/** Anthropic's first event: a start value, not a count of output. */
	isOpening: boolean;
}

const NOTHING_COUNTED: StreamedOutputCount = {
	tokens: 0,
	reasoningTokens: 0,
	covered: { text: 0, reasoning: 0, imageTokens: 0 },
	isOpening: false,
};

/**
 * The count to keep once a stream event reported one. A zero counts nothing. A
 * count of reasoning alone renews that part and covers no text or image.
 */
export function nextStreamedOutputCount(
	previous: StreamedOutputCount | null,
	event: {
		tokens: number;
		reasoningTokens: number | null;
		isOpening: boolean;
	},
	delivered: StreamedOutput,
): StreamedOutputCount {
	const { tokens, isOpening } = event;
	if (tokens === 0) {
		return previous ?? NOTHING_COUNTED;
	}
	const reasoningTokens = event.reasoningTokens ?? 0;
	if (isOpening || tokens !== reasoningTokens) {
		return { tokens, reasoningTokens, covered: delivered, isOpening };
	}
	const base = previous && !previous.isOpening ? previous : NOTHING_COUNTED;
	return {
		tokens: base.tokens - base.reasoningTokens + reasoningTokens,
		reasoningTokens,
		covered: { ...base.covered, reasoning: delivered.reasoning },
		isOpening: false,
	};
}

/**
 * Output tokens billed for a stream the client canceled: the provider's last
 * count plus an estimate of the delivered output it does not cover, so a final
 * count is billed as reported. Anthropic's opening value is a minimum instead.
 */
export function canceledStreamOutputTokens(stream: {
	lastCount: StreamedOutputCount | null;
	delivered: StreamedOutput;
	/** Limits the estimated part, for all choices together. */
	maxOutput: number;
}): number | null {
	const { delivered } = stream;
	const { tokens, covered, isOpening } = stream.lastCount ?? NOTHING_COUNTED;
	const estimate =
		estimateTokensFromTextLength(
			delivered.text - covered.text + (delivered.reasoning - covered.reasoning),
		) +
		(delivered.imageTokens - covered.imageTokens);
	if (!stream.lastCount && estimate === 0) {
		return null;
	}
	const output = isOpening ? estimate : tokens + estimate;
	return Math.max(tokens, Math.min(output, stream.maxOutput));
}
