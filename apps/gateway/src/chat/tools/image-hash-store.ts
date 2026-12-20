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
	md5,
	sha256,
	type RequestImage,
} from "./flagged-payload.js";

import type { BaseMessage } from "@llmgateway/models";
import type { ContentFilterSettings } from "@llmgateway/shared";

/** Larger images get no hashes (`too_large`): hashing would stall the loop. */
export const MAX_HASHED_IMAGE_BYTES = 20 * 1024 * 1024;
/** Requests waiting to be hashed; more are recorded without hashes. */
export const MAX_QUEUED_REQUESTS = 64;
/** Base64 characters the queue may hold; more are recorded without hashes. */
export const MAX_QUEUED_CHARS = 64 * 1024 * 1024;
/** Rows waiting to be written; more are dropped and counted. */
export const MAX_BUFFERED_ROWS = 5_000;
const FLUSH_ROWS = 500;
const FLUSH_DELAY_MS = 2_000;

const DATA_URL = /^\s*data:/i;

type Row = typeof tables.imageHashRecord.$inferInsert;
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
		options.settings?.storeImageHashes === true &&
		!isEuGatewayMode() &&
		!options.zeroDataRetention &&
		options.organization.plan !== "enterprise"
	);
}

interface Job {
	images: RequestImage[];
	chars: number;
	base: Omit<Row, "imageIndex">;
}

const queue: Job[] = [];
let queuedChars = 0;
let draining = false;
let buffer: Row[] = [];
let flushScheduled = false;

/**
 * Records SHA-256, MD5 and PDQ of a request's images in the background. Never
 * delays or fails the request: hashing runs after it, a backlog records the
 * images without hashes, PDQ decodes only on a free slot (`background`), and
 * a remote image is never fetched for this. Nothing reads or sends the rows.
 */
export function recordImageHashes(options: ImageHashRecordOptions): void {
	if (!isImageHashStoreActive(options)) {
		return;
	}
	const images = listRequestImages(options.messages);
	if (images.length === 0) {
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
	const chars = images.reduce((sum, image) => sum + inlineChars(image), 0);
	if (
		queue.length >= MAX_QUEUED_REQUESTS ||
		queuedChars + chars > MAX_QUEUED_CHARS
	) {
		for (const image of images) {
			enqueueRow(unhashed(base, image, "skipped_busy"));
		}
		return;
	}
	queue.push({ images, chars, base });
	queuedChars += chars;
	imageHashQueueDepth.set(queue.length);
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

async function drain(): Promise<void> {
	try {
		for (let job = queue.shift(); job; job = queue.shift()) {
			imageHashQueueDepth.set(queue.length);
			try {
				for (const image of job.images) {
					// Hashing is synchronous: yield so requests keep the loop.
					await new Promise((resolve) => setImmediate(resolve));
					enqueueRow(await hashImage(job.base, image));
				}
			} finally {
				queuedChars -= job.chars;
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

async function hashImage(base: Job["base"], image: RequestImage): Promise<Row> {
	// Remote images are never fetched for this: no bytes, only the URL hash.
	if ("url" in image && !DATA_URL.test(image.url)) {
		return unhashed(base, image, "remote");
	}
	// Base64 is 4 characters per 3 bytes.
	if ((inlineChars(image) * 3) / 4 > MAX_HASHED_IMAGE_BYTES * 1.01) {
		return unhashed(base, image, "too_large");
	}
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
		sha256: sha256(loaded.bytes),
		md5: md5(loaded.bytes),
		bytes: loaded.bytes.length,
		mimeType: loaded.mimeType ?? null,
	};
	try {
		const pdq = await computeImagePdq(loaded.bytes, { background: true });
		row.pdq = pdq.hash;
		row.pdqQuality = pdq.quality;
		imageHashImagesTotal.inc({ outcome: "hashed" });
	} catch (error) {
		row.skipped = error instanceof PdqBusyError ? "pdq_busy" : "decode_failed";
		imageHashImagesTotal.inc({ outcome: row.skipped });
	}
	return row;
}

function enqueueRow(row: Row): void {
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
