import { describe, expect, it } from "vitest";

import { exceedsMaxPrice } from "./max-price.js";

import type { ProviderModelMapping } from "@llmgateway/models";

function mapping(overrides: Partial<ProviderModelMapping> = {}) {
	return {
		providerId: "openai",
		externalId: "test-model",
		inputPrice: "1e-6",
		outputPrice: "4e-6",
		...overrides,
	} as ProviderModelMapping;
}

describe("exceedsMaxPrice", () => {
	it("compares token rates in USD per million tokens, inclusive", () => {
		expect(exceedsMaxPrice(mapping(), { limits: { prompt: 1 } })).toBe(false);
		expect(exceedsMaxPrice(mapping(), { limits: { prompt: 0.99 } })).toBe(true);
		expect(exceedsMaxPrice(mapping(), { limits: { completion: "4" } })).toBe(
			false,
		);
		expect(exceedsMaxPrice(mapping(), { limits: { completion: 3.5 } })).toBe(
			true,
		);
	});

	it("ignores limits that are not set", () => {
		expect(exceedsMaxPrice(mapping(), { limits: {} })).toBe(false);
		expect(exceedsMaxPrice(mapping(), { limits: { request: 0 } })).toBe(false);
	});

	it("prices the context-length tier the prompt falls into", () => {
		const tiered = mapping({
			pricingTiers: [
				{
					name: "200K",
					upToTokens: 200_000,
					inputPrice: "1e-6",
					outputPrice: "4e-6",
				},
				{
					name: "1M",
					upToTokens: Infinity,
					inputPrice: "2e-6",
					outputPrice: "8e-6",
				},
			],
		});
		const limits = { prompt: 1.5 };
		expect(exceedsMaxPrice(tiered, { limits, promptTokens: 1000 })).toBe(false);
		expect(exceedsMaxPrice(tiered, { limits, promptTokens: 300_000 })).toBe(
			true,
		);
	});

	it("uses peak rates during peak hours", () => {
		const peak = mapping({
			peakPricing: {
				peak: { inputPrice: "2e-6", outputPrice: "8e-6" },
				offPeak: { inputPrice: "1e-6", outputPrice: "4e-6" },
				hoursUtc: [[8, 20]],
			},
		});
		const limits = { prompt: 1.5 };
		const at = (hour: number) => new Date(Date.UTC(2026, 0, 6, hour, 30)); // a Tuesday
		expect(exceedsMaxPrice(peak, { limits, now: at(10) })).toBe(true);
		expect(exceedsMaxPrice(peak, { limits, now: at(22) })).toBe(false);
	});

	it("scales token rates by a dearer requested service tier only", () => {
		const tiered = mapping({
			serviceTiers: ["flex", "priority"],
			serviceTierMultipliers: { flex: 0.5, priority: 2 },
		});
		const limits = { prompt: 1.5 };
		expect(exceedsMaxPrice(tiered, { limits, serviceTier: "priority" })).toBe(
			true,
		);
		expect(exceedsMaxPrice(tiered, { limits, serviceTier: "flex" })).toBe(
			false,
		);
		expect(
			exceedsMaxPrice(mapping(), { limits, serviceTier: "priority" }),
		).toBe(false);
	});

	it("checks per-request and per-image prices, counting unlisted ones as zero", () => {
		const image = mapping({
			requestPrice: "0.01",
			perImagePrice: { "1024x1024": "0.04", "2048x2048": "0.12" },
		});
		expect(exceedsMaxPrice(image, { limits: { request: 0.01 } })).toBe(false);
		expect(exceedsMaxPrice(image, { limits: { request: 0.005 } })).toBe(true);
		expect(exceedsMaxPrice(image, { limits: { image: 0.1 } })).toBe(true);
		expect(exceedsMaxPrice(image, { limits: { image: 0.12 } })).toBe(false);
		expect(exceedsMaxPrice(mapping(), { limits: { image: 0 } })).toBe(false);
	});
});
