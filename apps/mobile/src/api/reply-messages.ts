import { imageAttachments } from "@/api/chat-messages";
import { replyMetadata, storedImages } from "@/api/reply";
import { readToolParts } from "@/api/tool-parts";

import { readReplyUsage } from "@llmgateway/shared/lounge-stream";

import type { ChatMessage } from "@/api/chat-messages";
import type { Reply } from "@/api/reply";

export function messageReply(message: ChatMessage, model: string): Reply {
	return {
		model,
		usage: readReplyUsage(message.metadata?.usage),
		content: message.content ?? "",
		reasoning: message.reasoning ?? "",
		sources: message.sourceLinks ?? [],
		tools: message.toolParts ?? readToolParts(message.tools),
	};
}
export function withReply(message: ChatMessage, reply: Reply): ChatMessage {
	return {
		...message,
		content: reply.content,
		reasoning: reply.reasoning,
		sourceLinks: reply.sources,
		sources: JSON.stringify(reply.sources),
		tools: JSON.stringify(reply.tools ?? []),
		toolParts: reply.tools ?? [],
		...(reply.images?.length && {
			images: storedImages(reply.images),
			attachments: imageAttachments(message.id, reply.images),
		}),
		metadata: { ...(message.metadata ?? {}), ...replyMetadata(reply) },
	};
}
