import type { BaseMessage, MessageContent } from "@llmgateway/models";

function hasAssistantOutput(message: BaseMessage): boolean {
	// Replayable reasoning and phased message items count as output; the
	// provider transform decides whether to keep them.
	if (
		message.anthropic_native_blocks?.length ||
		message.reasoning_details?.length ||
		message.message_items?.length
	) {
		return true;
	}
	// `content` is nullable on the wire although the type says otherwise.
	const content: BaseMessage["content"] | null = message.content;
	if (typeof content === "string") {
		return content.trim().length > 0;
	}
	if (!Array.isArray(content)) {
		return false;
	}
	return content.some(
		(part: MessageContent) =>
			part.type !== "text" || part.text.trim().length > 0,
	);
}

function isToolResult(message: BaseMessage): boolean {
	// The legacy `function` role is accepted on the wire but not in the type.
	const role: string = message.role;
	return (
		role === "tool" ||
		role === "function" ||
		(role === "user" && message.tool_call_id !== undefined)
	);
}

/**
 * Drops tool calls without a function name from the conversation history,
 * together with the tool results that answer them.
 *
 * An upstream occasionally returns a `tool_calls` entry with no name or id.
 * Clients replay it with a synthetic error result, and every provider rejects
 * a nameless call, so the conversation fails on each later turn. A nameless
 * call cannot have run, so removing it leaves an equivalent, valid history.
 * An assistant turn left with no output at all is dropped as well.
 */
export function dropUnnamedToolCalls(messages: readonly BaseMessage[]): {
	messages: BaseMessage[];
	droppedToolCalls: number;
} {
	let droppedToolCalls = 0;
	const result: BaseMessage[] = [];
	// Ids of the calls dropped from the latest assistant turn, and of the ones
	// kept; only the tool results directly after that turn are matched.
	let droppedIds: Set<string> | null = null;
	let keptIds = new Set<string>();
	let keptNames = new Set<string>();

	for (const message of messages) {
		if (isToolResult(message)) {
			if (droppedIds) {
				const id = message.tool_call_id ?? "";
				// A result without an id (legacy `function` role) pairs by name.
				const answersDropped =
					message.tool_call_id === undefined && message.name
						? !keptNames.has(message.name)
						: !keptIds.has(id) &&
							(droppedIds.has(id) || (id === "" && keptIds.size === 0));
				if (answersDropped) {
					continue;
				}
			}
			result.push(message);
			continue;
		}

		droppedIds = null;
		keptIds = new Set();
		keptNames = new Set();
		const toolCalls = message.tool_calls;
		if (message.role !== "assistant" || !toolCalls?.length) {
			result.push(message);
			continue;
		}

		const kept = toolCalls.filter(
			(call) =>
				typeof call.function?.name === "string" &&
				call.function.name.trim().length > 0,
		);
		if (kept.length === toolCalls.length) {
			result.push(message);
			continue;
		}

		droppedToolCalls += toolCalls.length - kept.length;
		droppedIds = new Set(
			toolCalls
				.filter((call) => !kept.includes(call))
				.map((call) => call.id ?? ""),
		);
		keptIds = new Set(kept.map((call) => call.id));
		keptNames = new Set(kept.map((call) => call.function.name));

		// A phased message item's position counts the calls before it; recount
		// it over the surviving calls so replay keeps the original order.
		const messageItems = message.message_items?.map((item) =>
			item.preceding_tool_calls === undefined
				? item
				: {
						...item,
						preceding_tool_calls: toolCalls
							.slice(0, item.preceding_tool_calls)
							.filter((call) => kept.includes(call)).length,
					},
		);
		const filtered: BaseMessage = messageItems
			? { ...message, message_items: messageItems }
			: message;

		if (kept.length > 0) {
			result.push({ ...filtered, tool_calls: kept });
			continue;
		}
		const { tool_calls: _dropped, ...withoutToolCalls } = filtered;
		if (hasAssistantOutput(withoutToolCalls)) {
			result.push(withoutToolCalls);
		}
	}

	return { messages: result, droppedToolCalls };
}
