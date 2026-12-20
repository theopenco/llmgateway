import sharp from "sharp";

import {
	pdqHashFromLuma,
	pdqHashFromRgb,
	type PdqHash,
} from "@llmgateway/shared/pdq";

/**
 * Meta's reference hasher (`pdq/cpp/io/pdqio.cpp`) resamples an image larger
 * than this on either side to exactly this square, nearest neighbour, before
 * hashing; smaller images are hashed as they are. Doing the same gives the
 * reference's hash bit for bit on the same pixels.
 */
const REFERENCE_SIDE = 512;
// Refuse decompression bombs before decoding. A full decode holds 3 bytes per
// pixel (up to 150 MB at this limit) until it is sampled down.
const MAX_INPUT_PIXELS = 50_000_000;

// The gateway decodes flagged images and, with image safety on, screened
// ones; one libuv thread keeps the rest of the pool for DNS and file I/O.
sharp.concurrency(1);

/**
 * The reference's nearest-neighbour resample (CImg `resize`, interpolation 1):
 * output pixel x takes source pixel floor(x * width / side).
 */
function sampleNearest(
	pixels: Buffer,
	width: number,
	height: number,
	channels: number,
	side: number,
): Buffer {
	const out = Buffer.alloc(side * side * channels);
	for (let y = 0; y < side; y++) {
		const row = Math.floor((y * height) / side) * width;
		const outRow = y * side;
		for (let x = 0; x < side; x++) {
			const from = (row + Math.floor((x * width) / side)) * channels;
			const to = outRow + x;
			pixels.copy(out, to * channels, from, from + channels);
		}
	}
	return out;
}

/**
 * PDQ hash of an encoded image (JPEG, PNG, WebP, GIF first frame, …), as
 * Meta's reference hasher computes it from the same decoded pixels. Decoding
 * runs on the libuv thread pool; sampling and hashing take a few ms. Throws
 * when the bytes are not a decodable image. The moderation service has a copy;
 * keep both in step so they compute the same hashes.
 */
export async function computeImagePdq(
	bytes: Buffer,
	options: PdqDecodeOptions = {},
): Promise<PdqHash> {
	const { pixels, width, height, grey } = await withDecodeSlot(
		async () => await decodeAndSample(bytes),
		options,
	);
	return grey
		? pdqHashFromLuma(Float32Array.from(pixels), height, width)
		: pdqHashFromRgb(pixels, width, height, 3);
}

export interface PdqDecodeOptions {
	/** Aborting stops waiting for a slot; a decode not yet started never runs. */
	signal?: AbortSignal;
	/**
	 * `performance.now()` time the caller needs the hash by. A caller that
	 * would not get it in time is refused at once with {@link PdqBusyError},
	 * and one still waiting then is dropped from the queue.
	 */
	deadlineAt?: number;
	/**
	 * Work off the request path: never waits, and never takes the last free
	 * slot, so it cannot delay a request's decode by more than it already is.
	 */
	background?: boolean;
}

/** No decode slot in time: the caller goes on without a PDQ hash. */
export class PdqBusyError extends Error {
	public constructor(reason: string) {
		super(`PDQ decode skipped: ${reason}`);
		this.name = "PdqBusyError";
	}
}

/**
 * Decodes at a time per process, whoever calls: each holds the full image (up
 * to about 155 MB at 50 MP) until it is sampled down. Two, like the moderation
 * service's default, bounds memory to about 310 MB and still lets a small
 * image pass while a large one decodes.
 */
export const PDQ_DECODE_SLOTS = 2;
/** Callers waiting for a slot; more are refused rather than queued. */
export const PDQ_MAX_WAITING = 8;

let activeDecodes = 0;
const waiting: (() => void)[] = [];
// Recent decode time, to tell whether a caller's budget covers the queue.
let averageDecodeMs = 50;

/** Decodes running and callers waiting, for metrics and tests. */
export function pdqDecodeLoad(): { active: number; waiting: number } {
	return { active: activeDecodes, waiting: waiting.length };
}

async function withDecodeSlot<T>(
	work: () => Promise<T>,
	{ signal, deadlineAt, background = false }: PdqDecodeOptions,
): Promise<T> {
	signal?.throwIfAborted();
	if (background) {
		if (waiting.length > 0 || activeDecodes >= PDQ_DECODE_SLOTS - 1) {
			throw new PdqBusyError("busy");
		}
		activeDecodes++;
	} else if (activeDecodes < PDQ_DECODE_SLOTS) {
		activeDecodes++;
	} else {
		await waitForSlot(signal, deadlineAt);
	}
	try {
		signal?.throwIfAborted();
		const started = performance.now();
		const result = await work();
		const tookMs = performance.now() - started;
		const weightedAverage = averageDecodeMs * 4;
		averageDecodeMs = (weightedAverage + tookMs) / 5;
		return result;
	} finally {
		// A waiting caller takes the slot over without a decrement.
		const next = waiting.shift();
		if (next) {
			next();
		} else {
			activeDecodes--;
		}
	}
}

function toAbortError(reason: unknown): Error {
	return reason instanceof Error
		? reason
		: new DOMException("The operation was aborted", "AbortError");
}

async function waitForSlot(
	signal: AbortSignal | undefined,
	deadlineAt: number | undefined,
): Promise<void> {
	if (waiting.length >= PDQ_MAX_WAITING) {
		throw new PdqBusyError("queue full");
	}
	// The decode must start one decode's time before the deadline: after the
	// running decodes and every caller ahead have had their turn.
	const latestStart =
		deadlineAt === undefined ? undefined : deadlineAt - averageDecodeMs;
	const turnsAhead = Math.floor(waiting.length / PDQ_DECODE_SLOTS) + 1;
	const expectedWaitMs = turnsAhead * averageDecodeMs;
	if (
		latestStart !== undefined &&
		performance.now() + expectedWaitMs > latestStart
	) {
		throw new PdqBusyError("over budget");
	}
	await new Promise<void>((resolve, reject) => {
		const start = () => {
			cleanup();
			resolve();
		};
		const giveUp = (error: Error) => {
			const position = waiting.indexOf(start);
			if (position >= 0) {
				waiting.splice(position, 1);
			}
			cleanup();
			reject(error);
		};
		const onAbort = () => giveUp(toAbortError(signal!.reason));
		const timer =
			latestStart === undefined
				? undefined
				: setTimeout(
						() => giveUp(new PdqBusyError("over budget")),
						Math.max(0, latestStart - performance.now()),
					);
		function cleanup() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		waiting.push(start);
	});
}

async function decodeAndSample(bytes: Buffer) {
	const options = { limitInputPixels: MAX_INPUT_PIXELS, animated: false };
	const { space } = await sharp(bytes, options).metadata();
	// Greyscale stays one channel: the reference hashes its value as luma.
	const grey = space === "b-w";
	const image = sharp(bytes, options);
	const { data, info } = await (
		grey ? image.extractChannel(0) : image.toColourspace("srgb").removeAlpha()
	)
		.raw()
		.toBuffer({ resolveWithObject: true });
	const channels = grey ? 1 : 3;
	if (info.channels !== channels) {
		throw new Error(`Unexpected channel count ${info.channels}`);
	}
	if (info.width <= REFERENCE_SIDE && info.height <= REFERENCE_SIDE) {
		return { pixels: data, width: info.width, height: info.height, grey };
	}
	return {
		pixels: sampleNearest(
			data,
			info.width,
			info.height,
			channels,
			REFERENCE_SIDE,
		),
		width: REFERENCE_SIDE,
		height: REFERENCE_SIDE,
		grey,
	};
}
