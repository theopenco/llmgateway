import Clipboard from "@react-native-clipboard/clipboard";
import { useIsFocused } from "@react-navigation/native";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { AppState, ScrollView, Share, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { mintTranscriptionSession } from "@/api/realtime";
import { MicrophoneNotice } from "@/components/MicrophoneSettings";
import { ModelPicker } from "@/components/ModelPicker";
import { RunsIn } from "@/components/studio/RunsIn";
import { toast } from "@/components/Toast";
import {
	Button,
	Card,
	Chip,
	ErrorNotice,
	Glass,
	IconButton,
	ListSection,
	styles,
	SwitchRow,
} from "@/components/ui";
import { VoiceOrb } from "@/components/VoiceOrb";
import { useModels } from "@/hooks/use-models";
import { haptic } from "@/lib/haptics";
import { createMicrophone } from "@/lib/microphone";
import { eligibleModels, mappingId, starterFirst } from "@/lib/models";
import { playbackTime } from "@/lib/playback-time";
import { connectRealtime } from "@/lib/realtime-socket";
import { readingWidth } from "@/lib/theme";
import { TranscriptionSession } from "@/lib/transcription-session";

import { formatNumber } from "@llmgateway/shared/number-format";

import type {
	TranscriptionStatus,
	TranscriptSegment,
} from "@/lib/transcription-session";
import type { ComponentRef } from "react";

const statusLabels: Record<TranscriptionStatus, string> = {
	idle: "Ready to transcribe",
	microphone: "Preparing microphone…",
	minting: "Creating session…",
	connecting: "Connecting…",
	configuring: "Preparing transcription…",
	live: "Listening",
	ending: "Finishing transcript…",
};

export function Transcription({
	projectId,
	workspace,
}: {
	projectId: string;
	/** Named when this runs outside the open workspace. */
	workspace?: string;
}) {
	const insets = useSafeAreaInsets();
	const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
	const [chosen, setChosen] = useState("");
	const [automatic, setAutomatic] = useState(true);
	// A new session starts empty, so earlier turns are kept here.
	const [earlier, setEarlier] = useState<TranscriptSegment[]>([]);
	const focused = useIsFocused();
	const models = useModels();
	const session = useMemo(
		() =>
			new TranscriptionSession({
				microphone: createMicrophone,
				mint: (selection, signal) =>
					mintTranscriptionSession(projectId, selection, signal),
				connect: connectRealtime,
			}),
		[projectId],
	);
	const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
	const busy = state.status !== "idle";
	const live = state.status === "live";
	const offered = starterFirst(
		eligibleModels(models.data?.models ?? [], "text", "realtimeTranscription"),
		"realtimeTranscription",
	).flatMap((entry) =>
		entry.mappings.map((mapping) => ({
			id: mappingId(entry, mapping),
			mapping,
		})),
	);
	const selected =
		offered.find((entry) => entry.id === chosen) ?? offered.at(0);
	const model = selected?.id ?? "";
	const supportsAutomatic =
		selected?.mapping.realtimeTranscriptionTurnDetection === true;
	const manual = !automatic || !supportsAutomatic;
	const segments = [...earlier, ...state.segments];
	const transcript = segments
		.map((segment) => segment.text)
		.filter(Boolean)
		.join("\n\n");
	useEffect(() => {
		const listener = AppState.addEventListener("change", (next) => {
			if (next === "background") {
				session.stop();
			}
		});
		return () => {
			listener.remove();
			void session.finish();
		};
	}, [session]);
	useEffect(() => {
		if (!focused) {
			session.stop();
		}
	}, [focused, session]);
	const empty = !segments.length;
	return (
		<View style={styles.screen}>
			<ScrollView
				ref={scrollRef}
				onContentSizeChange={() => {
					if (busy) {
						scrollRef.current?.scrollToEnd({ animated: true });
					}
				}}
				contentContainerStyle={{
					flexGrow: 1,
					gap: 16,
					paddingHorizontal: 20,
					paddingTop: 8,
					paddingBottom: 20,
					width: "100%",
					maxWidth: readingWidth,
					alignSelf: "center",
				}}
			>
				{!busy && empty && (
					<View style={{ gap: 8, paddingTop: 10 }}>
						<Text role="heading" style={styles.display}>
							Say it, see it
						</Text>
						<Text style={[styles.muted, { fontSize: 16, lineHeight: 23 }]}>
							Speak naturally and watch your words appear. Copy the text before
							you leave; transcripts are not saved.
						</Text>
					</View>
				)}
				<View style={{ alignItems: "center", gap: 6, paddingVertical: 4 }}>
					<VoiceOrb
						size={empty ? 200 : 128}
						level={state.level}
						mood={
							live
								? state.muted
									? "muted"
									: state.speaking
										? "speaking"
										: "listening"
								: busy
									? "working"
									: "resting"
						}
					/>
					<Text style={styles.heading} accessibilityLiveRegion="polite">
						{live && state.muted
							? "Microphone muted"
							: live && state.speaking
								? "Speech detected"
								: statusLabels[state.status]}
					</Text>
					<Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>
						{playbackTime(state.elapsed)}
					</Text>
				</View>
				<MicrophoneNotice message={state.error} />
				<ErrorNotice
					error={models.error}
					onRetry={() => void models.refetch()}
				/>
				{segments.map((segment, index) => (
					<Card key={index}>
						<Text style={styles.eyebrow}>
							Turn {index + 1}
							{segment.status === "partial"
								? busy
									? " · Writing"
									: " · Partial"
								: segment.status === "failed"
									? " · Failed"
									: ""}
						</Text>
						<Text selectable style={styles.body}>
							{segment.text || "Waiting for text…"}
						</Text>
						<ErrorNotice
							error={segment.error ? new Error(segment.error) : undefined}
						/>
					</Card>
				))}
				{!busy && !empty && (
					<View style={styles.wrap}>
						{!!transcript && (
							<>
								<Chip
									icon="copy"
									title="Copy"
									accessibilityLabel="Copy transcript"
									onPress={() => {
										Clipboard.setString(transcript);
										toast("Transcript copied", "copy");
									}}
								/>
								<Chip
									icon="share"
									title="Share"
									accessibilityLabel="Share transcript"
									onPress={() => void Share.share({ message: transcript })}
								/>
							</>
						)}
						<Chip
							icon="trash"
							title="Clear"
							accessibilityLabel="Clear transcript"
							onPress={() => {
								setEarlier([]);
								session.reset();
							}}
						/>
					</View>
				)}
				{state.usage.segments > 0 && (
					<Text style={[styles.caption, { textAlign: "center" }]}>
						{state.usage.segments} completed{" "}
						{state.usage.segments === 1 ? "turn" : "turns"} ·{" "}
						{state.usage.seconds > 0
							? `${state.usage.seconds.toFixed(1)} seconds transcribed`
							: `${formatNumber(state.usage.inputTokens + state.usage.outputTokens)} tokens`}
					</Text>
				)}
				{!busy && (
					<View style={{ gap: 14 }}>
						<ModelPicker
							value={model}
							onChange={setChosen}
							capability="realtimeTranscription"
							label="Transcription model"
						/>
						<ListSection
							footer={
								!!model && !supportsAutomatic
									? "This model waits for you to end each turn."
									: undefined
							}
						>
							<SwitchRow
								icon="waveform"
								title="End turns for me"
								accessibilityLabel="Automatic speech detection"
								testID="transcription-automatic"
								subtitle={
									manual
										? "Tap End turn when you finish a thought."
										: "Each pause finishes a turn."
								}
								value={!manual}
								disabled={!supportsAutomatic}
								onValueChange={setAutomatic}
							/>
						</ListSection>
					</View>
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
				{!busy ? (
					<View style={{ gap: 10 }}>
						<RunsIn workspace={workspace} />
						<Button
							title={empty ? "Start transcription" : "Keep transcribing"}
							icon="mic"
							gold
							disabled={!model || !focused}
							onPress={() => {
								haptic("medium");
								setEarlier(segments.filter((segment) => segment.text));
								void session.start(model, manual);
							}}
						/>
					</View>
				) : (
					<Glass
						radius={32}
						style={{
							flexDirection: "row",
							alignItems: "center",
							gap: 8,
							padding: 8,
						}}
					>
						<IconButton
							name={state.muted ? "mic-off" : "mic"}
							variant="soft"
							size={50}
							disabled={!live}
							accessibilityLabel={
								state.muted ? "Unmute microphone" : "Mute microphone"
							}
							onPress={() => session.setMuted(!state.muted)}
						/>
						{manual && (
							<Button
								title="End turn"
								accessibilityLabel="Transcribe turn"
								secondary
								style={{ flex: 1 }}
								disabled={!live || !state.uncommitted}
								onPress={() => session.commit()}
							/>
						)}
						<Button
							title={
								state.status === "ending"
									? "Stop now"
									: live
										? "Stop"
										: "Cancel"
							}
							accessibilityLabel={
								state.status === "ending"
									? "Stop now"
									: live
										? "Stop transcription"
										: "Cancel connection"
							}
							icon="stop"
							style={{ flex: 1 }}
							onPress={() => {
								haptic("medium");
								if (state.status === "ending") {
									void session.finish();
								} else {
									session.stop();
								}
							}}
						/>
					</Glass>
				)}
			</View>
		</View>
	);
}
