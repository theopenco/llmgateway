import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";

import { api } from "@/api/client";
import { savedError } from "@/api/errors";
import { MediaPlayer } from "@/components/MediaPlayer";
import { ReportSheet } from "@/components/ReportSheet";
import { ResultHeading, ResultPlaceholder } from "@/components/studio/Studio";
import { toast } from "@/components/Toast";
import {
	Button,
	Chip,
	ErrorNotice,
	Icon,
	Menu,
	Meter,
	styles,
} from "@/components/ui";
import { exportRemoteFile } from "@/lib/export-file";

import { isKling45Preview } from "@llmgateway/shared/video-generation-config";

import type { VideoResult as Result } from "@/api/videos";
import type { ExportTarget } from "@/lib/export-file";

const PLAYBACK_WAIT_MS = 60_000;

const stages = {
	queued: "Waiting for a turn",
	in_progress: "Filming",
	completed: "Ready",
	failed: "Failed",
	canceled: "Cancelled",
	expired: "Expired",
} as const;

export function VideoResult({
	result,
	prompt,
	waiting,
	projectId,
	onFinishDraft,
	onHidden,
}: {
	result: Result;
	prompt: string;
	/** Without a job, the video still waits for another one to finish. */
	waiting?: boolean;
	projectId?: string;
	onFinishDraft?: (jobId: string) => void;
	onHidden: () => void;
}) {
	const [playbackRevision, setPlaybackRevision] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const [waitedTooLong, setWaitedTooLong] = useState(false);
	const [reporting, setReporting] = useState(false);
	const job = api.useQuery(
		"get",
		"/video/{videoId}",
		{ params: { path: { videoId: result.jobId ?? "" } } },
		{
			enabled: !!result.jobId,
			staleTime: 0,
			refetchInterval: (query) => {
				const data = query.state.data;
				const making =
					data?.status === "queued" || data?.status === "in_progress";
				const preparing =
					data?.status === "completed" && !data.content?.[0]?.url;
				return !data?.error && (making || (preparing && !waitedTooLong))
					? 3000
					: false;
			},
		},
	);
	const draft = job.data?.draft;
	const draftId = result.jobId;
	const status = job.data?.status;
	const url = job.data?.content?.[0]?.url;
	const preparingPlayback = status === "completed" && !url && !job.data?.error;
	useEffect(() => {
		if (!preparingPlayback) {
			return;
		}
		const timeout = setTimeout(() => setWaitedTooLong(true), PLAYBACK_WAIT_MS);
		return () => {
			clearTimeout(timeout);
			setWaitedTooLong(false);
		};
	}, [preparingPlayback, attempt, result.jobId]);
	const playbackUnavailable = preparingPlayback && waitedTooLong;
	const working =
		!!result.jobId &&
		!job.error &&
		(job.isPending ||
			status === "queued" ||
			status === "in_progress" ||
			(preparingPlayback && !playbackUnavailable));
	const refresh = useMutation({
		mutationFn: async () => {
			setAttempt((value) => value + 1);
			await job.refetch({ throwOnError: true });
			setPlaybackRevision((value) => value + 1);
		},
	});
	const exportFile = useMutation({
		mutationFn: async (target: ExportTarget) => {
			const fresh = await job.refetch({ throwOnError: true });
			const source = fresh.data?.content?.[0]?.url;
			if (!source) {
				throw new Error("This video is not available to download.");
			}
			if (
				(await exportRemoteFile({ url: source, name: "video.mp4" }, target)) &&
				target !== "share"
			) {
				toast(target === "photos" ? "Saved to Photos" : "Saved to Files");
			}
		},
	});
	const progress = job.data?.progress;
	const unstarted = !result.jobId && !result.error;
	const problem = result.error
		? savedError(result.error)
		: unstarted && !waiting
			? new Error("This video was still waiting for another one to finish.")
			: job.data?.error
				? savedError(job.data.error.message)
				: playbackUnavailable
					? new Error(
							"The playback link is not available. Refresh the video to try again.",
						)
					: job.error;
	return (
		<View style={{ gap: 10 }}>
			<ResultHeading
				model={result.modelId}
				detail={
					unstarted && waiting
						? "Starts when another video is done"
						: preparingPlayback && !playbackUnavailable
							? "Preparing playback"
							: status && status !== "completed"
								? stages[status]
								: undefined
				}
				trailing={
					url && (
						<Menu
							label="Video options"
							actions={[
								{
									title: "Save to Files",
									icon: "folder",
									onPress: () => exportFile.mutate("files"),
								},
								{
									title: "Refresh",
									icon: "retry",
									onPress: () => refresh.mutate(),
								},
								{
									title: "Report",
									icon: "flag",
									destructive: true,
									section: "report",
									onPress: () => setReporting(true),
								},
							]}
						>
							<View
								style={{
									width: 44,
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
			{unstarted && waiting && (
				<ResultPlaceholder label="Waiting to start" aspectRatio={16 / 9} />
			)}
			{working && (
				<ResultPlaceholder label="Creating your video" aspectRatio={16 / 9}>
					{typeof progress === "number" && progress > 0 && (
						<View style={{ width: "50%", paddingTop: 6 }}>
							<Meter label="Video progress" value={progress / 100} />
						</View>
					)}
				</ResultPlaceholder>
			)}
			<ErrorNotice
				error={problem}
				onRetry={
					problem && result.jobId && !job.data?.error
						? () => refresh.mutate()
						: undefined
				}
				retryLabel="Refresh"
			/>
			{url && (
				<MediaPlayer
					key={playbackRevision}
					uri={url}
					label={`Video: ${prompt}`}
				/>
			)}
			{url && (
				<View style={styles.wrap}>
					<Chip
						icon="download"
						title="Save to Photos"
						disabled={exportFile.isPending}
						onPress={() => exportFile.mutate("photos")}
					/>
					<Chip
						icon="share"
						title="Share"
						accessibilityLabel="Share video"
						disabled={exportFile.isPending}
						onPress={() => exportFile.mutate("share")}
					/>
				</View>
			)}
			{draft &&
				draft.projectId === projectId &&
				draftId &&
				onFinishDraft &&
				isKling45Preview(result.modelId) &&
				status === "completed" && (
					<Button
						title="Finish draft at 1080p"
						gold
						compact
						onPress={() =>
							Alert.alert(
								`Finish this ${draft.seconds}s draft?`,
								`A new 1080p render uses about $${draft.estimatedCostUsd.toFixed(2)} of your allowance, on top of the draft.`,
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
			<ErrorNotice error={refresh.error ?? exportFile.error} />
			<ReportSheet
				subject={
					reporting
						? {
								kind: "video",
								name: result.modelName,
								reference: `video:${result.jobId}`,
								excerpt: `Prompt: ${prompt}`,
							}
						: undefined
				}
				onClose={() => setReporting(false)}
				onHidden={onHidden}
			/>
		</View>
	);
}
