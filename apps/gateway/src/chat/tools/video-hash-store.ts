import { trackPendingWork } from "@/lib/pending-work.js";
import {
	hashVideo,
	parseVideoDataUrl,
	VideoTooLargeError,
	type RequestVideo,
} from "@/lib/video-hash.js";

import { videoHashVideosTotal } from "@llmgateway/instrumentation";
import { logger, toError } from "@llmgateway/logger";

import { sha256 } from "./flagged-payload.js";
import {
	enqueueRow,
	flushImageHashRows,
	mayStoreMediaHashes,
	type MediaHashRow,
} from "./image-hash-store.js";

import type { ContentFilterSettings } from "@llmgateway/shared";

/** Videos hashed at once per process. */
const LANES = 2;
/** Videos waiting to be hashed; more are recorded without (`skipped_busy`). */
export const MAX_QUEUED_VIDEOS = 32;
/** Characters of inline video the queue may hold. */
export const MAX_QUEUED_CHARS = 128 * 1024 * 1024;
/** Longest one video may take. */
const HASH_TIMEOUT_MS = 60_000;
/**
 * A video that waited this long is recorded without hashes: a queue full of
 * slow links clears in about two minutes, also at shutdown.
 */
export const MAX_QUEUE_WAIT_MS = 60_000;

type Skipped = "too_large" | "skipped_busy" | "fetch_failed" | "decode_failed";
type Base = Omit<MediaHashRow, "imageIndex">;

export interface VideoHashRecordOptions {
	videos: RequestVideo[];
	direction: "input" | "output";
	endpoint: "chat" | "videos" | "decisions";
	settings: Pick<ContentFilterSettings, "storeVideoHashes"> | null;
	organization: { plan: string };
	context: {
		requestId: string;
		organizationId: string;
		projectId: string;
		apiKeyId: string;
	};
	zeroDataRetention: boolean;
}

/** Off unless an admin turns on "store video hashes"; exempts like images. */
export function isVideoHashStoreActive(
	options: Pick<
		VideoHashRecordOptions,
		"settings" | "organization" | "zeroDataRetention"
	>,
): boolean {
	return (
		options.settings?.storeVideoHashes === true && mayStoreMediaHashes(options)
	);
}

interface Job {
	video: RequestVideo;
	base: Base;
	chars: number;
	queuedAt: number;
}

const queue: Job[] = [];
let queuedChars = 0;
let activeLanes = 0;

/** Characters an inline video keeps in memory while it waits. */
function inlineChars(video: RequestVideo): number {
	return "url" in video && parseVideoDataUrl(video.url) ? video.url.length : 0;
}

/**
 * Records SHA-256, SHA-1 and MD5 of a request's videos in
 * `image_hash_record`, in the background: the request never waits. Hash lists
 * identify a video by its exact file, so a linked video is downloaded once
 * for this and hashed as it streams, never kept. A video without hashes still
 * gets a row that says why.
 */
export function recordVideoHashes(options: VideoHashRecordOptions): void {
	if (options.videos.length === 0 || !isVideoHashStoreActive(options)) {
		return;
	}
	const base: Base = {
		requestId: options.context.requestId,
		organizationId: options.context.organizationId,
		projectId: options.context.projectId,
		apiKeyId: options.context.apiKeyId,
		endpoint: options.endpoint,
		direction: options.direction,
		media: "video",
	};
	for (const video of options.videos) {
		const chars = inlineChars(video);
		if (
			queue.length >= MAX_QUEUED_VIDEOS ||
			queuedChars + chars > MAX_QUEUED_CHARS
		) {
			enqueueRow(unhashed(base, video, "skipped_busy"));
			continue;
		}
		queue.push({ video, base, chars, queuedAt: performance.now() });
		queuedChars += chars;
		if (activeLanes < LANES) {
			activeLanes++;
			void trackPendingWork(drain());
		}
	}
}

async function drain(): Promise<void> {
	try {
		// Off the request's stack before any hashing.
		await new Promise((resolve) => setImmediate(resolve));
		for (let job = queue.shift(); job; job = queue.shift()) {
			enqueueRow(
				performance.now() - job.queuedAt > MAX_QUEUE_WAIT_MS
					? unhashed(job.base, job.video, "skipped_busy")
					: await hashJob(job),
			);
			queuedChars -= job.chars;
		}
	} finally {
		activeLanes--;
	}
}

/** SHA-256 of a remote video's URL as sent. */
function urlHash(video: RequestVideo): Pick<MediaHashRow, "urlSha256"> {
	return "url" in video && !parseVideoDataUrl(video.url)
		? { urlSha256: sha256(Buffer.from(video.url, "utf8")) }
		: {};
}

function unhashed(
	base: Base,
	video: RequestVideo,
	skipped: Skipped,
): MediaHashRow {
	videoHashVideosTotal.inc({ outcome: skipped });
	return { ...base, imageIndex: video.index, skipped, ...urlHash(video) };
}

async function hashJob({ video, base, chars }: Job): Promise<MediaHashRow> {
	try {
		const hashes = await hashVideo(
			video,
			AbortSignal.timeout(HASH_TIMEOUT_MS),
			{ background: true },
		);
		videoHashVideosTotal.inc({ outcome: "hashed" });
		return { ...base, imageIndex: video.index, ...hashes, ...urlHash(video) };
	} catch (error) {
		if (error instanceof VideoTooLargeError) {
			return unhashed(base, video, "too_large");
		}
		logger.warn("Failed to hash a video", {
			requestId: base.requestId,
			error: toError(error),
		});
		return unhashed(base, video, chars > 0 ? "decode_failed" : "fetch_failed");
	}
}

/** Resolves once queued videos are hashed and their rows written. */
export async function settleVideoHashStore(): Promise<void> {
	while (activeLanes > 0 || queue.length > 0) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await flushImageHashRows();
}
