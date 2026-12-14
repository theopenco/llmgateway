import { describe, expect, it } from "vitest";

import {
	isEuMapping,
	mappingInferenceLocation,
	mappingRegionLabel,
	parseRegionFilter,
} from "@llmgateway/shared/inference-location";

import { getEuModels } from "./eu-models";

import type { ApiModel, ApiModelProviderMapping } from "@/lib/fetch-models";

function mapping(
	fields: Partial<ApiModelProviderMapping> &
		Pick<ApiModelProviderMapping, "providerId">,
): ApiModelProviderMapping {
	return {
		region: null,
		status: "active",
		deactivatedAt: null,
		...fields,
	} as ApiModelProviderMapping;
}

function model(id: string, mappings: ApiModelProviderMapping[]): ApiModel {
	return { id, mappings } as unknown as ApiModel;
}

describe("parseRegionFilter", () => {
	it("accepts known regions and ignores anything else", () => {
		expect(parseRegionFilter("eu")).toBe("eu");
		expect(parseRegionFilter("global")).toBe("global");
		expect(parseRegionFilter("mars")).toBe("all");
		expect(parseRegionFilter(null)).toBe("all");
	});
});

describe("mapping location", () => {
	it("prefers the API-derived location", () => {
		expect(
			mappingInferenceLocation(
				mapping({
					providerId: "aws-bedrock",
					region: "us",
					inferenceLocation: "eu",
				}),
			),
		).toBe("eu");
	});

	it("falls back to the catalogue lookup", () => {
		expect(
			isEuMapping(mapping({ providerId: "alibaba", region: "eu-frankfurt" })),
		).toBe(true);
		expect(
			isEuMapping(mapping({ providerId: "aws-bedrock", region: "global" })),
		).toBe(false);
	});

	it("treats region-less mappings as not EU", () => {
		expect(isEuMapping(mapping({ providerId: "openai" }))).toBe(false);
		expect(mappingInferenceLocation(mapping({ providerId: "openai" }))).toBe(
			"global",
		);
	});

	it("uses the provider location for fixed-location providers", () => {
		expect(isEuMapping(mapping({ providerId: "hetzner" }))).toBe(true);
		expect(isEuMapping(mapping({ providerId: "mistral" }))).toBe(true);
		expect(isEuMapping(mapping({ providerId: "mistral", region: "au" }))).toBe(
			false,
		);
	});

	it("labels regions from the provider config", () => {
		expect(
			mappingRegionLabel(
				mapping({ providerId: "alibaba", region: "eu-frankfurt" }),
			),
		).toBe("EU (Frankfurt)");
		expect(
			mappingRegionLabel(mapping({ providerId: "openai" })),
		).toBeUndefined();
	});
});

describe("getEuModels", () => {
	it("keeps models with a live EU mapping only", () => {
		const eu = model("eu-model", [
			mapping({ providerId: "alibaba", region: "eu-frankfurt" }),
		]);
		const usOnly = model("us-model", [
			mapping({ providerId: "alibaba", region: "us-virginia" }),
		]);
		const inactiveEu = model("inactive-eu-model", [
			mapping({
				providerId: "alibaba",
				region: "eu-frankfurt",
				status: "inactive",
			}),
		]);

		const retiredEu = model("retired-eu-model", [
			mapping({
				providerId: "alibaba",
				region: "eu-frankfurt",
				deactivatedAt: "2020-01-01T00:00:00Z",
			}),
		]);
		const deprecatedEu = model("deprecated-eu-model", [
			mapping({
				providerId: "alibaba",
				region: "eu-frankfurt",
				deprecatedAt: "2020-01-01T00:00:00Z",
			}),
		]);
		const ukOnly = model("uk-model", [
			mapping({ providerId: "aws-bedrock", region: "eu-west-2" }),
		]);

		expect(
			getEuModels([
				eu,
				usOnly,
				inactiveEu,
				retiredEu,
				deprecatedEu,
				ukOnly,
			]).map((m) => m.id),
		).toEqual(["eu-model"]);
	});
});
