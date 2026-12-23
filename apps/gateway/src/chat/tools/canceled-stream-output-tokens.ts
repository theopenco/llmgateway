import { estimateTokensFromContent } from "./estimate-tokens-from-content.js";

import type { ToolCall } from "./types.js";

/**
 * Output tokens billed for a stream the client canceled. The provider's final
 * count is billed as reported. Any earlier count only covers the output up to
 * that event (Anthropic opens with a small one), so the delivered output is the
 * minimum.
 */
export function canceledStreamOutputTokens(stream: {
	reported: number | null;
	reportedFinal: boolean;
	text: string;
	reasoning: string;
	toolCalls: readonly (Pick<ToolCall, "function"> | null | undefined)[] | null;
	imageTokens: number;
	maxOutput: number | undefined;
}): number | null {
	if (stream.reportedFinal) {
		return stream.reported;
	}
	const toolText = (stream.toolCalls ?? [])
		.map((call) =>
			call ? call.function.name + (call.function.arguments ?? "") : "",
		)
		.join("");
	const delivered = stream.text + stream.reasoning + toolText;
	const estimate = Math.min(
		estimateTokensFromContent(delivered) + stream.imageTokens,
		stream.maxOutput ?? Infinity,
	);
	return estimate > (stream.reported ?? 0) ? estimate : stream.reported;
}
