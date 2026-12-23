import { createHash } from "node:crypto";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import {
	base64Bytes,
	consumeVideoBody,
	hashVideo,
	isInlineVideo,
	openVideo,
	parseVideoDataUrl,
	VideoTooLargeError,
	withDownloadSlot,
	type RequestVideo,
} from "@/lib/video-hash.js";

import { logger, toError } from "@llmgateway/logger";
import { MAX_FLAGGED_PAYLOAD_VIDEO_BYTES } from "@llmgateway/shared/flagged-payload";

import { recordMediaChildSafetyStats } from "./child-safety-stats.js";
import {
	md5,
	sha256,
	type FlaggedPayloadOrigin,
	type FlaggedVideo,
} from "./flagged-payload.js";
import {
	CASE_RETRY_DELAY_MS,
	findingScore,
	findingTrigger,
	getServiceConfig,
	isFinding,
	keepsFindingEvidence,
	openImageSafetyCase,
	preserveSafetyFinding,
	scan,
	sleep,
	type ImageSafetyOutcome,
	type MediaScan,
	type SafetyCaseOptions,
	type ScanResult,
} from "./image-safety.js";

import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { TieredContentFilterOrg } from "./tiered-content-filter.js";
import type { BaseMessage } from "@llmgateway/models";
import type {
	ContentFilterSettings,
	VideoSafetySettings,
} from "@llmgateway/shared";

/**
 * Video safety: with `videoSafety.enabled` on, the hashes of request and
 * generated videos (with `sendVideos` the files themselves) go to the internal
 * moderation service, which decides how to check them. Off, videos are not
 * screened. Independent of image safety's settings; shares its scan client,
 * review cases and evidence handling.
 */

/** Videos screened per scan; more fail the scan (the fail mode decides). */
const MAX_SCANNED_VIDEOS = 8;
/**
 * Video bytes sent per scan, the service's default cap; larger fails the scan.
 * With hashes only, each video may be up to `MAX_HASHED_VIDEO_BYTES`.
 */
export const MAX_SENT_VIDEO_BYTES = 64 * 1024 * 1024;

export interface LoadedVideo {
	bytes: Buffer;
	mimeType: string | null;
}

export interface StartedVideoSafetyScan {
	/** Blocking is on: await `outcome` before the provider call. */
	blocking: boolean;
	outcome: Promise<ImageSafetyOutcome>;
}

/**
 * Whether video safety screens this request: on in the settings, the service
 * configured, allowed in this region, and the organization not exempt from
 * the content filter. Image safety's switches play no part.
 */
export function isVideoSafetyActive(
	settings: ContentFilterSettings,
	organization?: { contentFilterExempt?: boolean | null },
): boolean {
	const videoSafety = settings.videoSafety;
	return (
		organization?.contentFilterExempt !== true &&
		videoSafety.enabled &&
		getServiceConfig() !== null &&
		(!isEuGatewayMode() || videoSafety.allowInEu)
	);
}

/**
 * Video `file` parts of a chat request (base64 `data:video/*` URLs), in
 * message order.
 */
export function listRequestVideos(messages: BaseMessage[]): RequestVideo[] {
	const videos: RequestVideo[] = [];
	for (const message of messages) {
		if (!Array.isArray(message.content)) {
			continue;
		}
		for (const part of message.content) {
			if (
				part.type === "file" &&
				typeof part.file.file_data === "string" &&
				parseVideoDataUrl(part.file.file_data)
			) {
				videos.push({ index: videos.length, url: part.file.file_data });
			}
		}
	}
	return videos;
}

/** Bytes of a video, at most `maxBytes`. */
export async function loadVideoBytes(
	video: RequestVideo,
	maxBytes: number,
	signal: AbortSignal,
): Promise<LoadedVideo> {
	const inline = "url" in video ? parseVideoDataUrl(video.url) : null;
	if (inline && "url" in video) {
		if (base64Bytes(video.url, inline.start) > maxBytes) {
			throw new VideoTooLargeError();
		}
		const bytes = Buffer.from(video.url.slice(inline.start), "base64");
		return { bytes, mimeType: inline.mimeType };
	}
	const { response, mimeType } = await openVideo(video, signal);
	const chunks: Uint8Array[] = [];
	await consumeVideoBody(response, maxBytes, signal, (chunk) => {
		chunks.push(chunk);
	});
	return { bytes: Buffer.concat(chunks), mimeType };
}

/**
 * The videos' hashes only; each file is hashed as it streams in. In the
 * background the hashing is paced and downloads take a shared slot; a blocking
 * scan, which a request waits for, does neither.
 */
function videoHashScan(
	videos: RequestVideo[],
	overflow: boolean,
	{ timeoutMs, enforce }: VideoSafetySettings,
): MediaScan {
	const hash = async (video: RequestVideo, signal: AbortSignal) => {
		if (enforce) {
			return await hashVideo(video, signal);
		}
		const work = async () =>
			await hashVideo(video, signal, { background: true });
		return isInlineVideo(video)
			? await work()
			: await withDownloadSlot(signal, work);
	};
	return {
		path: "/v1/videos/match",
		field: "videos",
		timeoutMs,
		prepare: async (signal) => {
			if (overflow) {
				throw new Error("More videos than one scan screens");
			}
			const items = [];
			const hashes = new Map<number, string>();
			for (const video of videos) {
				signal.throwIfAborted();
				const { sha256, md5, bytes, mimeType } = await hash(video, signal);
				items.push({ index: video.index, mimeType, bytes, sha256, md5 });
				hashes.set(video.index, sha256);
			}
			return { items, hashes };
		},
	};
}

function videoMediaScan(
	videos: RequestVideo[],
	overflow: boolean,
	{ timeoutMs }: VideoSafetySettings,
): MediaScan {
	return {
		path: "/v1/videos/scan",
		field: "videos",
		timeoutMs,
		prepare: async (signal) => {
			if (overflow) {
				throw new Error("More videos than one scan screens");
			}
			let remaining = MAX_SENT_VIDEO_BYTES;
			const items = [];
			const hashes = new Map<number, string>();
			// One at a time bounds memory; an unreadable video fails the scan.
			for (const video of videos) {
				signal.throwIfAborted();
				const loaded = await loadVideoBytes(video, remaining, signal);
				remaining -= loaded.bytes.length;
				items.push({
					index: video.index,
					mimeType: loaded.mimeType,
					bytes: loaded.bytes.length,
					data: loaded.bytes.toString("base64"),
				});
				hashes.set(
					video.index,
					createHash("sha256").update(loaded.bytes).digest("hex"),
				);
			}
			return { items, hashes };
		},
	};
}

export interface VideoSafetyScanOptions {
	videos: RequestVideo[];
	/** Request videos, or videos a model generated. Defaults to input. */
	direction?: "input" | "output";
	settings: ContentFilterSettings;
	organization: TieredContentFilterOrg & { plan: string | null };
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
	/** The provider the request was routed to, when known. */
	provider: string | undefined;
	/** Kept with a finding, as for images: the request around the videos. */
	preserveMessages: BaseMessage[];
	signal: AbortSignal;
}

/**
 * Screen videos before the provider (or, for output, the client) gets them.
 * Null when video safety is off or there are no videos. With blocking on,
 * callers await `outcome`; otherwise it runs in the background and only
 * records findings.
 */
export function startVideoSafetyScan(
	options: VideoSafetyScanOptions,
): StartedVideoSafetyScan | null {
	const { settings, videos } = options;
	if (
		videos.length === 0 ||
		!isVideoSafetyActive(settings, options.organization)
	) {
		return null;
	}
	const videoSafety = settings.videoSafety;
	const selected = videos.slice(0, MAX_SCANNED_VIDEOS);
	const outcome = trackPendingWork(
		scan({
			media: (videoSafety.sendVideos ? videoMediaScan : videoHashScan)(
				selected,
				videos.length > selected.length,
				videoSafety,
			),
			direction: options.direction ?? "input",
			settings: videoSafety,
			organization: options.organization,
			context: options.context,
			zeroDataRetention: options.origin.zeroDataRetention,
			// A background scan outlives a client hang-up.
			...(videoSafety.enforce ? { signal: options.signal } : {}),
		}).then((result) => {
			try {
				recordMediaChildSafetyStats(
					result,
					options.context,
					"video",
					options.direction ?? "input",
				);
			} catch (error) {
				logger.error("Failed to count video safety result", toError(error), {
					requestId: options.context.requestId,
				});
			}
			if (result.flagged) {
				recordVideoSafetyFinding(result, options);
			}
			return result;
		}),
	);
	return { blocking: videoSafety.enforce, outcome };
}

const EVIDENCE_FETCH_TIMEOUT_MS = 15_000;

/**
 * The videos behind a finding, one at a time: the file up to the cap, or its
 * hashes and why it is not kept. A file that changed since the scan is not
 * the one that matched.
 */
async function loadFlaggedVideos(
	result: ScanResult,
	videos: RequestVideo[],
): Promise<FlaggedVideo[]> {
	const evidence: FlaggedVideo[] = [];
	let remaining = MAX_FLAGGED_PAYLOAD_VIDEO_BYTES;
	for (const item of result.images.filter(isFinding)) {
		const video = videos.find((candidate) => candidate.index === item.index);
		if (!video) {
			continue;
		}
		const screenedHash = result.hashes?.get(item.index);
		const known = {
			index: item.index,
			...(screenedHash ? { sha256: screenedHash } : {}),
			...("url" in video && !parseVideoDataUrl(video.url)
				? { urlSha256: sha256(Buffer.from(video.url, "utf8")) }
				: {}),
		};
		try {
			const { bytes, mimeType } = await loadVideoBytes(
				video,
				remaining,
				AbortSignal.timeout(EVIDENCE_FETCH_TIMEOUT_MS),
			);
			const hash = sha256(bytes);
			if (screenedHash && screenedHash !== hash) {
				throw new Error("The video changed since it was screened");
			}
			remaining -= bytes.length;
			evidence.push({
				...known,
				sha256: hash,
				md5: md5(bytes),
				bytes: bytes.length,
				...(mimeType ? { mimeType } : {}),
				data: bytes,
			});
		} catch (error) {
			evidence.push({
				...known,
				error:
					error instanceof VideoTooLargeError
						? "over_size_cap"
						: "fetch_failed",
			});
			logger.warn("Flagged video not kept", { error: toError(error) });
		}
	}
	return evidence;
}

/**
 * Log a finding and handle it like an image finding: a hash match, or a
 * classifier score at the image threshold, opens a child-safety review case,
 * and the request is preserved with the videos where images would be. Unlike
 * an image match, it never counts toward automatic suspension.
 */
function recordVideoSafetyFinding(
	result: ScanResult,
	options: VideoSafetyScanOptions,
): void {
	const { context, settings } = options;
	const trigger = findingTrigger(result, "video");
	logger.warn("video_safety_finding", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		direction: options.direction ?? "input",
		action: result.action,
		trigger,
		videos: result.images
			.filter((video) => video.verdict !== "clear")
			.map((video) => ({
				index: video.index,
				verdict: video.verdict,
				category: video.category,
			})),
	});
	// The EU gateway writes no case data.
	if (isEuGatewayMode()) {
		return;
	}
	const logFailure = (what: string) => (error: unknown) => {
		logger.error(
			`Failed to ${what} for a video safety finding`,
			toError(error),
			{
				requestId: context.requestId,
				organizationId: context.organizationId,
			},
		);
	};
	// Independent of the case: neither failure loses the other.
	if (keepsFindingEvidence(settings, options.organization)) {
		void trackPendingWork(
			(async () => {
				await preserveSafetyFinding(result, options, "video", {
					messages: options.preserveMessages,
					videos: await loadFlaggedVideos(result, options.videos),
				});
			})().catch(logFailure("preserve the payload")),
		);
	}
	const review = settings.childSafetyReview;
	const strong =
		trigger === "video_csam_match" ||
		findingScore(result) >= review.imageSexualThreshold;
	if (!review.enabled || !strong) {
		return;
	}
	const caseOptions: SafetyCaseOptions = {
		context,
		origin: options.origin,
		direction: options.direction,
		provider: options.provider,
	};
	void trackPendingWork(
		openImageSafetyCase(result, caseOptions, review, "video")
			.catch(async (error: unknown) => {
				logger.warn("Retrying video safety review case", {
					requestId: context.requestId,
					error: toError(error),
				});
				await sleep(CASE_RETRY_DELAY_MS, null);
				await openImageSafetyCase(result, caseOptions, review, "video");
			})
			.catch(logFailure("open a review case")),
	);
}
