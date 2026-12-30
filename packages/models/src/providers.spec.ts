import { describe, expect, it, vi } from "vitest";

import {
	getContextSizeDeviation,
	getReferenceContextSize,
} from "./context-tier.js";
import { getSupportedServiceTiers, supportsServiceTier } from "./helpers.js";
import { anthropicModels } from "./models/anthropic.js";
import { xaiModels } from "./models/xai.js";
import { models } from "./models.js";
import {
	formatServiceTierMultiplier,
	getServiceTier,
	isStealthProvider,
	providers,
} from "./providers.js";
import {
	TOKEN_PRICE_FIELDS,
	expandAllProviderRegions,
} from "./region-helpers.js";

import type { ModelDefinition, ProviderModelMapping } from "./models.js";

interface ProviderWithRegions {
	regions?: readonly { id: string }[];
}

const hasRegions = (provider: unknown): provider is ProviderWithRegions =>
	typeof provider === "object" && provider !== null && "regions" in provider;

const getRegionIds = (provider: unknown) =>
	hasRegions(provider)
		? (provider.regions?.map((region) => region.id) ?? [])
		: [];

describe("provider legal metadata", () => {
	it("has no definitions or mappings for removed providers", () => {
		for (const id of ["iceberg", "granite", "nanogpt"]) {
			expect(providers.some((provider) => provider.id === id)).toBe(false);
			expect(
				models.some((model) =>
					model.providers.some((mapping) => mapping.providerId === id),
				),
			).toBe(false);
		}
	});

	it("preserves canonical models after provider removal", () => {
		for (const id of ["gpt-oss-120b", "gpt-oss-20b"]) {
			const model = models.find((entry) => entry.id === id);
			expect(model).toBeDefined();
			expect(
				model?.providers.some((mapping) => mapping.providerId === "groq"),
			).toBe(true);
		}
		expect(
			models.find((model) => model.id === "seed-2-1-turbo")?.providers,
		).toEqual([]);
		expect(providers.some((provider) => provider.id === "bytedance")).toBe(
			true,
		);
	});

	it("is complete for providers with websites", () => {
		const incompleteProviders = providers
			.filter((provider) => provider.website)
			.filter(
				(provider) =>
					!provider.legalEntity ||
					!provider.termsUrl ||
					!provider.privacyPolicyUrl ||
					!provider.usagePolicyUrl,
			)
			.map((provider) => provider.name);

		expect(incompleteProviders).toEqual([]);
	});
});

describe("cloudflare mappings", () => {
	// Cloudflare is added selectively; a smaller-window deployment would get no
	// traffic for requests that don't name a provider.
	it("serve each model's full context window", () => {
		const belowTier = models.flatMap((model) =>
			model.providers
				.filter((mapping) => mapping.providerId === "cloudflare")
				.filter(
					(mapping) =>
						getContextSizeDeviation(
							mapping.contextSize,
							getReferenceContextSize(model.id),
						) === "below",
				)
				.map(() => model.id),
		);

		expect(belowTier).toEqual([]);
	});
});

describe("getServiceTier", () => {
	it("returns the configured Vertex Flex / Priority tiers", () => {
		expect(getServiceTier("google-vertex", "flex")?.multiplier).toBe(0.5);
		expect(getServiceTier("google-vertex", "priority")?.multiplier).toBe(1.8);
	});

	it("returns the configured OpenAI Flex / Priority tiers", () => {
		expect(getServiceTier("openai", "flex")?.multiplier).toBe(0.5);
		expect(getServiceTier("openai", "priority")?.multiplier).toBe(2.5);
	});

	it("returns the configured Google AI Studio Flex / Priority tiers", () => {
		expect(getServiceTier("google-ai-studio", "flex")?.multiplier).toBe(0.5);
		expect(getServiceTier("google-ai-studio", "priority")?.multiplier).toBe(
			1.8,
		);
	});

	it("returns the configured Azure Priority tier and no Flex tier", () => {
		expect(getServiceTier("azure", "priority")?.multiplier).toBe(2);
		expect(getServiceTier("azure", "flex")).toBeUndefined();
	});

	it("returns undefined for unknown tiers or providers without tiers", () => {
		expect(getServiceTier("google-vertex", "nope")).toBeUndefined();
		expect(getServiceTier("anthropic", "priority")).toBeUndefined();
	});
});

describe("formatServiceTierMultiplier", () => {
	it("formats a premium multiplier", () => {
		expect(formatServiceTierMultiplier(1.8)).toBe("1.8× (+80%)");
	});

	it("formats a discount multiplier", () => {
		expect(formatServiceTierMultiplier(0.5)).toBe("0.5× (−50%)");
	});

	it("returns an empty string for the standard multiplier", () => {
		expect(formatServiceTierMultiplier(1)).toBe("");
	});
});

describe("model service tier support", () => {
	it("returns explicit OpenAI tiers for supported models", () => {
		expect(
			getSupportedServiceTiers("gpt-5.5", "openai").map((tier) => tier.id),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gpt-5.5", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2.5);
		expect(
			getSupportedServiceTiers("gpt-5.4", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
		expect(
			getSupportedServiceTiers("gpt-5.4-mini", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
		expect(
			getSupportedServiceTiers("gpt-5.1", "openai").map((tier) => tier.id),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gpt-5.1", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
		expect(
			getSupportedServiceTiers("gpt-5.2", "openai").map((tier) => tier.id),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gpt-5.2", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
		expect(
			getSupportedServiceTiers("gpt-5.1-codex", "openai").map(
				(tier) => tier.id,
			),
		).toEqual(["priority"]);
		expect(
			getSupportedServiceTiers("gpt-5.1-codex", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
		expect(
			getSupportedServiceTiers("gpt-5.5-pro", "openai").map((tier) => tier.id),
		).toEqual(["flex"]);
		expect(
			getSupportedServiceTiers("gpt-5.3-codex", "openai").map(
				(tier) => tier.id,
			),
		).toEqual(["priority"]);
		expect(
			getSupportedServiceTiers("gpt-5.3-codex", "openai").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
	});

	it("returns explicit Azure tiers for supported models", () => {
		// Azure sells Priority processing only — never Flex — and the premium is
		// 2x except on gpt-4.1 (1.75x) and gpt-5.5 (2.5x).
		for (const model of [
			"gpt-5.1",
			"gpt-5.2",
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-5.5",
			"gpt-5.6-sol",
			"gpt-5.6-terra",
			"gpt-6-sol",
			"gpt-4.1",
		]) {
			expect(
				getSupportedServiceTiers(model, "azure").map((tier) => tier.id),
				`azure ${model} tiers`,
			).toEqual(["priority"]);
		}
		expect(
			getSupportedServiceTiers("gpt-4.1", "azure").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(1.75);
		expect(
			getSupportedServiceTiers("gpt-5.5", "azure").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2.5);
		expect(
			getSupportedServiceTiers("gpt-5.1", "azure").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(2);
	});

	it("returns no Azure tiers for unsupported models", () => {
		// gpt-4o predates priority processing. Sol is the only family member of
		// its generation that Azure sells the tier for — luna and astra have no
		// priority meter and downgrade a priority request to standard.
		expect(getSupportedServiceTiers("gpt-4o", "azure")).toEqual([]);
		expect(getSupportedServiceTiers("gpt-6-luna", "azure")).toEqual([]);
		expect(getSupportedServiceTiers("gpt-6-astra", "azure")).toEqual([]);
		expect(getSupportedServiceTiers("gpt-5.6-luna", "azure")).toEqual([]);
		expect(supportsServiceTier("gpt-5.5", "azure", "flex")).toBe(false);
		expect(supportsServiceTier("gpt-5.5", "azure", "priority")).toBe(true);
	});

	it("returns explicit Google Vertex tiers for supported models", () => {
		expect(
			getSupportedServiceTiers("gemini-2.5-pro", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["priority"]);
		expect(
			getSupportedServiceTiers("gemini-2.5-flash", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["priority"]);
		expect(
			getSupportedServiceTiers("gemini-3.5-flash", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-3.8-flash", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-3.1-flash-image", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["flex"]);
		expect(
			getSupportedServiceTiers("gemini-3-pro-image", "google-vertex").map(
				(tier) => tier.id,
			),
		).toEqual(["flex"]);
		expect(
			getSupportedServiceTiers(
				"gemini-3-pro-image-preview",
				"google-vertex",
			).map((tier) => tier.id),
		).toEqual(["flex"]);
	});

	it("returns the Fireworks Priority tier for Kimi K3 only", () => {
		expect(
			getSupportedServiceTiers("kimi-k3", "fireworks").map((tier) => tier.id),
		).toEqual(["priority"]);
		expect(
			getSupportedServiceTiers("kimi-k3", "fireworks").find(
				(tier) => tier.id === "priority",
			)?.multiplier,
		).toBe(1.25);
		// Fireworks' schema accepts "flex", but it has no published flex rate
		// card, so the gateway must not route flex traffic there.
		expect(supportsServiceTier("kimi-k3", "fireworks", "flex")).toBe(false);
		// Other providers serving the same model expose no tiers.
		expect(getSupportedServiceTiers("kimi-k3", "novita")).toEqual([]);
	});

	it("returns explicit Google AI Studio tiers for supported models", () => {
		expect(
			getSupportedServiceTiers("gemini-2.5-pro", "google-ai-studio").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-2.5-flash", "google-ai-studio").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-3.5-flash", "google-ai-studio").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-3.8-flash", "google-ai-studio").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers("gemini-3-pro-image", "google-ai-studio").map(
				(tier) => tier.id,
			),
		).toEqual(["flex", "priority"]);
		expect(
			getSupportedServiceTiers(
				"gemini-3-pro-image-preview",
				"google-ai-studio",
			).map((tier) => tier.id),
		).toEqual(["flex", "priority"]);
	});

	it("limits Google Vertex service tiers to the global endpoint", () => {
		expect(
			supportsServiceTier(
				"gemini-3.5-flash",
				"google-vertex",
				"priority",
				"global",
			),
		).toBe(true);
		expect(
			supportsServiceTier(
				"gemini-3.5-flash",
				"google-vertex",
				"priority",
				"us-central1",
			),
		).toBe(false);
		expect(
			getSupportedServiceTiers(
				"gemini-3.5-flash",
				"google-vertex",
				"us-central1",
			),
		).toEqual([]);
	});

	it("does not infer support from provider-level tiers", () => {
		expect(supportsServiceTier("gpt-4o", "openai", "priority")).toBe(false);
		expect(getSupportedServiceTiers("gpt-4o", "openai")).toEqual([]);
		expect(
			supportsServiceTier("gemini-3-pro-preview", "google-vertex", "priority"),
		).toBe(false);
		expect(
			supportsServiceTier("gemini-3.1-flash-image", "google-ai-studio", "flex"),
		).toBe(false);
		expect(
			supportsServiceTier(
				"gemini-3.1-flash-image-preview",
				"google-ai-studio",
				"flex",
			),
		).toBe(false);
	});
});

describe("isStealthProvider", () => {
	it("flags providers that require a baseUrl env var (no default endpoint)", () => {
		for (const id of ["quartz"]) {
			expect(isStealthProvider(id)).toBe(true);
		}
	});

	it("does not flag providers with a default base URL", () => {
		for (const id of [
			"openai",
			"anthropic",
			"google-ai-studio",
			"llmgateway",
		]) {
			expect(isStealthProvider(id)).toBe(false);
		}
	});

	it("keeps stealth providers out of the definitions used for BYOK config", () => {
		const stealth = providers.filter((provider) => isStealthProvider(provider));
		expect(stealth.length).toBeGreaterThan(0);
		for (const provider of stealth) {
			expect(provider.env.required.baseUrl).toBeTruthy();
		}
	});
});

describe("AWS Bedrock Anthropic regions", () => {
	it("supports current Anthropic geo profile prefixes", () => {
		const bedrockProvider = providers.find(
			(provider) => provider.id === "aws-bedrock",
		);

		expect(bedrockProvider?.regionConfig?.modelPrefixMap).toMatchObject({
			global: "global.",
			us: "us.",
			eu: "eu.",
			au: "au.",
			jp: "jp.",
		});
	});

	it("does not expose unused AWS Bedrock regions", () => {
		const bedrockProvider = providers.find(
			(provider) => provider.id === "aws-bedrock",
		);
		const configuredRegions =
			bedrockProvider?.regionConfig?.regions.map((region) => region.id) ?? [];
		const usedRegions = new Set(
			models.flatMap((model) =>
				model.providers.flatMap((provider) =>
					provider.providerId === "aws-bedrock" ? getRegionIds(provider) : [],
				),
			),
		);

		expect(
			configuredRegions.filter((region) => !usedRegions.has(region)),
		).toEqual([]);
		expect(
			Object.keys(bedrockProvider?.regionConfig?.endpointMap ?? {}),
		).toEqual(configuredRegions);
		expect(
			Object.keys(bedrockProvider?.regionConfig?.modelPrefixMap ?? {}),
		).toEqual(configuredRegions);
	});

	const expectedRegionsByModelId = new Map<string, string[]>([
		["claude-fable-5-1", ["global", "us"]],
		["claude-sonnet-4-5", ["global", "us", "eu", "au", "jp"]],
		["claude-sonnet-4-5-20250929", ["global", "us", "eu", "au", "jp"]],
		["claude-sonnet-4-6", ["global", "us", "eu", "au", "jp", "eu-west-2"]],
		["claude-sonnet-5", ["global", "us"]],
		["claude-haiku-4-5", ["global", "us", "eu", "au", "jp"]],
		["claude-haiku-4-5-20251001", ["global", "us", "eu", "au", "jp"]],
		["claude-opus-4-5-20251101", ["global", "us", "eu"]],
		["claude-opus-4-1-20250805", ["us"]],
		["claude-opus-4-6", ["global", "us", "eu", "au", "eu-west-2"]],
		["claude-opus-4-7", ["global", "us", "eu", "jp", "au"]],
		["claude-opus-4-8", ["global", "us", "eu", "jp", "au"]],
	]);

	for (const [modelId, expectedRegions] of expectedRegionsByModelId) {
		it(`matches AWS Bedrock region support for ${modelId}`, () => {
			const model = anthropicModels.find(
				(candidate) => candidate.id === modelId,
			);
			const bedrockMapping = model?.providers.find(
				(provider) => provider.providerId === "aws-bedrock",
			);

			expect(getRegionIds(bedrockMapping)).toEqual(expectedRegions);
		});
	}

	it("applies 10% price uplift to non-global AWS Bedrock regions", () => {
		for (const modelId of expectedRegionsByModelId.keys()) {
			const model = anthropicModels.find(
				(candidate) => candidate.id === modelId,
			);
			const bedrockMapping = model?.providers.find(
				(provider) => provider.providerId === "aws-bedrock",
			);
			const expandedMappings = expandAllProviderRegions(
				bedrockMapping ? [bedrockMapping] : [],
			);
			const baseMapping = expandedMappings.find((provider) => !provider.region);
			const hasGlobalProfile = expandedMappings.some(
				(provider) => provider.region === "global",
			);

			expect(baseMapping).toBeDefined();

			for (const regionMapping of expandedMappings.filter(
				(provider) => provider.region,
			)) {
				const multiplier =
					hasGlobalProfile && regionMapping.region !== "global" ? 1.1 : 1;

				for (const field of TOKEN_PRICE_FIELDS) {
					const basePrice = baseMapping?.[field];

					if (basePrice === undefined) {
						continue;
					}

					// Per-million units: the default precision cannot see 10% of 1e-6.
					expect(Number(regionMapping[field]) * 1e6).toBeCloseTo(
						Number(basePrice) * multiplier * 1e6,
						6,
					);
				}
			}
		}

		const opus48 = anthropicModels.find(
			(candidate) => candidate.id === "claude-opus-4-8",
		);
		const opus48Bedrock = opus48?.providers.find(
			(provider) => provider.providerId === "aws-bedrock",
		);
		const expandedOpus48 = expandAllProviderRegions(
			opus48Bedrock ? [opus48Bedrock] : [],
		);

		expect(
			expandedOpus48.find((provider) => provider.region === "global"),
		).toMatchObject({
			inputPrice: "5.0e-6",
			outputPrice: "25.0e-6",
			cachedInputPrice: "0.5e-6",
			cacheWriteInputPrice: "6.25e-6",
			cacheWriteInputPrice1h: "10.0e-6",
		});
		expect(
			expandedOpus48.find((provider) => provider.region === "us"),
		).toMatchObject({
			inputPrice: "5.5e-6",
			outputPrice: "27.5e-6",
			cachedInputPrice: "0.55e-6",
			cacheWriteInputPrice: "6.875e-6",
			cacheWriteInputPrice1h: "11e-6",
		});

		const opus46 = anthropicModels.find(
			(candidate) => candidate.id === "claude-opus-4-6",
		);
		const opus46Bedrock = opus46?.providers.find(
			(provider) => provider.providerId === "aws-bedrock",
		);
		const expandedOpus46 = expandAllProviderRegions(
			opus46Bedrock ? [opus46Bedrock] : [],
		);

		expect(
			expandedOpus46.find((provider) => provider.region === "eu-west-2"),
		).toMatchObject({
			inputPrice: "5.5e-6",
			outputPrice: "27.5e-6",
		});
	});

	it("bills the rate card in every region of a model without a global profile", () => {
		const pixtral = models.find(
			(candidate) => candidate.id === "pixtral-large-2502",
		);
		const bedrockMapping = pixtral?.providers.find(
			(provider) => provider.providerId === "aws-bedrock",
		);
		const expandedMappings = expandAllProviderRegions(
			bedrockMapping ? [bedrockMapping] : [],
		);

		expect(getRegionIds(bedrockMapping)).toEqual(["us", "eu"]);
		for (const region of ["us", "eu"]) {
			expect(
				expandedMappings.find((provider) => provider.region === region),
			).toMatchObject({ inputPrice: "2.0e-6", outputPrice: "6.0e-6" });
		}
	});

	it("exposes Grok 4.6 cross-region profiles and us-west-2 in-region", () => {
		const grok46 = xaiModels.find((candidate) => candidate.id === "grok-4-6");
		const bedrockMapping = grok46?.providers.find(
			(provider) => provider.providerId === "aws-bedrock",
		);
		const expandedMappings = expandAllProviderRegions(
			bedrockMapping ? [bedrockMapping] : [],
		);

		expect(getRegionIds(bedrockMapping)).toEqual(["global", "us", "us-west-2"]);
		expect(
			expandedMappings.find((provider) => provider.region === "global"),
		).toMatchObject({
			inputPrice: "2.0e-6",
			outputPrice: "6.0e-6",
			cachedInputPrice: "0.5e-6",
		});
		expect(
			expandedMappings.find((provider) => provider.region === "us"),
		).toMatchObject({
			inputPrice: "2.2e-6",
			outputPrice: "6.6e-6",
			cachedInputPrice: "0.55e-6",
		});
		expect(
			expandedMappings.find((provider) => provider.region === "us-west-2"),
		).toMatchObject({
			externalId: "xai.grok-4.6",
			inputPrice: "2.2e-6",
			outputPrice: "6.6e-6",
			cachedInputPrice: "0.55e-6",
		});
	});
});

describe("Vertex AI (OpenAI-compatible) regions", () => {
	// Vertex serves partner and MaaS models on the global endpoint; an
	// unpinned mapping inherits the credential's region (e.g. us-central1)
	// and 404s.
	it("pins every mapping to the global region", () => {
		const vertexOpenaiMappings = models.flatMap((model) =>
			model.providers
				.filter((provider) => provider.providerId === "vertex-openai")
				.map((provider) => ({ model: model.id, provider })),
		);

		expect(vertexOpenaiMappings.length).toBeGreaterThan(0);
		for (const { model, provider } of vertexOpenaiMappings) {
			expect({ model, regions: getRegionIds(provider) }).toEqual({
				model,
				regions: ["global"],
			});
		}
	});
});

describe("AtlasCloud video models", () => {
	it("defines provider metadata and environment variables", () => {
		const provider = providers.find((item) => item.id === "atlascloud");

		expect(provider?.env.required.apiKey).toBe("LLM_ATLASCLOUD_API_KEY");
		expect(provider?.env.optional?.baseUrl).toBe("LLM_ATLASCLOUD_BASE_URL");
		expect(provider?.termsUrl).toBe("https://atlascloud.ai/privacy");
		expect(provider?.privacyPolicyUrl).toBe(
			"https://www.atlascloud.ai/privacy",
		);
		expect(provider?.dataPolicy?.soc2).toBe(2);
		expect(provider?.dataPolicy?.gdpr).toBe(true);
		expect(provider?.additionalLinks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					link: "https://www.atlascloud.ai/zero-data-retention",
				}),
				expect.objectContaining({
					link: "https://www.atlascloud.ai/data-deletion-policy",
				}),
			]),
		);
	});

	it("uses exact external ids, durations, sizes, and per-second prices", () => {
		const expected = [
			[
				"kling-v3-0",
				"kwaivgi/kling-v3.0",
				{
					default_audio: "0.126",
					default_video: "0.084",
					"720p_audio": "0.126",
					"720p_video": "0.084",
					"1080p_audio": "0.168",
					"1080p_video": "0.112",
					"4k_audio": "0.42",
					"4k_video": "0.42",
				},
				[5, 10],
				[
					"1280x720",
					"720x1280",
					"1920x1080",
					"1080x1920",
					"3840x2160",
					"2160x3840",
				],
				true,
			],
			[
				"kling-v3-0-pro",
				"kwaivgi/kling-v3.0-pro",
				{
					default_audio: "0.168",
					default_video: "0.112",
					"1080p_audio": "0.168",
					"1080p_video": "0.112",
				},
				[5, 10],
				["1920x1080", "1080x1920"],
				true,
			],
			[
				"kling-v4-5-preview",
				"kwaivgi/kling-v4.5-preview",
				{
					default_audio: "0.22386",
					"480p_audio": "0.06006",
					"1080p_audio": "0.22386",
				},
				Array.from({ length: 43 }, (_, index) => index + 3),
				[
					"848x480",
					"854x480",
					"480x854",
					"752x560",
					"640x640",
					"560x752",
					"992x432",
					"1920x1080",
					"1080x1920",
					"1664x1248",
					"1440x1440",
					"1248x1664",
					"2206x946",
				],
				false,
			],
			[
				"kling-v3-0-turbo",
				"kwaivgi/kling-v3.0-turbo",
				{
					default_audio: "0.168",
					"720p_audio": "0.168",
					"1080p_audio": "0.21",
				},
				[5, 10],
				["1280x720", "720x1280", "1920x1080", "1080x1920"],
				false,
			],
		] as const;

		for (const [
			modelId,
			externalId,
			perSecondPrice,
			durations,
			sizes,
			supportsVideoWithoutAudio,
		] of expected) {
			const model = models.find((candidate) => candidate.id === modelId) as
				ModelDefinition | undefined;
			const mapping = model?.providers.find(
				(provider) => provider.providerId === "atlascloud",
			) as ProviderModelMapping | undefined;

			expect(mapping?.externalId).toBe(externalId);
			expect(mapping?.perSecondPrice).toEqual(perSecondPrice);
			expect(mapping?.supportedVideoDurationsSeconds).toEqual(durations);
			expect(model?.imageInputRequired).toBeUndefined();
			expect(mapping?.supportedVideoSizes).toEqual(sizes);
			expect(mapping?.supportedVideoSizes).not.toContain("1024x1024");
			expect(mapping?.supportsVideoWithoutAudio).toBe(
				supportsVideoWithoutAudio ?? true,
			);
		}
	});
});

describe("countryName", () => {
	it("loads without Intl.DisplayNames, as in Hermes", async () => {
		vi.resetModules();
		vi.stubGlobal("Intl", { ...Intl, DisplayNames: undefined });
		try {
			const { countryName } = await import("./providers.js");
			expect(countryName("US")).toBe("United States");
			expect(countryName("BR")).toBe("BR");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("names countries with Intl.DisplayNames", async () => {
		vi.resetModules();
		const { countryName } = await import("./providers.js");
		expect(countryName("BR")).toBe("Brazil");
	});
});
