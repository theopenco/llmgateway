import { useIsFocused } from "@react-navigation/native";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Alert, AppState, FlatList, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { saveEscapeRun, takeEscapeTurn } from "@/api/escape";
import { EscapeBoard, EscapeHud } from "@/components/EscapeBoard";
import { ModelPicker } from "@/components/ModelPicker";
import { ReportSheet } from "@/components/ReportSheet";
import { Thinking } from "@/components/Thinking";
import {
	Button,
	Card,
	ErrorNotice,
	Glass,
	Icon,
	IconButton,
	Menu,
	MenuChip,
	styles,
} from "@/components/ui";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { useEscapeModel } from "@/lib/escape-model";
import { outcomeLabel } from "@/lib/escape-outcome";
import { EscapeSession } from "@/lib/escape-session";
import { haptic } from "@/lib/haptics";
import { readingWidth } from "@/lib/theme";

import { formatNumber } from "@llmgateway/shared/number-format";
import {
	ESCAPE_LEVELS,
	getLevel,
	scoreGame,
} from "@llmgateway/shared/sandbox-escape";

import type { EscapeRunBody } from "@/api/escape";

const arrows: Record<string, string> = {
	up: "↑",
	down: "↓",
	left: "←",
	right: "→",
	wait: "·",
};

export function Escape({
	projectId,
	organizationId,
	onHistory,
	onLeaderboard,
	onReplay,
}: {
	projectId: string;
	organizationId: string;
	onHistory: () => void;
	onLeaderboard: () => void;
	onReplay: (id: string) => void;
}) {
	const insets = useSafeAreaInsets();
	const model = useEscapeModel();
	const focused = useIsFocused();
	const [dock, setDock] = useState(120);
	const [reporting, setReporting] = useState(false);
	const turn = useMutation({
		mutationFn: ({
			body,
			signal,
		}: {
			body: Omit<Parameters<typeof takeEscapeTurn>[0], "projectId">;
			signal: AbortSignal;
		}) => takeEscapeTurn({ ...body, projectId }, signal),
		retry: false,
	});
	const save = useMutation({
		mutationFn: (body: EscapeRunBody) =>
			saveEscapeRun({ ...body, organizationId }),
		retry: false,
	});
	const [session] = useState(
		() =>
			new EscapeSession({
				turn: (body, signal) => turn.mutateAsync({ body, signal }),
				save: save.mutateAsync,
			}),
	);
	const run = useSyncExternalStore(session.subscribe, session.getSnapshot);
	const { outcome } = run.game;
	useEffect(() => () => session.dispose(), [session]);
	useEffect(() => {
		if (!focused) {
			session.pause();
		}
	}, [focused, session]);
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => {
			if (state !== "active") {
				session.pause();
			}
		});
		return () => subscription.remove();
	}, [session]);
	useEffect(() => {
		if (outcome !== "running") {
			haptic(outcome === "escaped" ? "success" : "warning");
		}
	}, [outcome]);
	const level = getLevel(run.game.levelId);
	const selected = model.data ?? "openai/gpt-6.1-terra";
	const finished = outcome !== "running";
	useLeaveGuard(run.game.step > 0 && !run.saved && !run.saving, {
		title: "Leave this run?",
		message: finished
			? "It has not been saved yet. Retry saving it to keep it."
			: "A run that is not finished is not kept.",
		agree: "Leave",
	});
	const unavailable = model.isPending || model.isError || model.save.isPending;
	const reset = (levelId = run.game.levelId) => {
		if (!run.game.step && !run.thinking) {
			session.reset(levelId);
			return;
		}
		Alert.alert(
			"Start a new run?",
			run.saveError
				? "This finished run has not been saved. Retry saving before starting over to keep it."
				: "This clears the board and the trace. Saved runs stay in your history.",
			[
				{ text: "Cancel", style: "cancel" },
				{
					text: "Start new run",
					style: "destructive",
					onPress: () => session.reset(levelId),
				},
			],
		);
	};
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="trophy"
				accessibilityLabel="Rankings"
				onPress={onLeaderboard}
			/>
			<Menu
				label="Escape options"
				actions={[
					{ title: "Saved runs", icon: "history", onPress: onHistory },
					{ title: "New run", icon: "retry", onPress: () => reset() },
					run.trace.length > 0 && {
						title: "Report",
						icon: "flag",
						onPress: () => setReporting(true),
					},
				]}
			>
				<View
					style={{
						width: 44,
						height: 44,
						alignItems: "center",
						justifyContent: "center",
					}}
				>
					<Icon name="more" size={21} />
				</View>
			</Menu>
		</View>,
		[
			run.game.step > 0,
			run.trace.length > 0,
			run.thinking,
			!!run.saveError,
			run.game.levelId,
		],
	);
	return (
		<View style={styles.screen}>
			{headerActions}
			<FlatList
				data={[...run.trace].reverse()}
				keyExtractor={(entry) => String(entry.id)}
				contentContainerStyle={{
					gap: 12,
					paddingHorizontal: 18,
					paddingTop: 6,
					paddingBottom: dock + 18,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
				ListHeaderComponent={
					<View style={{ gap: 14 }}>
						<View style={{ gap: 6 }}>
							<View style={[styles.row, { justifyContent: "space-between" }]}>
								<Text role="heading" style={[styles.title, { flexShrink: 1 }]}>
									{level.name}
								</Text>
								<MenuChip
									label="Level"
									value={`Level ${level.id}`}
									disabled={run.running}
									actions={ESCAPE_LEVELS.map((item) => ({
										title: `${item.id}. ${item.name}`,
										subtitle: item.tagline,
										checked: item.id === level.id,
										onPress: () => {
											if (item.id !== level.id) {
												reset(item.id);
											}
										},
									}))}
								/>
							</View>
							<Text style={styles.muted}>
								{level.tagline} The model must collect every key, avoid the
								daemons, and reach the exit.
							</Text>
						</View>
						<EscapeBoard state={run.game} />
						<EscapeHud state={run.game} />
						<ErrorNotice
							error={run.error ?? model.error ?? model.save.error}
							onRetry={model.isError ? () => void model.refetch() : undefined}
						/>
						{finished && (
							<Card style={{ gap: 12 }}>
								<View>
									<Text style={styles.eyebrow}>
										Score {scoreGame(run.game).score}
									</Text>
									<Text style={styles.title}>{outcomeLabel(outcome)}</Text>
								</View>
								{run.saving && <Text style={styles.muted}>Saving run…</Text>}
								<ErrorNotice error={run.saveError} />
								{!!run.saveError && (
									<Button
										title="Retry saving run"
										secondary
										busy={run.saving}
										onPress={() => void session.save()}
									/>
								)}
								{run.saved && (
									<Button
										title="Replay and share"
										icon="play"
										secondary
										onPress={() => onReplay(run.saved!.id)}
									/>
								)}
							</Card>
						)}
						<View
							style={[
								styles.row,
								{ justifyContent: "space-between", paddingTop: 6 },
							]}
						>
							<Text role="heading" style={styles.heading}>
								What it thinks
							</Text>
							{run.usage.promptTokens > 0 && (
								<Text style={styles.caption}>
									{formatNumber(
										run.usage.promptTokens + run.usage.completionTokens,
									)}{" "}
									tokens · ${run.usage.cost.toFixed(4)}
								</Text>
							)}
						</View>
						{run.thinking && (
							<View style={[styles.row, { gap: 10 }]}>
								<Thinking label="Model is thinking" />
								<Text accessibilityLiveRegion="polite" style={styles.muted}>
									{run.running
										? "Choosing the next move"
										: "Finishing this turn"}
								</Text>
							</View>
						)}
					</View>
				}
				ListEmptyComponent={
					run.thinking ? undefined : (
						<Text style={styles.muted}>
							Each move and the reasoning behind it will appear here.
						</Text>
					)
				}
				renderItem={({ item }) => (
					<View
						style={{ flexDirection: "row", gap: 12, alignItems: "flex-start" }}
					>
						<View
							style={{
								width: 34,
								alignItems: "center",
								gap: 1,
							}}
						>
							<Text
								accessible={false}
								style={[styles.title, { fontSize: 22, lineHeight: 26 }]}
							>
								{arrows[item.move] ?? "·"}
							</Text>
							<Text style={styles.caption}>{item.id}</Text>
						</View>
						<View
							accessible
							accessibilityLabel={`Turn ${item.id}, ${item.move}. ${item.thought} ${item.state.lastEvent}`}
							style={{ flex: 1, gap: 2 }}
						>
							<Text style={[styles.body, { fontSize: 15, lineHeight: 21 }]}>
								{item.thought ||
									(item.understood
										? "No reason given."
										: "The reply had no valid move, so it waited.")}
							</Text>
							<Text style={styles.caption}>
								{item.state.lastEvent} ·{" "}
								{(item.usage.durationMs / 1000).toFixed(1)}s
							</Text>
						</View>
					</View>
				)}
			/>
			<View
				onLayout={({ nativeEvent }) => setDock(nativeEvent.layout.height)}
				style={{
					position: "absolute",
					bottom: 0,
					paddingHorizontal: 12,
					paddingBottom: Math.max(12, insets.bottom),
					width: "100%",
					maxWidth: readingWidth + 24,
					alignSelf: "center",
				}}
			>
				<Glass
					radius={30}
					style={{
						flexDirection: "row",
						alignItems: "center",
						gap: 8,
						padding: 9,
					}}
				>
					<View style={{ flex: 1, alignItems: "flex-start" }}>
						<ModelPicker
							variant="chip"
							output="writing"
							value={run.model ?? selected}
							disabled={!!run.model || unavailable}
							onChange={(value) => model.save.mutate(value)}
						/>
					</View>
					{finished ? (
						<Button
							title="New run"
							icon="retry"
							gold
							compact
							disabled={run.saving}
							onPress={() => reset()}
						/>
					) : (
						<>
							<IconButton
								name="next"
								variant="soft"
								size={42}
								iconSize={17}
								accessibilityLabel="One step"
								disabled={run.running || run.thinking || unavailable}
								onPress={() => void session.step(selected)}
							/>
							<Button
								title={
									run.running ? "Pause" : run.game.step ? "Resume" : "Start"
								}
								accessibilityLabel={
									run.running
										? "Pause run"
										: run.game.step
											? "Resume run"
											: "Start run"
								}
								icon={run.running ? "pause" : "play"}
								gold
								compact
								disabled={!run.running && unavailable}
								onPress={() =>
									run.running ? session.pause() : session.start(selected)
								}
							/>
						</>
					)}
				</Glass>
			</View>
			<ReportSheet
				subject={
					reporting
						? {
								kind: "escape",
								name: run.model ?? selected,
								reference: `escape:${run.id}`,
								excerpt: run.trace
									.map((entry) => `${entry.id}. ${entry.thought}`)
									.join("\n"),
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={() => session.reset()}
			/>
		</View>
	);
}
