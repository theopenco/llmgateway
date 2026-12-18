import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View, Alert } from "react-native";

import { api } from "@/api/client";
import { MediaPlayer } from "@/components/MediaPlayer";
import { Button, ErrorNotice, Loading, styles } from "@/components/ui";
import { exportRemoteFile } from "@/lib/export-file";

import { isKling45Preview } from "@llmgateway/shared/video-generation-config";

import type { VideoResult as Result } from "@/api/videos";

const PLAYBACK_WAIT_MS = 60_000;

export function VideoResult({
	result,
	projectId,
	onFinishDraft,
}: {
	result: Result;
	projectId?: string;
	onFinishDraft?: (jobId: string) => void;
}) {
	const [playbackRevision, setPlaybackRevision] = useState(0);
	const [playbackDeadline, setPlaybackDeadline] = useState<number>();
	const job = api.useQuery(
		"get",
		"/video/{videoId}",
		{ params: { path: { videoId: result.jobId ?? "" } } },
		{
			enabled: !!result.jobId,
			staleTime: 0,
			refetchInterval: (query) => {
				const data = query.state.data;
				return !data?.error &&
					(data?.status === "queued" ||
						data?.status === "in_progress" ||
						(data?.status === "completed" &&
							!data.content?.[0]?.url &&
							(playbackDeadline === undefined ||
								Date.now() < playbackDeadline)))
					? 3000
					: false;
			},
		},
	);
	const draft = job.data?.draft;
	const draftId = result.jobId;
	const url = job.data?.content?.[0]?.url;
	const preparingPlayback =
		job.data?.status === "completed" && !url && !job.data.error;
	useEffect(() => {
		setPlaybackDeadline(
			preparingPlayback ? Date.now() + PLAYBACK_WAIT_MS : undefined,
		);
	}, [preparingPlayback, result.jobId]);
	const playbackUnavailable =
		preparingPlayback &&
		playbackDeadline !== undefined &&
		Date.now() >= playbackDeadline;
	const refresh = useMutation({
		mutationFn: async () => {
			setPlaybackDeadline(Date.now() + PLAYBACK_WAIT_MS);
			await job.refetch({ throwOnError: true });
			setPlaybackRevision((value) => value + 1);
		},
	});
	const exportFile = useMutation({
		mutationFn: async (action: "save" | "share") => {
			const fresh = await job.refetch({ throwOnError: true });
			const source = fresh.data?.content?.[0]?.url;
			if (!source) {
				throw new Error("This video is not available to download.");
			}
			await exportRemoteFile({ url: source, name: "video.mp4" }, action);
		},
	});
	return (
		<View style={styles.card}>
			<Text style={styles.heading}>{result.modelName}</Text>
			<ErrorNotice error={result.error ? new Error(result.error) : job.error} />
			{result.jobId && job.isPending && <Loading />}
			{job.data && (
				<Text style={styles.muted}>
					{preparingPlayback && !playbackUnavailable
						? "Preparing playback…"
						: `${job.data.status.replace("_", " ")}${job.data.progress !== null ? ` · ${job.data.progress}%` : ""}`}
				</Text>
			)}
			<ErrorNotice
				error={
					job.data?.error
						? new Error(job.data.error.message)
						: playbackUnavailable
							? new Error(
									"The playback link is not available. Refresh the video to try again.",
								)
							: undefined
				}
			/>
			{url && <MediaPlayer key={playbackRevision} uri={url} />}
			{draft &&
				draft.projectId === projectId &&
				draftId &&
				onFinishDraft &&
				isKling45Preview(result.modelId) &&
				job.data?.status === "completed" && (
					<Button
						title="Finish draft at 1080p"
						onPress={() =>
							Alert.alert(
								"Finish this " + draft.seconds + "s draft?",
								"A new 1080p render will cost approximately $" +
									draft.estimatedCostUsd.toFixed(2) +
									" in addition to the draft.",
								[
									{ text: "Cancel", style: "cancel" },
									{
										text: "Render at 1080p",
										onPress: () => onFinishDraft(draftId),
									},
								],
							)
						}
					/>
				)}
			{url && (
				<View style={styles.row}>
					<Button
						title="Save video"
						disabled={exportFile.isPending}
						onPress={() => exportFile.mutate("save")}
					/>
					<Button
						title="Share video"
						secondary
						disabled={exportFile.isPending}
						onPress={() => exportFile.mutate("share")}
					/>
				</View>
			)}
			{result.jobId && (
				<Button
					title="Refresh video"
					secondary
					disabled={job.isFetching || refresh.isPending}
					onPress={() => refresh.mutate()}
				/>
			)}
			<ErrorNotice error={refresh.error ?? exportFile.error} />
		</View>
	);
}
