import { client } from "@/api/client";
import { streamCompletion } from "@/api/completion";
import { mergeSources } from "@/api/sources";

import type { Message } from "@/api/completion";
import type { Source } from "@/api/sources";
import type { ToolPart } from "@/api/tool-parts";
import type { ChatSettings } from "@/lib/preferences";
import type { ReplyUsage } from "@llmgateway/shared/lounge-stream";

export interface Reply {
	model: string;
	usage?: ReplyUsage;
	content: string;
	reasoning: string;
	sources: Source[];
	tools?: ToolPart[];
	toolContinuation?: boolean;
	error?: Error;
	empty?: boolean;
	replyToId?: string;
	replyId?: string;
}

export async function generateReply({
	projectId,
	model,
	messages,
	settings,
	signal,
	onReply,
}: {
	projectId: string;
	model: string;
	messages: Message[];
	settings: ChatSettings;
	signal: AbortSignal;
	onReply: (reply: Reply) => void;
}): Promise<Reply> {
	let reply: Reply = { model, content: "", reasoning: "", sources: [] };
	try {
		await streamCompletion({
			projectId,
			model,
			messages,
			settings,
			signal,
			onDelta: (delta) => {
				reply = {
					...reply,
					content: reply.content + delta.content,
					reasoning: reply.reasoning + delta.reasoning,
					sources: mergeSources(reply.sources, delta.sources ?? []),
				};
				onReply(reply);
			},
		});
	} catch (error) {
		reply.error =
			error instanceof Error
				? error
				: new Error("The response failed. Please try again.");
	}
	if (!reply.content && !reply.reasoning) {
		reply.empty = true;
		reply.content = signal.aborted
			? "Response stopped."
			: "The response ended before any content arrived.";
		reply.error ??= new Error(reply.content);
	}
	return reply;
}

export async function saveReply(
	chatId: string,
	reply: Reply,
	messageId?: string,
	replyToId?: string,
) {
	await client.POST("/chats/{id}/messages", {
		params: { path: { id: chatId } },
		body: {
			id: messageId,
			replyToId,
			role: "assistant",
			content: reply.content,
			reasoning: reply.reasoning,
			sources: JSON.stringify(reply.sources),
			tools: JSON.stringify(reply.tools ?? []),
			metadata: {
				model: reply.model,
				...(reply.usage && { usage: reply.usage }),
				interrupted: !!reply.error,
				toolContinuation: !!reply.toolContinuation,
			},
		},
	});
}
