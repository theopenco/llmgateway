import { describe, expect, test } from "vitest";

import { getRegionLabel } from "@llmgateway/models";

import {
	isEuMapping,
	isRegionFilter,
	mappingInferenceLocation,
	mappingRegionLabel,
	parseRegionFilter,
	REGION_FILTERS,
} from "./inference-location";
import {
	applyCategoryFilter,
	type CategoryFilterMapping,
	type CategoryFilterModel,
} from "./model-category-filters";

describe("region filter param", () => {
	test("accepts every listed region and nothing else", () => {
		for (const region of REGION_FILTERS) {
			expect(isRegionFilter(region)).toBe(true);
			expect(parseRegionFilter(region)).toBe(region);
		}
		expect(parseRegionFilter(null)).toBe("all");
		expect(parseRegionFilter("EU")).toBe("all");
		expect(parseRegionFilter("uk")).toBe("all");
	});
});

describe("mappingInferenceLocation", () => {
	test("falls back to the catalogue when the API field is absent", () => {
		expect(
			mappingInferenceLocation({
				providerId: "aws-bedrock",
				region: "eu-central-1",
			}),
		).toBe("eu");
		expect(
			mappingInferenceLocation({
				providerId: "aws-bedrock",
				region: "eu-west-2",
			}),
		).toBe("uk");
	});

	test("treats region-less mappings as global", () => {
		expect(mappingInferenceLocation({ providerId: "openai" })).toBe("global");
		expect(
			mappingInferenceLocation({ providerId: "aws-bedrock", region: null }),
		).toBe("global");
	});

	test("prefers the API-derived location", () => {
		expect(
			mappingInferenceLocation({
				providerId: "aws-bedrock",
				region: "eu-central-1",
				inferenceLocation: "us",
			}),
		).toBe("us");
	});

	test("isEuMapping matches only eu", () => {
		expect(isEuMapping({ providerId: "alibaba", region: "eu-frankfurt" })).toBe(
			true,
		);
		expect(
			isEuMapping({ providerId: "aws-bedrock", region: "eu-west-2" }),
		).toBe(false);
		expect(isEuMapping({ providerId: "openai" })).toBe(false);
	});
});

describe("mappingRegionLabel", () => {
	test("uses the API label, then the catalogue label, then the raw id", () => {
		expect(
			mappingRegionLabel({
				providerId: "aws-bedrock",
				region: "eu-central-1",
				regionLabel: "From API",
			}),
		).toBe("From API");
		const catalogueLabel = getRegionLabel("aws-bedrock", "eu-central-1");
		expect(catalogueLabel).toBeTruthy();
		expect(
			mappingRegionLabel({ providerId: "aws-bedrock", region: "eu-central-1" }),
		).toBe(catalogueLabel);
		expect(
			mappingRegionLabel({ providerId: "openai", region: "unknown-1" }),
		).toBe("unknown-1");
		expect(mappingRegionLabel({ providerId: "openai" })).toBeUndefined();
	});
});

describe("eu category filter", () => {
	const model: CategoryFilterModel = {
		id: "test-model",
		family: "test",
		free: false,
		output: ["text"],
		premium: false,
	};

	function mapping(
		providerId: string,
		region: string | null,
	): CategoryFilterMapping {
		return {
			providerId,
			region,
			vision: null,
			webSearch: null,
			reasoning: null,
			tools: null,
			discount: null,
			contextSize: null,
			inputPrice: null,
			outputPrice: null,
		};
	}

	test("needs at least one EU mapping", () => {
		expect(
			applyCategoryFilter("eu", model, [
				mapping("openai", null),
				mapping("aws-bedrock", "eu-central-1"),
			]),
		).toBe(true);
		expect(
			applyCategoryFilter("eu", model, [
				mapping("openai", null),
				mapping("aws-bedrock", "eu-west-2"),
				mapping("aws-bedrock", "us-east-1"),
			]),
		).toBe(false);
	});
});
