import { describe, expect, it } from "vitest";

import { models } from "@llmgateway/models";

import {
	FAL_IMAGE_SIZES,
	getModelImageConfig,
	imageSizeForModel,
	isFalImageModel,
} from "./image-generation-config.js";

import type { ProviderModelMapping } from "@llmgateway/models";

describe("getModelImageConfig", () => {
	it("uses pixel presets for models that require dimensions", () => {
		for (const model of ["qwen-image", "cogview-4", "muse-image"]) {
			const config = getModelImageConfig(model);
			expect(config.defaultSize).toBe("1024x1024");
			expect(
				config.availableSizes.every((size) => /^\d+x\d+$/.test(size)),
			).toBe(true);
		}
	});
	it("offers the priced fal size presets", () => {
		for (const model of [
			"flux-2-klein-4b",
			"fal-ai/flux-3-klein",
			"z-image-turbo",
			"fal-ai/recraft-v4.1-flash",
			"fal-ai/recraft-v4.1-flash-v2",
		]) {
			expect(isFalImageModel(model)).toBe(true);
			const config = getModelImageConfig(model);
			expect(config.usesPixelDimensions).toBe(true);
			expect(config.availableSizes).toEqual(FAL_IMAGE_SIZES);
			expect(config.defaultSize).toBe("1024x1024");
		}
		expect(isFalImageModel("flux-3-max")).toBe(false);
	});
	it("offers FLUX 3.1 Image resolution tiers and its aspect ratios", () => {
		const config = getModelImageConfig("fal-ai/flux-3.1-image");
		expect(isFalImageModel("fal-ai/flux-3.1-image")).toBe(false);
		expect(config.usesPixelDimensions).toBe(false);
		expect(config.availableSizes).toEqual(["1K", "2K", "4K"]);
		expect(config.defaultSize).toBe("1K");
		const mapping = models
			.find((model) => model.id === "flux-3.1-image")
			?.providers.find((p) => p.providerId === "fal-ai") as
			ProviderModelMapping | undefined;
		expect(mapping?.supportedImageResolutions).toEqual(config.availableSizes);
		expect([...(config.supportedAspectRatios ?? [])].sort()).toEqual(
			[...(mapping?.supportedAspectRatios ?? [])].sort(),
		);
	});
	it("prices every fal size preset in the catalogue", () => {
		const falImageModels = models.filter((model) =>
			model.providers.some(
				(p) =>
					p.providerId === "fal-ai" &&
					(p as ProviderModelMapping).imageGenerations === true &&
					!(p as ProviderModelMapping).supportedImageResolutions,
			),
		);
		expect(falImageModels.map((model) => model.id).sort()).toEqual([
			"flux-2-klein-4b",
			"flux-3-klein",
			"recraft-v4.1-flash",
			"recraft-v4.1-flash-v2",
			"z-image-turbo",
		]);
		// Either one flat price, or a price for every preset plus a "default"
		// equal to the 1024x1024 size the gateway sends when none is requested.
		for (const model of falImageModels) {
			expect(isFalImageModel(model.id)).toBe(true);
			const prices =
				(model.providers[0] as ProviderModelMapping).perImagePrice ?? {};
			if (Object.keys(prices).length === 1) {
				expect(Object.keys(prices)).toEqual(["default"]);
				continue;
			}
			expect(Object.keys(prices).sort()).toEqual(
				[...FAL_IMAGE_SIZES, "default"].sort(),
			);
			expect(prices.default).toBe(prices["1024x1024"]);
		}
	});
	it("offers canvas shapes and no format choice for SVG-only models", () => {
		for (const model of ["arrow-2.5", "quiver/arrow-2.5-telos"]) {
			const config = getModelImageConfig(model);
			expect(config.svgOnly).toBe(true);
			expect(config.supportsSvgOutput).toBe(false);
			expect(config.usesPixelDimensions).toBe(true);
			expect(config.availableSizes).toContain(config.defaultSize);
			expect(config.defaultQuality).toBe("auto");
			expect(config.maxInputImages).toBe(14);
		}
		expect(getModelImageConfig("gpt-image-2.6-flare").svgOnly).toBe(false);
	});
	it("allows up to 10 reference images for Qwen Image 2.1", () => {
		for (const model of [
			"alibaba/qwen-image-2.1-pro",
			"alibaba/qwen-image-2.1-turbo",
		]) {
			const config = getModelImageConfig(model);
			expect(config.maxInputImages).toBe(10);
			expect(config.defaultSize).toBe("1024x1024");
		}
	});
	it("offers the catalogue's Qwen Image 3.5 size presets", () => {
		const mapping = models
			.find((model) => model.id === "qwen-image-3.5")
			?.providers.find((p) => p.providerId === "alibaba") as
			ProviderModelMapping | undefined;
		for (const model of ["qwen-image-3.5", "alibaba/qwen-image-3.5"]) {
			const config = getModelImageConfig(model);
			expect(config.usesPixelDimensions).toBe(true);
			expect(config.availableSizes).toEqual(mapping?.supportedImageSizes);
			expect(config.defaultSize).toBe("1024x1024");
			expect(config.maxInputImages).toBe(10);
			expect(config.maxImageCount).toBe(mapping?.maxImagesPerRequest);
			expect(config.maxImagesPerCall).toBe(mapping?.maxImagesPerRequest);
			expect(config.attachmentsAreEdits).toBe(true);
		}
	});
	it.each([
		["gemini-nano-banana-3", "1024x1024", "auto", "1K", "1:1"],
		["gemini-nano-banana-3", "1536x1024", "auto", "1K", "3:2"],
		["gemini-nano-banana-3", "928x1664", "auto", "1K", "9:16"],
		["gemini-nano-banana-3", "2688x1536", "auto", "2K", "16:9"],
		["gemini-nano-banana-3", "2K", "3:2", "2K", "3:2"],
		["wan-2-7-image", "8K", "auto", "2K", undefined],
		["qwen-image-3.5", "1K", "auto", "1024x1024", undefined],
		["qwen-image-3.5", "1K", "16:9", "1664x928", undefined],
		["qwen-image-3.5", "2K", "9:16", "1536x2688", undefined],
		["qwen-image-3.5", "4K", "1:1", "2048x2048", undefined],
		["qwen-image-3.5", "2560x1440", "auto", "2688x1536", undefined],
		["qwen-image-3.5", "1536x1024", "auto", "1536x1024", undefined],
		["qwen-image-3.5", "auto", "auto", undefined, undefined],
	] as const)(
		"sizes %s for %s at %s",
		(model, size, aspectRatio, image_size, aspect_ratio) => {
			expect(imageSizeForModel(model, size, aspectRatio)).toEqual({
				...(image_size && { image_size }),
				...(aspect_ratio && { aspect_ratio }),
			});
		},
	);
	it("offers four images where the catalogue has no higher limit", () => {
		for (const model of [
			"gemini-3-pro-image",
			"seedream-5-5",
			"wan-2-7-image",
			"unknown-image",
		]) {
			const config = getModelImageConfig(model);
			expect(config.maxImageCount).toBe(4);
			expect(config.maxImagesPerCall).toBeUndefined();
			expect(config.attachmentsAreEdits).toBe(false);
		}
	});
	it("offers Wan 2.7 Image resolution tiers and 9 input images", () => {
		for (const model of ["wan-2-7-image", "alibaba/wan-2-7-image"]) {
			const config = getModelImageConfig(model);
			expect(config.usesPixelDimensions).toBe(false);
			expect(config.availableSizes).toEqual(["1K", "2K"]);
			expect(config.defaultSize).toBe("2K");
			expect(config.maxInputImages).toBe(9);
		}
		expect(
			getModelImageConfig("alibaba/wan-2-7-image-pro").availableSizes,
		).toEqual(["1K", "2K", "4K"]);
	});
	it("offers MiniMax H3 Image area tiers, 1:3-3:1 ratios and 16 input images", () => {
		const config = getModelImageConfig("minimax/minimax-h3-image");
		expect(config.availableSizes).toEqual(["1K", "2K", "4K"]);
		expect(config.defaultSize).toBe("1K");
		expect(config.maxInputImages).toBe(16);
		expect(config.supportedAspectRatios).toContain("21:9");
		expect(config.supportedAspectRatios).not.toContain("4:1");
	});
	it("offers the catalogue's Muse Image 2 size presets", () => {
		const mapping = models
			.find((model) => model.id === "muse-image-2.0")
			?.providers.find((p) => p.providerId === "meta") as
			ProviderModelMapping | undefined;
		const config = getModelImageConfig("meta/muse-image-2.0");

		expect(config.availableSizes).toEqual(mapping?.supportedImageSizes);
		expect(config.maxInputImages).toBe(10);
		expect(getModelImageConfig("meta/muse-image-1.0").availableSizes).toEqual([
			"1024x1024",
			"1024x1536",
			"1536x1024",
		]);
	});
	it("exposes the cheapest supported image options", () => {
		const gptImage = getModelImageConfig("openai/gpt-image-2");
		const grok = getModelImageConfig("xai/grok-imagine-image-2-0");
		const gemini = getModelImageConfig(
			"google-ai-studio/gemini-3.1-flash-image",
		);

		expect(gptImage.availableSizes).toContain("1024x1024");
		expect(gptImage.availableQualities).toContain("low");
		expect(grok.availableSizes[0]).toBe("1K");
		expect(grok.availableQualities[0]).toBe("low");
		expect(gemini.availableSizes[0]).toBe("0.5K");
		expect(gemini.maxInputImages).toBe(14);
	});

	it("exposes moderation only for GPT Image models", () => {
		const gptImage = getModelImageConfig("openai/gpt-image-2.5-flare");
		const gemini = getModelImageConfig(
			"google-ai-studio/gemini-3.1-flash-image",
		);

		expect(gptImage.supportsModeration).toBe(true);
		expect(gptImage.availableModerations).toEqual(["auto", "low"]);
		expect(gptImage.defaultModeration).toBe("auto");
		expect(gemini.supportsModeration).toBe(false);
		expect(gemini.availableModerations).toEqual([]);
		expect(gemini.defaultModeration).toBeUndefined();
	});

	it("offers 1K–4K and 14 reference images for Nano Banana 2.1", () => {
		const config = getModelImageConfig(
			"google-ai-studio/gemini-nano-banana-2.1",
		);

		expect(config.availableSizes).toEqual(["1K", "2K", "4K"]);
		expect(config.defaultSize).toBe("1K");
		expect(config.maxInputImages).toBe(14);
	});

	it("offers 1K–8K and 14 reference images for Nano Banana 3", () => {
		const config = getModelImageConfig("google-ai-studio/gemini-nano-banana-3");

		expect(config.availableSizes).toEqual(["1K", "2K", "4K", "8K"]);
		expect(config.defaultSize).toBe("1K");
		expect(config.maxInputImages).toBe(14);
	});

	it("offers only 1K for Gemini 2.5 Flash Image", () => {
		const config = getModelImageConfig("google-vertex/gemini-2.5-flash-image");

		expect(config.availableSizes).toEqual(["1K"]);
		expect(config.defaultSize).toBe("1K");
	});
});
