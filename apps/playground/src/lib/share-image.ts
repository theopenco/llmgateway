import {
	readImageInfo,
	type ImageInfo,
} from "@llmgateway/shared/image-dimensions";

// Share snapshots carry client-supplied image bytes. The OG renderer decodes
// whatever it is handed: malformed headers throw inside it, and a small file
// declaring huge dimensions decodes into gigabytes. Only well-formed headers
// within these bounds are embedded.
export const MAX_SHARE_IMAGE_SIDE = 8192;
export const MAX_SHARE_IMAGE_PIXELS = 2048 * 4096;

/**
 * Identifies the image format from its bytes (never the declared type) and
 * returns it with its dimensions, or null when the header is malformed or
 * the image is too large to decode safely.
 */
export function inspectShareImage(bytes: Uint8Array): ImageInfo | null {
	const info = readImageInfo(bytes);
	if (
		!info ||
		info.width > MAX_SHARE_IMAGE_SIDE ||
		info.height > MAX_SHARE_IMAGE_SIDE ||
		info.width * info.height > MAX_SHARE_IMAGE_PIXELS
	) {
		return null;
	}
	return info;
}
