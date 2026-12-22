import { describe, expect, it } from "vitest";

import { models } from "@llmgateway/models";
import { getMediaPricing } from "@llmgateway/shared/media-pricing";

import { calculateCosts } from "./costs.js";

import type { ModelDefinition } from "@llmgateway/models";

const DISCOUNT = "0.2";

const mappings = (models as readonly ModelDefinition[]).flatMap((model) =>
	model.output?.includes("image") && !model.output.includes("video")
		? model.providers
				// SVG-only models bill the text tokens they write.
				.filter(({ svgOnly }) => !svgOnly)
				.map((provider) => ({
					key: `${provider.providerId}/${model.id}`,
					model,
					provider,
				}))
		: [],
);

// Model pages show these prices: each must equal the bill for that request.
describe("image price tables against billing", () => {
	it.each(mappings)(
		"$key bills what its table shows",
		async ({ model, provider }) => {
			const pricing = getMediaPricing(
				{ ...provider, modelId: model.id, discount: DISCOUNT },
				model.output,
			)!;
			const tokenCounts = provider.perImagePrice
				? undefined
				: (provider.imageOutputTokensByResolution ??
					provider.imageOutputTokenEstimates);
			const bill = async (request: {
				size?: string;
				quality?: string;
				tokens?: number;
				inputImages?: number;
			}) => {
				const { totalCost } = await calculateCosts(
					model.id,
					provider.providerId,
					null,
					0,
					request.tokens ?? 0,
					null,
					undefined,
					null,
					1,
					request.size,
					request.inputImages ?? 0,
					null,
					null,
					request.quality,
					null,
					request.tokens ?? null,
					{
						effectiveDiscount: {
							discount: DISCOUNT,
							source: "global_provider",
						},
					},
				);
				return totalCost;
			};

			for (const row of pricing.rows) {
				for (const [index, price] of row.prices.entries()) {
					const { id } = pricing.columns[index];
					const quality = id === "image" ? undefined : id;
					const cost = await bill({
						size: row.id === "default" ? undefined : row.id,
						quality,
						tokens: tokenCounts?.[quality ? `${quality}/${row.id}` : row.id],
					});
					expect(price?.price, `${id} ${row.id}`).toBeCloseTo(cost ?? 0, 9);
				}
			}
			if (pricing.unsizedPrice) {
				expect(pricing.unsizedPrice.price).toBeCloseTo(
					(await bill({ tokens: tokenCounts?.default })) ?? 0,
					9,
				);
			}
			for (const { upToPixels, price } of pricing.areaPrices) {
				const side = Math.floor(Math.sqrt(upToPixels));
				expect(price.price).toBeCloseTo(
					(await bill({ size: `${side}x${side}` })) ?? 0,
					9,
				);
			}
			if (pricing.inputImage && !pricing.inputImage.estimated) {
				const { free, price } = pricing.inputImage;
				const [row] = pricing.rows;
				const size = row.id === "default" ? undefined : row.id;
				for (const inputImages of [1, 3]) {
					const extra = Math.max(0, inputImages - free) * price.price;
					expect((row.prices[0]?.price ?? 0) + extra).toBeCloseTo(
						(await bill({ size, inputImages })) ?? 0,
						9,
					);
				}
			}
		},
	);
});
