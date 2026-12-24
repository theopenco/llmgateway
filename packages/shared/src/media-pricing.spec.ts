import { describe, expect, it, test } from "vitest";

import { models } from "@llmgateway/models";

import {
	describeUnlistedImages,
	describeVideoLimits,
	estimateMediaCost,
	formatMediaPrice,
	formatVideoLengths,
	getMediaPriceDigits,
	getMediaPriceRange,
	getMediaPricing,
	getMediaSpecs,
	getVideoInputLengths,
	pickMediaMappingFields,
} from "./media-pricing.js";
import { videoPerSecondPriceKeys } from "./video-generation-config.js";

import type { MediaPricing, MediaPricingMapping } from "./media-pricing.js";
import type { ModelDefinition } from "@llmgateway/models";

function catalogueMapping(modelId: string, providerId?: string) {
	const model = (models as readonly ModelDefinition[]).find(
		({ id }) => id === modelId,
	);
	const provider = model?.providers.find(
		(candidate) => !providerId || candidate.providerId === providerId,
	);
	if (!model || !provider) {
		throw new Error(`Missing mapping: ${providerId ?? "any"}/${modelId}`);
	}
	return { mapping: { ...provider, modelId }, output: model.output };
}

function cataloguePricing(modelId: string, providerId?: string): MediaPricing {
	const { mapping, output } = catalogueMapping(modelId, providerId);
	const pricing = getMediaPricing(mapping, output);
	if (!pricing) {
		throw new Error(`No media pricing: ${modelId}`);
	}
	return pricing;
}

/** Row label to prices, in column order. */
function grid(pricing: MediaPricing): Record<string, (number | null)[]> {
	return Object.fromEntries(
		pricing.rows.map((row) => [
			row.label,
			row.prices.map((price) =>
				price ? Number(price.price.toFixed(6)) : null,
			),
		]),
	);
}

function clipCost(
	pricing: MediaPricing,
	rowId: string,
	columnId: string,
	request: Parameters<typeof estimateMediaCost>[2],
) {
	const row = pricing.rows.find(({ id }) => id === rowId);
	return row && estimateMediaCost(pricing, { row, columnId }, request);
}

const video = (
	overrides: Partial<MediaPricingMapping>,
): MediaPricingMapping => ({
	modelId: "clip-1",
	providerId: "acme",
	supportedVideoSizes: ["1280x720", "1920x1080"],
	supportedVideoDurationsSeconds: [5, 10],
	supportsVideoAudio: true,
	supportsVideoWithoutAudio: true,
	...overrides,
});

const image = (
	overrides: Partial<MediaPricingMapping>,
): MediaPricingMapping => ({
	modelId: "still-1",
	providerId: "acme",
	inputPrice: "0",
	outputPrice: "0",
	...overrides,
});

describe("videoPerSecondPriceKeys", () => {
	it("tries the reference-video, audio, then plain rate at each resolution", () => {
		expect(videoPerSecondPriceKeys(["1080p", "default"], true, true)).toEqual([
			"1080p_video_input",
			"default_video_input",
			"1080p_audio",
			"default_audio",
			"1080p",
			"default",
		]);
		expect(videoPerSecondPriceKeys(["720p"], false)).toEqual([
			"720p_video",
			"720p",
		]);
		expect(videoPerSecondPriceKeys(["720p"], null)).toEqual(["720p"]);
	});
});

describe("video price table", () => {
	it("splits audio once any resolution prices it differently", () => {
		const pricing = cataloguePricing("kling-v3-0-omni");
		expect(pricing.columns.map(({ id }) => id)).toEqual([
			"audio",
			"silent",
			"video_input",
		]);
		expect(grid(pricing)).toEqual({
			"720p": [0.112, 0.084, 0.126],
			"1080p": [0.14, 0.112, 0.168],
			// Reference inputs stop at 1080p, so 4K has no such rate.
			"4K": [0.42, 0.42, null],
		});
	});

	it("keeps one column when audio never changes the price", () => {
		const pricing = getMediaPricing(
			video({ perSecondPrice: { "720p": "0.1", "1080p": "0.2" } }),
			["video"],
		)!;
		expect(pricing.columns).toHaveLength(1);
		expect(pricing.columns[0].detail).toBe("Audio on or off");
		expect(grid(pricing)).toEqual({ "720p": [0.1], "1080p": [0.2] });
	});

	it("names what a single-option model does with audio", () => {
		const detail = (mapping: Partial<MediaPricingMapping>) =>
			getMediaPricing(video({ perSecondPrice: { default: "1" }, ...mapping }), [
				"video",
			])?.columns[0].detail;
		expect(detail({ supportsVideoWithoutAudio: false })).toBe("Audio included");
		expect(detail({ supportsVideoAudio: false })).toBe("Silent video");
	});

	it("falls back to the default rate where a resolution has none", () => {
		expect(grid(cataloguePricing("veo-3.1-generate-preview"))).toEqual({
			"720p": [0.4, 0.2],
			"1080p": [0.4, 0.2],
			"4K": [0.6, 0.4],
		});
	});

	it("limits clip lengths to what each resolution serves", () => {
		const { rows } = cataloguePricing("minimax-hailuo-2-3");
		expect(rows.map(({ label, seconds }) => [label, seconds])).toEqual([
			["720p", [6, 10]],
			["768p", [6, 10]],
			["1080p", [6]],
		]);
	});

	it.each([
		["minimax-hailuo-2-3", ["At 1080p, clips are 6 seconds long."]],
		["luma-ray-3-2", ["With a first frame, clips are 5 seconds long."]],
		[
			"veo-3.1-generate-preview",
			[
				"With a first frame, clips are 4, 6 or 8 seconds long.",
				"With reference images, clips are 8 seconds long.",
			],
		],
		[
			"kling-v3-0-omni",
			[
				"Reference inputs work at 720p and 1080p only.",
				"With a reference video, up to 4 reference images fit.",
			],
		],
		["seedance-2-5", []],
		["veed-fabric-1-0", []],
		["gemini-3-pro-image", []],
	])("states the clip limits of %s", (modelId, expected) => {
		expect(
			describeVideoLimits(
				catalogueMapping(modelId).mapping,
				cataloguePricing(modelId),
			),
		).toEqual(expected);
	});

	it("ignores discounts, which video jobs are billed without", () => {
		const { rows, inputImage } = getMediaPricing(
			video({
				perSecondPrice: { default: "0.2" },
				imageInputPrice: "0.01",
				discount: "0.25",
			}),
			["video"],
		)!;
		expect(rows[0].prices[0]).toEqual({ list: 0.2, price: 0.2 });
		expect(inputImage?.price).toEqual({ list: 0.01, price: 0.01 });
	});

	it("narrows clip lengths for requests with images", () => {
		const lengths = (modelId: string, mode: "frames" | "reference") =>
			getVideoInputLengths(catalogueMapping(modelId).mapping, mode);
		expect(lengths("luma-ray-3-2", "frames")).toEqual([5]);
		expect(lengths("luma-ray-3-2", "reference")).toEqual([]);
		expect(lengths("veo-3.1-generate-preview", "frames")).toEqual([4, 6, 8]);
		expect(lengths("veo-3.1-generate-preview", "reference")).toEqual([8]);
	});

	it("returns null instead of a free table when nothing is priced", () => {
		expect(getMediaPricing(video({}), ["video"])).toBeNull();
		expect(
			getMediaPricing(video({ perSecondPrice: { default: "NaN" } }), ["video"]),
		).toBeNull();
		expect(
			getMediaPricing(video({ perSecondPrice: { default: "1" } }), ["text"]),
		).toBeNull();
	});
});

// https://docs.byteplus.com/docs/modelark/model-pricing, "Billing examples":
// 16:9 clips of 5 seconds at list price.
describe("Seedance token billing", () => {
	const official = {
		"seedance-2-5": {
			"480p": [0.514, 0.553, 2.152],
			"720p": [1.156, 1.244, 4.838],
			"1080p": [2.843, 3.062, 11.907],
			"4k": [4.568, 5.074, 19.732],
		},
		"seedance-2-6": {
			"720p": [1.264, 1.361, 5.292],
			"1080p": [3.11, 3.368, 13.098],
			"4k": [5.054, 5.599, 21.773],
		},
	};

	for (const [modelId, tiers] of Object.entries(official)) {
		test.each(Object.entries(tiers))(
			`${modelId} at %s matches the published examples`,
			(rowId, [withoutVideo, shortReference, longReference]) => {
				const pricing = cataloguePricing(modelId);
				const cost = (columnId: string, inputVideoSeconds?: number) =>
					clipCost(pricing, rowId, columnId, { seconds: 5, inputVideoSeconds })
						?.total;
				expect(cost("audio")).toBeCloseTo(withoutVideo, 3);
				// 2 to 4 seconds of input all cost the provider's minimum.
				expect(cost("video_input", 2)).toBeCloseTo(shortReference, 3);
				expect(cost("video_input", 4)).toBeCloseTo(shortReference, 3);
				expect(cost("video_input", 30)).toBeCloseTo(longReference, 3);
			},
		);
	}

	it("exposes the exact token rates behind the estimates", () => {
		const { rows, estimated } = cataloguePricing("seedance-2-5");
		expect(estimated).toBe(true);
		expect(
			rows.map(({ id, tokenPrices }) => [
				id,
				tokenPrices?.map((price) => price?.price),
			]),
		).toEqual([
			["480p", [10.7, 6.4]],
			["720p", [10.7, 6.4]],
			["1080p", [11.7, 7]],
			["4k", [4.7, 2.9]],
		]);
	});

	it("leaves reference-video rates out of the headline range", () => {
		const range = getMediaPriceRange(cataloguePricing("seedance-2-5"));
		expect(range?.min).toBeCloseTo(0.1028, 4);
		expect(range?.max).toBeCloseTo(0.91368, 5);
	});
});

describe("image price table", () => {
	it("crosses quality with resolution", () => {
		const pricing = cataloguePricing("grok-imagine-image-2-0");
		expect(pricing.columns.map(({ label }) => label)).toEqual([
			"Low quality",
			"Medium quality",
		]);
		expect(grid(pricing)).toEqual({ "1K": [0.04, 0.06], "2K": [0.06, 0.08] });
	});

	it("folds a portrait size into its landscape twin only at the same price", () => {
		const tiers = (portrait: string) =>
			getMediaPricing(
				image({
					perImagePrice: {
						default: "0.01",
						"2048x2048": "0.04",
						"1024x1536": portrait,
						"1536x1024": "0.02",
					},
				}),
				["image"],
			)!.rows.map(({ label, detail }) => [label, detail]);
		expect(tiers("0.02")).toEqual([
			["1536×1024", "or 1024×1536"],
			["2048×2048", null],
		]);
		expect(tiers("0.03")).toEqual([
			["1024×1536", null],
			["1536×1024", null],
			["2048×2048", null],
		]);
	});

	it("shows a flat request price as one row for any size", () => {
		const pricing = cataloguePricing("seedream-5-0-flash");
		expect(pricing.rows).toMatchObject([
			{ label: "Any size", detail: "1K to 2K", prices: [{ price: 0.018 }] },
		]);
	});

	it("discounts prices and keeps the list price", () => {
		const { rows, inputImage, unsizedPrice } = getMediaPricing(
			image({
				perImagePrice: { "1K": "0.2", default: "0.4" },
				perInputImagePrice: "0.01",
				discount: "0.25",
			}),
			["image"],
		)!;
		expect(rows[0].prices[0]).toEqual({ list: 0.2, price: 0.15 });
		expect(inputImage?.price).toEqual({ list: 0.01, price: 0.0075 });
		expect(unsizedPrice?.price).toBeCloseTo(0.3, 10);
	});

	it("keeps the rules for requests without a listed size", () => {
		const { unsizedPrice, areaPrices } = cataloguePricing("seedream-5-0-pro");
		expect(unsizedPrice?.price).toBe(0.09);
		expect(
			areaPrices.map(({ upToPixels, price }) => [upToPixels, price.price]),
		).toEqual([
			[2_610_000, 0.045],
			[4_630_000, 0.09],
		]);
		// A lone default tier is already the table's only row.
		expect(cataloguePricing("seedream-5-0-flash").unsizedPrice).toBeNull();
	});

	it("charges reference images after the free ones", () => {
		const pricing = cataloguePricing("seedream-5-0-pro");
		const total = (inputImages: number) =>
			clipCost(pricing, "2K", "image", { inputImages, count: 10 })?.total;
		expect(total(1)).toBeCloseTo(0.9, 10);
		expect(total(4)).toBeCloseTo(0.99, 10);
	});

	it("scales token prices with the service tier, never flat ones", () => {
		const perImage = (mapping: MediaPricingMapping) =>
			getMediaPricing(mapping, ["image"], 0.5)?.rows[0].prices[0]?.price;
		expect(
			perImage(
				image({
					imageOutputPrice: "60e-6",
					imageOutputTokensByResolution: { "1K": 1000 },
				}),
			),
		).toBeCloseTo(0.03, 10);
		expect(perImage(image({ perImagePrice: { default: "0.06" } }))).toBe(0.06);
		expect(perImage(image({ requestPrice: "0.06" }))).toBe(0.06);
	});

	it("lists cached text and cached image input as separate rates", () => {
		const rates = (overrides: Partial<MediaPricingMapping>) =>
			getMediaPricing(
				image({
					cachedInputPrice: "1.25e-6",
					imageInputPrice: "8e-6",
					imageOutputPrice: "30e-6",
					...overrides,
				}),
				["image"],
			)!.tokenRates.map(({ label, price }) => [label, price.price]);
		expect(rates({ cachedImageInputPrice: "2e-6" })).toEqual([
			["Cached text input", 1.25],
			["Image input", 8],
			["Cached image input", 2],
			["Image output", 30],
		]);
		// Without its own rate, cached image input bills at the shared one.
		expect(rates({})).toContainEqual(["Cached input", 1.25]);
	});

	it("says when the text rate also covers reference images", () => {
		const label = (modelId: string) =>
			cataloguePricing(modelId).tokenRates.find(({ id }) => id === "text_input")
				?.label;
		expect(label("gemini-2.5-flash-image")).toBe("Text and image input");
		// Declares vision, but no reference image limit.
		expect(label("gemini-2.5-flash-image-preview")).toBe(
			"Text and image input",
		);
		expect(label("gemini-3-pro-image")).toBe("Text input");
	});

	it.each([
		[
			"seedream-5-5",
			[
				"Without a size, an image costs at most $0.035.",
				"Custom sizes are priced by area: $0.02 up to 2.61 megapixels and $0.035 up to 4.63 megapixels.",
			],
		],
		["minimax-h3-image", ["Without a size, an image costs the same as at 4K."]],
		[
			"grok-imagine-image-2-0",
			[
				"Without a quality, an image is rendered and billed at medium. Without a size, at 1K.",
			],
		],
		[
			"gpt-image-2.6-flare",
			[
				"Without a size or quality, the provider picks them.",
				"SVG output also bills the tokens of the model that writes the SVG, at that model's rates.",
			],
		],
		["hy-image-v3.5-preview", ["Larger sizes use more tokens and cost more."]],
		["gemini-2.5-flash-image", []],
		["seedream-5-0-flash", []],
		["seedance-2-5", []],
	])("says what %s costs beyond the listed sizes", (modelId, expected) => {
		expect(
			describeUnlistedImages(
				catalogueMapping(modelId).mapping,
				cataloguePricing(modelId),
			),
		).toEqual(expected);
	});

	it("does not call a metered default size any size", () => {
		const { rows } = cataloguePricing("hy-image-v3.5-preview");
		expect(rows).toMatchObject([
			{
				label: "Default size",
				detail: "20,000 tokens",
				prices: [{ price: 0.032 }],
			},
		]);
	});

	it("knows the size a metered provider defaults to", () => {
		expect(
			cataloguePricing("minimax-h3-image").unsizedPrice?.price,
		).toBeCloseTo(0.0623, 4);
		expect(
			cataloguePricing("gemini-3-pro-image").unsizedPrice?.price,
		).toBeCloseTo(0.1344, 4);
	});

	it("lists token rates alone when no image size is known", () => {
		const pricing = getMediaPricing(
			image({ inputPrice: "5e-6", imageOutputPrice: "30e-6" }),
			["image"],
		)!;
		expect(pricing.rows).toEqual([]);
		expect(
			pricing.tokenRates.map(({ id, price }) => [id, price.price]),
		).toEqual([
			["text_input", 5],
			["image_output", 30],
		]);
		expect(getMediaPriceRange(pricing)).toBeNull();
	});
});

describe("formatting", () => {
	it("shows list prices exactly and estimates without false precision", () => {
		expect(getMediaPriceDigits(cataloguePricing("kling-v4-5-preview"))).toBe(5);
		expect(getMediaPriceDigits(cataloguePricing("wan-3-0-video"))).toBe(2);
		expect(getMediaPriceDigits(cataloguePricing("seedance-2-5"))).toBe(3);
		expect(formatMediaPrice(0.4)).toBe("$0.40");
		expect(formatMediaPrice(0.4, 3, true)).toBe("$0.400");
	});

	test.each([
		[[], null],
		[[6], "6 s"],
		[[5, 10], "5 or 10 s"],
		[[4, 6, 8, 10], "4, 6, 8 or 10 s"],
		[[3, 4, 5], "3–5 s"],
		[[6, 8, 10, 12, 15], "6, 8, 10, 12 or 15 s"],
	])("clip lengths %j read as %s", (seconds, expected) => {
		expect(formatVideoLengths(seconds)).toBe(expected);
	});
});

describe("getMediaSpecs", () => {
	it("lists what a request can carry", () => {
		const { mapping } = catalogueMapping("seedance-2-5");
		expect(
			getMediaSpecs(mapping, cataloguePricing("seedance-2-5")).map(
				({ label }) => label,
			),
		).toEqual([
			"4–30 s or auto",
			"Audio on or off",
			"First and last frame",
			"30 reference images",
			"Reference video",
			"Reference audio",
			"480p drafts",
		]);
	});
});

describe("pickMediaMappingFields", () => {
	it("omits undeclared fields so text models carry none", () => {
		const { mapping } = catalogueMapping("gpt-4o-mini");
		expect(pickMediaMappingFields(mapping)).toEqual({});
		expect(pickMediaMappingFields(null)).toEqual({});
		expect(
			pickMediaMappingFields(catalogueMapping("seedream-5-0-pro").mapping),
		).toMatchObject({ perInputImagePrice: "0.003", freeInputImages: 1 });
	});
});

// An image or video model without a price here renders as free.
describe("catalogue coverage", () => {
	const [svgOnlyMappings, mediaMappings] = [true, false].map((svgOnly) =>
		(models as readonly ModelDefinition[]).flatMap((model) =>
			model.output?.some((kind) => kind === "image" || kind === "video")
				? model.providers
						.filter((provider) => Boolean(provider.svgOnly) === svgOnly)
						.map((provider) => ({
							key: `${provider.providerId}/${model.id}`,
							mapping: { ...provider, modelId: model.id },
							output: model.output,
						}))
				: [],
		),
	);

	// They write SVG as text, so the page prices them like any text model.
	it.each(svgOnlyMappings)(
		"$key bills text tokens, not images",
		({ mapping, output }) => {
			expect(getMediaPricing(mapping, output)).toBeNull();
			expect(Number(mapping.outputPrice)).toBeGreaterThan(0);
		},
	);

	// A price field the tables ignore would leave a charge off the page.
	it.each(mediaMappings)(
		"$key shows every price it declares",
		({ mapping }) => {
			const shown = new Set([
				"inputPrice",
				"outputPrice",
				"cachedInputPrice",
				"requestPrice",
				"imageInputPrice",
				"cachedImageInputPrice",
				"imageOutputPrice",
				"perImagePrice",
				"perImagePriceByPixels",
				"perInputImagePrice",
				"perSecondPrice",
				"videoOutputPrice",
				"webSearchPrice",
			]);
			expect(
				Object.entries(mapping)
					.filter(([key, value]) => /price/i.test(key) && value !== undefined)
					.map(([key]) => key)
					.filter((key) => !shown.has(key)),
			).toEqual([]);
		},
	);

	it.each(mediaMappings)("$key has a positive price", ({ mapping, output }) => {
		const pricing = getMediaPricing(mapping, output);
		expect(pricing).not.toBeNull();
		const prices = [
			...pricing!.rows.flatMap((row) => row.prices),
			...pricing!.tokenRates.map(({ price }) => price),
		].filter((price) => price !== null);
		expect(prices.length).toBeGreaterThan(0);
		for (const { price } of prices) {
			expect(price).toBeGreaterThan(0);
			expect(Number.isFinite(price)).toBe(true);
		}
	});
});
