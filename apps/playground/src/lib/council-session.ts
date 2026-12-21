import { z } from "zod";

import type { UIMessage } from "ai";

const messageSchema = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant"]),
	content: z.string(),
	model: z.string().optional(),
	timestamp: z.number(),
});
export type GroupMessage = z.infer<typeof messageSchema>;
const discussionSchema = z.object({
	models: z.array(z.string()).max(5),
	messages: z.array(messageSchema).min(1),
});

export function councilInstruction(
	currentModel: string,
	topic: string,
	previous: string,
) {
	return previous
		? `You are ${currentModel}, a member of an AI council discussing: "${topic}". Read the discussion so far and challenge the previous argument. Add a concrete counterargument or an overlooked tradeoff. Keep your contribution concise. Previous argument: "${previous}"`
		: `You are ${currentModel}, opening an AI council discussion on: "${topic}". Take a clear stance and present a concise argument with a concrete reason. Other models will challenge your position.`;
}

export function readCouncil(key: string | undefined) {
	if (!key || typeof window === "undefined") {
		return;
	}
	try {
		const raw = sessionStorage.getItem(key);
		if (!raw) {
			return;
		}
		const { models, messages } = discussionSchema.parse(JSON.parse(raw));
		const topic = messages[0];
		if (topic.role !== "user") {
			return;
		}
		const history: UIMessage[] = [];
		let previous = "";
		for (const turn of messages.slice(1)) {
			if (turn.role !== "assistant" || !turn.model) {
				return;
			}
			history.push(
				{
					id: turn.id,
					role: "user",
					parts: [
						{
							type: "text",
							text: councilInstruction(turn.model, topic.content, previous),
						},
					],
				},
				{
					id: turn.id + "-answer",
					role: "assistant",
					parts: [{ type: "text", text: turn.content }],
				},
			);
			previous = turn.content;
		}
		return { models, messages, history, previous, topic: topic.content };
	} catch {
		return undefined;
	}
}
