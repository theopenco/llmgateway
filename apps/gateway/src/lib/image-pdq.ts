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
export async function computeImagePdq(bytes: Buffer): Promise<PdqHash> {
	const { pixels, width, height, grey } = await oneDecodeAtATime(
		async () => await decodeAndSample(bytes),
	);
	return grey
		? pdqHashFromLuma(Float32Array.from(pixels), height, width)
		: pdqHashFromRgb(pixels, width, height, 3);
}

// Decodes run one at a time per process, whoever calls: each holds the full
// image (up to 150 MB) until it is sampled down.
let decodeQueue: Promise<void> = Promise.resolve();

async function oneDecodeAtATime<T>(work: () => Promise<T>): Promise<T> {
	const run = decodeQueue.then(work);
	// The next decode waits for this one to settle; its error stays with
	// `run`'s caller.
	decodeQueue = run.then(
		() => undefined,
		() => undefined,
	);
	return await run;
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
