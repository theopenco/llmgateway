import { describe, expect, it } from "vitest";

import {
	estimateImageCost,
	studioRate,
	estimateAudioCost,
} from "./studio-rate";

import type { ApiModel, ApiModelProviderMapping } from "./fetch-models";

const mapping = {
	providerId: "xai",
	status: "active",
	perImagePrice: {
		"low/1k": "0.04",
		"low/2k": "0.06",
		"medium/1k": "0.06",
		"medium/2k": "0.08",
		default: "0.06",
	},
} as unknown as ApiModelProviderMapping;
const models = [{ id: "imagine", mappings: [mapping] }] as ApiModel[];

describe("image rate preview", () => {
	it.each([
		["1K", "low", 0.04],
		["2k", "low", 0.06],
		["2K", "auto", 0.08],
		["2K", undefined, 0.08],
		["1024x2048", "medium", 0.08],
	])("uses the %s %s tier", (size, quality, expected) => {
		expect(estimateImageCost(mapping, size, quality)?.base).toBe(expected);
	});
	it.each([
		["1024x1024", 0.012],
		["2048x2048", 0.024],
	])("prices %s by its area band", (size, expected) => {
		const byArea = {
			providerId: "alibaba",
			status: "active",
			perImagePrice: { "1K": "0.012", "2K": "0.024", default: "0.024" },
			perImagePriceByPixels: [
				{ upToPixels: 2250000, price: "0.012" },
				{ upToPixels: 6553600, price: "0.024" },
			],
		} as unknown as ApiModelProviderMapping;
		expect(estimateImageCost(byArea, size)?.base).toBe(expected);
	});
	it("applies the quality and count to the run", () => {
		expect(studioRate(models, ["xai/imagine"], "1K", 2, "low")).toBe("$0.080");
	});
});

describe("speech estimate", () => {
	const voices = [
		{
			id: "tts",
			mappings: [
				{ providerId: "o", status: "active", inputCharacterPrice: "0.00001" },
				{ providerId: "p", status: "active", inputCharacterPrice: "0.00002" },
			],
		},
		{
			id: "read",
			mappings: [
				{
					status: "active",
					inputPrice: "0.000001",
					outputAudioPrice: "0.00001",
				},
			],
		},
	] as unknown as ApiModel[];
	it("adds each slot, respects provider selection and counts trimmed characters", () => {
		expect(
			estimateAudioCost(voices, ["tts", "p/tts", "tts"], "  Hello  ", 1),
		).toBe("$0.0002");
	});
	it("includes generated audio tokens and reflects the requested speed", () => {
		const text = "One two three four five";
		expect(estimateAudioCost(voices, ["read"], text, 1)).toBe("$0.000506");
		expect(estimateAudioCost(voices, ["read"], text, 2)).toBe("$0.000256");
		expect(estimateAudioCost(voices, ["missing"], text, 2)).toBeNull();
	});
});
