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

// The gateway decodes only flagged images; one libuv thread is enough and
// leaves the pool to DNS and file I/O.
sharp.concurrency(1);

/**
 * PDQ hash of an encoded image (JPEG, PNG, WebP, GIF first frame, …). Decoding
 * runs on the libuv thread pool; the hash itself takes a few ms. Throws when
 * the bytes are not a decodable image.
 */
export async function computeImagePdq(bytes: Buffer): Promise<PdqHash> {
	const options = { limitInputPixels: MAX_INPUT_PIXELS, animated: false };
	const { width, height } = await sharp(bytes, options).metadata();
	const scale = Math.min(1, MAX_SIDE / Math.max(width, height, 1));
	// Never shrink a thin image below the size PDQ can hash.
	const resize =
		scale < 1 && Math.min(width, height) * scale >= PDQ_MIN_DIMENSION;
	let image = sharp(bytes, options);
	if (resize) {
		image = image.resize(MAX_SIDE, MAX_SIDE, { fit: "inside" });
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
