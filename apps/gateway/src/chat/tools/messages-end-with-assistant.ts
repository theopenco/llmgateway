import {
	dropEmptyAssistantTurns,
	dropUnnamedToolCalls,
} from "@llmgateway/actions";

import type { BaseMessage } from "@llmgateway/models";

/**
 * Checks whether the conversation ends on an assistant turn (assistant prefill /
 * continuation). Used to filter provider mappings whose upstream rejects such
 * requests with a 400 ("a conversation cannot end on an assistant turn").
 *
 * Looks at the history as `prepareRequestBody` sends it: an empty assistant turn
 * at the end, as left by an aborted reply, never reaches the provider.
 */
export function messagesEndWithAssistant(messages: BaseMessage[]): boolean {
	const sent = dropEmptyAssistantTurns(
		dropUnnamedToolCalls(messages).messages,
	).messages;
	return sent.at(-1)?.role === "assistant";
}
