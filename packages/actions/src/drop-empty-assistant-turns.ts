import type { BaseMessage, MessageContent } from "@llmgateway/models";

function isEmptyAssistantTurn(message: BaseMessage): boolean {
	if (
		message.role !== "assistant" ||
		message.tool_calls?.length ||
		message.anthropic_native_blocks?.length ||
		message.message_items?.length
	) {
		return false;
	}
	// `content` is nullable on the wire although the type says otherwise.
	const content: BaseMessage["content"] | null = message.content;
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
 * Drops assistant turns that carry no text, no tool calls and no native
 * blocks, even when they hold reasoning.
 *
 * Clients persist a turn that was aborted, failed mid-stream or spent its
 * whole output budget on thinking, and replay it with empty content. Strict
 * providers (Kimi among them) reject such a message, and because it stays in
 * the history every later request fails the same way. The turn said nothing,
 * so dropping it leaves an equivalent history; the Anthropic and Bedrock
 * transforms already drop these turns.
 */
export function dropEmptyAssistantTurns(messages: readonly BaseMessage[]): {
	messages: BaseMessage[];
	droppedTurns: number;
} {
	const kept = messages.filter((message) => !isEmptyAssistantTurn(message));
	return { messages: kept, droppedTurns: messages.length - kept.length };
}
