import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useEvent, useVideoPlayer, VideoView } from "react-native-video";

import { ErrorNotice, IconButton } from "@/components/ui";
import { radius } from "@/lib/theme";

const unavailable = "This video could not be loaded. Try refreshing it.";

/** A video with the system's own controls, shaped like the video itself. */
export function MediaPlayer({ uri, label }: { uri: string; label: string }) {
	const focused = useIsFocused();
	const [playing, setPlaying] = useState(false);
	const [started, setStarted] = useState(false);
	const [shape, setShape] = useState(16 / 9);
	const [error, setError] = useState<Error>();
	const player = useVideoPlayer({ uri }, (instance) => {
		instance.playInBackground = false;
		instance.playWhenInactive = false;
		instance.ignoreSilentSwitchMode = "ignore";
	});
	useEvent(player, "onStatusChange", (status) => {
		if (status === "error") {
			setError((current) => current ?? new Error(unavailable));
		}
	});
	useEvent(player, "onLoad", ({ width, height }) => {
		if (width > 0 && height > 0) {
			setShape(width / height);
		}
	});
	useEvent(player, "onPlaybackStateChange", (event) => {
		setPlaying(event.isPlaying);
		if (event.isPlaying) {
			setStarted(true);
		}
	});
	useEvent(player, "onError", (event) => setError(new Error(event.message)));
	useEffect(() => {
		setError(player.status === "error" ? new Error(unavailable) : undefined);
	}, [player]);
	useEffect(() => {
		if (!focused) {
			player.pause();
		}
	}, [focused, player]);
	return (
		<View style={{ gap: 10 }}>
			<View
				style={{
					alignSelf: "center",
					width: shape < 1 ? "66%" : "100%",
					aspectRatio: shape,
					borderRadius: radius.medium,
					borderCurve: "continuous",
					overflow: "hidden",
					backgroundColor: "#000000",
				}}
			>
				<VideoView
					player={player}
					controls
					accessibilityLabel={label}
					resizeMode="contain"
					keepScreenAwake={playing}
					style={{ flex: 1 }}
				/>
				{!started && !error && (
					<View
						pointerEvents="box-none"
						style={[
							StyleSheet.absoluteFill,
							{ alignItems: "center", justifyContent: "center" },
						]}
					>
						<IconButton
							name="play"
							variant="gold"
							size={60}
							iconSize={26}
							accessibilityLabel="Play video"
							onPress={() => {
								try {
									player.play();
								} catch (cause) {
									setError(
										cause instanceof Error ? cause : new Error(unavailable),
									);
								}
							}}
						/>
					</View>
				)}
			</View>
			<ErrorNotice error={error} />
		</View>
	);
}
