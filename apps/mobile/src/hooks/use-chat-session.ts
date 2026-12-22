import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Keyboard } from "react-native";

import { chatContext } from "@/api/chat-context";
import { refreshChatHistory } from "@/api/chat-history";
import {
	completionMessage,
	imageAttachments,
	readChat,
	storedAttachments,
} from "@/api/chat-messages";
import { api, client, queryClient } from "@/api/client";
import { defaultImageSettings } from "@/api/images";
import { generateLoungeReply, loungeMessage } from "@/api/lounge-completion";
import {
	drawReply,
	readDocumentReply,
	referenceImages,
} from "@/api/media-reply";
import { rememberProjectExchange } from "@/api/project-memory";
import { replyMetadata, saveReply } from "@/api/reply";
import { messageReply, withReply } from "@/api/reply-messages";
import {
	answerToolCall,
	pendingTool,
	readToolParts,
	ToolClaimRejectedError,
} from "@/api/tool-parts";
import { useFreeStart } from "@/hooks/use-free-models";
import { useChatModel } from "@/lib/chat-model";
import { findModel, selectedMappings } from "@/lib/models";
import { defaultChatSettings, usePreferences } from "@/lib/preferences";

import type { ActiveSkill } from "@/api/chat-context";
import type { Attachment, ChatMessage } from "@/api/chat-messages";
import type { ImageSettings } from "@/api/images";
import type { Reply } from "@/api/reply";
import type { ChatSettings } from "@/lib/preferences";

let localSequence = 0;
export function localMessage(
	role: ChatMessage["role"],
	content: string,
	attachments: Attachment[] = [],
	reply?: Reply,
): ChatMessage {
	const id = `local-${Date.now()}-${++localSequence}`;
	return {
		id,
		role,
		content,
		attachments: [...attachments, ...imageAttachments(id, reply?.images ?? [])],
		sourceLinks: reply?.sources ?? [],
		reasoning: reply?.reasoning ?? "",
		images: null,
		audios: null,
		documents: null,
		tools: JSON.stringify(reply?.tools ?? []),
		toolParts: reply?.tools ?? [],
		sources: null,
		metadata: reply ? replyMetadata(reply) : null,
		sequence: 0,
		createdAt: new Date().toISOString(),
	};
}

export interface ToolAnswer {
	messageId?: string;
	toolCallId?: string;
	approved?: boolean;
}

interface SendAction {
	kind: "send" | "retry" | "edit";
	messageId?: string;
	content?: string;
}

export interface ChatSessionOptions {
	chatId?: string;
	organizationId: string;
	projectId: string;
	knowledgeProjectId?: string;
	/** Called when a turn starts, so the list can follow the reply. */
	onTurn: () => void;
}

/** One conversation: its messages, the reply being written, and its turns. */
export function useChatSession({
	chatId,
	organizationId,
	projectId,
	knowledgeProjectId,
	onTurn,
}: ChatSessionOptions) {
	const [id, setId] = useState(chatId);
	const [prompt, setPrompt] = useState("");
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [selectedModel, setSelectedModel] = useState<string>();
	const [overrides, setOverrides] = useState<
		Partial<Pick<ChatSettings, "webSearch" | "reasoningEffort">>
	>({});
	const [fast, setFast] = useState(false);
	const [skills, setSkills] = useState<ActiveSkill[]>([]);
	const [imageSettings, setImageSettings] = useState<ImageSettings>();
	const [imageCount, setImageCount] = useState(1);
	const [temporary, setTemporary] = useState(false);
	const [temporaryMessages, setTemporaryMessages] = useState<ChatMessage[]>([]);
	const [toolMessages, setToolMessages] = useState<Record<string, ChatMessage>>(
		{},
	);
	const [draft, setDraft] = useState<Reply>();
	const [continuingId, setContinuingId] = useState<string>();
	const [pending, setPending] = useState<ChatMessage[]>();
	const [unsavedReply, setUnsavedReply] = useState<ChatMessage>();
	const toolLock = useRef(false);
	const controllerRef = useRef<AbortController | null>(null);
	const preferences = usePreferences();
	const preferredModel = useChatModel();
	const chat = api.useQuery(
		"get",
		"/chats/{id}",
		{ params: { path: { id: id ?? "" } } },
		{ enabled: !!id, select: readChat },
	);
	const freeStart = useFreeStart(organizationId);
	const catalog = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const messages = temporary
		? temporaryMessages
		: (chat.data?.messages ?? []).map(
				(message) => toolMessages[message.id] ?? message,
			);
	const visibleMessages = pending ?? messages;
	const hasPendingTools = messages.some((message) =>
		(message.toolParts ?? readToolParts(message.tools)).some(pendingTool),
	);
	const preferred = preferredModel.data ?? "auto";
	const model =
		selectedModel ??
		chat.data?.chat.model ??
		(id ? "auto" : preferred === "auto" ? (freeStart ?? "auto") : preferred);
	const info = findModel(catalog.data?.models, model);
	const mappings = selectedMappings(catalog.data?.models, model);
	const can = (
		key: "vision" | "audio" | "document" | "reasoning" | "webSearch",
	) => model === "auto" || !info || mappings.some((mapping) => !!mapping[key]);
	const abilities = {
		vision: can("vision"),
		audio: can("audio"),
		document: can("document"),
		reasoning: can("reasoning"),
		webSearch: can("webSearch"),
		draws: !!info?.output?.includes("image"),
		readsDocuments: !!info?.output?.includes("ocr"),
		fast: mappings.some((mapping) =>
			mapping.serviceTiers?.includes("priority"),
		),
		efforts: [
			...new Set(mappings.flatMap((mapping) => mapping.reasoningEfforts ?? [])),
		],
	};
	const drawing = {
		...(imageSettings?.model === model
			? imageSettings
			: defaultImageSettings(model)),
		model,
	};
	const currentProject = chat.data
		? (chat.data.chat.projectId ?? undefined)
		: knowledgeProjectId;
	const project = api.useQuery(
		"get",
		"/chat-projects/{id}",
		{ params: { path: { id: currentProject ?? "" } } },
		{ enabled: !!currentProject },
	);
	const baseSettings = preferences.data?.chat ?? defaultChatSettings;
	const settings: ChatSettings = {
		...baseSettings,
		webSearch: chat.data?.chat.webSearch ?? baseSettings.webSearch,
		...overrides,
	};
	const turnSettings: ChatSettings = {
		...settings,
		webSearch: settings.webSearch && abilities.webSearch,
		reasoningEffort: abilities.reasoning ? settings.reasoningEffort : "auto",
	};
	useEffect(() => () => controllerRef.current?.abort(), []);

	const refresh = async () => {
		await refreshChatHistory();
		await queryClient.invalidateQueries({ queryKey: ["comparison-session"] });
		await queryClient.invalidateQueries({ queryKey: ["get", "/chats/{id}"] });
		await queryClient.invalidateQueries({
			queryKey: ["get", "/lounge/points/me"],
		});
		if (currentProject) {
			await queryClient.invalidateQueries({
				queryKey: ["get", "/chat-projects"],
			});
			await queryClient.invalidateQueries({
				queryKey: ["get", "/chat-projects/{id}"],
			});
		}
	};

	async function ensureChat(title: string) {
		if (id) {
			await client.PATCH("/chats/{id}", {
				params: { path: { id } },
				body: { model, webSearch: settings.webSearch },
			});
			return id;
		}
		const result = await client.POST("/chats", {
			body: {
				title: title.slice(0, 200),
				model,
				webSearch: settings.webSearch,
				organizationId,
				projectId: currentProject,
			},
		});
		if (!result.data) {
			throw new Error("Could not create the conversation.");
		}
		setId(result.data.chat.id);
		return result.data.chat.id;
	}

	async function saveQuestion(
		currentId: string,
		action: SendAction,
		content: string,
		files: Attachment[],
		user?: ChatMessage,
	) {
		if (action.kind === "send") {
			const saved = await client.POST("/chats/{id}/messages", {
				params: { path: { id: currentId } },
				body: {
					role: "user",
					...(content && { content }),
					...storedAttachments(files),
				},
			});
			return saved.data?.message.id;
		}
		if (action.kind === "retry" || !user) {
			return user?.id;
		}
		const edited = await client.PATCH("/chats/{id}/messages/{messageId}", {
			params: { path: { id: currentId, messageId: user.id } },
			body: {
				revision: {
					content,
					images: user.images ?? undefined,
					audios: user.audios ?? undefined,
				},
			},
		});
		if (!edited.data?.message.id) {
			throw new Error(
				"The edit was not saved. Reload the conversation and try again.",
			);
		}
		return edited.data.message.id;
	}

	async function answer(
		content: string,
		files: Attachment[],
		prefix: ChatMessage[],
		system: string,
		signal: AbortSignal,
	): Promise<Reply> {
		if (abilities.readsDocuments) {
			const file = files[0];
			if (!file) {
				throw new Error("Attach a picture or PDF to read its text.");
			}
			return await readDocumentReply({ projectId, model, file, signal });
		}
		const hasPictures = files.some((file) =>
			file.mediaType.startsWith("image/"),
		);
		if (abilities.draws && !(abilities.vision && hasPictures)) {
			return await drawReply({
				projectId,
				prompt: content,
				settings: drawing,
				count: imageCount,
				references: referenceImages(files, prefix),
				signal,
			});
		}
		const systemMessage = system
			? [
					{
						id: "system",
						role: "system" as const,
						parts: [{ type: "text", text: system }],
					},
				]
			: [];
		return await generateLoungeReply({
			projectId,
			model,
			settings: turnSettings,
			options: { fast: fast && abilities.fast },
			plainMessages: [
				...(system ? [{ role: "system" as const, content: system }] : []),
				...prefix.map((message) =>
					completionMessage(
						message.role,
						message.content ?? "",
						message.attachments,
					),
				),
				completionMessage("user", content, files),
			],
			messages: [
				...systemMessage,
				...prefix.map(loungeMessage),
				loungeMessage(localMessage("user", content, files)),
			],
			signal,
			onReply: setDraft,
		});
	}

	const send = useMutation({
		mutationFn: async (action: SendAction) => {
			if (toolLock.current) {
				return;
			}
			const previous = messages;
			const userIndex =
				action.kind === "edit"
					? previous.findIndex((message) => message.id === action.messageId)
					: previous.map((message) => message.role).lastIndexOf("user");
			const user = action.kind === "send" ? undefined : previous[userIndex];
			const content =
				action.kind === "edit"
					? (action.content?.trim() ?? "")
					: action.kind === "retry"
						? (user?.content ?? "")
						: (action.content ?? prompt).trim();
			const files =
				action.kind === "send" ? attachments : (user?.attachments ?? []);
			if (!content && !files.length) {
				return;
			}
			if (action.kind !== "send" && (!user || user.role !== "user")) {
				throw new Error("Choose a user message to retry or edit.");
			}
			const prefix =
				action.kind === "send" ? previous : previous.slice(0, userIndex);
			const controller = new AbortController();
			controllerRef.current = controller;
			Keyboard.dismiss();
			onTurn();
			setDraft(undefined);
			setPending([
				...prefix,
				action.kind === "send" || !user
					? localMessage("user", content, files)
					: { ...user, content },
			]);
			if (action.kind === "send") {
				setPrompt("");
				setAttachments([]);
			}
			let replying = false;
			try {
				const context = await chatContext(
					content || files.map((file) => file.name).join(" "),
					projectId,
					currentProject,
					skills,
				);
				const system = [settings.systemPrompt, context]
					.filter(Boolean)
					.join("\n\n");
				if (controller.signal.aborted) {
					return;
				}
				let currentId = id;
				let replyToId = user?.id;
				if (!temporary) {
					currentId = await ensureChat(
						content || files[0]?.name || "Conversation",
					);
					replyToId = await saveQuestion(
						currentId,
						action,
						content,
						files,
						user,
					);
					void refresh();
				} else if (action.kind !== "retry") {
					setTemporaryMessages([
						...prefix,
						localMessage("user", content, files),
					]);
				}
				replying = true;
				const reply = await answer(
					content,
					files,
					prefix,
					system,
					controller.signal,
				);
				if (reply.empty || (action.kind === "retry" && temporary)) {
					if (controller.signal.aborted) {
						return;
					}
					if (reply.error) {
						throw reply.error;
					}
				}
				if (temporary) {
					setTemporaryMessages([
						...prefix,
						localMessage("user", content, files),
						localMessage("assistant", reply.content, [], reply),
					]);
				} else if (currentId) {
					try {
						await saveReply(currentId, reply, undefined, replyToId);
					} catch (error) {
						if (!reply.empty) {
							setUnsavedReply(
								localMessage("assistant", reply.content, [], reply),
							);
						}
						throw error;
					}
					void rememberProjectExchange({
						knowledgeProjectId: currentProject,
						billingProjectId: projectId,
						userMessage: content,
						reply,
						aborted: controller.signal.aborted,
					});
					await refresh();
				}
				if (reply.error && !controller.signal.aborted) {
					throw reply.error;
				}
			} finally {
				if (action.kind === "send" && !replying) {
					setPrompt((current) => current || content);
					setAttachments((current) => (current.length ? current : files));
				}
				setPending(undefined);
				setDraft(undefined);
			}
		},
	});

	const toolAction = useMutation({
		mutationFn: async (action: ToolAnswer) => {
			const controller = new AbortController();
			controllerRef.current = controller;
			let snapshot = messages;
			try {
				if (action.messageId && action.toolCallId) {
					const message = snapshot.find((item) => item.id === action.messageId);
					if (!message || message.role !== "assistant") {
						throw new Error(
							"Reload this conversation before answering the request.",
						);
					}
					try {
						await answerToolCall({
							messageId: temporary ? undefined : message.id,
							chatId: temporary ? undefined : (id ?? undefined),
							parts: message.toolParts ?? readToolParts(message.tools),
							toolCallId: action.toolCallId,
							approved: action.approved === true,
							signal: controller.signal,
							persist: async (parts, serverSaved) => {
								const reply = {
									...messageReply(message, model),
									tools: parts,
									toolContinuation: true,
								};
								if (!temporary) {
									if (!id) {
										throw new Error("The conversation has not been saved.");
									}
									if (!serverSaved) {
										await saveReply(id, reply, message.id);
									}
									setToolMessages((current) => ({
										...current,
										[message.id]: withReply(message, reply),
									}));
								}
								snapshot = snapshot.map((item) =>
									item.id === message.id ? withReply(item, reply) : item,
								);
								if (temporary) {
									setTemporaryMessages(snapshot);
								} else {
									await refresh();
								}
							},
						});
					} catch (error) {
						if (error instanceof ToolClaimRejectedError && !temporary) {
							setToolMessages((current) =>
								Object.fromEntries(
									Object.entries(current).filter(([key]) => key !== message.id),
								),
							);
							await refresh();
						}
						throw error;
					}
				}
				if (
					snapshot.some((message) =>
						(message.toolParts ?? readToolParts(message.tools)).some(
							pendingTool,
						),
					)
				) {
					return;
				}
				controller.signal.throwIfAborted();
				const user = [...snapshot]
					.reverse()
					.find((message) => message.role === "user");
				const last = snapshot.at(-1);
				if (!user || !last) {
					return;
				}
				const initial =
					last.role === "assistant" ? messageReply(last, model) : undefined;
				setContinuingId(initial ? last.id : undefined);
				setDraft(initial);
				onTurn();
				const context = await chatContext(
					user.content ?? "",
					projectId,
					currentProject,
					skills,
				);
				const system = [settings.systemPrompt, context]
					.filter(Boolean)
					.join("\n\n");
				const reply = await generateLoungeReply({
					projectId,
					model,
					settings: turnSettings,
					signal: controller.signal,
					initial,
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
						...snapshot.map(loungeMessage),
					],
					onReply: setDraft,
				});
				if (temporary) {
					setTemporaryMessages(
						initial
							? snapshot.map((item) =>
									item.id === last.id ? withReply(item, reply) : item,
								)
							: [
									...snapshot,
									localMessage("assistant", reply.content, [], reply),
								],
					);
				} else if (id) {
					await saveReply(id, reply, initial ? last.id : undefined, user.id);
					if (initial) {
						setToolMessages((current) => ({
							...current,
							[last.id]: withReply(last, reply),
						}));
					}
					await refresh();
					void rememberProjectExchange({
						knowledgeProjectId: currentProject,
						billingProjectId: projectId,
						userMessage: user.content ?? "",
						reply,
						aborted: controller.signal.aborted,
					});
				}
				if (reply.error && !controller.signal.aborted) {
					throw reply.error;
				}
			} finally {
				toolLock.current = false;
				setContinuingId(undefined);
				setDraft(undefined);
			}
		},
	});

	const update = api.useMutation("patch", "/chats/{id}", {
		onSuccess: refresh,
	});
	const fork = useMutation({
		mutationFn: async () => {
			if (!id) {
				return;
			}
			const result = await client.POST("/chats/{id}/fork", {
				params: { path: { id } },
			});
			if (!result.data) {
				throw new Error("Could not fork this conversation.");
			}
			setId(result.data.chat.id);
			await refresh();
		},
	});
	const answering = send.isPending || toolAction.isPending;
	const busy = answering || fork.isPending || !!unsavedReply;
	const ready =
		!preferences.isPending &&
		!preferences.error &&
		!(id && (chat.isPending || !!chat.error));

	return {
		id,
		chat,
		project,
		preferences,
		model,
		modelFamily: info?.family,
		abilities,
		settings,
		drawing,
		imageCount,
		fast: fast && abilities.fast,
		skills,
		temporary,
		prompt,
		attachments,
		messages,
		visibleMessages,
		hasPendingTools,
		draft,
		continuingId,
		unsavedReply,
		answering,
		busy,
		ready,
		canContinue:
			!hasPendingTools &&
			!answering &&
			messages.at(-1)?.metadata?.toolContinuation === true,
		error:
			send.error ??
			toolAction.error ??
			chat.error ??
			update.error ??
			fork.error ??
			preferences.error,
		send,
		update,
		fork,
		setPrompt,
		setAttachments,
		setTemporary,
		setSkills,
		setFast,
		setImageSettings,
		setImageCount,
		setModel: (value: string) => {
			setSelectedModel(value);
			setFast(false);
			if (!id && !temporary) {
				preferredModel.save.mutate(value);
			}
		},
		changeSettings: (
			change: Partial<Pick<ChatSettings, "webSearch" | "reasoningEffort">>,
		) => {
			setOverrides((current) => ({ ...current, ...change }));
			if (id && change.webSearch !== undefined) {
				update.mutate({
					params: { path: { id } },
					body: { webSearch: change.webSearch },
				});
			}
		},
		answerTool: (action: ToolAnswer) => {
			if (toolLock.current || send.isPending || fork.isPending) {
				return;
			}
			toolLock.current = true;
			toolAction.mutate(action);
		},
		stop: () => controllerRef.current?.abort(),
		dismissUnsaved: () => {
			setUnsavedReply(undefined);
			send.reset();
		},
	};
}

export type ChatSession = ReturnType<typeof useChatSession>;
