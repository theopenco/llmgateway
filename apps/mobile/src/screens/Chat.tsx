import { NavigationContext } from "@react-navigation/native";
import { useMutation } from "@tanstack/react-query";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	Alert,
	Animated,
	FlatList,
	Keyboard,
	KeyboardAvoidingView,
	Modal,
	Pressable,
	ScrollView,
	Switch,
	Text,
	TextInput,
	View,
	useColorScheme,
	useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { chatContext } from "@/api/chat-context";
import { refreshChatHistory } from "@/api/chat-history";
import {
	completionMessage,
	readChat,
	storedAttachments,
} from "@/api/chat-messages";
import { api, client, queryClient } from "@/api/client";
import { generateLoungeReply, loungeMessage } from "@/api/lounge-completion";
import { rememberProjectExchange } from "@/api/project-memory";
import { saveReply } from "@/api/reply";
import { messageReply, withReply } from "@/api/reply-messages";
import {
	answerToolCall,
	pendingTool,
	readToolParts,
	ToolClaimRejectedError,
} from "@/api/tool-parts";
import { ChatSettings } from "@/components/ChatSettings";
import { ChatSharing } from "@/components/ChatSharing";
import { DictationSheet } from "@/components/DictationSheet";
import { Markdown } from "@/components/Markdown";
import { MessageBubble } from "@/components/MessageBubble";
import { ModelPicker } from "@/components/ModelPicker";
import { Sources } from "@/components/Sources";
import { ToolCalls } from "@/components/ToolCalls";
import {
	Button,
	colors,
	ErrorNotice,
	Field,
	Icon,
	IconButton,
	Loading,
	Screen,
	styles,
} from "@/components/ui";
import { pickChatAttachment } from "@/lib/chat-files";
import { usePalette } from "@/lib/colors";
import { defaultChatSettings, usePreferences } from "@/lib/preferences";
import { useFollowingList } from "@/lib/use-following-list";

import type { Attachment, ChatMessage } from "@/api/chat-messages";
import type { Source } from "@/api/sources";
import type { ToolPart } from "@/api/tool-parts";
import type { ComponentRef } from "react";

let localSequence = 0;
function localMessage(
	role: ChatMessage["role"],
	content: string,
	attachments: Attachment[],
	reasoning = "",
	sourceLinks: Source[] = [],
	toolParts: ToolPart[] = [],
): ChatMessage {
	return {
		id: `local-${Date.now()}-${++localSequence}`,
		role,
		content,
		attachments,
		sourceLinks,
		reasoning,
		images: null,
		audios: null,
		documents: null,
		tools: JSON.stringify(toolParts),
		toolParts,
		sources: null,
		metadata: null,
		sequence: 0,
		createdAt: new Date().toISOString(),
	};
}
interface ToolAction {
	messageId?: string;
	toolCallId?: string;
	approved?: boolean;
}
interface SendAction {
	kind: "send" | "retry" | "edit";
	messageId?: string;
	content?: string;
}

export function Chat({
	chatId,
	organizationId,
	projectId,
	knowledgeProjectId,
	onVoice,
	onNewChat,
}: {
	chatId?: string;
	organizationId: string;
	projectId: string;
	knowledgeProjectId?: string;
	onVoice?: () => void;
	onNewChat?: () => void;
}) {
	const scheme = useColorScheme();
	const palette = usePalette();
	const { height } = useWindowDimensions();
	const compact = height < 500;
	const [optionsOpen, setOptionsOpen] = useState(false);
	const [dictating, setDictating] = useState(false);
	const [typing, setTyping] = useState(false);
	const insets = useSafeAreaInsets();
	const navigation = use(NavigationContext);
	const frameRef = useRef<ComponentRef<typeof View>>(null);
	const [frameTop, setFrameTop] = useState<number>();
	const [id, setId] = useState(chatId);
	const [prompt, setPrompt] = useState("");
	const promptRef = useRef<ComponentRef<typeof TextInput>>(null);
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [selectedModel, setSelectedModel] = useState<string>();
	const [selectedWebSearch, setSelectedWebSearch] = useState<boolean>();
	const [temporary, setTemporary] = useState(false);
	const [temporaryMessages, setTemporaryMessages] = useState<ChatMessage[]>([]);
	const [toolMessages, setToolMessages] = useState<Record<string, ChatMessage>>(
		{},
	);
	const [draft, setDraft] = useState("");
	const [reasoning, setReasoning] = useState("");
	const [draftSources, setDraftSources] = useState<Source[]>([]);
	const [draftTools, setDraftTools] = useState<ToolPart[]>([]);
	const [continuingId, setContinuingId] = useState<string>();
	const [pending, setPending] = useState<ChatMessage[]>();
	const [unsavedReply, setUnsavedReply] = useState<ChatMessage>();
	const toolLock = useRef(false);
	const [editing, setEditing] = useState<ChatMessage>();
	const [editText, setEditText] = useState("");
	const controllerRef = useRef<AbortController | null>(null);
	const following = useFollowingList<ChatMessage>();
	const preferences = usePreferences();
	const chat = api.useQuery(
		"get",
		"/chats/{id}",
		{ params: { path: { id: id ?? "" } } },
		{
			enabled: !!id,
			select: readChat,
		},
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
	const model = selectedModel ?? chat.data?.chat.model ?? "auto";
	const currentProject = chat.data
		? (chat.data.chat.projectId ?? undefined)
		: knowledgeProjectId;
	const project = api.useQuery(
		"get",
		"/chat-projects/{id}",
		{
			params: { path: { id: currentProject ?? "" } },
		},
		{ enabled: !!currentProject },
	);
	const baseSettings = preferences.data?.chat ?? defaultChatSettings;
	const settings = {
		...baseSettings,
		webSearch:
			selectedWebSearch ?? chat.data?.chat.webSearch ?? baseSettings.webSearch,
	};
	useEffect(() => () => controllerRef.current?.abort(), []);
	const refresh = async () => {
		await refreshChatHistory();
		await queryClient.invalidateQueries({ queryKey: ["comparison-session"] });
		await queryClient.invalidateQueries({ queryKey: ["get", "/chats/{id}"] });
		if (currentProject) {
			await queryClient.invalidateQueries({
				queryKey: ["get", "/chat-projects"],
			});
			await queryClient.invalidateQueries({
				queryKey: ["get", "/chat-projects/{id}"],
			});
		}
	};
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
						: prompt.trim();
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
			const contextMessages = [
				...prefix.map((message) =>
					completionMessage(
						message.role,
						message.content ?? "",
						message.attachments,
					),
				),
				completionMessage("user", content, files),
			];
			const controller = new AbortController();
			controllerRef.current = controller;
			Keyboard.dismiss();
			following.startFollowing();
			setDraft("");
			setReasoning("");
			setDraftSources([]);
			setDraftTools([]);
			setPending([
				...prefix,
				action.kind === "send" || !user
					? localMessage("user", content, files)
					: { ...user, content },
			]);
			setEditing(undefined);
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
					if (!currentId) {
						const result = await client.POST("/chats", {
							body: {
								title: (content || files[0]?.name || "Conversation").slice(
									0,
									200,
								),
								model,
								webSearch: settings.webSearch,
								organizationId,
								projectId: currentProject,
							},
						});
						if (!result.data) {
							throw new Error("Could not create the conversation.");
						}
						currentId = result.data.chat.id;
						setId(currentId);
					} else {
						await client.PATCH("/chats/{id}", {
							params: { path: { id: currentId } },
							body: { model, webSearch: settings.webSearch },
						});
					}
					if (action.kind === "send") {
						const saved = await client.POST("/chats/{id}/messages", {
							params: { path: { id: currentId } },
							body: {
								role: "user",
								...(content && { content }),
								...storedAttachments(files),
							},
						});
						replyToId = saved.data?.message.id;
					} else if (action.kind === "edit" && user) {
						const edited = await client.PATCH(
							"/chats/{id}/messages/{messageId}",
							{
								params: { path: { id: currentId, messageId: user.id } },
								body: {
									revision: {
										content,
										images: user.images ?? undefined,
										audios: user.audios ?? undefined,
									},
								},
							},
						);
						if (!edited.data?.message.id) {
							throw new Error(
								"The edit was not saved. Reload the conversation and try again.",
							);
						}
						replyToId = edited.data.message.id;
					}
				} else if (action.kind !== "retry") {
					setTemporaryMessages([
						...prefix,
						localMessage("user", content, files),
					]);
				}
				if (!temporary) {
					void refresh();
				}
				replying = true;
				const reply = await generateLoungeReply({
					projectId,
					model,
					settings,
					plainMessages: [
						...(system ? [{ role: "system" as const, content: system }] : []),
						...contextMessages,
					],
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
						...prefix.map(loungeMessage),
						loungeMessage(localMessage("user", content, files)),
					],
					signal: controller.signal,
					onReply: (value) => {
						setDraftTools(value.tools ?? []);
						setDraftSources(value.sources);
						setDraft(value.content);
						setReasoning(value.reasoning);
					},
				});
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
						localMessage(
							"assistant",
							reply.content,
							[],
							reply.reasoning,
							reply.sources,
							reply.tools,
						),
					]);
				} else if (currentId) {
					try {
						await saveReply(currentId, reply, undefined, replyToId);
					} catch (error) {
						if (!reply.empty) {
							setUnsavedReply(
								localMessage(
									"assistant",
									reply.content,
									[],
									reply.reasoning,
									reply.sources,
									reply.tools,
								),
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
				}
				if (!temporary) {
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
				setDraft("");
				setReasoning("");
				setDraftSources([]);
				setDraftTools([]);
			}
		},
	});
	const toolAction = useMutation({
		mutationFn: async (action: ToolAction) => {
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
				setDraft(initial?.content ?? "");
				setReasoning(initial?.reasoning ?? "");
				setDraftSources(initial?.sources ?? []);
				setDraftTools(initial?.tools ?? []);
				following.startFollowing();
				const context = await chatContext(
					user.content ?? "",
					projectId,
					currentProject,
				);
				const system = [settings.systemPrompt, context]
					.filter(Boolean)
					.join("\n\n");
				const reply = await generateLoungeReply({
					projectId,
					model,
					settings,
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
					onReply: (value) => {
						setDraft(value.content);
						setReasoning(value.reasoning);
						setDraftSources(value.sources);
						setDraftTools(value.tools ?? []);
					},
				});
				if (temporary) {
					setTemporaryMessages(
						initial
							? snapshot.map((item) =>
									item.id === last.id ? withReply(item, reply) : item,
								)
							: [
									...snapshot,
									localMessage(
										"assistant",
										reply.content,
										[],
										reply.reasoning,
										reply.sources,
										reply.tools,
									),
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
				setDraft("");
				setReasoning("");
				setDraftSources([]);
				setDraftTools([]);
			}
		},
	});
	const answerTool = (action: ToolAction) => {
		if (toolLock.current || send.isPending || fork.isPending) {
			return;
		}
		toolLock.current = true;
		toolAction.mutate(action);
	};
	const attach = useMutation({
		mutationFn: async () => {
			const file = await pickChatAttachment();
			if (file) {
				setAttachments((current) => [...current, file]);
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

	const busy =
		send.isPending || toolAction.isPending || fork.isPending || !!unsavedReply;
	const openOptions = () => {
		Keyboard.dismiss();
		setOptionsOpen(true);
	};
	const newChatRef = useRef(onNewChat);
	newChatRef.current = onNewChat;
	useLayoutEffect(() => {
		navigation?.setOptions({
			headerTitle: () => (
				<View style={{ maxWidth: 220 }}>
					<ModelPicker compact value={model} onChange={setSelectedModel} />
				</View>
			),
			headerRight: () => (
				<View style={[styles.row, { gap: 0 }]}>
					<IconButton
						name="more"
						accessibilityLabel="Conversation options"
						onPress={openOptions}
					/>
					{!!newChatRef.current && (
						<IconButton
							name="new-chat"
							accessibilityLabel="New conversation"
							onPress={() => newChatRef.current?.()}
						/>
					)}
				</View>
			),
		});
	}, [navigation, model]);
	const controls = (
		<View style={{ gap: 10 }}>
			<Text numberOfLines={1} style={styles.heading}>
				{temporary
					? "Temporary conversation"
					: (chat.data?.chat.title ?? "A fresh conversation")}
			</Text>

			<View style={[styles.row, { flexWrap: "wrap" }]}>
				<ChatSettings
					webSearch={settings.webSearch}
					onSaved={(value) => {
						setSelectedWebSearch(value.webSearch);
						if (id) {
							update.mutate({
								params: { path: { id } },
								body: { webSearch: value.webSearch },
							});
						}
					}}
				/>
				{!!id && (
					<Button
						title={chat.data?.chat.pinned ? "Unpin" : "Pin"}
						secondary
						onPress={() =>
							update.mutate({
								params: { path: { id } },
								body: { pinned: !chat.data?.chat.pinned },
							})
						}
					/>
				)}
			</View>
			{project.data?.project && (
				<Text style={styles.muted}>Project: {project.data.project.name}</Text>
			)}
			{!id && (
				<View style={styles.row}>
					<Text style={[styles.muted, { flex: 1 }]}>
						Keep out of Lounge history
					</Text>
					<Switch
						accessibilityLabel="Temporary conversation"
						value={temporary}
						trackColor={{ false: colors.subtle, true: colors.accent }}
						disabled={!!messages.length || send.isPending}
						onValueChange={setTemporary}
					/>
				</View>
			)}
			{!!id && (
				<View style={[styles.row, { flexWrap: "wrap" }]}>
					<Button
						title="Rename"
						secondary
						disabled={send.isPending || toolAction.isPending}
						onPress={() =>
							Alert.prompt(
								"Rename conversation",
								undefined,
								(title) => {
									if (title.trim()) {
										update.mutate({
											params: { path: { id } },
											body: { title: title.trim().slice(0, 200) },
										});
									}
								},
								"plain-text",
								chat.data?.chat.title,
							)
						}
					/>
					<Button
						title="Fork"
						secondary
						disabled={send.isPending || toolAction.isPending}
						busy={fork.isPending}
						onPress={() => fork.mutate()}
					/>
					<ChatSharing
						chatId={id}
						organizationId={organizationId}
						publicShareId={chat.data?.chat.shareId}
						orgShares={chat.data?.chat.orgShares ?? []}
						disabled={send.isPending || fork.isPending}
					/>
				</View>
			)}
		</View>
	);
	return (
		<View
			ref={frameRef}
			style={styles.screen}
			onLayout={() =>
				frameRef.current?.measureInWindow((_x, y) => setFrameTop(y))
			}
		>
			<KeyboardAvoidingView
				behavior="padding"
				keyboardVerticalOffset={frameTop ?? insets.top + 44}
				style={{ flex: 1 }}
			>
				{!navigation && !(compact && typing) && (
					<View
						style={[styles.row, { paddingHorizontal: 18, paddingBottom: 8 }]}
					>
						<View style={{ flex: 1 }}>
							<ModelPicker compact value={model} onChange={setSelectedModel} />
						</View>
						<IconButton
							name="more"
							accessibilityLabel="Conversation options"
							onPress={openOptions}
						/>
					</View>
				)}
				{!!id &&
					!!chat.data?.savedComparisonChatIds?.length &&
					!chat.data.chat.comparisonEnabled && (
						<View style={{ paddingHorizontal: 18, paddingBottom: 8 }}>
							<Button
								secondary
								title="Resume comparison"
								disabled={
									busy ||
									update.isPending ||
									!!prompt.trim() ||
									!!attachments.length
								}
								onPress={() =>
									update.mutate({
										params: { path: { id } },
										body: { comparisonEnabled: true },
									})
								}
							/>
						</View>
					)}
				{temporary && (
					<Text
						style={[styles.muted, { textAlign: "center", paddingBottom: 4 }]}
					>
						Temporary conversation
					</Text>
				)}
				<FlatList
					{...following.listProps}
					data={visibleMessages}
					keyExtractor={(message) => message.id}
					contentContainerStyle={{
						paddingHorizontal: 20,
						paddingVertical: 12,
						gap: 24,
						flexGrow: 1,
					}}
					keyboardDismissMode="interactive"
					keyboardShouldPersistTaps="handled"
					ListEmptyComponent={
						id && chat.isPending ? (
							<Loading />
						) : !send.isPending && !id && !typing ? (
							<View
								style={{
									flex: 1,
									justifyContent: "center",
									alignItems: "center",
									paddingVertical: 30,
									gap: 26,
								}}
							>
								<View
									style={{
										width: 58,
										height: 58,
										borderRadius: 20,
										alignItems: "center",
										justifyContent: "center",
										backgroundColor: colors.surface,
									}}
								>
									<Icon name="sparkles" size={28} />
								</View>
								<Text
									style={[styles.title, { fontSize: 29, textAlign: "center" }]}
								>
									What can I help with?
								</Text>
								<View
									style={{
										flexDirection: "row",
										flexWrap: "wrap",
										justifyContent: "center",
										gap: 10,
										maxWidth: 400,
									}}
								>
									{[
										{
											title: "Write something",
											prompt: "Help me write ",
											icon: "edit",
										},
										{
											title: "Explore an idea",
											prompt: "Help me explore an idea: ",
											icon: "sparkles",
										},
										{
											title: "Make a plan",
											prompt: "Help me make a plan for ",
											icon: "check",
										},
										{
											title: "Learn something",
											prompt: "Explain this to me: ",
											icon: "globe",
										},
									].map((suggestion) => (
										<Pressable
											key={suggestion.title}
											role="button"
											aria-label={suggestion.title}
											onPress={() => {
												setPrompt(suggestion.prompt);
												promptRef.current?.focus();
											}}
											style={({ pressed }) => ({
												flexDirection: "row",
												alignItems: "center",
												gap: 8,
												borderWidth: 0.5,
												borderColor: palette.subtle,
												borderRadius: 22,
												minHeight: 44,
												paddingHorizontal: 14,
												paddingVertical: 10,
												opacity: pressed ? 0.6 : 1,
											})}
										>
											<Text style={[styles.body, { fontSize: 14 }]}>
												{suggestion.title}
											</Text>
										</Pressable>
									))}
								</View>
							</View>
						) : undefined
					}
					renderItem={({ item }) => (
						<MessageBubble
							message={
								continuingId === item.id
									? withReply(item, {
											model,
											content: draft,
											reasoning,
											sources: draftSources,
											tools: draftTools,
										})
									: item
							}
							onToolAnswer={(toolCallId, approved) =>
								answerTool({ messageId: item.id, toolCallId, approved })
							}
							busy={busy}
							onRetry={
								!busy &&
								item.id === visibleMessages.at(-1)?.id &&
								visibleMessages.some((message) => message.role === "user") &&
								!preferences.isPending &&
								!preferences.error
									? () => send.mutate({ kind: "retry" })
									: undefined
							}
							onEdit={
								item.role === "user"
									? () => {
											setEditText(item.content ?? "");
											setEditing(item);
										}
									: undefined
							}
						/>
					)}
					ListFooterComponent={
						<>
							{!continuingId &&
							(draft ||
								reasoning ||
								draftSources.length ||
								draftTools.length) ? (
								<View style={{ gap: 12 }}>
									{!!reasoning && (
										<Text selectable style={styles.muted}>
											{reasoning}
										</Text>
									)}
									{!!draft && <Markdown>{draft}</Markdown>}
									<ToolCalls parts={draftTools} busy />
									<Sources sources={draftSources} />
								</View>
							) : undefined}
							{unsavedReply && (
								<View style={styles.card}>
									<Text style={styles.muted}>
										Not saved. Copy this reply before leaving the chat.
									</Text>
									<MessageBubble message={unsavedReply} busy />
									<Button
										secondary
										title="Dismiss unsaved reply"
										onPress={() => {
											setUnsavedReply(undefined);
											send.reset();
										}}
									/>
								</View>
							)}
							{send.isPending &&
								!draft &&
								!reasoning &&
								!draftSources.length &&
								!draftTools.length && <Thinking />}
							<ErrorNotice
								error={
									send.error ??
									toolAction.error ??
									chat.error ??
									update.error ??
									fork.error ??
									attach.error ??
									preferences.error
								}
							/>
							{hasPendingTools && (
								<Text style={styles.muted}>
									Review the tool requests above to continue.
								</Text>
							)}
							{!hasPendingTools &&
								!send.isPending &&
								!toolAction.isPending &&
								messages.at(-1)?.metadata?.toolContinuation === true && (
									<Button
										title="Continue response"
										secondary
										onPress={() => answerTool({})}
									/>
								)}
						</>
					}
				/>
				<View
					style={{
						padding: 16,
						paddingBottom: typing ? 8 : Math.max(16, insets.bottom),
						paddingTop: compact ? 8 : 16,
						gap: 10,
					}}
				>
					{!!attachments.length && (
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							keyboardShouldPersistTaps="handled"
							contentContainerStyle={{ gap: 8 }}
						>
							{attachments.map((item) => (
								<View
									key={item.id}
									style={[
										styles.row,
										{
											gap: 6,
											paddingLeft: 12,
											borderRadius: 18,
											backgroundColor: colors.surface,
											borderWidth: 0.5,
											borderColor: palette.subtle,
										},
									]}
								>
									<Icon name="attachment" size={16} color="muted" />
									<Text
										numberOfLines={1}
										style={[styles.body, { fontSize: 14, maxWidth: 180 }]}
									>
										{item.name}
									</Text>
									<IconButton
										name="close"
										size={36}
										iconSize={14}
										accessibilityLabel={`Remove ${item.name}`}
										onPress={() =>
											setAttachments((current) =>
												current.filter((file) => file.id !== item.id),
											)
										}
									/>
								</View>
							))}
						</ScrollView>
					)}
					<View
						style={{
							flexDirection: compact ? "row" : "column",
							alignItems: compact ? "center" : "stretch",
							borderRadius: 28,
							backgroundColor: colors.surface,
							padding: 8,
							borderWidth: 0.5,
							borderColor: palette.subtle,
						}}
					>
						<TextInput
							ref={promptRef}
							aria-label="Message"
							placeholder="Ask anything"
							placeholderTextColor={colors.placeholder}
							keyboardAppearance={scheme === "dark" ? "dark" : "light"}
							multiline
							value={prompt}
							onChangeText={setPrompt}
							onFocus={() => setTyping(true)}
							onBlur={() => setTyping(false)}
							style={{
								flex: compact ? 1 : undefined,
								color: colors.text,
								fontSize: 17,
								lineHeight: 24,
								paddingHorizontal: 12,
								paddingTop: 10,
								paddingBottom: 12,
								minHeight: 48,
								maxHeight: compact ? 80 : 160,
							}}
						/>
						<View style={[styles.row, { gap: 4 }]}>
							<IconButton
								name="plus"
								accessibilityLabel="Attach file"
								disabled={
									send.isPending ||
									toolAction.isPending ||
									attachments.length >= 4
								}
								busy={attach.isPending}
								onPress={() => attach.mutate()}
							/>
							{typing && (
								<IconButton
									name="chevron-down"
									accessibilityLabel="Dismiss keyboard"
									onPress={Keyboard.dismiss}
								/>
							)}
							{!compact && <View style={{ flex: 1 }} />}
							<IconButton
								name="mic"
								accessibilityLabel="Dictate message"
								disabled={send.isPending || toolAction.isPending}
								onPress={() => {
									Keyboard.dismiss();
									setDictating(true);
								}}
							/>
							{send.isPending || toolAction.isPending ? (
								<IconButton
									name="stop"
									variant="filled"
									accessibilityLabel="Stop response"
									onPress={() => controllerRef.current?.abort()}
								/>
							) : !prompt.trim() && !attachments.length && onVoice ? (
								<IconButton
									name="waveform"
									variant="filled"
									accessibilityLabel="Start voice conversation"
									onPress={onVoice}
								/>
							) : (
								<IconButton
									name="arrow-up"
									variant="filled"
									accessibilityLabel="Send message"
									onPress={() => send.mutate({ kind: "send" })}
									disabled={
										hasPendingTools ||
										!!unsavedReply ||
										(!prompt.trim() && !attachments.length) ||
										preferences.isPending ||
										!!preferences.error ||
										fork.isPending ||
										(!!id && (chat.isPending || !!chat.error))
									}
								/>
							)}
						</View>
					</View>
				</View>
				{dictating && (
					<DictationSheet
						projectId={projectId}
						onClose={() => setDictating(false)}
						onInsert={(text) =>
							setPrompt((current) =>
								[current.trimEnd(), text].filter(Boolean).join(" "),
							)
						}
					/>
				)}
				<Modal
					visible={optionsOpen}
					animationType="slide"
					presentationStyle="pageSheet"
					onRequestClose={() => setOptionsOpen(false)}
				>
					<Screen fullScreen>
						<View style={[styles.row, { justifyContent: "space-between" }]}>
							<Text style={[styles.heading, { flex: 1 }]}>
								Conversation options
							</Text>
							<IconButton
								name="close"
								accessibilityLabel="Close conversation options"
								onPress={() => setOptionsOpen(false)}
							/>
						</View>
						{controls}
						<ErrorNotice error={update.error ?? fork.error} />
					</Screen>
				</Modal>
				<Modal
					visible={!!editing}
					animationType="slide"
					presentationStyle="pageSheet"
					onRequestClose={() => setEditing(undefined)}
				>
					<Screen fullScreen>
						<Text style={styles.title}>Edit message</Text>
						<Text style={styles.muted}>
							Replies after this message will be removed and a new response
							generated.
						</Text>
						<Field
							label="Edited message"
							value={editText}
							onChangeText={setEditText}
							multiline
							style={{ minHeight: 160 }}
						/>
						<ErrorNotice error={send.error} />
						<Button
							title="Save and regenerate"
							busy={send.isPending}
							disabled={!editText.trim()}
							onPress={() =>
								send.mutate({
									kind: "edit",
									messageId: editing?.id,
									content: editText,
								})
							}
						/>
						<Button
							title="Cancel"
							secondary
							onPress={() => setEditing(undefined)}
						/>
					</Screen>
				</Modal>
			</KeyboardAvoidingView>
		</View>
	);
}

function Thinking() {
	const opacity = useRef(new Animated.Value(0.35)).current;
	useEffect(() => {
		const pulse = Animated.loop(
			Animated.sequence([
				Animated.timing(opacity, {
					toValue: 1,
					duration: 600,
					useNativeDriver: true,
				}),
				Animated.timing(opacity, {
					toValue: 0.35,
					duration: 600,
					useNativeDriver: true,
				}),
			]),
		);
		pulse.start();
		return () => pulse.stop();
	}, [opacity]);
	return (
		<Animated.View
			accessible
			aria-label="Thinking"
			style={{
				width: 12,
				height: 12,
				borderRadius: 6,
				backgroundColor: colors.text,
				marginVertical: 6,
				opacity,
			}}
		/>
	);
}
