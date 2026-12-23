import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import {
	Audio,
	AudioContext,
	useAudioTagContext,
} from "react-native-audio-api";

import {
	ErrorNotice,
	IconButton,
	Loading,
	Scrubber,
	styles,
} from "@/components/ui";
import { playbackTime } from "@/lib/playback-time";
import { sum } from "@/lib/sum";

function PlaybackControls({
	error,
	onError,
}: {
	error: unknown;
	onError: (error: unknown) => void;
}) {
	const focused = useIsFocused();
	const {
		play,
		pause,
		seekToTime,
		ready,
		playbackState,
		currentTime,
		duration,
	} = useAudioTagContext();
	const playing = playbackState === "playing";
	const ended = duration > 0 && currentTime >= duration;
	useEffect(() => {
		if (!focused) {
			pause();
		}
	}, [focused, pause]);
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => {
			if (state !== "active") {
				pause();
			}
		});
		return () => subscription.remove();
	}, [pause]);
	const control = async (action: () => void) => {
		try {
			await action();
		} catch (cause) {
			onError(cause);
		}
	};
	return (
		<View style={{ gap: 8 }}>
			<View style={[styles.row, { gap: 12 }]}>
				<IconButton
					name={playing ? "pause" : ended ? "retry" : "play"}
					variant="gold"
					size={46}
					iconSize={20}
					accessibilityLabel={
						playing ? "Pause playback" : ended ? "Replay" : "Play"
					}
					disabled={!ready || !!error || !focused}
					onPress={() =>
						void control(() => {
							if (playing) {
								return pause();
							}
							if (ended) {
								seekToTime(0);
							}
							return play();
						})
					}
				/>
				<View style={{ flex: 1 }}>
					<Scrubber
						label="Playback position"
						value={duration > 0 ? currentTime / duration : 0}
						valueText={`${playbackTime(currentTime)} of ${playbackTime(duration)}`}
						disabled={!ready || !!error}
						onSeek={(share) => void control(() => seekToTime(share * duration))}
						onStep={(direction) =>
							void control(() =>
								seekToTime(
									Math.max(
										0,
										Math.min(duration, sum(currentTime, direction * 10)),
									),
								),
							)
						}
					/>
					<View style={[styles.row, { justifyContent: "space-between" }]}>
						<Text
							style={[styles.caption, { fontVariant: ["tabular-nums"] }]}
							accessibilityLabel={`Playback ${playbackTime(currentTime)} of ${playbackTime(duration)}`}
						>
							{playbackTime(currentTime)}
						</Text>
						<Text
							accessible={false}
							style={[styles.caption, { fontVariant: ["tabular-nums"] }]}
						>
							{playbackTime(duration)}
						</Text>
					</View>
				</View>
			</View>
			<ErrorNotice error={error} />
		</View>
	);
}

export function AudioPlayer({ uri }: { uri: string }) {
	const [error, setError] = useState<unknown>();
	const [context, setContext] = useState<AudioContext>();
	useEffect(() => {
		const audioContext = new AudioContext();
		setContext(audioContext);
		return () => {
			void audioContext.close().catch((cause: unknown) => {
				// eslint-disable-next-line no-console -- Cleanup finishes after the screen unmounts.
				console.warn("Could not close audio playback", cause);
			});
		};
	}, []);
	if (!context) {
		return <Loading />;
	}
	return (
		<Audio
			context={context}
			source={uri}
			preload="auto"
			controls={false}
			onError={setError}
		>
			<PlaybackControls error={error} onError={setError} />
		</Audio>
	);
}
