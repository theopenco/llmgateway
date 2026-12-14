import { describe, expect, it } from "vitest";

import { isModelTrulyFree, isZeroCostModel } from "./is-model-truly-free.js";

import type { ModelDefinition, ProviderModelMapping } from "@llmgateway/models";

function provider(
	overrides: Partial<ProviderModelMapping> = {},
): ProviderModelMapping {
	return {
		providerId: "test",
		externalId: "test-model",
		streaming: true,
		inputPrice: "0",
		outputPrice: "0",
		...overrides,
	} as ProviderModelMapping;
}

function model(
	overrides: Partial<ModelDefinition> & {
		providers?: ProviderModelMapping[];
	},
): ModelDefinition {
	return { id: "test-model", ...overrides } as unknown as ModelDefinition;
}

describe("isZeroCostModel", () => {
	it("accepts a free model whose every mapping charges nothing", () => {
		expect(
			isZeroCostModel(model({ free: true, providers: [provider()] })),
		).toBe(true);
	});

	it("accepts a zero-priced model that is not flagged free", () => {
		expect(isZeroCostModel(model({ providers: [provider()] }))).toBe(true);
	});

	it("refuses a model that charges per image", () => {
		expect(
			isZeroCostModel(
				model({
					free: true,
					providers: [provider({ perImagePrice: { "1024x1024": "40" } })],
				}),
			),
		).toBe(false);
	});

	it("refuses a model that charges per output image token", () => {
		expect(
			isZeroCostModel(
				model({ providers: [provider({ imageOutputPrice: "1.6e-6" })] }),
			),
		).toBe(false);
	});

	it("refuses a model that charges for one-hour cache writes", () => {
		expect(
			isZeroCostModel(
				model({
					providers: [
						provider({
							cacheWriteInputPrice1h: "1e-6",
						} as Partial<ProviderModelMapping>),
					],
				}),
			),
		).toBe(false);
	});

	it("refuses a model whose pricing tier charges", () => {
		expect(
			isZeroCostModel(
				model({
					providers: [
						provider({
							pricingTiers: [
								{
									name: "long",
									upToTokens: 1_000_000,
									inputPrice: "1e-6",
									outputPrice: "2e-6",
								},
							],
						} as Partial<ProviderModelMapping>),
					],
				}),
			),
		).toBe(false);
	});

	it("refuses a router placeholder such as auto", () => {
		expect(
			isZeroCostModel(
				model({ providers: [provider({ providerId: "llmgateway" })] }),
			),
		).toBe(false);
	});

	it("refuses a served mapping that charges even if the model lists none", () => {
		expect(
			isZeroCostModel(
				model({ providers: [provider()] }),
				provider({ providerId: "other", inputPrice: "1e-6" }),
			),
		).toBe(false);
	});

	it("refuses a zero-priced mapping with a paid fallback behind it", () => {
		expect(
			isZeroCostModel(
				model({
					providers: [
						provider(),
						provider({ inputPrice: "0.1e-6", outputPrice: "0.4e-6" }),
					],
				}),
			),
		).toBe(false);
	});

	it("ignores a mapping the catalog has retired", () => {
		expect(
			isZeroCostModel(
				model({
					providers: [
						provider(),
						provider({
							inputPrice: "0.1e-6",
							outputPrice: "0.4e-6",
							deactivatedAt: new Date("2026-06-28"),
						}),
					],
				}),
			),
		).toBe(true);
	});

	it("keeps the limits on a paid mapping that retires while routing runs", () => {
		const paid = provider({
			inputPrice: "0.1e-6",
			outputPrice: "0.4e-6",
			deactivatedAt: new Date("2026-06-28"),
		});
		const modelDef = model({ providers: [provider(), paid] });

		// Nobody selects it any more, so the route is free...
		expect(isZeroCostModel(modelDef)).toBe(true);
		// ...but this request is already dispatched to it, and it charges.
		expect(isZeroCostModel(modelDef, paid)).toBe(false);
	});

	it("refuses a model with no provider", () => {
		expect(isZeroCostModel(model({ providers: [] }))).toBe(false);
	});
});

describe("isModelTrulyFree", () => {
	it("still requires the free flag", () => {
		expect(isModelTrulyFree(model({ providers: [provider()] }))).toBe(false);
	});
});
