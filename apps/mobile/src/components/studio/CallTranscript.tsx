import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { LocalAudio } from "@/components/AudioResult";
import { colors, Icon, styles } from "@/components/ui";
import { usePalette } from "@/lib/colors";
import { radius } from "@/lib/theme";

import type { SavedCall } from "@/lib/call-transcript";

type Entry = SavedCall["transcript"][number];

function Bubble({
	entry,
	index,
	live,
}: {
	entry: Entry;
	index: number;
	live: boolean;
}) {
	const palette = usePalette();
	const [playing, setPlaying] = useState(false);
	const mine = entry.role === "user";
	const note =
		entry.status === "interrupted"
			? "Interrupted"
			: entry.status === "partial" && !live
				? "Partial"
				: undefined;
	return (
		<View
			style={{
				alignSelf: mine ? "flex-end" : "flex-start",
				maxWidth: playing ? "100%" : "86%",
				width: playing ? "100%" : undefined,
				gap: 6,
			}}
		>
			<View
				accessible
				accessibilityLabel={`${mine ? "You" : "Assistant"}: ${entry.text}`}
				style={{
					paddingHorizontal: 15,
					paddingVertical: 10,
					borderRadius: radius.large,
					borderCurve: "continuous",
					borderBottomRightRadius: mine ? 6 : radius.large,
					borderBottomLeftRadius: mine ? radius.large : 6,
					backgroundColor: mine ? colors.surface : colors.panel,
					borderWidth: mine ? 0 : StyleSheet.hairlineWidth,
					borderColor: palette.subtle,
				}}
			>
				<Text selectable style={[styles.body, { lineHeight: 22 }]}>
					{entry.text ||
						(mine
							? live
								? "Transcribing…"
								: "Transcript unavailable"
							: live
								? "…"
								: "Audio response")}
				</Text>
				{!!note && <Text style={styles.caption}>{note}</Text>}
			</View>
			{!live &&
				entry.audio &&
				(playing ? (
					<LocalAudio audio={entry.audio} />
				) : (
					<Pressable
						role="button"
						aria-label={`Replay assistant turn ${index + 1}`}
						hitSlop={6}
						onPress={() => setPlaying(true)}
						style={({ pressed }) => [
							styles.row,
							{ gap: 6, minHeight: 32, opacity: pressed ? 0.6 : 1 },
						]}
					>
						<Icon name="play" size={13} color="gold" />
						<Text style={[styles.caption, { color: colors.gold }]}>
							Listen again
						</Text>
					</Pressable>
				))}
		</View>
	);
}

/** What was said, as it was said. */
export function CallTranscript({
	transcript,
	live,
}: {
	transcript: readonly Entry[];
	live: boolean;
}) {
	return (
		<View style={{ gap: 12 }}>
			{transcript.map((entry, index) => (
				<Bubble key={index} entry={entry} index={index} live={live} />
			))}
		</View>
	);
}
