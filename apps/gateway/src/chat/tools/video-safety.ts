import { createHash } from "node:crypto";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { fetchProviderIssuedUrl } from "@/lib/fetch-provider.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { logger, toError } from "@llmgateway/logger";

import { recordMediaChildSafetyStats } from "./child-safety-stats.js";
import {
	CASE_RETRY_DELAY_MS,
	findingScore,
	findingTrigger,
	getServiceConfig,
	openImageSafetyCase,
	scan,
	sleep,
	type ImageSafetyOutcome,
	type MediaScan,
	type SafetyCaseOptions,
} from "./image-safety.js";

import type { FlaggedPayloadOrigin } from "./flagged-payload.js";
import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { TieredContentFilterOrg } from "./tiered-content-filter.js";
import type { BaseMessage } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

/**
 * Video safety: with `videoSafety.enabled` on, request and generated videos
 * go (as bytes) to the internal moderation service, which decides how to
 * check them. Off, videos are not screened. Independent of image safety's
 * settings; shares its scan client and review cases.
 */

/** Videos screened per scan; more fail the scan (the fail mode decides). */
const MAX_SCANNED_VIDEOS = 8;
/** Video bytes per scan, the service's default cap; larger fails the scan. */
export const MAX_SENT_VIDEO_BYTES = 64 * 1024 * 1024;

export interface LoadedVideo {
	bytes: Buffer;
	mimeType: string | null;
}

export type RequestVideo =
	| { index: number; url: string }
	| { index: number; bytes: Buffer; mimeType: string | null }
	/** Loaded when the scan runs, within its deadline (e.g. a generated video). */
	| {
			index: number;
			load: (maxBytes: number, signal: AbortSignal) => Promise<LoadedVideo>;
	  };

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

const VIDEO_DATA_URL = /^data:(video\/[\w.+-]+)(?:;[^,]*)?;base64,/i;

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
				VIDEO_DATA_URL.test(part.file.file_data)
			) {
				videos.push({ index: videos.length, url: part.file.file_data });
			}
		}
	}
	return videos;
}

/** A response body, at most `maxBytes`; cancelled on abort. */
export async function readVideoBody(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
): Promise<Buffer> {
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > maxBytes) {
		await response.body?.cancel();
		throw new Error("Video too large to screen");
	}
	if (!response.body) {
		return Buffer.alloc(0);
	}
	const reader = response.body.getReader();
	// Some runtimes lose the body's abort; cancel the reader ourselves.
	const onAbort = () => {
		void reader.cancel().catch((error: unknown) => {
			logger.debug("Video download cancel failed", { error: toError(error) });
		});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) {
		onAbort();
		signal.removeEventListener("abort", onAbort);
		signal.throwIfAborted();
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error("Video too large to screen");
			}
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
	signal.throwIfAborted();
	return Buffer.concat(chunks);
}

/**
 * Bytes of a request video: decoded in place for a data URL, otherwise
 * downloaded through the user-URL guard (https, no internal hosts, no
 * redirects), at most `maxBytes`.
 */
export async function loadVideoBytes(
	video: RequestVideo,
	maxBytes: number,
	signal: AbortSignal,
): Promise<LoadedVideo> {
	if ("load" in video) {
		const loaded = await video.load(maxBytes, signal);
		if (loaded.bytes.length > maxBytes) {
			throw new Error("Video too large to screen");
		}
		return loaded;
	}
	if ("bytes" in video) {
		if (video.bytes.length > maxBytes) {
			throw new Error("Video too large to screen");
		}
		return { bytes: video.bytes, mimeType: video.mimeType };
	}
	const dataUrl = VIDEO_DATA_URL.exec(video.url);
	if (dataUrl) {
		const base64 = video.url.slice(dataUrl[0].length);
		const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
		if (Math.floor((base64.length * 3) / 4) - padding > maxBytes) {
			throw new Error("Video too large to screen");
		}
		const bytes = Buffer.from(base64, "base64");
		if (bytes.length > maxBytes) {
			throw new Error("Video too large to screen");
		}
		return { bytes, mimeType: dataUrl[1]!.toLowerCase() };
	}
	const response = await fetchProviderIssuedUrl(video.url, { signal });
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Video download returned ${response.status}`);
	}
	const mimeType =
		response.headers.get("content-type")?.split(";")[0]?.trim() || null;
	return { bytes: await readVideoBody(response, maxBytes, signal), mimeType };
}

function videoMediaScan(
	videos: RequestVideo[],
	overflow: boolean,
	timeoutMs: number,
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
			media: videoMediaScan(
				selected,
				videos.length > selected.length,
				videoSafety.timeoutMs,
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

/**
 * Log a finding and, for a hash match or a classifier score at the image
 * threshold, open a child-safety review case (no auto-suspension).
 */
function recordVideoSafetyFinding(
	result: ImageSafetyOutcome,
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
			.catch((error: unknown) => {
				logger.error(
					"Failed to open a review case for a video safety finding",
					toError(error),
					{
						requestId: context.requestId,
						organizationId: context.organizationId,
					},
				);
			}),
	);
}
