import { describe, expect, it } from "vitest";

import {
	getCredentialInferenceLocation,
	getInferenceLocation,
	getRegionLabel,
	INFERENCE_LOCATIONS,
	isEuEligibleMapping,
	isEuInferenceLocation,
	PROVIDER_INFERENCE_LOCATIONS,
	REGION_INFERENCE_LOCATIONS,
} from "./inference-location.js";
import { models } from "./models.js";
import { getProviderDefinition, providers } from "./providers.js";
import { expandAllProviderRegions } from "./region-helpers.js";

import type {
	InferenceLocationTable,
	ProviderInferenceLocationTable,
} from "./inference-location.js";
import type { ProviderModelMapping } from "./models.js";

describe("REGION_INFERENCE_LOCATIONS", () => {
	it("classifies every region of every provider with a regionConfig", () => {
		const table: InferenceLocationTable = REGION_INFERENCE_LOCATIONS;
		const regional = providers.filter((provider) => provider.regionConfig);
		expect(Object.keys(table).sort()).toEqual(
			regional.map((provider) => provider.id).sort(),
		);
		for (const provider of regional) {
			expect(Object.keys(table[provider.id] ?? {}).sort()).toEqual(
				(provider.regionConfig?.regions ?? []).map(({ id }) => id).sort(),
			);
		}
	});

	it("rejects eu entries without evidence at compile time", () => {
		// @ts-expect-error eu entries need evidenceUrl and verifiedAt
		const bare: InferenceLocationTable = { "aws-bedrock": { eu: "eu" } };
		expect(bare).toBeDefined();
	});

	it("cites evidence for every eu entry", () => {
		for (const regions of Object.values(REGION_INFERENCE_LOCATIONS)) {
			for (const entry of Object.values(regions)) {
				if (typeof entry === "string") {
					expect(INFERENCE_LOCATIONS).toContain(entry);
					expect(entry).not.toBe("eu");
					continue;
				}
				expect(entry.location).toBe("eu");
				expect(entry.evidenceUrl).toMatch(/^https:\/\//);
				expect(entry.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			}
		}
	});

	// The Bedrock `eu` profile is EU-only only when called from eu-central-1.
	it("calls the Bedrock eu profile from eu-central-1", () => {
		const regionConfig = getProviderDefinition("aws-bedrock")?.regionConfig;
		expect(regionConfig?.endpointMap.eu).toBe(
			"https://bedrock-runtime.eu-central-1.amazonaws.com",
		);
		expect(regionConfig?.modelPrefixMap?.eu).toBe("eu.");
	});

	// Geo profile destinations differ per model. Before adding a Bedrock `eu`
	// region, check the model card's "Geo: EU" table: the eu-central-1 source
	// row must list EU regions only.
	it("pins the models whose Bedrock eu profile was verified EU-only", () => {
		const verified = [
			"anthropic.claude-haiku-4-5-20251001-v1:0",
			"anthropic.claude-haiku-5-5",
			"anthropic.claude-opus-4-5-20251101-v1:0",
			"anthropic.claude-opus-4-6-v1",
			"anthropic.claude-opus-4-7",
			"anthropic.claude-opus-4-8",
			"anthropic.claude-opus-5",
			"anthropic.claude-opus-5-5",
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			"anthropic.claude-sonnet-4-6",
			"anthropic.claude-sonnet-5-5",
			"mistral.pixtral-large-2502-v1:0",
		];
		const now = new Date();
		const euProfileModels = models
			.flatMap((model) =>
				expandAllProviderRegions(model.providers as ProviderModelMapping[]),
			)
			.filter(
				(mapping) =>
					mapping.providerId === "aws-bedrock" &&
					mapping.region === "eu" &&
					!(mapping.deactivatedAt && mapping.deactivatedAt <= now),
			)
			.map((mapping) => mapping.externalId);
		expect(verified).toEqual(expect.arrayContaining(euProfileModels));
	});

	it("classifies every catalogue mapping region", () => {
		const table: InferenceLocationTable = REGION_INFERENCE_LOCATIONS;
		for (const model of models) {
			for (const mapping of expandAllProviderRegions(
				model.providers as ProviderModelMapping[],
			)) {
				if (!mapping.region) {
					continue;
				}
				expect(
					Object.keys(table[mapping.providerId] ?? {}),
					`${model.id} ${mapping.providerId}:${mapping.region}`,
				).toContain(mapping.region);
			}
		}
	});
});

describe("PROVIDER_INFERENCE_LOCATIONS", () => {
	it("lists only known providers without a regionConfig", () => {
		for (const providerId of Object.keys(PROVIDER_INFERENCE_LOCATIONS)) {
			const provider = getProviderDefinition(providerId);
			expect(provider, providerId).toBeDefined();
			expect(provider?.regionConfig, providerId).toBeUndefined();
		}
	});

	it("rejects eu entries without evidence at compile time", () => {
		// @ts-expect-error eu entries need evidenceUrl and verifiedAt
		const bare: ProviderInferenceLocationTable = { hetzner: "eu" };
		expect(bare).toBeDefined();
	});

	it("cites evidence for every eu entry", () => {
		const table: ProviderInferenceLocationTable = PROVIDER_INFERENCE_LOCATIONS;
		for (const entry of Object.values(table)) {
			if (typeof entry === "string") {
				expect(INFERENCE_LOCATIONS).toContain(entry);
				expect(entry).not.toBe("eu");
				continue;
			}
			expect(entry.location).toBe("eu");
			expect(entry.evidenceUrl).toMatch(/^https:\/\//);
			expect(entry.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		}
	});
});

describe("getInferenceLocation", () => {
	it.each([
		["aws-bedrock", "global", "global"],
		["aws-bedrock", "us", "us"],
		["aws-bedrock", "eu", "eu"],
		["aws-bedrock", "apac", "apac"],
		["aws-bedrock", "au", "apac"],
		["aws-bedrock", "jp", "apac"],
		["aws-bedrock", "us-east-1", "us"],
		["aws-bedrock", "eu-central-1", "eu"],
		["aws-bedrock", "eu-north-1", "eu"],
		["aws-bedrock", "eu-west-1", "eu"],
		["aws-bedrock", "eu-west-2", "uk"],
		["aws-bedrock", "eu-west-3", "eu"],
		["aws-bedrock", "ap-southeast-1", "apac"],
		["aws-mantle", "eu-north-1", "eu"],
		["aws-mantle", "eu-west-2", "uk"],
		["aws-mantle", "us-east-1", "us"],
		["alibaba", "eu-frankfurt", "eu"],
		["alibaba", "singapore", "global"],
		["alibaba", "us-virginia", "us"],
		["alibaba", "cn-beijing", "cn"],
		["alibaba", "cn-hongkong", "cn"],
		["alibaba", "ap-tokyo", "apac"],
		["vertex-openai", "global", "global"],
		["google-vertex", "global", "global"],
		["google-vertex", "eu", "eu"],
		["google-vertex", "europe-west2", "global"],
		["vertex-anthropic", "global", "global"],
		["vertex-anthropic", "eu", "eu"],
		["vertex-anthropic", "europe-west1", "eu"],
		["hetzner", undefined, "eu"],
		["hetzner", null, "eu"],
		["mistral", undefined, "eu"],
		["mistral", null, "eu"],
	])("%s:%s is %s", (providerId, region, location) => {
		expect(getInferenceLocation(providerId, region)).toBe(location);
	});

	it("returns global for region-less, unknown and unregioned providers", () => {
		expect(getInferenceLocation("aws-bedrock")).toBe("global");
		expect(getInferenceLocation("aws-bedrock", null)).toBe("global");
		expect(getInferenceLocation("aws-bedrock", "mars-1")).toBe("global");
		expect(getInferenceLocation("openai", "eu")).toBe("global");
		expect(getInferenceLocation("unknown-provider", "eu")).toBe("global");
		expect(getInferenceLocation("aws-bedrock", "toString")).toBe("global");
		expect(getInferenceLocation("openai", null)).toBe("global");
		// A region on a fixed-location provider is another deployment.
		expect(getInferenceLocation("mistral", "au")).toBe("global");
		expect(getInferenceLocation("hetzner", "us")).toBe("global");
		expect(getInferenceLocation("unknown-provider")).toBe("global");
		expect(getInferenceLocation("toString")).toBe("global");
	});
});

describe("getCredentialInferenceLocation", () => {
	it("reports a customer's Alibaba Frankfurt key as global", () => {
		expect(
			getCredentialInferenceLocation("alibaba", "eu-frankfurt", {
				source: "byok",
			}),
		).toBe("global");
		expect(
			getCredentialInferenceLocation("alibaba", "us-virginia", {
				source: "byok",
			}),
		).toBe("global");
	});

	it("keeps the catalogue location for managed Alibaba keys", () => {
		expect(
			getCredentialInferenceLocation("alibaba", "eu-frankfurt", {
				source: "platform",
			}),
		).toBe("eu");
	});

	it("trusts a customer's Alibaba key with a known region-bound scope", () => {
		expect(
			getCredentialInferenceLocation("alibaba", "eu-frankfurt", {
				source: "byok",
				regionBoundScope: true,
			}),
		).toBe("eu");
	});

	it("reports Hetzner keys as eu, customer keys included", () => {
		expect(
			getCredentialInferenceLocation("hetzner", null, { source: "byok" }),
		).toBe("eu");
		expect(
			getCredentialInferenceLocation("hetzner", null, { source: "platform" }),
		).toBe("eu");
	});

	it("reports Mistral keys as eu, customer keys included", () => {
		expect(
			getCredentialInferenceLocation("mistral", null, { source: "byok" }),
		).toBe("eu");
		expect(
			getCredentialInferenceLocation("mistral", null, { source: "platform" }),
		).toBe("eu");
	});

	it("follows the region for other providers' customer keys", () => {
		expect(
			getCredentialInferenceLocation("aws-bedrock", "eu-central-1", {
				source: "byok",
			}),
		).toBe("eu");
	});
});

describe("helpers", () => {
	it("isEuInferenceLocation is true only for eu", () => {
		expect(INFERENCE_LOCATIONS.filter(isEuInferenceLocation)).toEqual(["eu"]);
	});

	it("isEuEligibleMapping follows the region", () => {
		expect(
			isEuEligibleMapping({ providerId: "aws-bedrock", region: "eu" }),
		).toBe(true);
		expect(
			isEuEligibleMapping({ providerId: "aws-bedrock", region: "eu-west-2" }),
		).toBe(false);
		expect(isEuEligibleMapping({ providerId: "aws-bedrock" })).toBe(false);
		expect(isEuEligibleMapping({ providerId: "mistral", region: null })).toBe(
			true,
		);
		expect(isEuEligibleMapping({ providerId: "openai" })).toBe(false);
		expect(isEuEligibleMapping({ providerId: "hetzner" })).toBe(true);
	});

	it("getRegionLabel reads regionConfig labels", () => {
		expect(getRegionLabel("aws-bedrock", "eu-west-3")).toBe("EU (Paris)");
		expect(getRegionLabel("alibaba", "eu-frankfurt")).toBe("EU (Frankfurt)");
		expect(getRegionLabel("aws-bedrock")).toBeUndefined();
		expect(getRegionLabel("aws-bedrock", "mars-1")).toBeUndefined();
		expect(getRegionLabel("openai", "eu")).toBeUndefined();
	});
});
