import type {
	BaseMessage,
	MessageContent,
	ReasoningDetail,
} from "@llmgateway/models";

function isReplayableReasoning(detail: ReasoningDetail): boolean {
	return (
		(detail.type === "reasoning.encrypted" &&
			typeof detail.data === "string" &&
			detail.data.length > 0) ||
		(typeof detail.signature === "string" && detail.signature.length > 0)
	);
}

function isEmptyAssistantTurn(message: BaseMessage): boolean {
	if (
		message.role !== "assistant" ||
		message.tool_calls?.length ||
		message.anthropic_native_blocks?.length ||
		message.message_items?.length ||
		message.reasoning_details?.some(isReplayableReasoning)
	) {
		return false;
	}
	return isBlankContent(message.content);
}

/**
 * Whether message content says nothing: missing, blank, or only blank text
 * parts. `content` is nullable on the wire although the type says otherwise.
 */
export function isBlankContent(
	content: BaseMessage["content"] | null | undefined,
): boolean {
	if (typeof content === "string") {
		return content.trim().length === 0;
	}
	if (!Array.isArray(content)) {
		return true;
	}
	return content.every(
		(part: MessageContent) =>
			part.type === "text" && part.text.trim().length === 0,
	);
}

/**
 * Drops assistant turns that carry no text, no tool calls, no native blocks
 * and no signed or encrypted reasoning, even when they hold plain reasoning.
 *
 * Clients persist a turn that was aborted, failed mid-stream or spent its
 * whole output budget on thinking, and replay it with empty content. Strict
 * providers (Kimi among them) reject such a message, and because it stays in
 * the history every later request fails the same way. The turn said nothing,
 * so dropping it leaves an equivalent history; the Anthropic and Bedrock
 * transforms already drop these turns. A reasoning-only carrier with an
 * encrypted payload or signature stays, since the provider replays it.
 */
export function dropEmptyAssistantTurns(messages: readonly BaseMessage[]): {
	messages: BaseMessage[];
	droppedTurns: number;
} {
	const kept: BaseMessage[] = [];
	for (const message of messages) {
		if (!isEmptyAssistantTurn(message)) {
			kept.push(message);
			continue;
		}
		// Tools added after the dropped turn are added after the one before it.
		const previous = kept.at(-1);
		if (message.loads_tools && previous) {
			kept[kept.length - 1] = {
				...previous,
				loads_tools: [...(previous.loads_tools ?? []), ...message.loads_tools],
			};
		}
	}
	return { messages: kept, droppedTurns: messages.length - kept.length };
}
