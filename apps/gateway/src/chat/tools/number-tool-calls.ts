import { isAnthropicMessagesProvider } from "./is-anthropic-messages-provider.js";

import type { Provider } from "@llmgateway/models";

export interface ToolCallNumbering {
	/** Call last started in each content block, by the provider's block index. */
	byBlock: Map<number, { id?: string; index: number }>;
	count: number;
}

export function createToolCallNumbering(): ToolCallNumbering {
	return { byBlock: new Map(), count: 0 };
}

/**
 * Claude numbers its content blocks, and text and thinking are blocks too.
 * OpenAI numbers the tool calls alone, from 0 without gaps, and its SDK helpers
 * read `index` as the position in the list of calls.
 */
export function numberToolCalls(
	provider: Provider,
	toolCalls: { id?: string; index: number }[] | undefined,
	numbering: ToolCallNumbering,
): void {
	if (provider !== "aws-bedrock" && !isAnthropicMessagesProvider(provider)) {
		return;
	}
	for (const toolCall of toolCalls ?? []) {
		let call = numbering.byBlock.get(toolCall.index);
		// A block index started again with another id is another call.
		if (!call || (toolCall.id && call.id && toolCall.id !== call.id)) {
			call = { id: toolCall.id, index: numbering.count++ };
			numbering.byBlock.set(toolCall.index, call);
		}
		toolCall.index = call.index;
	}
}
