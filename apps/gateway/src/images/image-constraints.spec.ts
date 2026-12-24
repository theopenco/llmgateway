import { describe, expect, test } from "vitest";

import {
	getImageConstraintError,
	getImageMappingConstraintReasons,
} from "./image-constraints.js";

import type { ImageRequestParameters } from "./image-constraints.js";
import type { ProviderModelMapping } from "@llmgateway/models";

const base: ImageRequestParameters = { n: 1, inputImageCount: 0 };

const fixedSizes = {
	providerId: "fal-ai",
	externalId: "fixed",
	supportedImageSizes: ["1024x1024", "1536x1024"],
	maxInputImages: 0,
	maxImagesPerRequest: 4,
	supportsImageEdit: false,
} as ProviderModelMapping;

describe("getImageMappingConstraintReasons", () => {
	test("accepts a request within every declared limit", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, {
				...base,
				size: "1536x1024",
				n: 4,
			}),
		).toEqual([]);
	});

	test("rejects a size outside an exhaustive list", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, {
				...base,
				size: "800x600",
			}),
		).toEqual([
			"size 800x600 is unsupported (supported sizes: 1024x1024, 1536x1024)",
		]);
	});

	test("rejects a size name outside an exhaustive list", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, {
				...base,
				size: "square",
			}),
		).toEqual([
			"size square is unsupported (supported sizes: 1024x1024, 1536x1024)",
		]);
	});

	test("accepts custom pixel sizes when the mapping allows them", () => {
		const custom = { ...fixedSizes, supportsCustomImageSize: true };
		expect(
			getImageMappingConstraintReasons(custom, { ...base, size: "800x600" }),
		).toEqual([]);
		expect(
			getImageMappingConstraintReasons(custom, { ...base, size: "800*600" }),
		).toEqual([]);
		expect(
			getImageMappingConstraintReasons(custom, { ...base, size: "square" }),
		).toHaveLength(1);
	});

	test("checks resolution tiers case-insensitively", () => {
		const tiers = {
			...fixedSizes,
			supportedImageSizes: undefined,
			supportedImageResolutions: ["1K", "2K"],
		} as ProviderModelMapping;
		expect(
			getImageMappingConstraintReasons(tiers, { ...base, size: "2k" }),
		).toEqual([]);
		expect(
			getImageMappingConstraintReasons(tiers, { ...base, size: "4K" }),
		).toEqual(["size 4K is unsupported (supported resolutions: 1K, 2K)"]);
	});

	test("rejects a tier on a mapping that only takes pixel sizes", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, { ...base, size: "2K" }),
		).toEqual([
			"size 2K is unsupported; use WIDTHxHEIGHT (supported sizes: 1024x1024, 1536x1024)",
		]);
	});

	test("leaves auto and undeclared fields to the provider", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, {
				...base,
				size: "auto",
				aspectRatio: "16:9",
				quality: "high",
			}),
		).toEqual([]);
	});

	test("rejects too many images, outputs, and unsupported inputs", () => {
		expect(
			getImageMappingConstraintReasons(fixedSizes, {
				...base,
				n: 5,
				inputImageCount: 1,
			}),
		).toEqual([
			"n 5 is unsupported (at most 4 per request)",
			"input images are unsupported",
		]);
		expect(
			getImageMappingConstraintReasons(
				{ ...fixedSizes, supportsImageEdit: true, maxInputImages: 2 },
				{ ...base, inputImageCount: 3 },
			),
		).toEqual(["3 input images is unsupported (at most 2)"]);
	});
});

describe("getImageConstraintError", () => {
	test("validates against the catalogue", () => {
		expect(
			getImageConstraintError("gemini-3-pro-image", {
				...base,
				aspectRatio: "16:9",
				size: "4K",
				inputImageCount: 14,
			}),
		).toBeUndefined();
		expect(
			getImageConstraintError("gemini-3-pro-image", {
				...base,
				aspectRatio: "1:8",
			}),
		).toContain("aspect_ratio 1:8 is unsupported");
		expect(
			getImageConstraintError("openai/gpt-image-2", {
				...base,
				quality: "max",
			}),
		).toBe(
			"Requested parameters are not supported for openai/gpt-image-2. openai: quality max is unsupported (supported qualities: auto, low, medium, high).",
		);
		expect(
			getImageConstraintError("openai/gpt-image-2.5-flare", {
				...base,
				quality: "max",
			}),
		).toBeUndefined();
	});

	test("reports every mapping when none can serve the request", () => {
		expect(getImageConstraintError("gpt-image-2", { ...base, n: 11 })).toMatch(
			/^Requested parameters are not supported for model gpt-image-2\. openai: .*\. azure: /,
		);
	});

	test("treats 512 as 0.5K on Google mappings", () => {
		const error = (model: string, size: string) =>
			getImageConstraintError(model, { ...base, size });
		for (const size of ["0.5K", "512"]) {
			expect(error("gemini-3.1-flash-image", size)).toBeUndefined();
			expect(error("google-ai-studio/gemini-3-pro-image", size)).toBe(
				`Requested parameters are not supported for google-ai-studio/gemini-3-pro-image. google-ai-studio: size ${size} is unsupported (supported resolutions: 1K, 2K, 4K).`,
			);
		}
	});

	test("keeps 512 as another provider's own size", () => {
		const mapping = {
			providerId: "fal-ai",
			externalId: "own-size",
			supportedImageResolutions: ["1K", "2K"],
		} as ProviderModelMapping;
		expect(
			getImageMappingConstraintReasons(mapping, { ...base, size: "512" }),
		).toEqual([]);
		expect(
			getImageMappingConstraintReasons(
				{ ...fixedSizes, supportedImageSizes: ["512"] },
				{ ...base, size: "512" },
			),
		).toEqual([]);
		expect(
			getImageMappingConstraintReasons(fixedSizes, { ...base, size: "512" }),
		).toEqual([
			"size 512 is unsupported (supported sizes: 1024x1024, 1536x1024)",
		]);
	});

	test("leaves unknown models to the chat handler", () => {
		expect(
			getImageConstraintError("not-a-model", { ...base, n: 99 }),
		).toBeUndefined();
	});
});
