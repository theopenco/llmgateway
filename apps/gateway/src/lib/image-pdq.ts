import sharp from "sharp";

import { pdqHashFromRgb, type PdqHash } from "@llmgateway/shared/pdq";

// PDQ reads a 64x64 decimation, so a 512px image hashes within a few bits of
// the full one at a fraction of the cost.
const MAX_SIDE = 512;
// Refuse decompression bombs before decoding.
const MAX_INPUT_PIXELS = 50_000_000;

/**
 * PDQ hash of an encoded image (JPEG, PNG, WebP, GIF first frame, …). Decoding
 * runs on the libuv thread pool; the hash itself takes a few ms. Throws when
 * the bytes are not a decodable image.
 */
export async function computeImagePdq(bytes: Buffer): Promise<PdqHash> {
	const { data, info } = await sharp(bytes, {
		limitInputPixels: MAX_INPUT_PIXELS,
		animated: false,
	})
		.resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
		.toColourspace("srgb")
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	if (info.channels !== 3) {
		throw new Error(`Unexpected channel count ${info.channels}`);
	}
	return pdqHashFromRgb(data, info.width, info.height, 3);
}
