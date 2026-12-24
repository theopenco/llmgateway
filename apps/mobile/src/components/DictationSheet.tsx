import { useIsFocused } from "@react-navigation/native";
import { useMutation } from "@tanstack/react-query";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { AppState, Text, View } from "react-native";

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
import { useModels } from "@/hooks/use-models";
import { haptic } from "@/lib/haptics";
import { eligibleModels, starterFirst } from "@/lib/models";
import { playbackTime } from "@/lib/playback-time";
import { recordedTurns, transcriptionPatience } from "@/lib/recorded-turns";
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
	const models = useModels();
	const [first] = starterFirst(
		eligibleModels(models.data?.models ?? [], "transcription"),
		"transcription",
	);
	const model = selectedModel || first?.id || "";
	const turns = useMemo(() => recordedTurns(projectId), [projectId]);
	const session = useMemo(() => new TranscriptionSession(turns), [turns]);
	const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
	const transcript = state.segments
		.map((segment) => segment.text.trim())
		.filter(Boolean)
		.join(" ");
	const insert = (text: string) => {
		if (dismissedRef.current || !text) {
			return;
		}
		dismissedRef.current = true;
		callbacksRef.current.onInsert(text);
		callbacksRef.current.onClose();
	};
	const resendAbortRef = useRef<AbortController>(null);
	const resend = useMutation({
		mutationFn: () =>
			new Promise<string>((resolve, reject) => {
				const abort = new AbortController();
				resendAbortRef.current = abort;
				const deadline = setTimeout(() => {
					abort.abort();
					reject(
						new Error(
							"This took too long. Try again, or choose another model.",
						),
					);
				}, transcriptionPatience);
				void turns
					.resend(model, abort.signal)
					.then(resolve, reject)
					.finally(() => clearTimeout(deadline));
			}),
		onSuccess: insert,
	});
	/** The recording is there, but could not be turned into text. */
	const unsent =
		!resend.data && state.segments.some(({ status }) => status !== "complete");
	const error = resend.isIdle
		? state.error || state.segments.find((segment) => segment.error)?.error
		: resend.error?.message;
	const status = resend.isPending ? "ending" : state.status;
	const busy = status !== "idle";
	const live = status === "live";
	const cancel = () => {
		if (dismissedRef.current) {
			return;
		}
		dismissedRef.current = true;
		void session.finish();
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
			resendAbortRef.current?.abort();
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
							<Button
								title="Add to message"
								gold
								onPress={() => insert(transcript)}
							/>
						)}
						{unsent && (
							<Button title="Try again" gold onPress={() => resend.mutate()} />
						)}
						<Button
							title={transcript || unsent ? "Record again" : "Start recording"}
							icon="mic"
							secondary={!!transcript || unsent}
							onPress={() => {
								setInsertWhenReady(false);
								resend.reset();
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
					{models.isPending ? "Getting ready…" : statusLabels[status]}
				</Text>
				<Text style={[styles.muted, { textAlign: "center" }]}>
					{live
						? "Speak naturally, then tap Done."
						: unsent && !busy
							? "Your recording is kept until you close this."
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
					output="transcription"
					label="Dictation model"
				/>
			)}
		</Sheet>
	);
}
