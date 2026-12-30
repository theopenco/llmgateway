import { describe, expect, test } from "vitest";

import { openaiModels } from "./models/openai.js";

import type { ModelDefinition } from "./models.js";

// The calculator in OpenAI's image generation guide: a quality sets the grid of
// the long edge, the short edge scales with the aspect ratio, and GPT Image 2.6
// multiplies its two lowest qualities.
// https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
const GRIDS: Record<string, Record<string, number>> = {
	"gpt-image-2": { low: 16, medium: 48, high: 96 },
	"gpt-image-2.5": { low: 16, medium: 24, high: 48, xhigh: 64, max: 96 },
	"gpt-image-2.6": { low: 16, medium: 24, high: 48, xhigh: 64, max: 96 },
};
const MULTIPLIERS_2_6: Record<string, number> = { low: 4.2, medium: 3.3 };

function publishedTokens(family: string, quality: string, size: string) {
	const [width, height] = size.split("x").map(Number);
	const grid = GRIDS[family][quality];
	const scaled = (grid * Math.min(width, height)) / Math.max(width, height);
	const floor = Math.floor(scaled);
	const short =
		scaled - floor === 0.5 ? floor + (floor % 2) : Math.round(scaled);
	const area = width * height;
	const tokens = Math.ceil((grid * short * (2_000_000 + area)) / 4_000_000);
	return family === "gpt-image-2.6"
		? Math.ceil(tokens * (MULTIPLIERS_2_6[quality] ?? 1))
		: tokens;
}

const gptImageMappings = (openaiModels as readonly ModelDefinition[])
	.filter(({ id }) => id.startsWith("gpt-image-"))
	.flatMap(({ id, providers }) =>
		providers.map((provider) => ({
			key: `${provider.providerId}/${id}`,
			family: /^gpt-image-\d+(\.\d+)?/.exec(id)![0],
			provider,
		})),
	);

describe("GPT Image output token estimates", () => {
	test.each(gptImageMappings)(
		"$key covers every quality and size it lists",
		({ family, provider }) => {
			const qualities = (provider.supportedImageQualities ?? []).filter(
				(quality) => quality !== "auto",
			);
			const sizes = provider.supportedImageSizes ?? [];
			expect(qualities).toEqual(Object.keys(GRIDS[family]));
			expect(provider.imageOutputTokenEstimates).toEqual(
				Object.fromEntries(
					qualities.flatMap((quality) =>
						sizes.map((size) => [
							`${quality}/${size}`,
							publishedTokens(family, quality, size),
						]),
					),
				),
			);
		},
	);

	test("matches the prices OpenAI lists per image", () => {
		const { provider } = gptImageMappings.find(
			({ key }) => key === "openai/gpt-image-2",
		)!;
		const price = (tier: string) =>
			(
				(provider.imageOutputTokenEstimates?.[tier] ?? 0) *
				Number(provider.imageOutputPrice)
			).toFixed(3);
		expect(
			["low", "medium", "high"].map((quality) => [
				price(`${quality}/1024x1024`),
				price(`${quality}/1536x1024`),
			]),
		).toEqual([
			["0.006", "0.005"],
			["0.053", "0.041"],
			["0.211", "0.165"],
		]);
	});
});
