import { useRef } from "react";
import { useState } from "react";
import {
	FlatList,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
	useWindowDimensions,
} from "react-native";

import { withReply } from "@/api/reply-messages";
import { Composer } from "@/components/Composer";
import { MessageBubble } from "@/components/MessageBubble";
import { ModelPicker, ModelSheet } from "@/components/ModelPicker";
import { Thinking } from "@/components/Thinking";
import {
	Button,
	Card,
	colors,
	ErrorNotice,
	Icon,
	KeyboardFrame,
	Loading,
	ModelMark,
	styles,
} from "@/components/ui";
import { useAttachments } from "@/hooks/use-attachments";
import { localMessage } from "@/hooks/use-chat-session";
import { useComparison } from "@/hooks/use-comparison";
import { useModels } from "@/hooks/use-models";
import { useTurnOptions } from "@/hooks/use-turn-options";
import { attachmentLimit } from "@/lib/chat-files";
import { usePalette } from "@/lib/colors";
import { findModel, modelName } from "@/lib/models";
import { radius, readingWidth, splitViewWidth } from "@/lib/theme";
import { useFollowingList } from "@/lib/use-following-list";

import type { ChatMessage } from "@/api/chat-messages";
import type { ComparisonPanel } from "@/api/comparison";

type Comparing = ReturnType<typeof useComparison>;

function PanelTab({
	panel,
	index,
	selected,
	attention,
	onPress,
}: {
	panel: ComparisonPanel;
	index: number;
	selected: boolean;
	attention: boolean;
	/** Shows this model, or changes it when it is already shown. */
	onPress: () => void;
}) {
	const palette = usePalette();
	const models = useModels();
	return (
		<Pressable
			role="button"
			aria-label={`Model ${index + 1}`}
			aria-selected={selected}
			accessibilityValue={{ text: modelName(models.data?.models, panel.model) }}
			accessibilityHint={selected ? "Changes the model" : undefined}
			onPress={onPress}
			style={({ pressed }) => ({
				flexDirection: "row",
				alignItems: "center",
				gap: 8,
				minHeight: 42,
				paddingLeft: 7,
				paddingRight: 13,
				borderRadius: radius.pill,
				backgroundColor: selected ? colors.goldSoft : colors.surface,
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: selected ? palette.goldFill : palette.subtle,
				opacity: pressed ? 0.6 : 1,
			})}
		>
			<ModelMark
				auto={panel.model === "auto"}
				family={findModel(models.data?.models, panel.model)?.family}
				size={28}
			/>
			<Text
				numberOfLines={1}
				style={{
					maxWidth: 140,
					fontSize: 14,
					fontWeight: "600",
					color: selected ? colors.gold : colors.text,
				}}
			>
				{modelName(models.data?.models, panel.model)}
			</Text>
			{attention && <Icon name="warning" size={14} color="error" />}
			{selected && (
				<Icon name="chevron-down" size={11} color="gold" weight="semibold" />
			)}
		</Pressable>
	);
}

/** One model's side of the comparison. */
function Panel({
	comparing,
	panel,
	index,
	dock,
	titled,
	register,
	onOpenChat,
}: {
	comparing: Comparing;
	panel: ComparisonPanel;
	index: number;
	dock: number;
	/** Names its model above the messages, for columns side by side. */
	titled: boolean;
	register: (index: number, follow: () => void) => void;
	onOpenChat: (id: string) => void;
}) {
	const following = useFollowingList<ChatMessage>();
	register(index, following.startFollowing);
	const state = comparing.describe(panel.id);
	const { busy, archived, primaryPending, ready } = comparing;
	const blocked = busy || archived || comparing.unsaved.length > 0 || !ready;
	return (
		<View style={{ flex: 1 }}>
			{titled && (
				<View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
					<ModelPicker
						output="writing"
						value={panel.model}
						leading={`Model ${index + 1}`}
						disabled={
							busy ||
							comparing.unsaved.length > 0 ||
							(state.primary && primaryPending)
						}
						onChange={(model) =>
							comparing.changeModel.mutate({ panelId: panel.id, model })
						}
					/>
				</View>
			)}
			<FlatList
				{...following.listProps}
				data={state.messages}
				keyExtractor={(message) => message.id}
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
				scrollIndicatorInsets={{ bottom: dock }}
				contentContainerStyle={{
					paddingHorizontal: 16,
					paddingTop: 8,
					paddingBottom: dock + 14,
					gap: 18,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
				renderItem={({ item }) => (
					<MessageBubble
						message={item}
						busy={blocked}
						onToolAnswer={
							state.primary
								? (toolCallId, approved) =>
										comparing.toolAction.mutate({
											messageId: item.id,
											toolCallId,
											approved,
										})
								: undefined
						}
					/>
				)}
				ListFooterComponent={
					<View style={{ gap: 12 }}>
						{state.draft ? (
							<Card>
								<MessageBubble
									message={{
										...withReply(
											{
												...localMessage("assistant", ""),
												id: state.draftId,
											},
											state.draft,
										),
										...(!state.unsaved && {
											metadata: { model: state.draft.model },
										}),
									}}
									busy
									reportable={state.unsaved}
								/>
							</Card>
						) : comparing.loading ? (
							<Loading />
						) : (
							comparing.answering && !state.error && <Thinking />
						)}
						<ErrorNotice error={state.error} />
						{state.canContinue && (
							<Button
								title="Continue response"
								secondary
								disabled={blocked}
								onPress={() => comparing.toolAction.mutate(undefined)}
							/>
						)}
						{!comparing.answering && (
							<View style={styles.wrap}>
								{state.unsaved ? (
									<>
										{!state.conflict && (
											<Button
												title="Retry saving response"
												compact
												busy={comparing.save.isPending}
												disabled={busy}
												onPress={() => comparing.save.mutate(panel.id)}
											/>
										)}
										<Button
											title="Discard response"
											secondary
											compact
											disabled={busy}
											onPress={() => comparing.discard(panel.id)}
										/>
									</>
								) : (
									<Button
										title="Retry this model"
										icon="retry"
										secondary
										compact
										disabled={
											blocked ||
											(state.primary && primaryPending) ||
											!state.canRetry
										}
										onPress={() => comparing.send.mutate(panel.id)}
									/>
								)}
								{!state.primary && (
									<Button
										title="Open this conversation"
										icon="chat"
										secondary
										compact
										disabled={busy || comparing.unsaved.length > 0}
										onPress={() => onOpenChat(panel.id)}
									/>
								)}
							</View>
						)}
					</View>
				}
			/>
		</View>
	);
}

function Setup({ comparing, dock }: { comparing: Comparing; dock: number }) {
	const { models, setModels, busy, created } = comparing;
	const locked = busy || !!created?.length;
	return (
		<ScrollView
			keyboardShouldPersistTaps="handled"
			keyboardDismissMode="interactive"
			contentContainerStyle={{
				padding: 20,
				paddingBottom: dock + 20,
				gap: 14,
				width: "100%",
				maxWidth: readingWidth,
				alignSelf: "center",
			}}
		>
			<View style={{ gap: 8, paddingBottom: 6 }}>
				<Text role="heading" style={styles.display}>
					One question, several minds
				</Text>
				<Text style={[styles.muted, { fontSize: 16, lineHeight: 23 }]}>
					Send the same message to up to three models. Each keeps its own
					conversation. Connected apps are available to Model 1, with your
					approval.
				</Text>
			</View>
			{models.map((model, index) => (
				<ModelPicker
					output="writing"
					key={index}
					label={`Model ${index + 1}`}
					value={model}
					disabled={locked}
					onChange={(value) =>
						setModels((items) =>
							items.map((item, at) => (at === index ? value : item)),
						)
					}
					onRemove={
						index === 2
							? () => setModels((items) => items.slice(0, 2))
							: undefined
					}
				/>
			))}
			{models.length < 3 && (
				<Button
					title="Add a third model"
					icon="plus"
					secondary
					disabled={locked}
					onPress={() => setModels([...models, "auto"])}
				/>
			)}
			{comparing.answering && <Thinking />}
		</ScrollView>
	);
}

export function Comparison({
	chatId,
	organizationId,
	projectId,
	onOpenChat,
	onManageSkills,
	onDraftChange,
}: {
	onDraftChange?: (pending: boolean) => void;
	onManageSkills?: () => void;
	chatId?: string;
	organizationId: string;
	projectId: string;
	onOpenChat: (id: string, exit?: boolean) => void;
}) {
	const { width } = useWindowDimensions();
	const [dock, setDock] = useState(120);
	const [changing, setChanging] = useState(false);
	const followers = useRef<Record<number, () => void>>({});
	const comparing = useComparison({
		chatId,
		organizationId,
		projectId,
		onOpenChat,
		onDraftChange,
		onTurn: () =>
			Object.values(followers.current).forEach((follow) => follow()),
	});
	const {
		panels,
		panel,
		configuring,
		created,
		busy,
		archived,
		primaryPending,
		attachments,
		prompt,
		unsaved,
	} = comparing;
	const turn = useTurnOptions(comparing, onManageSkills);
	const wide = width >= splitViewWidth;
	const canChange = (panelId: string) =>
		!busy &&
		!unsaved.length &&
		!(primaryPending && comparing.describe(panelId).primary);
	const { abilities } = comparing;
	const attach = useAttachments({
		room: attachmentLimit - attachments.length,
		takes: {
			pictures: abilities.vision,
			audio: abilities.audio,
			documents: abilities.document,
		},
		onAdd: (items) =>
			comparing.setAttachments((current) => [...current, ...items]),
	});
	const register = (index: number, follow: () => void) => {
		followers.current[index] = follow;
	};
	return (
		<KeyboardFrame>
			{configuring ? (
				<Setup comparing={comparing} dock={dock} />
			) : (
				<>
					<View style={{ paddingHorizontal: 16, paddingBottom: 10, gap: 10 }}>
						<View style={[styles.row, { justifyContent: "space-between" }]}>
							<Text
								numberOfLines={1}
								style={[styles.heading, { flexShrink: 1 }]}
							>
								{comparing.title ?? "Compare models"}
							</Text>
							{panels.length > 0 && (
								<Button
									title="Exit comparison"
									secondary
									compact
									busy={comparing.exitComparison.isPending}
									disabled={busy || unsaved.length > 0}
									onPress={() => comparing.exitComparison.mutate()}
								/>
							)}
						</View>
						{!wide && (
							<ScrollView
								horizontal
								showsHorizontalScrollIndicator={false}
								style={{ marginHorizontal: -16 }}
								contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
							>
								{panels.map((item, index) => (
									<PanelTab
										key={item.id}
										panel={item}
										index={index}
										selected={item.id === panel?.id}
										attention={
											!!comparing.describe(item.id).error ||
											unsaved.includes(item.id)
										}
										onPress={() => {
											if (item.id !== panel?.id) {
												comparing.setActive(index);
											} else if (canChange(item.id)) {
												setChanging(true);
											}
										}}
									/>
								))}
							</ScrollView>
						)}
					</View>
					<View style={{ flex: 1, flexDirection: "row" }}>
						{panels.map((item, index) =>
							wide || item.id === panel?.id ? (
								<Panel
									key={item.id}
									comparing={comparing}
									panel={item}
									index={index}
									dock={dock}
									titled={wide}
									register={register}
									onOpenChat={onOpenChat}
								/>
							) : null,
						)}
						{comparing.loading && !panels.length && (
							<View style={{ flex: 1 }}>
								<Loading />
							</View>
						)}
					</View>
				</>
			)}
			{panel && (
				<ModelSheet
					visible={changing}
					output="writing"
					value={panel.model}
					onClose={() => setChanging(false)}
					onChange={(model) =>
						comparing.changeModel.mutate({ panelId: panel.id, model })
					}
				/>
			)}
			<Composer
				label="Message to all models"
				placeholder="Ask every model"
				value={prompt}
				onChangeText={comparing.setPrompt}
				editable={!busy && !archived}
				attachments={attachments}
				onRemoveAttachment={(id) =>
					comparing.setAttachments((items) =>
						items.filter((file) => file.id !== id),
					)
				}
				options={turn.chips.length ? turn.chips : undefined}
				menu={[
					...attach.actions,
					!attach.actions.length && {
						title: "These models read text only",
						section: "attach",
						disabled: true,
						onPress: () => undefined,
					},
					...turn.menu,
				]}
				menuBusy={attach.busy || busy || archived}
				working={comparing.answering}
				stopLabel={comparing.continuing ? "Stop response" : "Stop all models"}
				onStop={comparing.stop}
				sendLabel={
					configuring && created?.length
						? "Retry comparison setup"
						: "Send to all models"
				}
				canSend={
					!busy &&
					!primaryPending &&
					!archived &&
					!unsaved.length &&
					comparing.ready &&
					(configuring || panels.length > 0) &&
					(!!prompt.trim() || attachments.length > 0)
				}
				onSend={() => comparing.send.mutate(undefined)}
				onHeight={setDock}
				notice={
					<>
						<ErrorNotice error={comparing.error ?? attach.error} />
						{unsaved.length > 0 ? (
							<Text style={[styles.muted, { textAlign: "center" }]}>
								{panels
									.flatMap((item, index) =>
										unsaved.includes(item.id) ? ["Model " + (index + 1)] : [],
									)
									.join(", ")}
								: unsaved response. Select the model to review it.
							</Text>
						) : (
							comparing.failed && (
								<Text style={[styles.muted, { textAlign: "center" }]}>
									Some models need attention. Select a model to review its
									result.
								</Text>
							)
						)}
						{archived && (
							<Text style={[styles.muted, { textAlign: "center" }]}>
								Restore this comparison in history to continue.
							</Text>
						)}
						{primaryPending && (
							<Text style={[styles.muted, { textAlign: "center" }]}>
								Review the requests in Model 1 before sending another message.
							</Text>
						)}
					</>
				}
			/>
		</KeyboardFrame>
	);
}
