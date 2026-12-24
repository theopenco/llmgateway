import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { LocalAudio } from "@/components/AudioResult";
import { HiddenNotice } from "@/components/HiddenNotice";
import { ReportSheet } from "@/components/ReportSheet";
import { colors, Icon, IconButton, styles } from "@/components/ui";
import { usePalette } from "@/lib/colors";
import { useSafety } from "@/lib/safety";
import { radius } from "@/lib/theme";

import type { SavedCall } from "@/lib/call-transcript";

type Entry = SavedCall["transcript"][number];

/** A turn keeps its time when the call is saved, and gains the call's id. */
function reference(entry: Entry, callId = "unsaved") {
	return `call:${callId}:${entry.timestamp}`;
}

function Bubble({
	entry,
	index,
	live,
	onReport,
}: {
	entry: Entry;
	index: number;
	live: boolean;
	onReport: () => void;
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
			{!live && entry.audio && playing && <LocalAudio audio={entry.audio} />}
			{!live && !mine && (
				<View style={[styles.row, { gap: 4, marginTop: -4 }]}>
					{entry.audio && !playing && (
						<Pressable
							role="button"
							aria-label={`Replay assistant turn ${index + 1}`}
							hitSlop={6}
							onPress={() => setPlaying(true)}
							style={({ pressed }) => [
								styles.row,
								{ gap: 6, minHeight: 38, opacity: pressed ? 0.6 : 1 },
							]}
						>
							<Icon name="play" size={13} color="gold" />
							<Text style={[styles.caption, { color: colors.gold }]}>
								Listen again
							</Text>
						</Pressable>
					)}
					<IconButton
						name="flag"
						accessibilityLabel="Report reply"
						size={38}
						iconSize={15}
						color="muted"
						onPress={onReport}
					/>
				</View>
			)}
		</View>
	);
}

/** What was said, as it was said. */
export function CallTranscript({
	transcript,
	live,
	callId,
	model,
}: {
	transcript: readonly Entry[];
	live: boolean;
	/** The saved call, once it has one. */
	callId?: string;
	model?: string;
}) {
	const safety = useSafety();
	const [reported, setReported] = useState<Entry>();
	return (
		<View style={{ gap: 12 }}>
			{transcript.map((entry, index) =>
				safety.items.includes(reference(entry, callId)) ||
				safety.items.includes(reference(entry)) ? (
					<HiddenNotice key={index} noun="reply" />
				) : (
					<Bubble
						key={index}
						entry={entry}
						index={index}
						live={live}
						onReport={() => setReported(entry)}
					/>
				),
			)}
			<ReportSheet
				subject={
					reported && {
						kind: "reply",
						name: model ?? "Voice call",
						reference: reference(reported, callId),
						excerpt: reported.text || undefined,
					}
				}
				onClose={() => setReported(undefined)}
			/>
		</View>
	);
}
