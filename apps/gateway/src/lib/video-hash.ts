import { createHash } from "node:crypto";

import { logger, toError } from "@llmgateway/logger";
import { assertSafeUserContentUrl } from "@llmgateway/shared/url-safety-node";

import { fetchProviderIssuedUrl } from "./fetch-provider.js";

/** A video over this size is not hashed. */
export const MAX_HASHED_VIDEO_BYTES = 256 * 1024 * 1024;
/** Downloads {@link withDownloadSlot} runs at once, per process; more wait. */
export const MAX_CONCURRENT_VIDEO_DOWNLOADS = 4;
/** Base64 characters decoded and hashed between yields (a multiple of 4). */
const HASH_CHUNK_CHARS = 1024 * 1024;
/** Bytes hashed in one go: a body can arrive as a single chunk. */
const HASH_SLICE_BYTES = 1024 * 1024;
/** Hashing time after which a background hash pauses, and for how long. */
const BACKGROUND_WORK_MS = 2;
const BACKGROUND_PAUSE_RATIO = 4;

const VIDEO_DATA_URL = /^data:(video\/[\w.+-]+)(?:;[^,]*)?;base64,/i;

export type RequestVideo =
	/** A base64 `data:video/*` URL or a remote https URL. */
	| { index: number; url: string }
	/** Opened when it is read (e.g. a generated video's content). */
	| { index: number; open: (signal: AbortSignal) => Promise<Response> };

export interface VideoHashes {
	sha256: string;
	sha1: string;
	md5: string;
	bytes: number;
	mimeType: string | null;
}

export interface HashVideoOptions {
	maxBytes?: number;
	/** Nothing waits for the hashes: a download leaves the event loop to live requests. */
	background?: boolean;
}

export class VideoTooLargeError extends Error {
	public constructor() {
		super("Video too large to screen");
	}
}

/** The data URL's media type and where its base64 starts; null for others. */
export function parseVideoDataUrl(
	url: string,
): { mimeType: string; start: number } | null {
	const match = VIDEO_DATA_URL.exec(url);
	return match
		? { mimeType: match[1]!.toLowerCase(), start: match[0].length }
		: null;
}

export function isInlineVideo(video: RequestVideo): boolean {
	return "url" in video && parseVideoDataUrl(video.url) !== null;
}

/** Decoded size of the base64 from `start` on. */
export function base64Bytes(value: string, start: number): number {
	const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return Math.floor(((value.length - start) * 3) / 4) - padding;
}

/**
 * Stops waiting on `promise` at the abort: a DNS check or a signed-URL lookup
 * cannot be cancelled.
 */
async function abortable<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(toError(signal.reason));
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) {
			onAbort();
		}
	});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort!);
	}
}

/**
 * Opens a video that is not inline. A user's URL goes through the content-URL
 * guard (https, no internal hosts, no redirects).
 */
export async function openVideo(
	video: RequestVideo,
	signal: AbortSignal,
): Promise<{ response: Response; mimeType: string | null }> {
	let response: Response;
	if ("open" in video) {
		const opening = video.open(signal);
		try {
			response = await abortable(opening, signal);
		} catch (error) {
			// A response that still arrives must not hold its connection.
			void opening.then(
				async (late) => await late.body?.cancel(),
				(late: unknown) => {
					logger.debug("Video opener failed", { error: toError(late) });
				},
			);
			throw error;
		}
	} else {
		await abortable(assertSafeUserContentUrl(video.url), signal);
		response = await fetchProviderIssuedUrl(video.url, { signal }, "unlimited");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Video download returned ${response.status}`);
	}
	return {
		response,
		mimeType:
			response.headers.get("content-type")?.split(";")[0]?.trim() || null,
	};
}

/**
 * Hands a response body to `onChunk` as it arrives, at most `maxBytes`; a
 * pending `onChunk` pauses the download. Cancelled on abort. Returns the bytes
 * read.
 */
export async function consumeVideoBody(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
	onChunk: (chunk: Uint8Array) => void | Promise<void>,
): Promise<number> {
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > maxBytes) {
		await response.body?.cancel();
		throw new VideoTooLargeError();
	}
	if (!response.body) {
		return 0;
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
				throw new VideoTooLargeError();
			}
			await onChunk(value);
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
	signal.throwIfAborted();
	return total;
}

/**
 * Hashing shares the event loop with every live request, so it goes a slice at
 * a time. In the background it pauses `BACKGROUND_PAUSE_RATIO` times as long as
 * it just worked: one video takes at most a fifth of the loop.
 */
function createVideoHasher(background: boolean) {
	const sha256 = createHash("sha256");
	const sha1 = createHash("sha1");
	const md5 = createHash("md5");
	let workedMs = 0;
	return {
		async update(chunk: Uint8Array): Promise<void> {
			for (let start = 0; start < chunk.length; start += HASH_SLICE_BYTES) {
				if (start > 0) {
					await new Promise((resolve) => setImmediate(resolve));
				}
				const slice = chunk.subarray(start, start + HASH_SLICE_BYTES);
				const startedAt = performance.now();
				sha256.update(slice);
				sha1.update(slice);
				md5.update(slice);
				workedMs += performance.now() - startedAt;
				if (background && workedMs >= BACKGROUND_WORK_MS) {
					const pauseMs = workedMs * BACKGROUND_PAUSE_RATIO;
					workedMs = 0;
					await new Promise((resolve) => setTimeout(resolve, pauseMs));
				}
			}
		},
		digest: () => ({
			sha256: sha256.digest("hex"),
			sha1: sha1.digest("hex"),
			md5: md5.digest("hex"),
		}),
	};
}

let activeDownloads = 0;
const waitingDownloads: (() => void)[] = [];

/**
 * Runs `work` in one of the few slots for downloads no request waits for. A
 * slow link holds its slot until the deadline, so a request that does wait
 * must never take one: other customers' links could hold them all.
 */
export async function withDownloadSlot<T>(
	signal: AbortSignal,
	work: () => Promise<T>,
): Promise<T> {
	if (activeDownloads >= MAX_CONCURRENT_VIDEO_DOWNLOADS) {
		// The releasing download hands its slot over without decrementing.
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				waitingDownloads.splice(waitingDownloads.indexOf(start), 1);
				reject(toError(signal.reason));
			};
			const start = () => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			};
			signal.throwIfAborted();
			waitingDownloads.push(start);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	} else {
		activeDownloads++;
	}
	try {
		return await work();
	} finally {
		const next = waitingDownloads.shift();
		if (next) {
			next();
		} else {
			activeDownloads--;
		}
	}
}

/**
 * Decodes and hashes base64 a slice at a time, yielding between slices. Never
 * paused: the whole video is in memory until this is done.
 */
async function hashInlineVideo(
	url: string,
	{ mimeType, start }: { mimeType: string; start: number },
	maxBytes: number,
	signal: AbortSignal,
): Promise<VideoHashes> {
	if (base64Bytes(url, start) > maxBytes) {
		throw new VideoTooLargeError();
	}
	const hasher = createVideoHasher(false);
	let bytes = 0;
	const add = async (base64: string) => {
		const chunk = Buffer.from(base64, "base64");
		bytes += chunk.length;
		await hasher.update(chunk);
	};
	// Whitespace in the base64 shifts the 4-character groups: drop it and
	// carry an incomplete group into the next slice.
	let carry = "";
	for (let offset = start; offset < url.length; offset += HASH_CHUNK_CHARS) {
		if (offset > start) {
			await new Promise((resolve) => setImmediate(resolve));
			signal.throwIfAborted();
		}
		const slice =
			carry + url.slice(offset, offset + HASH_CHUNK_CHARS).replace(/\s+/g, "");
		const whole = slice.length - (slice.length % 4);
		carry = slice.slice(whole);
		await add(slice.slice(0, whole));
	}
	await add(carry);
	return { ...hasher.digest(), bytes, mimeType };
}

/**
 * SHA-256, SHA-1 and MD5 of a whole video file, hashed as it streams in: a
 * downloaded video is never held in memory. Throws {@link VideoTooLargeError}
 * over `maxBytes`, and on a failed download or an abort.
 */
export async function hashVideo(
	video: RequestVideo,
	signal: AbortSignal,
	{
		maxBytes = MAX_HASHED_VIDEO_BYTES,
		background = false,
	}: HashVideoOptions = {},
): Promise<VideoHashes> {
	const inline = "url" in video ? parseVideoDataUrl(video.url) : null;
	if (inline && "url" in video) {
		return await hashInlineVideo(video.url, inline, maxBytes, signal);
	}
	const { response, mimeType } = await openVideo(video, signal);
	const hasher = createVideoHasher(background);
	const bytes = await consumeVideoBody(
		response,
		maxBytes,
		signal,
		async (chunk) => await hasher.update(chunk),
	);
	if (bytes === 0) {
		throw new Error("Video download was empty");
	}
	return { ...hasher.digest(), bytes, mimeType };
}
