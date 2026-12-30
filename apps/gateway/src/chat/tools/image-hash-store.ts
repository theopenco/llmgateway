import { createHash } from "node:crypto";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { computeImagePdq, PdqBusyError } from "@/lib/image-pdq.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { db, tables } from "@llmgateway/db";
import {
	imageHashImagesTotal,
	imageHashQueueDepth,
	imageHashRowsTotal,
} from "@llmgateway/instrumentation";
import { logger, toError } from "@llmgateway/logger";

import {
	listRequestImages,
	loadImageBytes,
	sha256,
	type RequestImage,
} from "./flagged-payload.js";

import type { BaseMessage } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

/** Larger images get no hashes (`too_large`): hashing would stall the loop. */
export const MAX_HASHED_IMAGE_BYTES = 20 * 1024 * 1024;
/** Requests waiting for PDQ; more are hashed without it (`skipped_busy`). */
export const MAX_QUEUED_REQUESTS = 64;
/** Base64 characters the PDQ queue may hold. */
export const MAX_QUEUED_CHARS = 64 * 1024 * 1024;
/** Rows waiting to be written; more are dropped and counted. */
export const MAX_BUFFERED_ROWS = 5_000;
const FLUSH_ROWS = 500;
const FLUSH_DELAY_MS = 2_000;

const DATA_URL = /^\s*data:/i;

export type MediaHashRow = typeof tables.imageHashRecord.$inferInsert;
type Row = MediaHashRow;
type Skipped =
	"remote" | "too_large" | "skipped_busy" | "pdq_busy" | "decode_failed";

export interface ImageHashRecordOptions {
	messages: BaseMessage[];
	direction: "input" | "output";
	endpoint: "chat" | "videos";
	/** Content filter settings; null when the request was not read for images. */
	settings: Pick<ContentFilterSettings, "storeImageHashes"> | null;
	organization: { plan: string };
	context: {
		requestId: string;
		organizationId: string;
		projectId: string;
		apiKeyId: string;
	};
	zeroDataRetention: boolean;
}

/**
 * Whether a request's images are hashed into `image_hash_record`. Off unless
 * an admin turns on "store image hashes", and never where a promise covers
 * the request: the EU gateway stores no content, zero data retention keeps
 * only child-safety flags, and Enterprise agreements promise metadata-only
 * logging (the flagged-payload store excludes them the same way).
 */
export function isImageHashStoreActive(
	options: Pick<
		ImageHashRecordOptions,
		"settings" | "organization" | "zeroDataRetention"
	>,
): boolean {
	return (
		options.settings?.storeImageHashes === true && mayStoreMediaHashes(options)
	);
}

/** Whether no promise keeps this request's media hashes from being stored. */
export function mayStoreMediaHashes(options: {
	organization: { plan: string };
	zeroDataRetention: boolean;
}): boolean {
	return (
		!isEuGatewayMode() &&
		!options.zeroDataRetention &&
		options.organization.plan !== "enterprise"
	);
}

/** Bytes hashed between yields, so one large image cannot hold the loop. */
const HASH_CHUNK_BYTES = 1024 * 1024;

interface Job {
	images: RequestImage[];
	chars: number;
	base: Omit<Row, "imageIndex">;
	/** False past the queue cap: hashed, PDQ skipped. */
	pdq: boolean;
}

/** Requests waiting for hashes and PDQ; capped. */
const queue: Job[] = [];
/** Requests past the cap; hashed without PDQ, never dropped. */
const hashOnly: Job[] = [];
let queuedChars = 0;
let draining = false;
let buffer: Row[] = [];
let flushScheduled = false;

/**
 * Records SHA-256, MD5 and PDQ of a request's images in the background; the
 * request itself only lists them. Every inline image under
 * {@link MAX_HASHED_IMAGE_BYTES} gets SHA-256 and MD5 whatever the backlog:
 * past the queue cap it goes to a hash-only lane and only PDQ is skipped
 * (`skipped_busy`). Hashing runs in 1 MiB slices with a yield between them,
 * PDQ decodes only on a free slot (`background`), and a remote image is
 * never fetched for this. Nothing reads or sends the rows.
 */
export function recordImageHashes(options: ImageHashRecordOptions): void {
	if (!isImageHashStoreActive(options)) {
		return;
	}
	const listed = listRequestImages(options.messages);
	if (listed.length === 0) {
		return;
	}
	const base = {
		requestId: options.context.requestId,
		organizationId: options.context.organizationId,
		projectId: options.context.projectId,
		apiKeyId: options.context.apiKeyId,
		endpoint: options.endpoint,
		direction: options.direction,
	};
	const images: RequestImage[] = [];
	for (const image of listed) {
		if ("url" in image && !DATA_URL.test(image.url)) {
			// Remote images are never fetched for this: only the URL hash.
			enqueueRow(unhashed(base, image, "remote"));
		} else if ((inlineChars(image) * 3) / 4 > MAX_HASHED_IMAGE_BYTES * 1.01) {
			// Base64 is 4 characters per 3 bytes.
			enqueueRow(unhashed(base, image, "too_large"));
		} else {
			images.push(image);
		}
	}
	if (images.length === 0) {
		return;
	}
	const chars = images.reduce((sum, image) => sum + inlineChars(image), 0);
	const pdq =
		queue.length < MAX_QUEUED_REQUESTS &&
		queuedChars + chars <= MAX_QUEUED_CHARS;
	if (pdq) {
		queue.push({ images, chars, base, pdq });
		queuedChars += chars;
	} else {
		hashOnly.push({ images, chars, base, pdq });
	}
	imageHashQueueDepth.set(queue.length + hashOnly.length);
	if (!draining) {
		draining = true;
		void trackPendingWork(drain());
	}
}

function inlineChars(image: RequestImage): number {
	if ("base64" in image) {
		return image.base64.length;
	}
	return DATA_URL.test(image.url) ? image.url.length : 0;
}

async function yieldToLoop(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

async function drain(): Promise<void> {
	try {
		// Hash-only work first: it is cheap, and it must not wait behind PDQ.
		for (
			let job = hashOnly.shift() ?? queue.shift();
			job;
			job = hashOnly.shift() ?? queue.shift()
		) {
			imageHashQueueDepth.set(queue.length + hashOnly.length);
			try {
				for (const image of job.images) {
					await yieldToLoop();
					enqueueRow(await hashImage(job.base, image, job.pdq));
				}
			} finally {
				if (job.pdq) {
					queuedChars -= job.chars;
				}
			}
		}
	} finally {
		draining = false;
	}
}

function unhashed(
	base: Job["base"],
	image: RequestImage,
	skipped: Skipped,
): Row {
	imageHashImagesTotal.inc({ outcome: skipped });
	return {
		...base,
		imageIndex: image.index,
		skipped,
		...("url" in image && !DATA_URL.test(image.url)
			? { urlSha256: sha256(Buffer.from(image.url, "utf8")) }
			: {}),
	};
}

function skippedPdq(row: Row, skipped: Skipped): Row {
	row.skipped = skipped;
	imageHashImagesTotal.inc({ outcome: skipped });
	return row;
}

/** SHA-256 and MD5 of `bytes`, a slice at a time with a yield between. */
async function hashInSlices(
	bytes: Buffer,
): Promise<{ sha256: string; md5: string }> {
	const sha = createHash("sha256");
	const md = createHash("md5");
	for (let offset = 0; offset < bytes.length; offset += HASH_CHUNK_BYTES) {
		if (offset > 0) {
			await yieldToLoop();
		}
		const slice = bytes.subarray(offset, offset + HASH_CHUNK_BYTES);
		sha.update(slice);
		md.update(slice);
	}
	return { sha256: sha.digest("hex"), md5: md.digest("hex") };
}

/**
 * Hashes one inline image: SHA-256 and MD5 always, PDQ when `pdq` and a
 * decode slot is free. The base64 is decoded once (about 0.2 ms per MB).
 */
async function hashImage(
	base: Job["base"],
	image: RequestImage,
	pdq: boolean,
): Promise<Row> {
	let loaded: { bytes: Buffer; mimeType?: string };
	try {
		// Inline images only: decoded in place, never fetched.
		loaded = await loadImageBytes(image, new AbortController().signal);
	} catch {
		return unhashed(base, image, "decode_failed");
	}
	if (loaded.bytes.length > MAX_HASHED_IMAGE_BYTES) {
		return unhashed(base, image, "too_large");
	}
	const row: Row = {
		...base,
		imageIndex: image.index,
		...(await hashInSlices(loaded.bytes)),
		bytes: loaded.bytes.length,
		mimeType: loaded.mimeType ?? null,
	};
	if (!pdq) {
		return skippedPdq(row, "skipped_busy");
	}
	try {
		const hash = await computeImagePdq(loaded.bytes, { background: true });
		row.pdq = hash.hash;
		row.pdqQuality = hash.quality;
		imageHashImagesTotal.inc({ outcome: "hashed" });
		return row;
	} catch (error) {
		return skippedPdq(
			row,
			error instanceof PdqBusyError ? "pdq_busy" : "decode_failed",
		);
	}
}

/** Queues a row (image or video) for the next batched write. */
export function enqueueRow(row: Row): void {
	if (buffer.length >= MAX_BUFFERED_ROWS) {
		imageHashRowsTotal.inc({ result: "dropped" });
		return;
	}
	buffer.push(row);
	if (buffer.length >= FLUSH_ROWS) {
		void trackPendingWork(flushImageHashRows());
	} else if (!flushScheduled) {
		flushScheduled = true;
		void trackPendingWork(
			new Promise<void>((resolve) => {
				setTimeout(resolve, FLUSH_DELAY_MS);
			}).then(async () => {
				flushScheduled = false;
				await flushImageHashRows();
			}),
		);
	}
}

/** Writes buffered rows; a failed write is logged and its rows dropped. */
export async function flushImageHashRows(): Promise<void> {
	if (buffer.length === 0) {
		return;
	}
	const rows = buffer;
	buffer = [];
	try {
		await db.insert(tables.imageHashRecord).values(rows);
		imageHashRowsTotal.inc({ result: "written" }, rows.length);
	} catch (error) {
		imageHashRowsTotal.inc({ result: "write_failed" }, rows.length);
		logger.error("Failed to write image hash records", toError(error), {
			rows: rows.length,
		});
	}
}

/** Resolves once queued requests are hashed and their rows written. */
export async function settleImageHashStore(): Promise<void> {
	while (draining || queue.length > 0) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await flushImageHashRows();
}
