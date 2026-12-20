"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Download, Film, Loader2, RotateCw } from "lucide-react";
import { memo, useEffect, useState } from "react";

import {
	VideoDraftAction,
	type DraftRender,
} from "@/components/playground/video-draft-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { downloadVideo, isKling45Preview } from "@/lib/video-gen";

import type { VideoGalleryItem } from "@/lib/video-gen";

const EXPIRY_WARN_THRESHOLD_S = 60 * 60;

function isExpiringSoon(expiresAt: number | null): boolean {
	if (expiresAt === null) {
		return false;
	}
	const secondsLeft = expiresAt - Math.floor(Date.now() / 1000);
	return secondsLeft > 0 && secondsLeft < EXPIRY_WARN_THRESHOLD_S;
}

function formatTimeUntilExpiry(expiresAt: number): string {
	const secondsLeft = expiresAt - Math.floor(Date.now() / 1000);
	if (secondsLeft < 60) {
		return "less than a minute";
	}
	if (secondsLeft < 3600) {
		return `${Math.floor(secondsLeft / 60)} min`;
	}
	return `${Math.floor(secondsLeft / 3600)} h`;
}

interface VideoGalleryProps {
	items: (VideoGalleryItem & { playbackKey?: string })[];
	comparisonMode: boolean;
	projectId?: string;
	busy: boolean;
	onRender: (draft: DraftRender) => void;
}

const LOAD_RETRY_DELAYS_MS = [1_000, 3_000, 6_000];

function isVideoExpired(expiresAt: number | null) {
	return expiresAt !== null && Date.now() >= expiresAt * 1000;
}

async function loadVideoFile(
	url: string,
	expiresAt: number | null,
	signal: AbortSignal,
) {
	if (isVideoExpired(expiresAt)) {
		return null;
	}
	const response = await fetch(url, {
		signal,
		mode: "same-origin",
		redirect: "error",
		cache: "no-store",
	});
	if (response.status !== 200) {
		throw new Error(`Failed to load video (HTTP ${response.status})`);
	}
	const file = await response.blob();
	const binary = file.type === "application/octet-stream";
	if (!file.size || (!file.type.startsWith("video/") && !binary)) {
		throw new Error("Expected a video file");
	}
	return binary ? file.slice(0, file.size, "video/mp4") : file;
}

const VideoPlayer = memo(function VideoPlayer({
	url,
	expiresAt,
	retryOnError,
}: {
	url: string;
	expiresAt: number | null;
	retryOnError: boolean;
}) {
	const expired = isVideoExpired(expiresAt);
	const [streamFailed, setStreamFailed] = useState(false);
	const [fileUrl, setFileUrl] = useState<string>();
	const [failedUrl, setFailedUrl] = useState<string>();
	const {
		data: file,
		isFetching,
		isError,
		refetch,
	} = useQuery({
		queryKey: ["video-file", url, expiresAt],
		queryFn: ({ signal }) => loadVideoFile(url, expiresAt, signal),
		enabled: streamFailed && !expired,
		gcTime: 0,
		staleTime: Infinity,
		retry: (attempt) =>
			retryOnError &&
			attempt < LOAD_RETRY_DELAYS_MS.length &&
			!isVideoExpired(expiresAt),
		retryDelay: (attempt) => LOAD_RETRY_DELAYS_MS[attempt] ?? 0,
	});

	useEffect(() => {
		if (!file) {
			return;
		}
		const src = URL.createObjectURL(file);
		setFileUrl(src);
		return () => URL.revokeObjectURL(src);
	}, [file]);

	if (expired || file === null) {
		return (
			<div className="flex items-center justify-center h-32 rounded-lg border bg-muted/30 text-sm text-muted-foreground">
				Video expired
			</div>
		);
	}

	const failed = isError || (fileUrl && fileUrl === failedUrl);
	const loading = streamFailed && (isFetching || (!fileUrl && !isError));
	const download = (
		<Button
			type="button"
			variant="outline"
			size="sm"
			aria-label="Download video"
			onClick={() => downloadVideo(fileUrl ?? url)}
		>
			<Download className="size-4" />
			Download
		</Button>
	);

	if (loading) {
		return (
			<div
				role="status"
				className="flex h-32 flex-wrap items-center justify-center gap-2 rounded-lg border bg-muted/30 text-sm text-muted-foreground"
			>
				<Loader2 className="size-4 animate-spin" /> Loading video...
				{fileUrl && download}
			</div>
		);
	}

	if (failed) {
		return (
			<div className="flex flex-col items-center gap-3 rounded-lg border bg-muted/30 p-4 text-center">
				<div className="space-y-1" role="status">
					<p className="text-sm font-medium">Couldn’t play the video</p>
					<p className="text-xs text-muted-foreground">
						Retrying playback won’t start a new generation.
					</p>
				</div>
				<div className="flex flex-wrap justify-center gap-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => void refetch()}
					>
						<RotateCw className="size-4" /> Retry playback
					</Button>
					{fileUrl && download}
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-2">
			<video
				key={fileUrl ?? url}
				src={fileUrl ?? url}
				controls
				autoPlay
				loop
				playsInline
				className="w-full rounded-lg border"
				onError={() =>
					fileUrl ? setFailedUrl(fileUrl) : setStreamFailed(true)
				}
			/>
			<div className="flex items-center justify-end gap-2">
				{expiresAt && isExpiringSoon(expiresAt) ? (
					<Badge
						variant="secondary"
						className="bg-amber-500/90 text-white text-xs"
					>
						Expires in {formatTimeUntilExpiry(expiresAt)}
					</Badge>
				) : null}
				{download}
			</div>
		</div>
	);
});

function formatElapsed(seconds: number): string {
	const minutes = Math.floor(seconds / 60);
	return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

// Some providers (fal, for one) report no progress until the job is done, so
// a running job without a progress figure shows how long it has been running
// instead of a bar stuck at 0%.
function VideoProgress({
	status,
	progress,
	createdAt,
}: {
	status: string;
	progress: number | null;
	createdAt: number;
}) {
	const [now, setNow] = useState(() => Date.now());
	const reportsProgress = progress !== null && progress > 0;
	const showsElapsed = status !== "queued" && !reportsProgress;

	useEffect(() => {
		if (!showsElapsed) {
			return;
		}
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [showsElapsed]);

	const elapsedSeconds = Math.max(0, Math.floor(now / 1000) - createdAt);
	const label =
		status === "queued"
			? "Queued..."
			: reportsProgress
				? `Generating... ${progress}%`
				: `Generating... ${formatElapsed(elapsedSeconds)}`;

	return (
		<div className="relative overflow-hidden rounded-lg border bg-muted/30">
			<div className="flex flex-col items-center justify-center py-16 px-4 gap-4">
				<Film className="h-10 w-10 text-muted-foreground/50 animate-pulse" />
				<div className="w-full max-w-xs space-y-2">
					{reportsProgress ? (
						<Progress value={progress} className="h-2" />
					) : (
						<div className="h-2 animate-pulse rounded-full bg-primary/40" />
					)}
					<p className="text-sm text-muted-foreground text-center tabular-nums">
						{label}
					</p>
				</div>
			</div>
		</div>
	);
}

function VideoInputThumbnails({ item }: { item: VideoGalleryItem }) {
	const images = item.inputPreviews ?? [];

	if (images.length === 0) {
		return null;
	}

	return (
		<div className="flex gap-1 shrink-0">
			{images.map((img, i) => (
				<img
					key={i}
					src={img.src}
					alt={img.label}
					title={img.label}
					loading="lazy"
					className="h-6 w-6 rounded border object-cover"
				/>
			))}
		</div>
	);
}

function SingleModeItem({ item }: { item: VideoGalleryItem }) {
	const model = item.models[0];

	if (!model) {
		return null;
	}

	return (
		<div className="space-y-2">
			<div className="flex items-center gap-2">
				<VideoInputThumbnails item={item} />
				<p className="text-sm text-muted-foreground truncate flex-1">
					{item.prompt}
				</p>
				<span className="text-xs text-muted-foreground shrink-0">
					{new Date(item.timestamp).toLocaleTimeString()}
				</span>
			</div>
			{model.error ? (
				<div className="flex items-center gap-2 p-4 rounded-lg border border-destructive/50 bg-destructive/5">
					<AlertCircle className="h-4 w-4 text-destructive shrink-0" />
					<p className="text-sm text-destructive">{model.error}</p>
				</div>
			) : model.isLoading && model.job ? (
				<div className="max-w-lg">
					<VideoProgress
						status={model.job.status}
						progress={model.job.progress}
						createdAt={model.job.created_at}
					/>
				</div>
			) : model.isLoading ? (
				<Skeleton className="h-64 max-w-lg rounded-lg" />
			) : model.videoUrl ? (
				<div className="max-w-lg">
					<VideoPlayer
						key={model.videoUrl}
						url={model.videoUrl}
						expiresAt={model.expiresAt}
						retryOnError={model.job !== null}
					/>
				</div>
			) : null}
		</div>
	);
}

function ComparisonModeItem({ item }: { item: VideoGalleryItem }) {
	return (
		<div className="space-y-2">
			<div className="flex items-center gap-2">
				<VideoInputThumbnails item={item} />
				<p className="text-sm text-muted-foreground truncate flex-1">
					{item.prompt}
				</p>
				<span className="text-xs text-muted-foreground shrink-0">
					{new Date(item.timestamp).toLocaleTimeString()}
				</span>
			</div>
			<div
				className={`grid gap-4 ${
					item.models.length === 1
						? "grid-cols-1"
						: item.models.length === 2
							? "grid-cols-1 md:grid-cols-2"
							: "grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
				}`}
			>
				{item.models.map((model) => {
					return (
						<div key={model.modelId} className="space-y-2">
							<Badge variant="outline" className="text-xs">
								{model.modelName}
							</Badge>
							{model.error ? (
								<div className="flex items-center gap-2 p-4 rounded-lg border border-destructive/50 bg-destructive/5">
									<AlertCircle className="h-4 w-4 text-destructive shrink-0" />
									<p className="text-sm text-destructive">{model.error}</p>
								</div>
							) : model.isLoading && model.job ? (
								<VideoProgress
									status={model.job.status}
									progress={model.job.progress}
									createdAt={model.job.created_at}
								/>
							) : model.isLoading ? (
								<Skeleton className="h-64 rounded-lg" />
							) : model.videoUrl ? (
								<VideoPlayer
									key={model.videoUrl}
									url={model.videoUrl}
									expiresAt={model.expiresAt}
									retryOnError={model.job !== null}
								/>
							) : null}
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function VideoGallery({
	items,
	comparisonMode,
	projectId,
	busy,
	onRender,
}: VideoGalleryProps) {
	return (
		<div className="space-y-8">
			{items.map((item) => (
				<div key={item.playbackKey ?? item.id} id={`gallery-${item.id}`}>
					{comparisonMode ? (
						<ComparisonModeItem item={item} />
					) : (
						<SingleModeItem item={item} />
					)}
					{projectId &&
						item.models.map((model) => {
							const jobId = model.job?.id ?? model.jobId;
							return jobId &&
								model.videoUrl &&
								!model.isLoading &&
								!model.error &&
								isKling45Preview(model.modelId) ? (
								<div key={jobId} className="mt-3">
									<VideoDraftAction
										modelId={model.modelId}
										jobId={jobId}
										prompt={item.prompt}
										projectId={projectId}
										disabled={busy}
										onRender={onRender}
									/>
								</div>
							) : null;
						})}
				</div>
			))}
		</div>
	);
}
