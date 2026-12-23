import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Dirs, FileSystem } from "react-native-file-access";

import { savedError } from "@/api/errors";
import { AudioPlayer } from "@/components/AudioPlayer";
import { ReportSheet } from "@/components/ReportSheet";
import { ResultHeading } from "@/components/studio/Studio";
import { toast } from "@/components/Toast";
import {
	Card,
	Chip,
	ErrorNotice,
	Icon,
	Loading,
	Menu,
	styles,
} from "@/components/ui";
import { exportFile } from "@/lib/export-file";

import { voiceDetails } from "@llmgateway/shared/voice-samples";

import type { AudioResult as Result } from "@/api/audio";

let audioSequence = 0;

function audioExtension(mediaType: string) {
	if (/wav/.test(mediaType)) {
		return "wav";
	}
	if (/aac/.test(mediaType)) {
		return "aac";
	}
	if (/flac/.test(mediaType)) {
		return "flac";
	}
	if (/ogg|opus/.test(mediaType)) {
		return "opus";
	}
	return "mp3";
}

/** Plays audio that lives in memory by keeping it in a temporary file. */
export function LocalAudio({ audio }: { audio: NonNullable<Result["audio"]> }) {
	const [uri, setUri] = useState<string>();
	const [error, setError] = useState<unknown>();
	useEffect(() => {
		let disposed = false;
		const path = `${Dirs.CacheDir}/lounge-audio-${Date.now()}-${++audioSequence}.${audioExtension(audio.mediaType)}`;
		setUri(undefined);
		setError(undefined);
		const write = FileSystem.writeFile(path, audio.base64, "base64");
		void write.then(
			() => {
				if (!disposed) {
					setUri(`file://${path}`);
				}
			},
			(cause: unknown) => {
				if (!disposed) {
					setError(cause);
				}
			},
		);
		return () => {
			disposed = true;
			void write
				.finally(async () => {
					if (await FileSystem.exists(path)) {
						await FileSystem.unlink(path);
					}
				})
				.catch((cause: unknown) => {
					// eslint-disable-next-line no-console -- Cleanup finishes after the screen unmounts.
					console.warn("Could not release local audio", cause);
				});
		};
	}, [audio.base64, audio.mediaType]);
	return (
		<>
			<ErrorNotice error={error} />
			{uri ? <AudioPlayer key={uri} uri={uri} /> : !error && <Loading />}
		</>
	);
}

export function AudioResult({
	result,
	prompt,
	reference,
	onHidden,
}: {
	result: Result;
	prompt: string;
	/** Identifies the recording when it is reported. */
	reference: string;
	onHidden: () => void;
}) {
	const file = result.audio;
	const [reporting, setReporting] = useState(false);
	const exportAudio = useMutation({
		mutationFn: async (target: "files" | "share") => {
			if (!file) {
				throw new Error("There is no audio to export.");
			}
			if (
				(await exportFile(
					{
						base64: file.base64,
						name: `audio.${audioExtension(file.mediaType)}`,
					},
					target,
				)) &&
				target === "files"
			) {
				toast("Saved to Files");
			}
		},
	});
	return (
		<Card>
			<ResultHeading
				model={result.modelId}
				detail={result.voice ? voiceDetails(result.voice).label : undefined}
				trailing={
					file && (
						<Menu
							label="Audio options"
							actions={[
								{
									title: "Report",
									icon: "flag",
									destructive: true,
									onPress: () => setReporting(true),
								},
							]}
						>
							<View
								style={{
									width: 40,
									height: 36,
									alignItems: "center",
									justifyContent: "center",
								}}
							>
								<Icon name="more" size={18} color="muted" />
							</View>
						</Menu>
					)
				}
			/>
			<ErrorNotice error={savedError(result.error)} />
			{file && <LocalAudio audio={file} />}
			{file && (
				<View style={styles.wrap}>
					<Chip
						icon="download"
						title="Save"
						accessibilityLabel="Save audio"
						disabled={exportAudio.isPending}
						onPress={() => exportAudio.mutate("files")}
					/>
					<Chip
						icon="share"
						title="Share"
						accessibilityLabel="Share audio"
						disabled={exportAudio.isPending}
						onPress={() => exportAudio.mutate("share")}
					/>
				</View>
			)}
			<ErrorNotice error={exportAudio.error} />
			<ReportSheet
				subject={
					reporting
						? {
								kind: "audio",
								name: result.modelName,
								reference,
								excerpt: `Prompt: ${prompt}`,
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={onHidden}
			/>
		</Card>
	);
}
