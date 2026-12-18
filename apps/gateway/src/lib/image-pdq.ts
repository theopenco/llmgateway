import sharp from "sharp";

import {
	PDQ_MIN_DIMENSION,
	pdqHashFromRgb,
	type PdqHash,
} from "@llmgateway/shared/pdq";

// PDQ reads a 64x64 decimation, so a 512px image hashes within a few bits of
// the full one at a fraction of the cost.
const MAX_SIDE = 512;
// Refuse decompression bombs before decoding.
const MAX_INPUT_PIXELS = 50_000_000;
// Pixels actually hashed (the hash runs on the event loop): about 4 MiB of
// float buffers at most.
const MAX_HASHED_PIXELS = 4 * MAX_SIDE * MAX_SIDE;

// The gateway decodes flagged images and, with image safety on, screened
// ones; one libuv thread keeps the rest of the pool for DNS and file I/O.
sharp.concurrency(1);

/**
 * PDQ hash of an encoded image (JPEG, PNG, WebP, GIF first frame, …). Decoding
 * runs on the libuv thread pool; the hash itself takes a few ms. Throws when
 * the bytes are not a decodable image.
 */
export async function computeImagePdq(bytes: Buffer): Promise<PdqHash> {
	const options = { limitInputPixels: MAX_INPUT_PIXELS, animated: false };
	const { width, height } = await sharp(bytes, options).metadata();
	const shortSide = Math.min(width, height);
	// Fit the long side into MAX_SIDE, but never shrink the short side below
	// what PDQ can hash; a very thin image then keeps a long side over
	// MAX_SIDE, bounded by MAX_HASHED_PIXELS.
	const scale = Math.min(
		1,
		Math.max(
			MAX_SIDE / Math.max(width, height, 1),
			PDQ_MIN_DIMENSION / Math.max(shortSide, 1),
		),
	);
	const targetWidth = Math.max(1, Math.round(width * scale));
	const targetHeight = Math.max(1, Math.round(height * scale));
	if (targetWidth * targetHeight > MAX_HASHED_PIXELS) {
		throw new Error("Image aspect ratio too extreme to hash");
	}
	let image = sharp(bytes, options);
	if (scale < 1) {
		image = image.resize(targetWidth, targetHeight, { fit: "fill" });
	}
	const { data, info } = await image
		.toColourspace("srgb")
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	if (info.channels !== 3) {
		throw new Error(`Unexpected channel count ${info.channels}`);
	}
	return pdqHashFromRgb(data, info.width, info.height, 3);
}
