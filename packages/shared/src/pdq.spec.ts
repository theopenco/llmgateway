import { describe, expect, test } from "vitest";

import {
	PDQ_MATCH_DISTANCE,
	pdqHammingDistance,
	pdqHashFromRgb,
} from "./pdq.js";

type Pixel = [number, number, number];

// Deterministic synthetic test images (no photos). Expected hashes come from
// Meta's reference C++ implementation (ThreatExchange `pdq/cpp`, built without
// floating-point contraction) over the same RGB buffers.
function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

function render(
	width: number,
	height: number,
	pixel: (x: number, y: number, random: () => number) => Pixel,
): Uint8Array {
	const random = lcg(42);
	const buffer = new Uint8Array(width * height * 3);
	for (let y = 0; y < height; y++) {
		const row = y * width;
		for (let x = 0; x < width; x++) {
			const offset = row + x;
			buffer.set(pixel(x, y, random), offset * 3);
		}
	}
	return buffer;
}

const VECTORS: {
	name: string;
	width: number;
	height: number;
	pixel: (x: number, y: number, random: () => number) => Pixel;
	hash: string;
}[] = [
	{
		name: "rings",
		width: 200,
		height: 150,
		pixel: (x, y) => {
			const wave = 127 * Math.sin(Math.hypot(x - 100, y - 75) / 6);
			const v = (128 + wave) | 0;
			return [v, 255 - v, (x ^ y) & 255];
		},
		hash: "8ec168366fc35dc2cf96ae496fb6f049f996b249ae194936b84945b601698eb8",
	},
	{
		name: "noise",
		width: 333,
		height: 257,
		pixel: (_x, _y, random) => [
			(random() * 256) | 0,
			(random() * 256) | 0,
			(random() * 256) | 0,
		],
		hash: "b10b276617e9f98b60cd9e1a5f773145178848a51fabcc67304e2bc9772849f1",
	},
	{
		name: "blocks",
		width: 640,
		height: 480,
		pixel: (x, y) => {
			const product = Math.sin(x / 37) * Math.cos(y / 23);
			const v = ((product + 1) * 120) | 0;
			const tripled = v * 3;
			return [v, (v + x) & 255, (tripled + y) & 255];
		},
		hash: "69e0821f6de06df0900f6bf41c0f47d4bc2903de03defc61039efc6103defc61",
	},
	{
		// Many DCT values sit next to the median, so the DCT matrix must match
		// the reference to the last bit (its scale factor is a float).
		name: "stripes",
		width: 512,
		height: 384,
		pixel: (x, y) => {
			const block = ((x >> 5) + (y >> 5)) & 1;
			return [
				Math.floor((x * 255) / 512),
				Math.floor((y * 255) / 384),
				block ? 220 : 30,
			];
		},
		hash: "df2dd5557b26d5552aaa2aaae15a2aaabd462aaab3992aaad5552aaa34232aaa",
	},
	{
		name: "tiny",
		width: 17,
		height: 23,
		pixel: (x, y) => {
			const a = x * 13;
			const b = y * 7;
			const c = y * 29;
			return [(a + b) & 255, (x * y) & 255, (x + c) & 255];
		},
		hash: "556aaaaa5a6da5144aca95352a53a8ac5b5ab4b5d56a6655aaa9d64e2da99a5a",
	},
];

describe("pdqHashFromRgb", () => {
	test.each(VECTORS)(
		"matches the reference implementation: $name",
		({ width, height, pixel, hash }) => {
			const result = pdqHashFromRgb(
				render(width, height, pixel),
				width,
				height,
				3,
			);
			expect(result.hash).toBe(hash);
			expect(result.quality).toBe(100);
		},
	);

	test("ignores alpha", () => {
		const { width, height, pixel, hash } = VECTORS[0]!;
		const rgb = render(width, height, pixel);
		const rgba = new Uint8Array(width * height * 4);
		for (let p = 0; p < width * height; p++) {
			const from = p * 3;
			const to = p * 4;
			rgba.set(rgb.subarray(from, from + 3), to);
			rgba[to + 3] = p % 256;
		}
		expect(pdqHashFromRgb(rgba, width, height, 4).hash).toBe(hash);
	});

	test("a lightly changed image stays within the match distance", () => {
		const { width, height, pixel, hash } = VECTORS[2]!;
		const brighter = render(
			width,
			height,
			(x, y, random) =>
				pixel(x, y, random).map((v) => Math.min(255, v + 12)) as Pixel,
		);
		const distance = pdqHammingDistance(
			pdqHashFromRgb(brighter, width, height, 3).hash,
			hash,
		);
		expect(distance).toBeLessThanOrEqual(PDQ_MATCH_DISTANCE);
	});

	test("an image under 5 px on a side hashes to zeros, like the reference", () => {
		const thin = new Uint8Array(1000 * 3 * 3).fill(90);
		expect(pdqHashFromRgb(thin, 1000, 3, 3)).toEqual({
			hash: "0".repeat(64),
			quality: 0,
		});
	});

	test("a flat image has zero quality", () => {
		const flat = new Uint8Array(64 * 64 * 3).fill(200);
		expect(pdqHashFromRgb(flat, 64, 64, 3).quality).toBe(0);
	});
});

describe("pdqHammingDistance", () => {
	test("counts differing bits", () => {
		const zero = "0".repeat(64);
		expect(pdqHammingDistance(zero, zero)).toBe(0);
		expect(pdqHammingDistance(zero, "f".repeat(64))).toBe(256);
		expect(pdqHammingDistance(zero, `${"0".repeat(63)}7`)).toBe(3);
	});

	test("rejects malformed hashes", () => {
		expect(() => pdqHammingDistance("abc", "0".repeat(64))).toThrow();
	});
});
