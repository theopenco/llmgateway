import { client } from "@/api/client";
import { streamCompletion } from "@/api/completion";
import { mergeSources } from "@/api/sources";
import { createUuid } from "@/lib/uuid";

import type { Message } from "@/api/completion";
import type { Source } from "@/api/sources";
import type { ToolPart } from "@/api/tool-parts";
import type { ChatSettings } from "@/lib/preferences";
import type { ReplyUsage } from "@llmgateway/shared/lounge-stream";

export interface Reply {
	model: string;
	/** Names the request in the gateway's log. */
	requestId?: string;
	usedModel?: string;
	usage?: ReplyUsage;
	durationMs?: number;
	content: string;
	reasoning: string;
	sources: Source[];
	images?: string[];
	tools?: ToolPart[];
	toolContinuation?: boolean;
	error?: Error;
	empty?: boolean;
	replyToId?: string;
	replyId?: string;
}

/** Turn choices that apply to one message instead of the saved settings. */
export interface TurnOptions {
	fast?: boolean;
}

export async function generateReply({
	projectId,
	model,
	messages,
	settings,
	options,
	signal,
	onReply,
}: {
	projectId: string;
	model: string;
	messages: Message[];
	settings: ChatSettings;
	options?: TurnOptions;
	signal: AbortSignal;
	onReply: (reply: Reply) => void;
}): Promise<Reply> {
	const startedAt = Date.now();
	const requestId = createUuid();
	let reply: Reply = {
		model,
		requestId,
		content: "",
		reasoning: "",
		sources: [],
	};
	try {
		await streamCompletion({
			projectId,
			requestId,
			model,
			messages,
			settings,
			options,
			signal,
			onDelta: (delta) => {
				reply = {
					...reply,
					content: reply.content + delta.content,
					reasoning: reply.reasoning + delta.reasoning,
					sources: mergeSources(reply.sources, delta.sources ?? []),
					...(delta.images && {
						images: [...(reply.images ?? []), ...delta.images],
					}),
					...(delta.usage && { usage: delta.usage }),
					...(delta.usedModel && { usedModel: delta.usedModel }),
				};
				onReply(reply);
			},
		});
		reply = { ...reply, durationMs: Date.now() - startedAt };
	} catch (error) {
		reply.error =
			error instanceof Error
				? error
				: new Error("The response failed. Please try again.");
	}
	if (!reply.content && !reply.reasoning && !reply.images?.length) {
		reply.empty = true;
		reply.content = signal.aborted
			? "Response stopped."
			: "The response ended before any content arrived.";
		reply.error ??= new Error(reply.content);
	}
	return reply;
}

export function replyMetadata(reply: Reply) {
	return {
		model: reply.model,
		...(reply.requestId && { requestId: reply.requestId }),
		...(reply.usedModel && { usedModel: reply.usedModel }),
		...(reply.usage && { usage: reply.usage }),
		...(reply.durationMs !== undefined && { durationMs: reply.durationMs }),
		interrupted: !!reply.error,
		toolContinuation: !!reply.toolContinuation,
	};
}

export function storedImages(urls: readonly string[]) {
	return JSON.stringify(
		urls.map((url) => ({ type: "image_url", image_url: { url } })),
	);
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
			...(reply.images?.length && { images: storedImages(reply.images) }),
			metadata: replyMetadata(reply),
		},
	});
}
