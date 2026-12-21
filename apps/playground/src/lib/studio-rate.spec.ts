import { describe, expect, it } from "vitest";

import { estimateImageCost, studioRate } from "./studio-rate";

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
	it("applies the quality and count to the run", () => {
		expect(studioRate(models, ["xai/imagine"], "1K", 2, "low")).toBe("$0.080");
	});
});
