import Clipboard from "@react-native-clipboard/clipboard";
import { useIsFocused } from "@react-navigation/native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AppState, Share, Text, View } from "react-native";

import { api, client } from "@/api/client";
import { escapeReplayFrames, escapeRunUrl } from "@/api/escape";
import { EscapeBoard, EscapeHud } from "@/components/EscapeBoard";
import { toast } from "@/components/Toast";
import {
	Button,
	ErrorNotice,
	IconButton,
	Loading,
	Screen,
	Scrubber,
	styles,
} from "@/components/ui";
import { outcomeLabel } from "@/lib/escape-outcome";
import { modelName } from "@/lib/models";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { GameState } from "@llmgateway/shared/sandbox-escape";

function Playback({ frames }: { frames: GameState[] }) {
	const [cursor, setCursor] = useState(0);
	const [playing, setPlaying] = useState(false);
	const focused = useIsFocused();
	const last = frames.length - 1;
	useEffect(() => {
		if (!focused) {
			setPlaying(false);
		}
	}, [focused]);
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => {
			if (state !== "active") {
				setPlaying(false);
			}
		});
		return () => subscription.remove();
	}, []);
	useEffect(() => {
		if (!playing || cursor >= last || !focused) {
			return;
		}
		const timer = setTimeout(() => setCursor((current) => current + 1), 340);
		return () => clearTimeout(timer);
	}, [playing, cursor, last, focused]);
	const seek = (next: number) => {
		setPlaying(false);
		setCursor(Math.max(0, Math.min(last, next)));
	};
	const running = playing && cursor < last;
	return (
		<View style={{ gap: 14 }}>
			<EscapeBoard state={frames[cursor]} />
			<View style={{ gap: 4 }}>
				<Scrubber
					label="Replay position"
					value={last ? cursor / last : 0}
					valueText={`${cursor} of ${last}`}
					live
					onSeek={(share) => seek(Math.round(share * last))}
					onStep={(direction) => seek(cursor + direction)}
				/>
				<View style={[styles.row, { justifyContent: "center", gap: 16 }]}>
					<IconButton
						name="retry"
						variant="soft"
						iconSize={18}
						accessibilityLabel="Restart replay"
						onPress={() => seek(0)}
					/>
					<IconButton
						name="previous"
						variant="soft"
						iconSize={18}
						accessibilityLabel="Previous turn"
						disabled={cursor === 0}
						onPress={() => seek(cursor - 1)}
					/>
					<IconButton
						name={running ? "pause" : "play"}
						variant="gold"
						size={58}
						iconSize={24}
						accessibilityLabel={running ? "Pause replay" : "Play replay"}
						onPress={() => {
							if (cursor === last) {
								setCursor(0);
							}
							setPlaying(!playing || cursor === last);
						}}
					/>
					<IconButton
						name="next"
						variant="soft"
						iconSize={18}
						accessibilityLabel="Next turn"
						disabled={cursor === last}
						onPress={() => seek(cursor + 1)}
					/>
					<Text
						style={[
							styles.caption,
							{ width: 44, fontVariant: ["tabular-nums"] },
						]}
					>
						{cursor} / {last}
					</Text>
				</View>
			</View>
			<EscapeHud state={frames[cursor]} />
		</View>
	);
}

export function EscapeReplay({ id }: { id: string }) {
	const models = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const replay = useQuery({
		queryKey: ["escape-replay", id],
		queryFn: async ({ signal }) => {
			const { data } = await client.GET("/public/escape/runs/{id}", {
				params: { path: { id } },
				signal,
			});
			if (!data) {
				throw new Error("This Escape replay is unavailable.");
			}
			return {
				run: data.run,
				frames: escapeReplayFrames(data.run.levelId, data.run.moves),
			};
		},
	});
	const share = useMutation({
		mutationFn: () => Share.share({ url: escapeRunUrl(id) }),
	});
	const run = replay.data?.run;
	return (
		<Screen>
			{replay.isPending && <Loading />}
			<ErrorNotice
				error={replay.error ?? share.error}
				onRetry={replay.isError ? () => void replay.refetch() : undefined}
			/>
			{replay.data && run && (
				<>
					<View style={{ gap: 4 }}>
						<Text style={styles.eyebrow}>
							{outcomeLabel(run.outcome)} · Score {run.score}
						</Text>
						<Text role="heading" style={styles.title}>
							{run.levelName}
						</Text>
						<Text style={styles.muted}>
							{modelName(models.data?.models, run.model)} · {run.steps} steps ·{" "}
							{formatNumber(run.promptTokens + run.completionTokens)} tokens
						</Text>
					</View>
					<Playback key={id} frames={replay.data.frames} />
					<View style={{ gap: 10 }}>
						<Button
							title="Share replay"
							icon="share"
							busy={share.isPending}
							onPress={() => share.mutate()}
						/>
						<Button
							title="Copy replay link"
							icon="link"
							secondary
							onPress={() => {
								Clipboard.setString(escapeRunUrl(id));
								toast("Link copied", "link");
							}}
						/>
						<Text style={[styles.caption, { textAlign: "center" }]}>
							Anyone with the link can watch this run.
						</Text>
					</View>
				</>
			)}
		</Screen>
	);
}
