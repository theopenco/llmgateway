import { useIsFocused } from "@react-navigation/native";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { AppState, Text, View } from "react-native";

import { api } from "@/api/client";
import { mintTranscriptionSession } from "@/api/realtime";
import { MicrophoneNotice } from "@/components/MicrophoneSettings";
import { ModelPicker } from "@/components/ModelPicker";
import {
	Button,
	ErrorNotice,
	IconButton,
	Sheet,
	styles,
} from "@/components/ui";
import { VoiceOrb } from "@/components/VoiceOrb";
import { haptic } from "@/lib/haptics";
import { createMicrophone } from "@/lib/microphone";
import { eligibleModels, mappingId } from "@/lib/models";
import { playbackTime } from "@/lib/playback-time";
import { connectRealtime } from "@/lib/realtime-socket";
import { TranscriptionSession } from "@/lib/transcription-session";

import type { TranscriptionStatus } from "@/lib/transcription-session";

const statusLabels: Record<TranscriptionStatus, string> = {
	idle: "Ready when you are",
	microphone: "Preparing microphone…",
	minting: "Connecting…",
	connecting: "Connecting…",
	configuring: "Getting ready…",
	live: "Listening…",
	ending: "Turning speech into text…",
};

export function DictationSheet({
	projectId,
	onInsert,
	onClose,
}: {
	projectId: string;
	onInsert: (text: string) => void;
	onClose: () => void;
}) {
	const focused = useIsFocused();
	const callbacksRef = useRef({ onInsert, onClose });
	callbacksRef.current = { onInsert, onClose };
	const startedRef = useRef(false);
	const dismissedRef = useRef(false);
	const [selectedModel, setSelectedModel] = useState("");
	const [insertWhenReady, setInsertWhenReady] = useState(false);
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const first = eligibleModels(
		models.data?.models ?? [],
		"text",
		"realtimeTranscription",
	)[0];
	const model =
		selectedModel || (first ? mappingId(first, first.mappings[0]) : "");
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
	const transcript = state.segments
		.map((segment) => segment.text.trim())
		.filter(Boolean)
		.join(" ");
	const error =
		state.error || state.segments.find((segment) => segment.error)?.error;
	const busy = state.status !== "idle";
	const live = state.status === "live";
	const cancel = () => {
		if (dismissedRef.current) {
			return;
		}
		dismissedRef.current = true;
		void session.finish();
		callbacksRef.current.onClose();
	};
	const insert = () => {
		if (dismissedRef.current || !transcript) {
			return;
		}
		dismissedRef.current = true;
		callbacksRef.current.onInsert(transcript);
		callbacksRef.current.onClose();
	};
	useEffect(() => {
		if (model && focused && !startedRef.current && !dismissedRef.current) {
			startedRef.current = true;
			void session.start(model, true);
		}
	}, [model, focused, session]);
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (next) => {
			if (next === "background" && !dismissedRef.current) {
				dismissedRef.current = true;
				void session.finish();
				callbacksRef.current.onClose();
			}
		});
		return () => {
			dismissedRef.current = true;
			subscription.remove();
			void session.finish();
		};
	}, [session]);
	useEffect(() => {
		if (!focused && !dismissedRef.current) {
			dismissedRef.current = true;
			void session.finish();
			callbacksRef.current.onClose();
		}
	}, [focused, session]);
	useEffect(() => {
		if (insertWhenReady && !busy) {
			setInsertWhenReady(false);
			if (!dismissedRef.current && transcript && !error) {
				dismissedRef.current = true;
				callbacksRef.current.onInsert(transcript);
				callbacksRef.current.onClose();
			}
		}
	}, [insertWhenReady, busy, transcript, error]);
	return (
		<Sheet
			visible
			title="Dictate a message"
			closeLabel="Cancel dictation"
			onClose={cancel}
			footer={
				live ? (
					<Button
						title="Done"
						icon="check"
						gold
						onPress={() => {
							haptic("medium");
							setInsertWhenReady(true);
							session.stop();
						}}
					/>
				) : !busy && model ? (
					<>
						{!!transcript && (
							<Button title="Add to message" gold onPress={insert} />
						)}
						<Button
							title={transcript ? "Record again" : "Start recording"}
							icon="mic"
							secondary={!!transcript}
							onPress={() => {
								setInsertWhenReady(false);
								void session.start(model, true);
							}}
						/>
					</>
				) : undefined
			}
		>
			<View style={{ alignItems: "center", gap: 14, paddingTop: 16 }}>
				<VoiceOrb
					size={180}
					level={state.level}
					mood={
						live
							? state.muted
								? "muted"
								: "listening"
							: busy
								? "working"
								: "resting"
					}
				/>
				<Text
					style={[styles.title, { textAlign: "center" }]}
					accessibilityLiveRegion="polite"
				>
					{models.isPending ? "Getting ready…" : statusLabels[state.status]}
				</Text>
				<Text style={[styles.muted, { textAlign: "center" }]}>
					{live
						? "Speak naturally, then tap Done."
						: "Your words will be added to the message box."}
				</Text>
				{busy && (
					<View style={[styles.row, { gap: 4 }]}>
						<Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>
							{playbackTime(state.elapsed)}
						</Text>
						{live && (
							<IconButton
								name={state.muted ? "mic-off" : "mic"}
								iconSize={17}
								color="muted"
								accessibilityLabel={
									state.muted ? "Unmute microphone" : "Mute microphone"
								}
								onPress={() => session.setMuted(!state.muted)}
							/>
						)}
					</View>
				)}
			</View>
			{!!transcript && (
				<Text selectable style={[styles.body, { textAlign: "center" }]}>
					{transcript}
				</Text>
			)}
			<MicrophoneNotice message={error} />
			<ErrorNotice error={models.error} onRetry={() => void models.refetch()} />
			{!busy && !models.isPending && !model && !models.error && (
				<Text style={[styles.muted, { textAlign: "center" }]}>
					No dictation models are available in this workspace.
				</Text>
			)}
			{!busy && !transcript && startedRef.current && !error && (
				<Text style={[styles.muted, { textAlign: "center" }]}>
					No speech was detected. Try speaking closer to the microphone.
				</Text>
			)}
			{!busy && !!model && (
				<ModelPicker
					value={model}
					onChange={setSelectedModel}
					capability="realtimeTranscription"
					label="Dictation model"
				/>
			)}
		</Sheet>
	);
}
