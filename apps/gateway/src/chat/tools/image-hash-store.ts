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
/** Requests waiting in the queue; more keep only what was hashed already. */
export const MAX_QUEUED_REQUESTS = 64;
/** Bytes (or base64 characters, not yet decoded) the queue may hold. */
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

/**
 * Inline bytes per request whose SHA-256 and MD5 are computed when the request
 * is recorded (about 2–3 ms per MB, base64 decode included, on the event loop). Images past it are hashed
 * in the queue, so one request cannot stall the loop for long.
 */
export const MAX_SYNC_HASH_BYTES = 4 * 1024 * 1024;

/** An image waiting for the queue: hashed already (`bytes` kept for PDQ) or not yet. */
interface Item {
	image: RequestImage;
	row?: Row;
	bytes?: Buffer;
}

interface Job {
	items: Item[];
	chars: number;
	base: Omit<Row, "imageIndex">;
}

const queue: Job[] = [];
let queuedChars = 0;
let draining = false;
let buffer: Row[] = [];
let flushScheduled = false;

/**
 * Records SHA-256, MD5 and PDQ of a request's images. SHA-256 and MD5 are
 * computed right away for up to {@link MAX_SYNC_HASH_BYTES} of inline images,
 * so a backlog never costs them; PDQ, and images past that budget, are done in
 * the background. Never fails the request: past the queue cap an image keeps
 * what was hashed already (`skipped_busy`), PDQ decodes only on a free slot
 * (`background`), and a remote image is never fetched for this. Nothing reads
 * or sends the rows.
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
	let budget = MAX_SYNC_HASH_BYTES;
	const items: Item[] = [];
	for (const image of images) {
		const item = prepareImage(base, image, budget);
		if (item.row && !item.bytes) {
			// Final: remote, too large or undecodable.
			enqueueRow(item.row);
			continue;
		}
		budget -= item.bytes?.length ?? 0;
		items.push(item);
	}
	if (items.length === 0) {
		return;
	}
	const chars = items.reduce(
		(sum, item) => sum + (item.bytes?.length ?? inlineChars(item.image)),
		0,
	);
	if (
		queue.length >= MAX_QUEUED_REQUESTS ||
		queuedChars + chars > MAX_QUEUED_CHARS
	) {
		for (const item of items) {
			enqueueRow(
				item.row
					? skippedPdq(item.row, "skipped_busy")
					: unhashed(base, item.image, "skipped_busy"),
			);
		}
		return;
	}
	queue.push({ items, chars, base });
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

const BASE64_DATA_URL = /^\s*data:([^;,]*)(?:;[^;,]*)*;base64,/i;

/** Bytes of an inline image without awaiting; null for anything else. */
function decodeInline(
	image: RequestImage,
): { bytes: Buffer; mimeType?: string } | null {
	if ("base64" in image) {
		return {
			bytes: Buffer.from(image.base64, "base64"),
			mimeType: image.mimeType,
		};
	}
	const match = BASE64_DATA_URL.exec(image.url);
	if (!match) {
		return null;
	}
	return {
		bytes: Buffer.from(image.url.slice(match[0].length), "base64"),
		mimeType: match[1] || undefined,
	};
}

/** Hashes an inline image now when it fits `budget`; otherwise defers it. */
function prepareImage(
	base: Job["base"],
	image: RequestImage,
	budget: number,
): Item {
	// Remote images are never fetched for this: no bytes, only the URL hash.
	if ("url" in image && !DATA_URL.test(image.url)) {
		return { image, row: unhashed(base, image, "remote") };
	}
	// Base64 is 4 characters per 3 bytes.
	const approxBytes = (inlineChars(image) * 3) / 4;
	if (approxBytes > MAX_HASHED_IMAGE_BYTES * 1.01) {
		return { image, row: unhashed(base, image, "too_large") };
	}
	if (approxBytes > budget) {
		return { image };
	}
	const loaded = decodeInline(image);
	if (!loaded) {
		return { image };
	}
	if (loaded.bytes.length > MAX_HASHED_IMAGE_BYTES) {
		return { image, row: unhashed(base, image, "too_large") };
	}
	return { image, bytes: loaded.bytes, row: hashedRow(base, image, loaded) };
}

async function drain(): Promise<void> {
	try {
		for (let job = queue.shift(); job; job = queue.shift()) {
			imageHashQueueDepth.set(queue.length);
			try {
				for (const item of job.items) {
					// Hashing is synchronous: yield so requests keep the loop.
					await new Promise((resolve) => setImmediate(resolve));
					enqueueRow(
						item.row && item.bytes
							? await addPdq(item.row, item.bytes)
							: await hashImage(job.base, item.image),
					);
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

function hashedRow(
	base: Job["base"],
	image: RequestImage,
	loaded: { bytes: Buffer; mimeType?: string },
): Row {
	return {
		...base,
		imageIndex: image.index,
		sha256: sha256(loaded.bytes),
		md5: md5(loaded.bytes),
		bytes: loaded.bytes.length,
		mimeType: loaded.mimeType ?? null,
	};
}

function skippedPdq(row: Row, skipped: Skipped): Row {
	row.skipped = skipped;
	imageHashImagesTotal.inc({ outcome: skipped });
	return row;
}

async function addPdq(row: Row, bytes: Buffer): Promise<Row> {
	try {
		const pdq = await computeImagePdq(bytes, { background: true });
		row.pdq = pdq.hash;
		row.pdqQuality = pdq.quality;
		imageHashImagesTotal.inc({ outcome: "hashed" });
		return row;
	} catch (error) {
		return skippedPdq(
			row,
			error instanceof PdqBusyError ? "pdq_busy" : "decode_failed",
		);
	}
}

/** Hashes an image deferred past the per-request budget. */
async function hashImage(base: Job["base"], image: RequestImage): Promise<Row> {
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
	return await addPdq(hashedRow(base, image, loaded), loaded.bytes);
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
