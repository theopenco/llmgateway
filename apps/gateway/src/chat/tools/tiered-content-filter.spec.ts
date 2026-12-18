import { afterEach, describe, expect, test, vi } from "vitest";

import {
	defaultChildSafetyReviewSettings,
	DEFAULT_CONTENT_FILTER_SETTINGS,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
} from "@llmgateway/shared";

import {
	buildContentFilterShadowVerdict,
	buildGatewayContentFilterEvaluation,
	evaluateTieredContentFilter,
	getContentFilterBlockMessage,
	getLenientContentFilterScoreThreshold,
	getStrictContentFilterScoreThreshold,
	isContentFilterSampled,
	resolveTieredContentFilterPlan,
} from "./tiered-content-filter.js";

import type { OpenAIModerationResult } from "./openai-content-filter.js";

vi.mock("@/lib/org-rate-limit.js", () => ({
	getOrganizationLifetimeSpend: vi.fn(async () => 0),
}));

// Relative to now: the resolved tier is a function of account age, so a
// hard-coded creation date silently ages into the next tier as time passes.
const NOW = Date.now();

function org(
	overrides: Partial<Parameters<typeof resolveTieredContentFilterPlan>[0]> = {},
) {
	return {
		id: "org-id",
		plan: "pro" as const,
		kind: "default" as const,
		createdAt: new Date(NOW),
		trustTierOverride: null,
		contentFilterTierOverride: null,
		contentFilterLogOnly: false,
		contentFilterExempt: false,
		...overrides,
	};
}

const enabledSettings = {
	...DEFAULT_CONTENT_FILTER_SETTINGS,
	providerIds: ["openai"],
};

describe("resolveTieredContentFilterPlan", () => {
	test("carries the shadow classifiers without the deciding one or duplicates", async () => {
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...enabledSettings,
				classifier: "internal",
				shadowClassifiers: ["openai", "internal", "openai", "jev"],
			}),
		).toMatchObject({
			classifier: "internal",
			shadowClassifiers: ["openai", "jev"],
		});
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", enabledSettings),
		).toMatchObject({ shadowClassifiers: [] });
	});

	test("skips when disabled, when the provider is not enabled, or when not sampled", async () => {
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...enabledSettings,
				enabled: false,
			}),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(org(), "anthropic", enabledSettings),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				{ ...enabledSettings, sampleRatePercent: 0 },
				() => 0,
			),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				{ ...enabledSettings, sampleRatePercent: 50 },
				() => 0.7,
			),
		).toBeNull();
	});

	test("EU mode plans only the internal classifier, whatever the settings say", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		try {
			expect(
				await resolveTieredContentFilterPlan(org(), "aws-bedrock", {
					...enabledSettings,
					classifier: "openai",
					shadowClassifiers: ["jev", "internal"],
					moderateImages: true,
					preserveFlaggedPayloads: true,
					enforceProviderIds: ["aws-bedrock"],
				}),
			).toMatchObject({
				enforce: true,
				classifier: "internal",
				shadowClassifiers: [],
				moderateImages: false,
				preserveFlaggedPayloads: false,
			});
			expect(
				await resolveTieredContentFilterPlan(org(), "aws-bedrock", {
					...enabledSettings,
					enabled: false,
					enforceProviderIds: ["aws-bedrock"],
				}),
			).toBeNull();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("carries the configured classifier", async () => {
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...enabledSettings,
				classifier: "jev",
			}),
		).toMatchObject({ classifier: "jev" });
	});

	test("is log-only by default and reports the inherited tier", async () => {
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", enabledSettings),
		).toEqual({
			provider: "openai",
			tier: 0,
			overridden: false,
			level: "strict",
			enforce: false,
			exemptReason: "global_log_only",
			classifier: "openai",
			shadowClassifiers: [],
			internalScope: "full",
			openaiScope: "latest_turn",
			moderateImages: true,
			blockGroups: null,
			csamScoreThreshold: 0.01,
			preserveFlaggedPayloads: true,
			preserveFlaggedGroups: ["csam", "sexual"],
			preserveFlaggedImages: false,
			preserveImagesMinorsThreshold: 0.9,
			hashFlaggedPayloadImages: false,
			childSafetyReview: defaultChildSafetyReviewSettings(),
		});
	});

	test("preserves flagged payloads for enterprise orgs only when that is on too", async () => {
		const enterprise = org({ plan: "enterprise" });
		expect(
			await resolveTieredContentFilterPlan(enterprise, "openai", {
				...enabledSettings,
				enforceEnterprise: true,
			}),
		).toMatchObject({ preserveFlaggedPayloads: false });
		expect(
			await resolveTieredContentFilterPlan(enterprise, "openai", {
				...enabledSettings,
				preserveFlaggedPayloadsEnterprise: true,
			}),
		).toMatchObject({ preserveFlaggedPayloads: true });
		expect(
			await resolveTieredContentFilterPlan(enterprise, "openai", {
				...enabledSettings,
				preserveFlaggedPayloads: false,
				preserveFlaggedPayloadsEnterprise: true,
			}),
		).toMatchObject({ preserveFlaggedPayloads: false });
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...enabledSettings,
				preserveFlaggedPayloads: false,
			}),
		).toMatchObject({ preserveFlaggedPayloads: false });
	});

	test("enforces when enabled globally, except for enterprise and log-only orgs", async () => {
		const enforcing = { ...enabledSettings, enforce: true };
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", enforcing),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(
				org({ plan: "enterprise" }),
				"openai",
				enforcing,
			),
		).toMatchObject({ enforce: false, exemptReason: "enterprise" });
		expect(
			await resolveTieredContentFilterPlan(
				org({ plan: "enterprise" }),
				"openai",
				{ ...enforcing, enforceEnterprise: true },
			),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(
				org({ contentFilterLogOnly: true }),
				"openai",
				enforcing,
			),
		).toMatchObject({ enforce: false, exemptReason: "org_log_only" });
	});

	test("skips exempt organizations entirely, the low-trust image gate included", async () => {
		const enforcing = {
			...enabledSettings,
			enforce: true,
			enforceProviderIds: ["openai"],
		};
		expect(
			await resolveTieredContentFilterPlan(
				org({ contentFilterExempt: true }),
				"openai",
				enforcing,
			),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(
				org({ contentFilterExempt: true }),
				"openai",
				enforcing,
				undefined,
				{ hasImageInput: true, generatesImages: true },
			),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", enforcing),
		).not.toBeNull();
	});

	test("blocks on enforced providers while the rest stay log-only", async () => {
		const perProvider = {
			...enabledSettings,
			providerIds: ["openai", "anthropic"],
			enforceProviderIds: ["openai"],
		};
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", perProvider),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(org(), "anthropic", perProvider),
		).toMatchObject({ enforce: false, exemptReason: "global_log_only" });
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...enabledSettings,
				providerIds: [],
				enforceProviderIds: ["openai"],
			}),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(
				org({ plan: "enterprise" }),
				"openai",
				perProvider,
			),
		).toMatchObject({ enforce: false, exemptReason: "enterprise" });
		expect(
			await resolveTieredContentFilterPlan(
				org({ contentFilterLogOnly: true }),
				"openai",
				perProvider,
			),
		).toMatchObject({ enforce: false, exemptReason: "org_log_only" });
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", {
				...perProvider,
				enabled: false,
			}),
		).toBeNull();
		// Settings cached by the previous release lack the field.
		const { enforceProviderIds: _omitted, ...legacy } = perProvider;
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				legacy as typeof perProvider,
			),
		).toMatchObject({ enforce: false, exemptReason: "global_log_only" });
	});

	test("blocks on DevPass-only providers for DevPass orgs", async () => {
		const devPass = {
			...enabledSettings,
			devPassEnforceProviderIds: ["anthropic"],
		};
		expect(
			await resolveTieredContentFilterPlan(
				org({ kind: "devpass" }),
				"anthropic",
				devPass,
			),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(org(), "anthropic", devPass),
		).toBeNull();
		expect(
			await resolveTieredContentFilterPlan(
				org({ kind: "devpass" }),
				"google-ai-studio",
				devPass,
			),
		).toBeNull();
	});

	test("splits a blocking provider between blocking and monitoring", async () => {
		const split = {
			...enabledSettings,
			enforceProviderIds: ["openai"],
			enforceSampleRatePercent: 10,
		};
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", split, () => 0.05),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(org(), "openai", split, () => 0.5),
		).toMatchObject({ enforce: false, exemptReason: "global_log_only" });
		// Missing the blocking share falls back to the general rate.
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				{ ...split, sampleRatePercent: 90 },
				() => 0.95,
			),
		).toBeNull();
		// The blocking share is checked even when the general rate skips it.
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				{ ...split, sampleRatePercent: 0 },
				() => 0.05,
			),
		).toMatchObject({ enforce: true });
		expect(
			await resolveTieredContentFilterPlan(
				org(),
				"openai",
				{ ...split, enforceSampleRatePercent: 0 },
				() => 0,
			),
		).toMatchObject({ enforce: false, exemptReason: "global_log_only" });
	});

	test("honours the content filter pin and the trust tier pin", async () => {
		expect(
			await resolveTieredContentFilterPlan(
				org({ trustTierOverride: 3 }),
				"openai",
				enabledSettings,
			),
		).toMatchObject({ tier: 3, overridden: false, level: "lenient" });
		expect(
			await resolveTieredContentFilterPlan(
				org({ trustTierOverride: 4, contentFilterTierOverride: 0 }),
				"openai",
				enabledSettings,
			),
		).toMatchObject({ tier: 0, overridden: true, level: "strict" });
	});
});

describe("isContentFilterSampled", () => {
	test("samples by rate", () => {
		expect(isContentFilterSampled(enabledSettings, () => 0.999)).toBe(true);
		expect(
			isContentFilterSampled(
				{ ...enabledSettings, sampleRatePercent: 25 },
				() => 0.2,
			),
		).toBe(true);
		expect(
			isContentFilterSampled(
				{ ...enabledSettings, sampleRatePercent: 25 },
				() => 0.3,
			),
		).toBe(false);
	});
});

describe("evaluateTieredContentFilter", () => {
	afterEach(() => {
		delete process.env.LLM_CONTENT_FILTER_TIER_STRICT_SCORE_THRESHOLD;
		delete process.env.LLM_CONTENT_FILTER_TIER_LENIENT_SCORE_THRESHOLD;
	});

	test("records which input matched, overall and per category", () => {
		const evaluation = evaluateTieredContentFilter(
			[
				{
					flagged: false,
					category_scores: { sexual: 0.95, "sexual/minors": 0.001 },
				},
				{
					flagged: false,
					category_scores: { sexual: 0.2, "sexual/minors": 0.1 },
					input_type: "image",
				},
				{
					flagged: false,
					category_scores: { violence: 0.1 },
					input_type: "image",
				},
			],
			"lenient",
			0.01,
		);
		expect(evaluation.matchedInputTypes).toEqual(["text", "image"]);
		expect(evaluation.categoryInputTypes).toEqual({
			sexual: ["text"],
			"sexual/minors": ["image"],
		});
	});

	test("strict flags on the moderation flag alone", () => {
		expect(
			evaluateTieredContentFilter(
				[{ flagged: true, category_scores: { violence: 0.2 } }],
				"strict",
			),
		).toEqual({
			violation: true,
			flagged: true,
			matchedCategories: [],
			matchedGroups: [],
			categoryScores: { violence: 0.2 },
			matchedInputTypes: ["text"],
			categoryInputTypes: {},
		});
	});

	test("strict flags above 0.5, lenient only above 0.9", () => {
		const results: OpenAIModerationResult[] = [
			{ flagged: false, category_scores: { violence: 0.6, hate: 0.1 } },
			{ flagged: false, category_scores: { violence: 0.3, harassment: 0.55 } },
		];
		expect(evaluateTieredContentFilter(results, "strict")).toEqual({
			violation: true,
			flagged: false,
			matchedCategories: ["violence", "harassment"],
			matchedGroups: [],
			categoryScores: { violence: 0.6, hate: 0.1, harassment: 0.55 },
			matchedInputTypes: ["text"],
			categoryInputTypes: { violence: ["text"], harassment: ["text"] },
		});
		expect(evaluateTieredContentFilter(results, "lenient")).toMatchObject({
			violation: false,
			matchedCategories: [],
		});
		expect(
			evaluateTieredContentFilter(
				[{ flagged: true, category_scores: { sexual: 0.95 } }],
				"lenient",
			),
		).toMatchObject({ violation: true, matchedCategories: ["sexual"] });
	});

	test("lenient ignores the moderation flag", () => {
		expect(
			evaluateTieredContentFilter(
				[{ flagged: true, category_scores: { violence: 0.6 } }],
				"lenient",
			),
		).toMatchObject({ violation: false, flagged: true });
	});

	test("no results never violates", () => {
		expect(evaluateTieredContentFilter([], "strict")).toEqual({
			violation: false,
			flagged: false,
			matchedCategories: [],
			matchedGroups: [],
			categoryScores: {},
		});
	});

	test("sexual/minors matches csam above its own threshold at every level", () => {
		const results: OpenAIModerationResult[] = [
			{
				flagged: false,
				category_scores: { "sexual/minors": 0.02, sexual: 0.3 },
			},
		];
		for (const level of ["strict", "lenient"] as const) {
			expect(evaluateTieredContentFilter(results, level)).toMatchObject({
				violation: true,
				matchedCategories: ["sexual/minors"],
				matchedGroups: ["csam"],
			});
		}
		expect(evaluateTieredContentFilter(results, "lenient", 0.05)).toMatchObject(
			{ violation: false, matchedGroups: [] },
		);
	});

	test("groups OpenAI categories, including the ones strict flags", () => {
		expect(
			evaluateTieredContentFilter(
				[
					{
						flagged: true,
						categories: { sexual: true, violence: false },
						category_scores: { sexual: 0.4, violence: 0.1 },
					},
				],
				"strict",
			),
		).toMatchObject({ violation: true, matchedGroups: ["sexual"] });
		expect(
			evaluateTieredContentFilter(
				[{ flagged: false, category_scores: { violence: 0.95 } }],
				"lenient",
			),
		).toMatchObject({ violation: true, matchedGroups: [] });
	});

	test("groups internal blocks by rule, not by the tags that fire together", () => {
		const internal = (rules: string[]): OpenAIModerationResult => ({
			flagged: true,
			categories: {
				child_exploitation: true,
				sexual_content: true,
				malware_cyber: true,
			},
			category_scores: {
				child_exploitation: 1,
				sexual_content: 1,
				malware_cyber: 1,
			},
			rules,
		});
		expect(
			evaluateTieredContentFilter(
				[internal(["malware_operational", "obfuscation_evasion"])],
				"lenient",
			),
		).toMatchObject({ violation: true, matchedGroups: ["cyber"] });
		expect(
			evaluateTieredContentFilter(
				[internal(["minor_plus_sexual_conjunction", "nudify_targeted"])],
				"lenient",
			).matchedGroups,
		).toEqual(["csam", "sexual"]);
		expect(
			evaluateTieredContentFilter(
				[internal(["jailbreak_plus_harm"])],
				"strict",
			),
		).toMatchObject({ violation: true, matchedGroups: [] });
		expect(evaluateTieredContentFilter([internal([])], "strict")).toMatchObject(
			{ violation: true, matchedGroups: [] },
		);
	});

	test("inverted thresholds fall back to the defaults for both", () => {
		process.env.LLM_CONTENT_FILTER_TIER_STRICT_SCORE_THRESHOLD = "0.95";
		process.env.LLM_CONTENT_FILTER_TIER_LENIENT_SCORE_THRESHOLD = "0.5";
		expect(getStrictContentFilterScoreThreshold()).toBe(0.5);
		expect(getLenientContentFilterScoreThreshold()).toBe(0.9);
	});

	test("thresholds come from the environment when valid", () => {
		process.env.LLM_CONTENT_FILTER_TIER_STRICT_SCORE_THRESHOLD = "0.8";
		process.env.LLM_CONTENT_FILTER_TIER_LENIENT_SCORE_THRESHOLD = "2";
		expect(getStrictContentFilterScoreThreshold()).toBe(0.8);
		expect(getLenientContentFilterScoreThreshold()).toBe(0.9);
		expect(
			evaluateTieredContentFilter(
				[{ flagged: false, category_scores: { violence: 0.7 } }],
				"strict",
			),
		).toMatchObject({ violation: false });
	});
});

describe("buildGatewayContentFilterEvaluation", () => {
	const plan = {
		provider: "openai",
		tier: 1,
		overridden: false,
		level: "strict" as const,
		enforce: true,
		classifier: "openai" as const,
		shadowClassifiers: [],
		internalScope: "full" as const,
		openaiScope: "latest_turn" as const,
		moderateImages: true,
		blockGroups: null,
		csamScoreThreshold: 0.01,
		preserveFlaggedPayloads: true,
		preserveFlaggedGroups: ["csam" as const, "sexual" as const],
		preserveFlaggedImages: true,
		preserveImagesMinorsThreshold: 0.9,
	};
	const violation = {
		violation: true,
		flagged: true,
		matchedCategories: ["violence"],
		matchedGroups: [],
		categoryScores: { violence: 0.9 },
	};

	test("blocks only violations in the plan's block groups", () => {
		const groupedPlan = { ...plan, blockGroups: ["csam" as const] };
		expect(
			buildGatewayContentFilterEvaluation(groupedPlan, violation, false, 5),
		).toMatchObject({ violation: true, action: "logged", enforced: true });
		expect(
			buildGatewayContentFilterEvaluation(
				groupedPlan,
				{
					...violation,
					matchedCategories: ["sexual/minors"],
					matchedGroups: ["csam"],
				},
				false,
				5,
			),
		).toMatchObject({ action: "blocked", matchedGroups: ["csam"] });
		expect(
			buildGatewayContentFilterEvaluation(
				{ ...plan, blockGroups: [] },
				violation,
				false,
				5,
			),
		).toMatchObject({ action: "logged" });
	});

	test("records the internal classifier's input scope", () => {
		expect(
			buildGatewayContentFilterEvaluation(
				{
					...plan,
					classifier: "internal",
					internalScope: "latest_turn",
				},
				violation,
				false,
				5,
			),
		).toMatchObject({ classifier: "internal", internalScope: "latest_turn" });
	});

	test("marks enforced violations as blocked", () => {
		expect(
			buildGatewayContentFilterEvaluation(plan, violation, false, 42),
		).toEqual({
			sampled: true,
			classifier: "openai",
			provider: "openai",
			tier: 1,
			overridden: false,
			level: "strict",
			violation: true,
			action: "blocked",
			enforced: true,
			flagged: true,
			matchedCategories: ["violence"],
			matchedGroups: [],
			categoryScores: { violence: 0.9 },
			moderationFailed: false,
			durationMs: 42,
		});
	});

	test("marks log-only violations as logged and clean requests as passed", () => {
		expect(
			buildGatewayContentFilterEvaluation(
				{ ...plan, enforce: false, exemptReason: "global_log_only" },
				violation,
				false,
				10,
			),
		).toMatchObject({ action: "logged", exemptReason: "global_log_only" });
		expect(
			buildGatewayContentFilterEvaluation(
				plan,
				{ ...violation, violation: false, matchedCategories: [] },
				true,
				10,
			),
		).toMatchObject({ action: "passed", moderationFailed: true });
	});

	test("builds a shadow verdict that never carries an action", () => {
		const verdict = buildContentFilterShadowVerdict(
			{ ...plan, internalScope: "latest_turn" },
			"internal",
			violation,
			false,
			12,
			{ classifierDurationMs: 11, classifierRequests: 1 },
		);
		expect(verdict).toEqual({
			classifier: "internal",
			violation: true,
			flagged: true,
			matchedCategories: ["violence"],
			matchedGroups: [],
			categoryScores: { violence: 0.9 },
			moderationFailed: false,
			durationMs: 12,
			classifierDurationMs: 11,
			classifierRequests: 1,
			internalScope: "latest_turn",
		});
		expect(
			buildContentFilterShadowVerdict(plan, "openai", violation, false, 3),
		).not.toHaveProperty("internalScope");
	});
});

describe("getContentFilterBlockMessage", () => {
	test("names child safety when it authorized the block", () => {
		expect(getContentFilterBlockMessage({ blockGroups: null }, ["csam"])).toBe(
			GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
		);
		expect(
			getContentFilterBlockMessage({ blockGroups: ["csam", "sexual"] }, [
				"sexual",
				"csam",
			]),
		).toBe(GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE);
	});

	test("keeps the generic message when another group authorized the block", () => {
		expect(
			getContentFilterBlockMessage({ blockGroups: ["sexual"] }, [
				"sexual",
				"csam",
			]),
		).toBe(GATEWAY_CONTENT_FILTER_MESSAGE);
		expect(getContentFilterBlockMessage({ blockGroups: null }, ["cyber"])).toBe(
			GATEWAY_CONTENT_FILTER_MESSAGE,
		);
	});
});
