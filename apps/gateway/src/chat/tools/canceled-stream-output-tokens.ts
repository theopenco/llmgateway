import { estimateTokensFromTextLength } from "@llmgateway/shared";

/** The size of everything a stream delivered that is billed as output. */
export interface StreamedOutput {
	/** Characters of text and tool calls. */
	text: number;
	/** Characters of reasoning. */
	reasoning: number;
	imageTokens: number;
}

/** The image tokens the provider reported and the images they stand for. */
export interface ImageReport {
	tokens: number;
	/** Can be ahead of delivery. */
	images: number;
	/** What an image after these is estimated at. */
	tokensPerImage: number;
}

/** Whether exactly this many images, each of one of the sizes, use the tokens. */
function canHold(
	tokens: number,
	images: number,
	sizes: readonly number[],
): boolean {
	if (images === 0) {
		return tokens === 0;
	}
	return sizes.some(
		(size, i) =>
			tokens >= size && canHold(tokens - size, images - 1, sizes.slice(i)),
	);
}

/**
 * The report to keep once a usage event reported `tokens` for images. They are
 * read as images of the requested size, or of the size seen so far. Images can be
 * smaller than requested: if that does not add up, as most of the delivered
 * images in sizes of the model, and then as more images of a single size.
 */
export function nextImageReport(
	previous: ImageReport | null,
	tokens: number,
	delivered: number,
	requestedSize: number | undefined,
	modelSizes: readonly number[],
): ImageReport {
	if (previous?.tokens === tokens) {
		return previous;
	}
	if (!requestedSize) {
		const images = Math.max(1, delivered);
		return { tokens, images, tokensPerImage: Math.ceil(tokens / images) };
	}
	const usualSize = previous?.tokensPerImage ?? requestedSize;
	const sizes = [...new Set(modelSizes)].filter((size) => size > 0);
	let images = Math.max(1, Math.round(tokens / usualSize));
	if (tokens % usualSize !== 0) {
		const closest = sizes
			.filter((size) => tokens % size === 0)
			.map((size) => tokens / size)
			.sort((a, b) => Math.abs(a - delivered) - Math.abs(b - delivered))[0];
		let held = delivered;
		while (held > 0 && !canHold(tokens, held, sizes)) {
			held--;
		}
		images = held || (closest ?? images);
	}
	const size = tokens / images;
	return {
		tokens,
		images,
		tokensPerImage: sizes.includes(size) ? size : usualSize,
	};
}

export function measureStreamedOutput(stream: {
	/** With refusals. */
	text: string;
	reasoning: string;
	/** Sparse, and a call can start without its function, name or arguments. */
	toolCalls:
		| readonly (
				| { function?: { name?: string | null; arguments?: string | null } }
				| null
				| undefined
		  )[]
		| null;
	imageCount: number;
	imageByteSize: number;
	/** The model's fixed number; the size decides without one. */
	tokensPerImage: number | undefined;
	imageReport: ImageReport | null;
}): StreamedOutput {
	let text = stream.text.length;
	for (const call of stream.toolCalls ?? []) {
		text += call?.function?.name?.length ?? 0;
		text += call?.function?.arguments?.length ?? 0;
	}
	let imageTokens = 0;
	const report = stream.imageReport;
	if (report) {
		const unreported = Math.max(0, stream.imageCount - report.images);
		const unreportedTokens = unreported * report.tokensPerImage;
		imageTokens = report.tokens + unreportedTokens;
	} else if (stream.imageCount > 0) {
		imageTokens =
			stream.tokensPerImage === undefined
				? 258 + Math.ceil(stream.imageByteSize / 750)
				: stream.imageCount * stream.tokensPerImage;
	}
	return { text, reasoning: stream.reasoning.length, imageTokens };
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
 * count of reasoning alone covers no text or image: it renews that part of a
 * count that covered some, and replaces a lower one that did not.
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
	const coversOutput = base.covered.text > 0 || base.covered.imageTokens > 0;
	return {
		tokens: coversOutput
			? base.tokens - base.reasoningTokens + reasoningTokens
			: Math.max(base.tokens, reasoningTokens),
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
		// A count can include an image before it is delivered.
		Math.max(0, delivered.imageTokens - covered.imageTokens);
	if (!stream.lastCount && estimate === 0) {
		return null;
	}
	const output = isOpening ? estimate : tokens + estimate;
	return Math.max(tokens, Math.min(output, stream.maxOutput));
}
