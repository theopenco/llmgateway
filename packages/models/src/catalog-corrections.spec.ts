import { describe, expect, it } from "vitest";

import { models } from "./models.js";
import { expandAllProviderRegions } from "./region-helpers.js";

import type { ModelDefinition } from "./models.js";

function mapping(modelId: string, providerId: string, region?: string) {
	const model = (models as readonly ModelDefinition[]).find(
		(entry) => entry.id === modelId,
	)!;
	return expandAllProviderRegions(model.providers).find(
		(entry) => entry.providerId === providerId && entry.region === region,
	)!;
}

describe("documented catalogue corrections", () => {
	it("exposes the Beijing long-context window", () => {
		expect(mapping("qwen-plus", "alibaba", "cn-beijing").contextSize).toBe(
			1_000_000,
		);
	});
	it("prices Mistral Large 3 and keeps its tool support", () => {
		expect(mapping("mistral-large-2512", "mistral")).toMatchObject({
			contextSize: 262144,
			inputPrice: "0.5e-6",
			outputPrice: "1.5e-6",
			tools: true,
			maxTemperature: 1.5,
		});
	});
	it("prices mistral-large-latest as the Mistral Large 4 alias", () => {
		expect(mapping("mistral-large-latest", "mistral")).toMatchObject({
			contextSize: 1000000,
			inputPrice: "0.7e-6",
			outputPrice: "2.1e-6",
			reasoning: true,
			reasoningEfforts: ["low", "medium", "high"],
			tools: true,
			maxTemperature: 1.5,
		});
		// The alias never reports cache hits, so caching is not advertised.
		expect(
			mapping("mistral-large-latest", "mistral").cachedInputPrice,
		).toBeUndefined();
	});
	it.each([
		["glm-5.3", "0.32e-6", "0.085e-6", "2.8e-6"],
		["glm-5.3-flash", "0.1e-6", "0.026e-6", "0.4e-6"],
	])(
		"prices %s on inference.net",
		(model, inputPrice, cachedInputPrice, outputPrice) => {
			expect(mapping(model, "inference.net")).toMatchObject({
				inputPrice,
				cachedInputPrice,
				outputPrice,
			});
		},
	);
	it("lists glm-5.4 as an open-weight model", () => {
		const model = (models as readonly ModelDefinition[]).find(
			(entry) => entry.id === "glm-5.4",
		);
		expect(model?.openWeights).toBe(true);
	});
	it("models both MiniMax long-context price bands", () => {
		const provider = mapping("minimax-m3", "minimax");
		expect(provider.contextSize).toBe(1_000_000);
		expect(provider.pricingTiers).toHaveLength(2);
		expect(provider.pricingTiers?.[0]).toMatchObject({
			upToTokens: 512000,
			inputPrice: "0.3e-6",
		});
		expect(provider.pricingTiers?.[1]).toMatchObject({
			inputPrice: "0.6e-6",
			outputPrice: "2.4e-6",
		});
	});
	it.each([
		["muse-spark-1.3", "meta", true],
		["muse-spark-1.3-contributor", "meta-contributor", false],
	])(
		"limits max reasoning to the Standard tier and clamps temperature for %s",
		(model, provider, hasMax) => {
			// Meta offers max effort on the Standard tier only.
			expect(mapping(model, provider).reasoningEfforts?.includes("max")).toBe(
				hasMax,
			);
			// The API accepts up to 2, but never answers above 1.
			expect(mapping(model, provider).maxTemperature).toBe(1);
		},
	);
});
