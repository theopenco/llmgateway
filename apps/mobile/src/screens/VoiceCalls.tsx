import Clipboard from "@react-native-clipboard/clipboard";
import { useIsFocused } from "@react-navigation/native";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	Pressable,
	ScrollView,
	Text,
	View,
	useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api } from "@/api/client";
import {
	chooseTranscription,
	findVoiceModel,
	transcriptionOptions,
	voiceSelection,
} from "@/api/realtime";
import { MicrophoneNotice } from "@/components/MicrophoneSettings";
import { ModelPicker } from "@/components/ModelPicker";
import { CallTranscript } from "@/components/studio/CallTranscript";
import { RunsIn } from "@/components/studio/RunsIn";
import { HistorySheet, RecentHistory } from "@/components/studio/StudioHistory";
import { VoiceSample } from "@/components/studio/VoiceSample";
import { toast } from "@/components/Toast";
import {
	Button,
	Card,
	Chip,
	ChoiceChip,
	colors,
	ErrorNotice,
	Glass,
	Icon,
	IconButton,
	Loading,
	styles,
} from "@/components/ui";
import { useVoiceCalls } from "@/components/VoiceCallsProvider";
import { VoiceOrb } from "@/components/VoiceOrb";
import { useHeaderActions } from "@/hooks/use-header-actions";
import { useModels } from "@/hooks/use-models";
import { askFirst } from "@/lib/ask-first";
import { useCallTranscriptionModel } from "@/lib/call-transcription-model";
import { haptic } from "@/lib/haptics";
import { eligibleModels, mappingId, starterFirst } from "@/lib/models";
import { playbackTime } from "@/lib/playback-time";
import { readingWidth } from "@/lib/theme";

import { formatNumber } from "@llmgateway/shared/number-format";
import { voiceDetails } from "@llmgateway/shared/voice-samples";

import type { TranscriptionOption } from "@/api/realtime";
import type { IconName } from "@/components/ui";
import type { OrbMood } from "@/components/VoiceOrb";
import type { ColorName } from "@/lib/colors";
import type { TranscriptionStatus } from "@/lib/transcription-session";
import type { VoiceState } from "@/lib/voice-session";
import type { ComponentRef } from "react";

const labels: Record<TranscriptionStatus, string> = {
	idle: "Ready to call",
	microphone: "Preparing microphone…",
	minting: "Creating session…",
	connecting: "Connecting…",
	configuring: "Preparing voice…",
	live: "Listening",
	ending: "Ending call…",
};

function callMood(state: VoiceState): { mood: OrbMood; label: string } {
	if (state.status !== "live") {
		return {
			mood: state.status === "idle" ? "resting" : "working",
			label: labels[state.status],
		};
	}
	if (state.assistantSpeaking) {
		return { mood: "speaking", label: "Assistant speaking" };
	}
	if (state.muted) {
		return { mood: "muted", label: "Microphone muted" };
	}
	return {
		mood: "listening",
		label: state.userSpeaking ? "You're speaking" : "Listening",
	};
}

function CallButton({
	icon,
	title,
	accessibilityLabel = title,
	background,
	tint,
	disabled,
	onPress,
}: {
	icon: IconName;
	title: string;
	accessibilityLabel?: string;
	background: ColorName;
	tint: ColorName;
	disabled?: boolean;
	onPress: () => void;
}) {
	return (
		<Pressable
			role="button"
			aria-label={accessibilityLabel}
			aria-disabled={disabled}
			disabled={disabled}
			onPress={onPress}
			style={({ pressed }) => ({
				alignItems: "center",
				gap: 7,
				opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
			})}
		>
			<View
				style={{
					width: 68,
					height: 68,
					borderRadius: 34,
					alignItems: "center",
					justifyContent: "center",
					backgroundColor: colors[background],
				}}
			>
				<Icon name={icon} size={28} color={tint} weight="semibold" />
			</View>
			<Text style={styles.caption}>{title}</Text>
		</Pressable>
	);
}

function TranscriptionChip({
	choice,
	options,
	disabled,
	onChange,
}: {
	choice: TranscriptionOption;
	options: TranscriptionOption[];
	disabled: boolean;
	onChange: (model: string) => void;
}) {
	return (
		<ChoiceChip
			label="Transcription"
			icon="transcript"
			value={choice.model}
			options={options.map((option) => option.model)}
			format={(value) =>
				options.find((entry) => entry.model === value)?.label ?? value
			}
			describe={(value) =>
				options.find((entry) => entry.model === value)?.price ?? undefined
			}
			disabled={disabled}
			onChange={onChange}
		/>
	);
}

export function VoiceCalls({
	organizationId,
	workspace,
}: {
	organizationId: string;
	/** Named when calls run outside the open workspace. */
	workspace?: string;
}) {
	const calls = useVoiceCalls();
	const { session, state } = calls;
	const queries = useQueryClient();
	const focused = useIsFocused();
	const insets = useSafeAreaInsets();
	const { height } = useWindowDimensions();
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const [chosen, setChosen] = useState("");
	const [voice, setVoice] = useState("");
	const [selectedId, setSelectedId] = useState<string>();
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState<unknown>();
	const preference = useCallTranscriptionModel();
	const transcription = preference.data || null;
	// Calls wait for the saved choice, also when it could not be read.
	const choosing = preference.data === undefined;
	const models = useModels();
	const catalogue = models.data?.models ?? [];
	const offered = starterFirst(
		eligibleModels(catalogue, "audio", "realtime"),
		"realtime",
	);
	// Gemini calls cannot be continued later, so they are not the default.
	const first =
		offered.find(
			(entry) => entry.mappings[0].providerId !== "google-ai-studio",
		) ?? offered.at(0);
	const model = chosen || (first ? mappingId(first, first.mappings[0]) : "");
	const resolved = findVoiceModel(model, catalogue);
	const voices = resolved?.mapping.supportedVoices ?? [];
	const effectiveVoice = voices.includes(voice) ? voice : (voices[0] ?? "");
	const sample = voiceDetails(effectiveVoice).sample;
	const options = resolved ? transcriptionOptions(resolved.id, catalogue) : [];
	const choice = chooseTranscription(options, transcription);
	const cannotTranscribe =
		!!resolved &&
		!options.length &&
		resolved.mapping.providerId !== "google-ai-studio" &&
		typeof resolved.mapping.inputAudioHourPrice !== "string";

	const busy = state.status !== "idle";
	const locked = busy || !!calls.pending || calls.saving;
	const viewedId = selectedId ?? calls.savedId;
	const detail = api.useQuery(
		"get",
		"/playground/realtime-history/{id}",
		{ params: { path: { id: viewedId ?? "" } } },
		{ enabled: !!viewedId && !busy },
	);
	const history = api.useQuery("get", "/playground/realtime-history", {
		params: { query: { organizationId } },
	});
	const saved = !busy && !calls.pending ? detail.data?.item : undefined;
	const shown = calls.pending?.state ?? state;
	const transcript = saved?.transcript ?? shown.transcript;
	const usage = saved?.usage ?? shown.usage;
	const savedModel = saved && findVoiceModel(saved.model, catalogue);
	const savedOptions = savedModel
		? transcriptionOptions(savedModel.id, catalogue)
		: [];
	const savedChoice = chooseTranscription(savedOptions, transcription);
	const canContinue =
		!!savedModel &&
		savedModel.mapping.providerId !== "google-ai-studio" &&
		(savedOptions.length > 0 ||
			typeof savedModel.mapping.inputAudioHourPrice === "string");

	const refresh = () => {
		void queries.invalidateQueries({
			queryKey: ["get", "/playground/realtime-history"],
		});
		void queries.invalidateQueries({
			queryKey: ["get", "/playground/realtime-history/{id}"],
		});
	};
	const remove = api.useMutation(
		"delete",
		"/playground/realtime-history/{id}",
		{
			onSuccess: (_data, variables) => {
				const id = variables.params.path.id;
				setSelectedId((current) => (current === id ? undefined : current));
				if (id === calls.savedId) {
					calls.reset();
				}
				refresh();
			},
		},
	);
	const rename = api.useMutation("patch", "/playground/realtime-history/{id}", {
		onSuccess: refresh,
	});
	useEffect(() => {
		if (!focused) {
			void session.end();
		}
	}, [focused, session]);
	useEffect(
		() => () => {
			void session.end();
		},
		[session],
	);
	const place = (previous?: typeof saved) => {
		try {
			const selection = previous
				? voiceSelection(
						previous.model,
						previous.voice,
						catalogue,
						savedChoice?.model,
					)
				: voiceSelection(
						model,
						effectiveVoice || null,
						catalogue,
						choice?.model,
					);
			haptic("medium");
			setSelectedId(undefined);
			setError(undefined);
			calls.start(selection, previous);
		} catch (cause) {
			setError(cause);
		}
	};
	const close = () => {
		setSelectedId(undefined);
		calls.reset();
	};
	const reviewing = !busy && (!!viewedId || transcript.length > 0);
	const headerActions = useHeaderActions(
		<View style={[styles.row, { gap: 0 }]}>
			<IconButton
				name="history"
				accessibilityLabel="Your calls"
				disabled={locked}
				onPress={() => setBrowsing(true)}
			/>
			{reviewing && !calls.pending && (
				<IconButton name="plus" accessibilityLabel="New call" onPress={close} />
			)}
		</View>,
		[locked, reviewing, !!calls.pending],
	);
	const historyProps = {
		noun: "call",
		entries: history.data?.items.map((item) => ({
			id: item.id,
			title: item.title,
			createdAt: item.createdAt,
			detail: `${playbackTime(item.durationSeconds)} · ${item.turnCount} ${item.turnCount === 1 ? "turn" : "turns"}`,
		})),
		loading: history.isPending,
		error: history.error ?? rename.error ?? remove.error,
		onRetry: () => void history.refetch(),
		onOpen: setSelectedId,
		onRename: (id: string, title: string) =>
			rename.mutate({ params: { path: { id } }, body: { title } }),
		onDelete: (id: string) => remove.mutate({ params: { path: { id } } }),
		deleteNote: "The transcript and saved audio will be removed.",
	};
	const { mood, label } = callMood(state);
	const text = transcript
		.map(
			(entry) =>
				`${entry.role === "user" ? "You" : "Assistant"}: ${entry.text}`,
		)
		.join("\n\n");
	return (
		<View style={styles.screen}>
			{headerActions}
			{busy && (
				<View
					style={{
						alignItems: "center",
						justifyContent: "center",
						gap: 4,
						height: Math.max(170, height * 0.4),
					}}
				>
					<VoiceOrb
						mood={mood}
						size={Math.min(250, Math.max(110, height * 0.28))}
						level={
							state.assistantSpeaking ? state.outputLevel : state.inputLevel
						}
						label={
							state.assistantSpeaking ? "Assistant level" : "Microphone level"
						}
					/>
					<Text style={styles.heading} accessibilityLiveRegion="polite">
						{label}
					</Text>
					<Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>
						{playbackTime(state.elapsed)}
					</Text>
				</View>
			)}
			<ScrollView
				ref={scrollRef}
				onContentSizeChange={() => {
					if (busy) {
						scrollRef.current?.scrollToEnd({ animated: true });
					}
				}}
				style={{ flex: 1 }}
				contentContainerStyle={{
					flexGrow: 1,
					gap: 18,
					paddingHorizontal: 20,
					paddingTop: 8,
					paddingBottom: 20,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
			>
				{!busy && !reviewing && (
					<View style={{ alignItems: "center", gap: 10, paddingTop: 6 }}>
						<VoiceOrb mood="resting" level={0} size={190} />
						<Text
							role="heading"
							style={[styles.display, { textAlign: "center" }]}
						>
							Talk it through
						</Text>
						<Text
							style={[
								styles.muted,
								{ fontSize: 16, lineHeight: 23, textAlign: "center" },
							]}
						>
							Speak naturally and interrupt whenever you like. Calls are saved
							with their transcript. This talks to an AI model, not a phone
							number.
						</Text>
					</View>
				)}
				<MicrophoneNotice message={state.error} />
				<ErrorNotice
					error={
						error ?? models.error ?? preference.error ?? preference.save.error
					}
					onRetry={
						preference.isError
							? () => void preference.refetch()
							: models.isError
								? () => void models.refetch()
								: undefined
					}
				/>
				{calls.saving && <Loading label="Saving call" />}
				{calls.pending && !calls.saving && (
					<Card>
						<Text style={styles.body}>
							Your call is kept here until it saves. Try again before starting
							another one.
						</Text>
						<ErrorNotice error={calls.saveError} />
						<View style={styles.wrap}>
							<Button
								title="Retry saving call"
								secondary
								compact
								onPress={calls.retrySave}
							/>
							<Button
								title="Discard call"
								quiet
								compact
								onPress={() =>
									askFirst(
										true,
										{
											title: "Discard this call?",
											message: "Its transcript will be lost.",
											agree: "Discard",
										},
										calls.discard,
									)
								}
							/>
						</View>
					</Card>
				)}
				{!busy && !!viewedId && detail.isPending && <Loading />}
				<ErrorNotice error={detail.error} />
				{saved && (
					<View style={{ gap: 4 }}>
						<Text role="heading" style={styles.title}>
							{saved.title}
						</Text>
						<Text style={styles.muted}>
							{[
								playbackTime(saved.durationSeconds),
								savedModel?.model.name ?? saved.model,
								saved.voice ? voiceDetails(saved.voice).label : undefined,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
					</View>
				)}
				<CallTranscript
					key={viewedId ?? "live"}
					transcript={transcript}
					live={busy}
					callId={saved?.id}
					model={saved?.model ?? shown.selection?.model}
				/>
				{busy && state.status === "live" && !transcript.length && (
					<Text style={[styles.muted, { textAlign: "center" }]}>
						Say something. What you both say appears here.
					</Text>
				)}
				{shown.audioLimited && (
					<Text style={styles.caption}>
						This call reached its audio limit. The transcript continues, and
						earlier clips are kept.
					</Text>
				)}
				{reviewing && transcript.length > 0 && (
					<View style={styles.wrap}>
						<Chip
							icon="copy"
							title="Copy"
							accessibilityLabel="Copy call transcript"
							onPress={() => {
								Clipboard.setString(text);
								toast("Transcript copied", "copy");
							}}
						/>
						{saved && canContinue && savedChoice && (
							<TranscriptionChip
								choice={savedChoice}
								options={savedOptions}
								disabled={locked}
								onChange={(value) => preference.save.mutate(value)}
							/>
						)}
					</View>
				)}
				{reviewing && !!usage?.responses && (
					<Text style={styles.caption}>
						{usage.responses} {usage.responses === 1 ? "reply" : "replies"} ·{" "}
						{formatNumber(usage.inputTokens + usage.outputTokens)} tokens
					</Text>
				)}
				{!busy && !reviewing && (
					<RecentHistory
						{...historyProps}
						limit={3}
						onShowAll={() => setBrowsing(true)}
					/>
				)}
			</ScrollView>
			<View
				style={{
					paddingHorizontal: 16,
					paddingTop: 8,
					paddingBottom: Math.max(16, insets.bottom),
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
			>
				{busy ? (
					<View
						style={{
							flexDirection: "row",
							justifyContent: "center",
							gap: 44,
							paddingTop: 6,
						}}
					>
						<CallButton
							icon={state.muted ? "mic-off" : "mic"}
							title={state.muted ? "Unmute" : "Mute"}
							accessibilityLabel={
								state.muted ? "Unmute microphone" : "Mute microphone"
							}
							background="surface"
							tint="text"
							disabled={state.status !== "live"}
							onPress={() => {
								haptic("light");
								session.setMuted(!state.muted);
							}}
						/>
						<CallButton
							icon="phone-down"
							title={
								state.status === "ending"
									? "Ending"
									: state.status === "live"
										? "End"
										: "Cancel"
							}
							accessibilityLabel={
								state.status === "live" ? "End call" : "Cancel connection"
							}
							background="error"
							tint="ink"
							disabled={state.status === "ending"}
							onPress={() => {
								haptic("medium");
								void session.end();
							}}
						/>
					</View>
				) : reviewing ? (
					<View style={{ gap: 8 }}>
						{saved &&
							(canContinue ? (
								<Button
									title="Continue this call"
									icon="phone"
									gold
									disabled={locked || choosing || !focused}
									onPress={() => place(saved)}
								/>
							) : (
								<Text style={[styles.caption, { textAlign: "center" }]}>
									This model starts new calls only. You can still read and
									replay this one.
								</Text>
							))}
						<Button
							title="New call"
							secondary
							disabled={locked}
							onPress={close}
						/>
					</View>
				) : (
					<Glass radius={28} style={{ padding: 10, gap: 10 }}>
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							contentContainerStyle={{ gap: 6 }}
						>
							<ModelPicker
								variant="chip"
								value={model}
								label="Voice model"
								capability="realtime"
								disabled={locked}
								onChange={(value) => {
									setChosen(value);
									setVoice("");
								}}
							/>
							{voices.length > 0 && (
								<ChoiceChip
									label="Voice"
									icon="audio"
									value={effectiveVoice}
									options={voices}
									format={(value) => voiceDetails(value).label}
									describe={(value) => voiceDetails(value).description}
									disabled={locked}
									onChange={setVoice}
								/>
							)}
							{!!sample && (
								<VoiceSample
									key={effectiveVoice}
									name={voiceDetails(effectiveVoice).label}
									url={sample}
								/>
							)}
							{choice && (
								<TranscriptionChip
									choice={choice}
									options={options}
									disabled={locked}
									onChange={(value) => preference.save.mutate(value)}
								/>
							)}
						</ScrollView>
						{cannotTranscribe && (
							<Text style={[styles.caption, { textAlign: "center" }]}>
								This model cannot write a transcript right now, so calls are
								unavailable. Choose another one.
							</Text>
						)}
						<RunsIn workspace={workspace} />
						<Button
							title="Start call"
							accessibilityLabel="Start voice call"
							icon="phone"
							gold
							disabled={
								locked || !resolved || cannotTranscribe || choosing || !focused
							}
							onPress={() => place()}
						/>
					</Glass>
				)}
			</View>
			<HistorySheet
				{...historyProps}
				visible={browsing}
				title="Your calls"
				onClose={() => setBrowsing(false)}
			/>
		</View>
	);
}
