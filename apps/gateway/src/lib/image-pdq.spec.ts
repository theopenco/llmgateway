import sharp from "sharp";
import { describe, expect, test } from "vitest";

import { computeImagePdq } from "./image-pdq.js";

// Synthetic noise only.
async function png(width: number, height: number): Promise<Buffer> {
	const pixels = Buffer.alloc(width * height * 3);
	for (let i = 0; i < pixels.length; i++) {
		pixels[i] = (i * 2654435761) >>> 24;
	}
	return await sharp(pixels, { raw: { width, height, channels: 3 } })
		.png()
		.toBuffer();
}

describe("computeImagePdq", () => {
	test("hashes a large image after downscaling", async () => {
		const result = await computeImagePdq(await png(1200, 900));
		expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
	});

	test("keeps a very thin image hashable instead of shrinking it to nothing", async () => {
		const result = await computeImagePdq(await png(4000, 6));
		expect(result.hash).not.toBe("0".repeat(64));
	});

	test("refuses an aspect ratio that would hash too many pixels", async () => {
		await expect(computeImagePdq(await png(5, 250_000))).rejects.toThrow(
			"too extreme",
		);
	});

	test("throws on bytes that are not an image", async () => {
		await expect(
			computeImagePdq(Buffer.from("not an image")),
		).rejects.toThrow();
	});
});
