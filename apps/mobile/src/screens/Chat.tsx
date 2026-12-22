import { NavigationContext } from "@react-navigation/native";
import { use, useLayoutEffect, useRef, useState } from "react";
import {
	FlatList,
	KeyboardAvoidingView,
	Text,
	View,
	useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ApiError } from "@/api/errors";
import { withReply } from "@/api/reply-messages";
import { ChatComposer } from "@/components/chat/ChatComposer";
import { ChatHome } from "@/components/chat/ChatHome";
import { ChatMenu } from "@/components/chat/ChatMenu";
import { ChatSettings } from "@/components/ChatSettings";
import { ChatSharing } from "@/components/ChatSharing";
import { DictationSheet } from "@/components/DictationSheet";
import { MessageBubble } from "@/components/MessageBubble";
import { ModelPicker, ModelSheet } from "@/components/ModelPicker";
import { Thinking } from "@/components/Thinking";
import {
	Button,
	Card,
	ErrorNotice,
	Field,
	Icon,
	IconButton,
	Loading,
	Sheet,
	styles,
} from "@/components/ui";
import { localMessage, useChatSession } from "@/hooks/use-chat-session";
import { useFreeModels } from "@/hooks/use-free-models";
import { readingWidth } from "@/lib/theme";
import { useFollowingList } from "@/lib/use-following-list";

import type { ChatMessage } from "@/api/chat-messages";
import type { ComponentRef } from "react";
import type { TextInput } from "react-native";

export function Chat({
	chatId,
	organizationId,
	projectId,
	knowledgeProjectId,
	onVoice,
	onNewChat,
	onCompare,
	onManageSkills,
	onPicture,
}: {
	chatId?: string;
	organizationId: string;
	projectId: string;
	knowledgeProjectId?: string;
	onVoice?: () => void;
	onNewChat?: () => void;
	onCompare?: () => void;
	onManageSkills?: () => void;
	/** Opens the image studio with a prompt. */
	onPicture?: (prompt: string) => void;
}) {
	const { height } = useWindowDimensions();
	const insets = useSafeAreaInsets();
	const navigation = use(NavigationContext);
	const frameRef = useRef<ComponentRef<typeof View>>(null);
	const promptRef = useRef<ComponentRef<typeof TextInput>>(null);
	const [frameTop, setFrameTop] = useState<number>();
	const [dock, setDock] = useState(120);
	const [typing, setTyping] = useState(false);
	const [dictating, setDictating] = useState(false);
	const [sheet, setSheet] = useState<"settings" | "share" | "free">();
	const [editing, setEditing] = useState<ChatMessage>();
	const [editText, setEditText] = useState("");
	const following = useFollowingList<ChatMessage>();
	const chat = useChatSession({
		chatId,
		organizationId,
		projectId,
		knowledgeProjectId,
		onTurn: following.startFollowing,
	});
	const { id, model, visibleMessages, draft, busy } = chat;
	const details = chat.chat.data?.chat;
	const freeModels = useFreeModels();
	const roomy = height >= 640;

	const title = (
		<View style={{ maxWidth: 210 }}>
			<ModelPicker variant="header" value={model} onChange={chat.setModel} />
		</View>
	);
	const actions = (
		<View style={[styles.row, { gap: 0 }]}>
			<ChatMenu
				chat={chat}
				onSettings={() => setSheet("settings")}
				onShare={() => setSheet("share")}
				onCompare={onCompare}
				onClosed={onNewChat}
			/>
			{!!onNewChat && (
				<IconButton
					name="new-chat"
					accessibilityLabel="New conversation"
					onPress={onNewChat}
				/>
			)}
		</View>
	);
	const project = chat.project.data?.project.name;
	const headerRef = useRef({ title, actions });
	headerRef.current = { title, actions };
	// The header lives outside this tree, so hand it a new copy on each change.
	const headerState = JSON.stringify([
		model,
		id,
		project,
		details?.pinned,
		details?.title,
		chat.temporary,
		chat.messages.length > 0,
		chat.answering,
		busy,
	]);
	useLayoutEffect(() => {
		const { title: headerTitle, actions: headerRight } = headerRef.current;
		navigation?.setOptions({
			headerTitle: () => headerTitle,
			headerRight: () => headerRight,
		});
	}, [navigation, headerState]);

	const writing =
		draft &&
		!chat.continuingId &&
		(draft.content ||
			draft.reasoning ||
			draft.sources.length ||
			draft.images?.length ||
			draft.tools?.length)
			? draft
			: undefined;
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
				{!navigation && (
					<View
						style={[
							styles.row,
							{ paddingHorizontal: 16, justifyContent: "space-between" },
						]}
					>
						{title}
						{actions}
					</View>
				)}
				<FlatList
					{...following.listProps}
					data={visibleMessages}
					keyExtractor={(message) => message.id}
					scrollIndicatorInsets={{ bottom: dock }}
					contentContainerStyle={{
						paddingHorizontal: 18,
						paddingTop: 12,
						paddingBottom: dock + 14,
						gap: 20,
						flexGrow: 1,
						width: "100%",
						maxWidth: readingWidth + 36,
						alignSelf: "center",
					}}
					keyboardDismissMode="interactive"
					keyboardShouldPersistTaps="handled"
					ListEmptyComponent={
						id && chat.chat.isPending ? (
							<Loading />
						) : !chat.answering && !id && !(typing && !roomy) ? (
							<ChatHome
								temporary={chat.temporary}
								drawsPictures={chat.abilities.draws}
								onIdea={(idea) => {
									chat.setPrompt(idea);
									promptRef.current?.focus();
								}}
								onPicture={(idea) =>
									onPicture ? onPicture(idea) : chat.setPrompt(idea)
								}
							/>
						) : undefined
					}
					renderItem={({ item }) => {
						const last = item.id === visibleMessages.at(-1)?.id;
						return (
							<MessageBubble
								message={
									chat.continuingId === item.id && draft
										? withReply(item, draft)
										: item
								}
								onToolAnswer={(toolCallId, approved) =>
									chat.answerTool({ messageId: item.id, toolCallId, approved })
								}
								busy={busy}
								onRetry={
									!busy &&
									chat.ready &&
									last &&
									visibleMessages.some((message) => message.role === "user")
										? () => chat.send.mutate({ kind: "retry" })
										: undefined
								}
								onFork={id && last ? () => chat.fork.mutate() : undefined}
								onEdit={
									item.role === "user" && !chat.answering
										? () => {
												setEditText(item.content ?? "");
												setEditing(item);
											}
										: undefined
								}
							/>
						);
					}}
					ListFooterComponent={
						<View style={{ gap: 14 }}>
							{writing && (
								<MessageBubble
									message={{
										...withReply(
											{ ...localMessage("assistant", ""), id: "writing" },
											writing,
										),
										metadata: { model },
									}}
									busy
									reportable={false}
								/>
							)}
							{chat.answering && !writing && !chat.continuingId && (
								<Thinking
									label={
										chat.abilities.draws ? "Creating your picture" : "Thinking"
									}
								/>
							)}
							{chat.unsavedReply && (
								<Card>
									<Text style={styles.muted}>
										Not saved. Copy this reply before leaving the chat.
									</Text>
									<MessageBubble message={chat.unsavedReply} busy />
									<Button
										secondary
										title="Dismiss unsaved reply"
										onPress={chat.dismissUnsaved}
									/>
								</Card>
							)}
							{chat.hasPendingTools && (
								<Text style={styles.muted}>
									Review the tool requests above to continue.
								</Text>
							)}
							{chat.canContinue && (
								<Button
									title="Continue response"
									secondary
									onPress={() => chat.answerTool({})}
								/>
							)}
							<ErrorNotice error={chat.error} />
							{chat.error instanceof ApiError &&
								chat.error.status === 402 &&
								freeModels.length > 0 && (
									<Button
										title="See free models"
										icon="sparkles"
										secondary
										onPress={() => setSheet("free")}
									/>
								)}
							{!!visibleMessages.length &&
								!chat.answering &&
								visibleMessages.at(-1)?.role === "assistant" && (
									<Text style={[styles.caption, { textAlign: "center" }]}>
										AI can make mistakes. Check important information.
									</Text>
								)}
						</View>
					}
				/>
				<ChatComposer
					chat={chat}
					inputRef={promptRef}
					onVoice={onVoice}
					onManageSkills={onManageSkills}
					onDictate={() => setDictating(true)}
					onHeight={setDock}
					onFocusChange={setTyping}
					notice={
						<>
							{!!project && (
								<View
									style={[styles.row, { gap: 6, justifyContent: "center" }]}
								>
									<Icon name="folder" size={13} color="gold" weight="medium" />
									<Text style={styles.caption}>{project}</Text>
								</View>
							)}
							{!!id &&
								!!chat.chat.data?.savedComparisonChatIds?.length &&
								!details?.comparisonEnabled && (
									<Button
										secondary
										compact
										icon="compare"
										title="Resume comparison"
										style={{ alignSelf: "center" }}
										disabled={
											busy ||
											chat.update.isPending ||
											!!chat.prompt.trim() ||
											!!chat.attachments.length
										}
										onPress={() =>
											chat.update.mutate({
												params: { path: { id } },
												body: { comparisonEnabled: true },
											})
										}
									/>
								)}
						</>
					}
				/>
			</KeyboardAvoidingView>
			{dictating && (
				<DictationSheet
					projectId={projectId}
					onClose={() => setDictating(false)}
					onInsert={(text) =>
						chat.setPrompt((current) =>
							[current.trimEnd(), text].filter(Boolean).join(" "),
						)
					}
				/>
			)}
			<ModelSheet
				visible={sheet === "free"}
				startWith="free"
				value={model}
				onChange={chat.setModel}
				onClose={() => setSheet(undefined)}
			/>
			<ChatSettings
				visible={sheet === "settings"}
				onClose={() => setSheet(undefined)}
			/>
			{!!id && (
				<ChatSharing
					visible={sheet === "share"}
					onClose={() => setSheet(undefined)}
					chatId={id}
					organizationId={organizationId}
					publicShareId={details?.shareId}
					orgShares={details?.orgShares ?? []}
				/>
			)}
			<Sheet
				visible={!!editing}
				title="Edit message"
				onClose={() => setEditing(undefined)}
			>
				<Text style={styles.muted}>
					Replies after this message will be removed and a new response
					generated.
				</Text>
				<Field
					label="Edited message"
					value={editText}
					onChangeText={setEditText}
					multiline
					autoFocus
					style={{ minHeight: 160 }}
				/>
				<Button
					title="Save and regenerate"
					disabled={!editText.trim() || busy}
					onPress={() => {
						chat.send.mutate({
							kind: "edit",
							messageId: editing?.id,
							content: editText,
						});
						setEditing(undefined);
					}}
				/>
			</Sheet>
		</View>
	);
}
