import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { FlatList, Keyboard, Share, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { queryClient } from "@/api/client";
import { DEBATE_TURNS, runDebate } from "@/api/debate";
import { ChatSettings } from "@/components/ChatSettings";
import { Composer } from "@/components/Composer";
import { IdeaList } from "@/components/IdeaList";
import { MessageBubble } from "@/components/MessageBubble";
import { ModelSheet } from "@/components/ModelPicker";
import { Thinking } from "@/components/Thinking";
import {
	Button,
	ErrorNotice,
	Glass,
	IconButton,
	KeyboardFrame,
	ListRow,
	ListSection,
	ModelMark,
	styles,
} from "@/components/ui";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useModels } from "@/hooks/use-models";
import { askFirst } from "@/lib/ask-first";
import { findModel, modelName } from "@/lib/models";
import { defaultChatSettings, usePreferences } from "@/lib/preferences";
import { readingWidth } from "@/lib/theme";
import { useFollowingList } from "@/lib/use-following-list";

import type { DebateTurn } from "@/api/debate";

interface Council {
	models: string[];
	topic: string;
	turns: DebateTurn[];
}

const maxMembers = 5;
const topics = [
	"Should a small team ship fast or perfect the details?",
	"Is a four-day workweek better for creative work?",
	"Does a city need cars in its centre?",
	"Should schools teach writing with AI or without it?",
	"Is it better to rent or to buy a home right now?",
	"Would a five-person crew survive better on Mars or under the sea?",
];

// The discussion outlives the screen, and signing out clears it.
queryClient.setQueryDefaults(["council"], { gcTime: Infinity });

export function GroupConversation({ projectId }: { projectId: string }) {
	const insets = useSafeAreaInsets();
	const [restored] = useState(() =>
		queryClient.getQueryData<Council>(["council", projectId]),
	);
	const [models, setModels] = useState(restored?.models ?? []);
	const [topic, setTopic] = useState(restored?.topic ?? "");
	const [turns, setTurns] = useState(restored?.turns ?? []);
	const [dock, setDock] = useState(120);
	const [inviting, setInviting] = useState(false);
	const [tuning, setTuning] = useState(false);
	const controllerRef = useRef<AbortController | null>(null);
	const following = useFollowingList<DebateTurn>(turns.length > 0);
	const preferences = usePreferences();
	const catalogue = useModels().data?.models;
	useEffect(() => () => controllerRef.current?.abort(), []);
	useEffect(() => {
		queryClient.setQueryData<Council>(["council", projectId], {
			models,
			topic,
			turns: turns.filter((turn) => turn.finished),
		});
	}, [models, projectId, topic, turns]);
	const run = useMutation({
		mutationFn: async () => {
			Keyboard.dismiss();
			const abort = new AbortController();
			controllerRef.current = abort;
			following.startFollowing();
			await runDebate({
				projectId,
				models,
				topic: topic.trim(),
				turns,
				settings: preferences.data?.chat ?? defaultChatSettings,
				signal: abort.signal,
				onTurn: (index, turn) =>
					setTurns((current) => {
						const next = [...current];
						next[index] = turn;
						return next;
					}),
			});
		},
	});
	const share = useMutation({
		mutationFn: () =>
			Share.share({
				message: [
					topic,
					...turns.map(
						(turn) =>
							`${modelName(catalogue, turn.model)}\n${turn.content || turn.error || "Response stopped."}`,
					),
				].join("\n\n"),
			}),
	});
	const started = turns.length > 0 || run.isPending;
	const roundDone = turns.length > 0 && turns.length % DEBATE_TURNS === 0;
	const ready =
		!!topic.trim() &&
		models.length > 1 &&
		!preferences.isPending &&
		!preferences.isError;
	const startOver = () =>
		askFirst(
			turns.length > 0,
			{
				title: "Start a new discussion?",
				message: "This clears the transcript. Share it first to keep a copy.",
				agree: "Start over",
			},
			() => {
				setTurns([]);
				setTopic("");
				run.reset();
				share.reset();
			},
		);
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			{turns.length > 0 && !run.isPending && (
				<IconButton
					name="share"
					accessibilityLabel="Share transcript"
					onPress={() => share.mutate()}
				/>
			)}
			<IconButton
				name={started ? "plus" : "sliders"}
				accessibilityLabel={started ? "New discussion" : "Chat settings"}
				disabled={run.isPending}
				onPress={() => (started ? startOver() : setTuning(true))}
			/>
		</View>,
		[started, turns.length > 0, run.isPending],
	);
	const next = models[turns.length % models.length];
	return (
		<KeyboardFrame>
			{headerActions}
			<FlatList
				{...following.listProps}
				data={turns}
				keyExtractor={(turn) => turn.id}
				contentContainerStyle={{
					gap: 22,
					paddingHorizontal: 18,
					paddingTop: 8,
					paddingBottom: dock + 18,
					width: "100%",
					maxWidth: readingWidth + 36,
					alignSelf: "center",
				}}
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
				ListHeaderComponent={
					started ? (
						<Text role="heading" selectable style={styles.title}>
							{topic}
						</Text>
					) : (
						<View style={{ gap: 20, paddingTop: 10 }}>
							<View style={{ gap: 8 }}>
								<Text role="heading" style={styles.display}>
									A council of curious minds
								</Text>
								<Text style={[styles.muted, { fontSize: 16, lineHeight: 23 }]}>
									One topic, different perspectives. Your models take turns
									making a case and challenging each other, five turns a round.
								</Text>
							</View>
							<ListSection
								title={`Your council (${models.length}/${maxMembers})`}
								footer={
									models.length < 2
										? "Choose two to five models. Each gets a turn at the table."
										: undefined
								}
							>
								{models.map((model) => (
									<ListRow
										key={model}
										title={modelName(catalogue, model)}
										leading={
											<ModelMark
												auto={model === "auto"}
												family={findModel(catalogue, model)?.family}
											/>
										}
										trailing={
											<IconButton
												name="close"
												size={36}
												iconSize={13}
												color="muted"
												accessibilityLabel={`Remove ${modelName(catalogue, model)}`}
												onPress={() =>
													setModels(models.filter((entry) => entry !== model))
												}
											/>
										}
									/>
								))}
								{models.length < maxMembers && (
									<ListRow
										icon="plus"
										title="Invite a model"
										onPress={() => setInviting(true)}
									/>
								)}
							</ListSection>
							<IdeaList ideas={topics} onIdea={setTopic} />
						</View>
					)
				}
				renderItem={({ item, index }) => (
					<View style={{ gap: 4 }}>
						<Text style={styles.eyebrow}>Turn {index + 1}</Text>
						<MessageBubble
							busy={!item.finished}
							reportable={item.finished}
							message={{
								id: item.id,
								role: "assistant",
								content:
									item.content ||
									(item.interrupted
										? "Response stopped."
										: item.error
											? "Response failed."
											: ""),
								reasoning: item.reasoning,
								attachments: [],
								sourceLinks: item.sources,
								images: null,
								audios: null,
								documents: null,
								sources: null,
								tools: null,
								metadata: { model: item.model, requestId: item.id },
								sequence: index,
								createdAt: item.createdAt,
							}}
						/>
						{!item.finished && !item.content && <Thinking />}
					</View>
				)}
			/>
			{started ? (
				<View
					onLayout={({ nativeEvent }) => setDock(nativeEvent.layout.height)}
					style={{
						position: "absolute",
						bottom: 0,
						paddingHorizontal: 12,
						paddingBottom: Math.max(12, insets.bottom),
						gap: 8,
						width: "100%",
						maxWidth: readingWidth + 24,
						alignSelf: "center",
					}}
				>
					<ErrorNotice error={run.error ?? share.error ?? preferences.error} />
					<Glass
						radius={28}
						style={{
							flexDirection: "row",
							alignItems: "center",
							gap: 12,
							paddingLeft: 18,
							paddingRight: 8,
							paddingVertical: 8,
						}}
					>
						<Text
							accessibilityLiveRegion="polite"
							numberOfLines={2}
							style={[styles.muted, { flex: 1 }]}
						>
							{run.isPending
								? `Turn ${Math.max(1, turns.length)} of ${Math.ceil(Math.max(1, turns.length) / DEBATE_TURNS) * DEBATE_TURNS}`
								: roundDone
									? "Round complete. Go again for five more turns."
									: `Paused. Next: ${modelName(catalogue, next)}`}
						</Text>
						{run.isPending ? (
							<Button
								title="Stop"
								accessibilityLabel="Stop discussion"
								icon="stop"
								compact
								onPress={() => controllerRef.current?.abort()}
							/>
						) : (
							<Button
								title={roundDone ? "Another round" : "Continue"}
								accessibilityLabel="Continue discussion"
								gold
								compact
								disabled={!ready}
								onPress={() => run.mutate()}
							/>
						)}
					</Glass>
				</View>
			) : (
				<Composer
					label="Discussion topic"
					placeholder="What should they discuss?"
					value={topic}
					onChangeText={setTopic}
					canSend={ready}
					sendLabel="Start discussion"
					onSend={() => run.mutate()}
					onHeight={setDock}
					notice={<ErrorNotice error={preferences.error} />}
				/>
			)}
			<ModelSheet
				visible={inviting}
				output="writing"
				value=""
				onClose={() => setInviting(false)}
				onChange={(model) =>
					setModels((current) =>
						current.includes(model) ? current : [...current, model],
					)
				}
			/>
			<ChatSettings visible={tuning} onClose={() => setTuning(false)} />
		</KeyboardFrame>
	);
}
