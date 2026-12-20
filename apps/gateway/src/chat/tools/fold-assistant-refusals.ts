interface RefusalMessage {
	role: string;
	content?: unknown;
	refusal?: string | null;
}

/**
 * Replays an assistant `refusal` as the turn's text and drops the field, so
 * the turn survives empty-turn pruning and no provider sees an unknown key.
 */
export function foldAssistantRefusals<T extends RefusalMessage>(
	messages: T[],
): T[] {
	if (!messages.some((message) => "refusal" in message)) {
		return messages;
	}
	return messages.map((message) => {
		if (!("refusal" in message)) {
			return message;
		}
		const { refusal, ...rest } = message;
		const hasContent =
			typeof rest.content === "string"
				? rest.content.trim() !== ""
				: Array.isArray(rest.content) && rest.content.length > 0;
		if (
			rest.role !== "assistant" ||
			hasContent ||
			typeof refusal !== "string" ||
			refusal.trim() === ""
		) {
			return rest as T;
		}
		return { ...rest, content: refusal } as T;
	});
}
