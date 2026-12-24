import { nanoid } from "nanoid/non-secure";

import { chatContext } from "@/api/chat-context";
import {
	completionMessage,
	readChat,
	storedAttachments,
} from "@/api/chat-messages";
import { client } from "@/api/client";
import { generateLoungeReply, loungeMessage } from "@/api/lounge-completion";
import { rememberProjectExchange } from "@/api/project-memory";
import { generateReply, saveReply } from "@/api/reply";
import { pendingTool } from "@/api/tool-parts";

import type { ActiveSkill } from "@/api/chat-context";
import type { Attachment } from "@/api/chat-messages";
import type { Message } from "@/api/completion";
import type { Reply, TurnOptions } from "@/api/reply";
import type { ChatSettings } from "@/lib/preferences";

export interface ComparisonPanel {
	id: string;
	model: string;
}

export async function loadComparison(id: string) {
	const root = await client.GET("/chats/{id}", { params: { path: { id } } });
	if (!root.data) {
		throw new Error("Could not load this comparison.");
	}
	if (!root.data.chat.comparisonEnabled) {
		return [readChat(root.data)];
	}
	const children = await Promise.all(
		root.data.comparisonChatIds.map(async (childId) => {
			const child = await client.GET("/chats/{id}", {
				params: { path: { id: childId } },
			});
			if (!child.data) {
				throw new Error("Could not load a comparison panel.");
			}
			return readChat(child.data);
		}),
	);
	return [readChat(root.data), ...children];
}

export async function createComparison({
	models,
	panels,
	organizationId,
	title,
	onCreated,
}: {
	models: string[];
	panels: ComparisonPanel[];
	organizationId: string;
	title: string;
	onCreated: (panels: ComparisonPanel[]) => void;
}) {
	if (models.length < 2 || models.length > 3) {
		throw new Error("Choose two or three models to compare.");
	}
	const created = [...panels];
	for (const model of models.slice(created.length)) {
		const result = await client.POST("/chats", {
			body: {
				title: title.slice(0, 200),
				model,
				organizationId,
				comparisonEnabled: created.length === 0,
				parentChatId: created[0]?.id,
			},
		});
		if (!result.data) {
			throw new Error("Could not create this comparison panel.");
		}
		created.push({ id: result.data.chat.id, model });
		onCreated([...created]);
	}
	return created;
}

export async function completeComparisonPanel({
	panel,
	projectId,
	prompt,
	attachments,
	settings,
	options,
	skills,
	signal,
	onAsked,
	onReply,
	onSaved,
	retry = false,
	primary = false,
	snapshot,
}: {
	panel: ComparisonPanel;
	projectId: string;
	prompt: string;
	attachments: Attachment[];
	settings: ChatSettings;
	options?: TurnOptions;
	skills?: readonly ActiveSkill[];
	signal: AbortSignal;
	/** The question is in this model's conversation. */
	onAsked: () => void;
	onReply: (reply: Reply) => void;
	onSaved: () => void;
	retry?: boolean;
	primary?: boolean;
	snapshot?: ReturnType<typeof readChat>;
}) {
	let history = snapshot;
	if (!history || history.chat.id !== panel.id) {
		const saved = await client.GET("/chats/{id}", {
			params: { path: { id: panel.id } },
			signal,
		});
		if (!saved.data) {
			throw new Error("Could not load the model's conversation.");
		}
		history = readChat(saved.data);
	}

	if (history.chat.status === "archived") {
		throw new Error("Restore this comparison before continuing.");
	}
	if (
		primary &&
		history.messages.some((message) => message.toolParts?.some(pendingTool))
	) {
		throw new Error("Review the requests in Model 1 before continuing.");
	}
	const userIndex = history.messages
		.map((message) => message.role)
		.lastIndexOf("user");
	const user = retry ? history.messages[userIndex] : undefined;
	if (retry && !user) {
		throw new Error("Send a message before retrying this model.");
	}
	const content = user?.content ?? prompt.trim();
	const files = user?.attachments ?? attachments;
	const context = await chatContext(
		content,
		projectId,
		history.chat.projectId ?? undefined,
		skills,
	);
	if (signal.aborted) {
		return;
	}
	await client.PATCH("/chats/{id}", {
		params: { path: { id: panel.id } },
		body: { model: panel.model, webSearch: settings.webSearch },
	});
	let replyToId = user?.id;
	if (!retry) {
		const savedPrompt = await client.POST("/chats/{id}/messages", {
			params: { path: { id: panel.id } },
			body: {
				role: "user",
				...(content && { content }),
				...storedAttachments(files),
			},
		});
		replyToId = savedPrompt.data?.message.id;
	}
	if (!replyToId) {
		throw new Error(
			"Could not save this prompt. Reload the comparison and try again.",
		);
	}
	onAsked();
	const system = [settings.systemPrompt, context].filter(Boolean).join("\n\n");
	const previous = retry
		? history.messages.slice(0, userIndex)
		: history.messages;
	const plainMessages: Message[] = [
		...(system ? [{ role: "system" as const, content: system }] : []),
		...previous.map((message) =>
			completionMessage(
				message.role,
				message.content ?? "",
				message.attachments,
			),
		),
		completionMessage("user", content, files),
	];
	const turn = {
		projectId,
		model: panel.model,
		settings,
		options,
		signal,
		onReply,
	};
	const reply = primary
		? await generateLoungeReply({
				...turn,
				plainMessages,
				messages: [
					...(system
						? [
								{
									id: "system",
									role: "system" as const,
									parts: [{ type: "text", text: system }],
								},
							]
						: []),
					...previous.map(loungeMessage),
					loungeMessage({
						id: user?.id ?? "current-user",
						role: "user",
						content,
						attachments: files,
						reasoning: null,
						tools: null,
					}),
				],
			})
		: await generateReply({ ...turn, messages: plainMessages });
	if (reply.empty) {
		if (signal.aborted) {
			return;
		}
		if (reply.error) {
			throw reply.error;
		}
	}
	const replyId = nanoid();
	onReply({ ...reply, replyToId, replyId });
	await saveReply(panel.id, reply, replyId, replyToId);
	void rememberProjectExchange({
		knowledgeProjectId: history.chat.projectId,
		billingProjectId: projectId,
		userMessage: content,
		reply,
		aborted: signal.aborted,
	});
	onSaved();
	if (reply.error && !signal.aborted) {
		throw reply.error;
	}
}
