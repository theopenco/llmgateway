import sharp from "sharp";
import { describe, expect, test, vi } from "vitest";

import { computeImagePdq } from "./image-pdq.js";

import type { Sharp } from "sharp";

// Synthetic noise only. Expected hashes come from Meta's reference hasher
// (ThreatExchange `pdq/cpp` `pdq-photo-hasher`, built without floating-point
// contraction) on the same decoded pixels.
function noise(width: number, height: number, seed = 0): Buffer {
	const pixels = Buffer.alloc(width * height * 3);
	for (let i = 0; i < pixels.length; i++) {
		pixels[i] = (Math.imul(i + seed, 2654435761) >>> 24) & 0xff;
	}
	return pixels;
}

function raw(width: number, height: number, seed = 0) {
	return sharp(noise(width, height, seed), {
		raw: { width, height, channels: 3 },
	});
}

describe("computeImagePdq", () => {
	test("matches the reference on a large image, resampled to 512x512", async () => {
		const png = await raw(1200, 900).png().toBuffer();
		expect(await computeImagePdq(png)).toEqual({
			hash: "d6dfaa2e465744f655d3f44922c4cf89590c9ba9caecaac16614e741aea0eea1",
			quality: 96,
		});
	});

	test("matches the reference on an image within 512 px, hashed as is", async () => {
		const png = await raw(400, 300).png().toBuffer();
		expect(await computeImagePdq(png)).toEqual({
			hash: "26a3a0a147c3b097efb731e06ff311e0ef7715a2e73b10684ecf3060f2fa20aa",
			quality: 51,
		});
	});

	test("matches the reference on a very thin image", async () => {
		const png = await raw(4000, 6, 7).png().toBuffer();
		expect(await computeImagePdq(png)).toEqual({
			hash: "8501f7658b0b25fe91017a297ef4289a7affddbe36e522418500f765890b25f6",
			quality: 100,
		});
	});

	test("hashes a greyscale image's value as luma, like the reference", async () => {
		const png = await raw(600, 400, 3).toColourspace("b-w").png().toBuffer();
		expect(await computeImagePdq(png)).toEqual({
			hash: "9545664d6581eaad048dcf2552c5cd8d3ac90a8d7129a02db0a8fff07d65fff0",
			quality: 100,
		});
	});

	test("decodes concurrent calls one at a time, and a failure does not block the next", async () => {
		let active = 0;
		let peak = 0;
		type ToBuffer = (this: Sharp, ...args: unknown[]) => Promise<unknown>;
		const prototype = sharp.prototype as unknown as { toBuffer: ToBuffer };
		const original = prototype.toBuffer;
		const spy = vi
			.spyOn(prototype, "toBuffer")
			.mockImplementation(async function (this: Sharp, ...args: unknown[]) {
				peak = Math.max(peak, ++active);
				try {
					return await original.apply(this, args);
				} finally {
					active--;
				}
			});
		const png = await raw(1200, 900).png().toBuffer();
		const results = await Promise.allSettled([
			computeImagePdq(png),
			computeImagePdq(Buffer.from("not an image")),
			computeImagePdq(png),
			computeImagePdq(png),
		]);
		spy.mockRestore();
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
			"fulfilled",
			"fulfilled",
		]);
		expect(peak).toBe(1);
	});

	test("throws on bytes that are not an image", async () => {
		await expect(
			computeImagePdq(Buffer.from("not an image")),
		).rejects.toThrow();
	});
});
