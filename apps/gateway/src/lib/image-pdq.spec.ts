import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	computeImagePdq,
	PDQ_DECODE_SLOTS,
	PDQ_MAX_WAITING,
	PdqBusyError,
	pdqDecodeLoad,
} from "./image-pdq.js";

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

	test("throws on bytes that are not an image", async () => {
		await expect(
			computeImagePdq(Buffer.from("not an image")),
		).rejects.toThrow();
	});
});

describe("computeImagePdq decode slots", () => {
	type ToBuffer = (this: Sharp, ...args: unknown[]) => Promise<unknown>;
	const prototype = sharp.prototype as unknown as { toBuffer: ToBuffer };
	const original = prototype.toBuffer;
	let png: Buffer;
	let decodes: number;
	let peak: number;
	let gate: Promise<void> | null;
	let open: () => void;

	beforeEach(async () => {
		png ??= await raw(1200, 900).png().toBuffer();
		decodes = 0;
		peak = 0;
		gate = null;
		let active = 0;
		vi.spyOn(prototype, "toBuffer").mockImplementation(async function (
			this: Sharp,
			...args: unknown[]
		) {
			decodes++;
			peak = Math.max(peak, ++active);
			try {
				await gate;
				return await original.apply(this, args);
			} finally {
				active--;
			}
		});
	});

	afterEach(async () => {
		open?.();
		vi.restoreAllMocks();
		await vi.waitFor(() => expect(pdqDecodeLoad()).toEqual(IDLE));
	});

	const IDLE = { active: 0, waiting: 0 };

	// Holds every decode until `open()`.
	function stall() {
		gate = new Promise((resolve) => {
			open = resolve;
		});
	}

	// Fills both slots with stalled decodes.
	function fillSlots() {
		stall();
		return Array.from({ length: PDQ_DECODE_SLOTS }, () => computeImagePdq(png));
	}

	test("decodes two at a time, and a failure does not block the next", async () => {
		const results = await Promise.allSettled([
			computeImagePdq(png),
			computeImagePdq(Buffer.from("not an image")),
			computeImagePdq(png),
			computeImagePdq(png),
			computeImagePdq(png),
		]);
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
			"fulfilled",
			"fulfilled",
			"fulfilled",
		]);
		expect(peak).toBe(PDQ_DECODE_SLOTS);
	});

	test("an aborted caller's decode never runs", async () => {
		const running = fillSlots();
		const controller = new AbortController();
		const queued = computeImagePdq(png, { signal: controller.signal });
		expect(pdqDecodeLoad()).toEqual({ active: 2, waiting: 1 });
		controller.abort(new Error("caller gone"));
		await expect(queued).rejects.toThrow("caller gone");
		expect(pdqDecodeLoad().waiting).toBe(0);
		open();
		await Promise.all(running);
		expect(decodes).toBe(PDQ_DECODE_SLOTS);
	});

	test("a stalled decode does not hold the next caller past its budget", async () => {
		const running = fillSlots();
		const startedAt = performance.now();
		const queued = computeImagePdq(png, { deadlineAt: startedAt + 300 });
		await expect(queued).rejects.toBeInstanceOf(PdqBusyError);
		expect(performance.now() - startedAt).toBeLessThan(400);
		// Refused at once when the budget cannot cover the wait at all.
		const refusedAt = performance.now();
		await expect(
			computeImagePdq(png, { deadlineAt: refusedAt + 1 }),
		).rejects.toBeInstanceOf(PdqBusyError);
		expect(performance.now() - refusedAt).toBeLessThan(20);
		open();
		await Promise.all(running);
		expect(decodes).toBe(PDQ_DECODE_SLOTS);
	});

	test("refuses instead of queuing past the cap", async () => {
		const running = fillSlots();
		const queued = Array.from({ length: PDQ_MAX_WAITING }, () =>
			computeImagePdq(png),
		);
		await expect(computeImagePdq(png)).rejects.toThrow("queue full");
		open();
		await Promise.all([...running, ...queued]);
		expect(decodes).toBe(PDQ_DECODE_SLOTS + PDQ_MAX_WAITING);
	});

	test("background work never waits and leaves a slot for the request path", async () => {
		await expect(computeImagePdq(png, { background: true })).resolves.toEqual(
			expect.objectContaining({ quality: 96 }),
		);
		stall();
		const running = computeImagePdq(png);
		await expect(
			computeImagePdq(png, { background: true }),
		).rejects.toBeInstanceOf(PdqBusyError);
		// The last slot still serves the request path at once.
		const next = computeImagePdq(png);
		expect(pdqDecodeLoad()).toEqual({ active: 2, waiting: 0 });
		open();
		await Promise.all([running, next]);
	});
});
