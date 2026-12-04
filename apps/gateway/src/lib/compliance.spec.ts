import { describe, expect, it, afterEach, beforeEach } from "vitest";

import { getProviderDefinition } from "@llmgateway/models";

import {
	filterCompliantProviders,
	getActiveCompliancePolicy,
	getComplianceFailureReasons,
	getEffectiveRetentionLevel,
	isModelIdCompliant,
	isProviderIdCompliant,
	isWebSearchEngineCompliant,
	isZeroDataRetentionEnabled,
	applyDpaRequirement,
	isDpaEnforcementEnabled,
	withDpaEnforcement,
} from "./compliance.js";

import type {
	ProviderCompliancePolicy,
	ProviderDefinition,
} from "@llmgateway/models";

const POLICY: ProviderCompliancePolicy = {
	enabled: true,
	requireSoc2: true,
};

describe("zero data retention", () => {
	it("overrides stored payload retention", () => {
		const organization = {
			id: "org-test",
			plan: "enterprise",
			retentionLevel: "retain" as const,
			providerCompliancePolicy: {
				enabled: true,
				zeroDataRetention: true,
			},
		};

		expect(isZeroDataRetentionEnabled(organization)).toBe(true);
		expect(getEffectiveRetentionLevel(organization)).toBe("none");
	});

	it("does not treat legacy no-prompt-logging policies as ZDR", () => {
		const organization = {
			id: "org-test",
			plan: "enterprise",
			retentionLevel: "retain" as const,
			providerCompliancePolicy: {
				enabled: true,
				blockPromptLogging: true,
			},
		};

		expect(isZeroDataRetentionEnabled(organization)).toBe(false);
		expect(getEffectiveRetentionLevel(organization)).toBe("retain");
	});

	it("uses the configured retention level without ZDR", () => {
		expect(
			getEffectiveRetentionLevel({
				id: "org-test",
				plan: "enterprise",
				retentionLevel: "retain",
				providerCompliancePolicy: { enabled: false },
			}),
		).toBe("retain");
	});

	it("enforces stored ZDR without enterprise access", () => {
		const organization = {
			id: "org-test",
			plan: "pro",
			retentionLevel: "retain" as const,
			providerCompliancePolicy: {
				enabled: true,
				zeroDataRetention: true,
			},
		};

		expect(isZeroDataRetentionEnabled(organization)).toBe(true);
		expect(getEffectiveRetentionLevel(organization)).toBe("none");
	});
});

describe("isProviderIdCompliant with custom providers", () => {
	it("fails closed for custom without a compliance context", () => {
		expect(isProviderIdCompliant("custom", POLICY)).toBe(false);
		expect(isProviderIdCompliant("custom", POLICY, {})).toBe(false);
		expect(
			isProviderIdCompliant("custom", POLICY, { customAttestation: null }),
		).toBe(false);
	});

	it("allows custom when the attestation satisfies the policy", () => {
		expect(
			isProviderIdCompliant("custom", POLICY, {
				customAttestation: { soc2: 2 },
			}),
		).toBe(true);
	});

	it("blocks custom when the attestation misses a requirement", () => {
		expect(
			isProviderIdCompliant(
				"custom",
				{ enabled: true, blockPromptLogging: true },
				{ customAttestation: { soc2: 2, promptLogging: true } },
			),
		).toBe(false);
	});

	it("never applies the attestation to catalogue providers", () => {
		const fullyCompliant = {
			soc2: 2 as const,
			iso27001: true,
			gdpr: true,
			apiTraining: false,
			promptLogging: false,
			headquarters: "US",
		};
		// deepseek does not hold SOC 2 in the catalogue; a custom attestation
		// must not be able to clear it.
		expect(
			isProviderIdCompliant("deepseek", POLICY, {
				customAttestation: fullyCompliant,
			}),
		).toBe(false);
		// openai is compliant on its own; the context must not change that.
		expect(
			isProviderIdCompliant("openai", POLICY, {
				customAttestation: fullyCompliant,
			}),
		).toBe(isProviderIdCompliant("openai", POLICY));
	});

	it("treats everything as compliant when the policy is disabled", () => {
		expect(isProviderIdCompliant("custom", { enabled: false })).toBe(true);
	});
});

describe("getActiveCompliancePolicy fails closed", () => {
	const fullPolicy: ProviderCompliancePolicy = {
		enabled: true,
		blockStealthProviders: true,
		allowedProviders: ["openai"],
	};

	it("enforces an enabled policy regardless of plan or license", () => {
		// A lapsed enterprise plan (or a gateway without a valid license) must
		// not silently drop an org's routing restrictions.
		for (const plan of ["free", "pro", "enterprise"]) {
			expect(
				getActiveCompliancePolicy({
					id: "org-test",
					plan,
					providerCompliancePolicy: fullPolicy,
				}),
			).toEqual(fullPolicy);
		}
	});

	it("returns undefined when no policy is configured or enabled", () => {
		expect(
			getActiveCompliancePolicy({ id: "org-test", plan: "enterprise" }),
		).toBeUndefined();
		expect(
			getActiveCompliancePolicy({
				id: "org-test",
				plan: "enterprise",
				providerCompliancePolicy: { ...fullPolicy, enabled: false },
			}),
		).toBeUndefined();
	});
});

describe("getActiveCompliancePolicy for DevPass", () => {
	it("uses standard routing when the policy is disabled", () => {
		expect(
			getActiveCompliancePolicy({
				id: "org-test",
				kind: "devpass",
				plan: "free",
				providerCompliancePolicy: {
					enabled: false,
					blockApiTraining: true,
				},
			}),
		).toBeUndefined();
	});

	it("enforces stored policies as-is, without narrowing by kind", () => {
		// The DevPass write paths can only store {enabled, blockApiTraining}, so
		// narrowing by kind is a no-op for well-formed devpass policies — and a
		// fuller policy reaching a devpass org out-of-band must fail closed, not
		// have its allow lists silently dropped. Enforce what is stored.
		const fullPolicy: ProviderCompliancePolicy = {
			enabled: true,
			blockApiTraining: true,
			requireGdpr: true,
			blockPromptLogging: true,
			allowedProviders: ["openai"],
		};
		expect(
			getActiveCompliancePolicy({
				id: "org-test",
				kind: "devpass",
				plan: "enterprise",
				providerCompliancePolicy: fullPolicy,
			}),
		).toEqual(fullPolicy);
	});

	it("fails closed on unknown training policies", () => {
		const policy = getActiveCompliancePolicy({
			id: "org-test",
			kind: "devpass",
			plan: "free",
			providerCompliancePolicy: {
				enabled: true,
				blockApiTraining: true,
			},
		});

		expect(policy).toBeDefined();
		expect(isProviderIdCompliant("openai", policy!)).toBe(true);
		expect(isProviderIdCompliant("deepseek", policy!)).toBe(false);
		expect(isProviderIdCompliant("quartz", policy!)).toBe(false);
	});
});

describe("filterCompliantProviders passes context through", () => {
	const list = [
		{ providerId: "openai" },
		{ providerId: "custom" },
		{ providerId: "deepseek" },
	];

	it("drops custom without an attestation", () => {
		expect(
			filterCompliantProviders(list, POLICY).map((p) => p.providerId),
		).toEqual(["openai"]);
	});

	it("keeps custom with a compliant attestation", () => {
		expect(
			filterCompliantProviders(list, POLICY, {
				customAttestation: { soc2: 1 },
			}).map((p) => p.providerId),
		).toEqual(["openai", "custom"]);
	});
});

describe("mapping data policy overrides", () => {
	const zdr: ProviderCompliancePolicy = {
		enabled: true,
		zeroDataRetention: true,
	};
	const retains = { promptLogging: true, retentionPeriod: "30 days" };

	it("fails a ZDR provider whose mapping retains data", () => {
		expect(isProviderIdCompliant("aws-bedrock", zdr)).toBe(true);
		expect(
			isProviderIdCompliant("aws-bedrock", zdr, { mappingDataPolicy: retains }),
		).toBe(false);
		expect(
			getComplianceFailureReasons("aws-bedrock", "claude-fable-5-2", zdr, {
				mappingDataPolicy: retains,
			}),
		).toContain("zeroDataRetention");
	});

	it("keeps the provider compliant when the policy allows retention", () => {
		expect(
			isProviderIdCompliant("aws-bedrock", POLICY, {
				mappingDataPolicy: retains,
			}),
		).toBe(true);
	});
});

describe("provider restriction lists", () => {
	it("blocks a catalogue provider on the deny list even when certified", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedProviders: ["openai"],
		};
		expect(isProviderIdCompliant("openai", policy)).toBe(false);
		expect(isProviderIdCompliant("anthropic", policy)).toBe(true);
	});

	it("a non-empty allow list blocks unlisted providers", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			allowedProviders: ["anthropic"],
		};
		expect(isProviderIdCompliant("anthropic", policy)).toBe(true);
		expect(isProviderIdCompliant("openai", policy)).toBe(false);
	});

	it("addresses custom providers as custom:<name>", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedProviders: ["custom:acme"],
		};
		expect(
			isProviderIdCompliant("custom", policy, {
				customAttestation: { soc2: 2 },
				customProviderName: "acme",
			}),
		).toBe(false);
		expect(
			isProviderIdCompliant("custom", policy, {
				customAttestation: { soc2: 2 },
				customProviderName: "other",
			}),
		).toBe(true);
	});

	it("an allow list without the custom ref blocks custom traffic", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			allowedProviders: ["custom:acme"],
		};
		expect(
			isProviderIdCompliant("custom", policy, {
				customAttestation: { soc2: 2 },
				customProviderName: "acme",
			}),
		).toBe(true);
		expect(
			isProviderIdCompliant("custom", policy, {
				customAttestation: { soc2: 2 },
				customProviderName: "other",
			}),
		).toBe(false);
	});

	it("a listed custom provider still needs a compliant attestation", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			requireSoc2: true,
			allowedProviders: ["custom:acme"],
		};
		expect(
			isProviderIdCompliant("custom", policy, {
				customAttestation: null,
				customProviderName: "acme",
			}),
		).toBe(false);
	});
});

describe("isModelIdCompliant", () => {
	it("applies no restriction without model lists", () => {
		expect(isModelIdCompliant("gpt-5.2", { enabled: true })).toBe(true);
	});

	it("blocks models on the deny list", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedModels: ["gpt-5.2"],
		};
		expect(isModelIdCompliant("gpt-5.2", policy)).toBe(false);
		expect(isModelIdCompliant("claude-sonnet-4-6", policy)).toBe(true);
	});

	it("a non-empty allow list blocks unlisted models", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			allowedModels: ["claude-sonnet-4-6"],
		};
		expect(isModelIdCompliant("claude-sonnet-4-6", policy)).toBe(true);
		expect(isModelIdCompliant("gpt-5.2", policy)).toBe(false);
	});

	it("custom-provider models answer to their <provider>/<model> ref", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedModels: ["acme/my-model"],
		};
		expect(
			isModelIdCompliant("my-model", policy, { customProviderName: "acme" }),
		).toBe(false);
		expect(
			isModelIdCompliant("my-model", policy, { customProviderName: "other" }),
		).toBe(true);
		// Without a custom provider the scoped ref never matches.
		expect(isModelIdCompliant("my-model", policy)).toBe(true);
	});

	it("custom-provider models also answer to their bare name", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedModels: ["my-model"],
		};
		expect(
			isModelIdCompliant("my-model", policy, { customProviderName: "acme" }),
		).toBe(false);
	});
});

describe("getComplianceFailureReasons", () => {
	it("names the requirement a catalogue provider misses", () => {
		// deepseek does not hold SOC 2 in the catalogue.
		expect(getComplianceFailureReasons("deepseek", "gpt-5.2", POLICY)).toEqual([
			"requireSoc2",
		]);
		expect(getComplianceFailureReasons("openai", "gpt-5.2", POLICY)).toEqual(
			[],
		);
	});

	it("reports every rule that fired, provider and model lists included", () => {
		expect(
			getComplianceFailureReasons("deepseek", "gpt-5.2", {
				enabled: true,
				requireSoc2: true,
				blockedProviders: ["deepseek"],
				blockedModels: ["gpt-5.2"],
			}),
		).toEqual(["blockedProviders", "requireSoc2", "blockedModels"]);
	});

	it("fails closed with a reason for an unknown provider", () => {
		expect(
			getComplianceFailureReasons("not-a-provider", "gpt-5.2", POLICY),
		).toEqual(["unknownProvider"]);
	});

	it("reports a missing custom attestation", () => {
		expect(
			getComplianceFailureReasons("custom", "my-model", POLICY, {
				customProviderName: "acme",
			}),
		).toEqual(["noAttestation"]);
		expect(
			getComplianceFailureReasons("custom", "my-model", POLICY, {
				customProviderName: "acme",
				customAttestation: { soc2: 2 },
			}),
		).toEqual([]);
	});

	// Every non-compliant pair must yield at least one reason, or the routing
	// analytics would show a compliance drop with nothing under it.
	it("never returns empty for a blocked custom model ref", () => {
		expect(
			getComplianceFailureReasons(
				"custom",
				"my-model",
				{ enabled: true, blockedModels: ["acme/my-model"] },
				{ customProviderName: "acme", customAttestation: { soc2: 2 } },
			),
		).toEqual(["blockedModels"]);
	});
});

describe("model lists with virtual aliases", () => {
	const CUT = "deepseek-v4.1-flash-1017";

	it("a blocked alias blocks the model it resolves to", () => {
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockedModels: ["deepseek-v4.1-flash-latest"],
		};
		expect(isModelIdCompliant(CUT, policy)).toBe(false);
		expect(getComplianceFailureReasons("tencent", CUT, policy)).toContain(
			"blockedModels",
		);
	});

	it("a blocked model blocks a listing named after its alias", () => {
		expect(
			isModelIdCompliant("deepseek-v4.1-flash-latest", {
				enabled: true,
				blockedModels: [CUT],
			}),
		).toBe(false);
	});

	it("an alias-only allow list does not admit the model", () => {
		expect(
			isModelIdCompliant(CUT, {
				enabled: true,
				allowedModels: ["deepseek-v4.1-flash-latest"],
			}),
		).toBe(false);
	});

	it("ignores alias lists while the policy is disabled", () => {
		expect(
			isModelIdCompliant(CUT, {
				enabled: false,
				blockedModels: ["deepseek-v4.1-flash-latest"],
			}),
		).toBe(true);
	});
});
describe("data-protection controls on non-enterprise plans", () => {
	it("actually blocks a non-adequacy provider for a free-plan org", () => {
		// The point of the whole split: a free-plan customer can stop personal
		// data reaching a provider with no GDPR posture.
		const policy = getActiveCompliancePolicy({
			id: "org-test",
			plan: "free",
			providerCompliancePolicy: { enabled: true, requireGdpr: true },
		});

		expect(policy).toBeDefined();
		expect(isProviderIdCompliant("deepseek", policy!)).toBe(false);
		expect(isProviderIdCompliant("openai", policy!)).toBe(true);
	});
});

describe("signed-DPA requirement (REQUIRE_PROVIDER_DPA_FOR_GDPR)", () => {
	const originalFlag = process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR;

	beforeEach(() => {
		delete process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR;
	});

	afterEach(() => {
		if (originalFlag === undefined) {
			delete process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR;
		} else {
			process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR = originalFlag;
		}
	});

	const GDPR_POLICY: ProviderCompliancePolicy = {
		enabled: true,
		requireGdpr: true,
	};

	it("is disabled unless the flag is exactly 'true'", () => {
		expect(isDpaEnforcementEnabled()).toBe(false);
		process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR = "1";
		expect(isDpaEnforcementEnabled()).toBe(false);
		process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR = "true";
		expect(isDpaEnforcementEnabled()).toBe(true);
	});

	it("passes the policy through untouched when the flag is off", async () => {
		expect(await withDpaEnforcement(GDPR_POLICY)).toBe(GDPR_POLICY);
		expect(await withDpaEnforcement(undefined)).toBeUndefined();
	});

	it("passes through when the policy does not require GDPR, even with the flag on", async () => {
		process.env.REQUIRE_PROVIDER_DPA_FOR_GDPR = "true";
		const policy: ProviderCompliancePolicy = {
			enabled: true,
			blockApiTraining: true,
		};
		expect(await withDpaEnforcement(policy)).toBe(policy);
	});

	it("blocks a GDPR-compliant provider without a signed DPA on record", () => {
		// openai is gdpr: true in the catalogue, so it passes requireGdpr alone…
		expect(isProviderIdCompliant("openai", GDPR_POLICY)).toBe(true);

		// …but not once the DPA requirement is applied with an empty signed set.
		const enforced = applyDpaRequirement(GDPR_POLICY, new Set());
		expect(isProviderIdCompliant("openai", enforced)).toBe(false);
	});

	it("keeps providers with a signed DPA routable", () => {
		const enforced = applyDpaRequirement(GDPR_POLICY, new Set(["openai"]));
		expect(isProviderIdCompliant("openai", enforced)).toBe(true);
		// anthropic is also gdpr: true, but has no signed DPA in this set.
		expect(isProviderIdCompliant("anthropic", enforced)).toBe(false);
		// deepseek stays blocked by requireGdpr itself either way.
		expect(isProviderIdCompliant("deepseek", enforced)).toBe(false);
	});

	it("does not block custom providers, whose posture is the attestation", () => {
		const enforced = applyDpaRequirement(
			{ enabled: true, requireGdpr: true },
			new Set(),
		);
		expect(
			isProviderIdCompliant("custom", enforced, {
				customProviderName: "my-endpoint",
				customAttestation: {
					gdpr: true,
					soc2: null,
					iso27001: null,
					apiTraining: false,
					promptLogging: false,
					headquarters: "DE",
				},
			}),
		).toBe(true);
	});

	it("blocks an Airside carrier that self-declares GDPR without a DPA record", () => {
		const carrier: ProviderDefinition = {
			...getProviderDefinition("openai")!,
			id: "acme-carrier",
			managedInAirside: true,
		};
		const context = { effectiveProviders: [carrier] };
		expect(isProviderIdCompliant("acme-carrier", GDPR_POLICY, context)).toBe(
			true,
		);

		const enforced = applyDpaRequirement(GDPR_POLICY, new Set(), [carrier]);
		expect(isProviderIdCompliant("acme-carrier", enforced, context)).toBe(
			false,
		);

		const signed = applyDpaRequirement(GDPR_POLICY, new Set(["acme-carrier"]), [
			carrier,
		]);
		expect(isProviderIdCompliant("acme-carrier", signed, context)).toBe(true);
	});

	it("leaves the internal router exempt", () => {
		// `llmgateway` has no upstream operator to contract with, so blocking it
		// would break routing the DPA requirement is not about.
		const enforced = applyDpaRequirement(GDPR_POLICY, new Set());
		expect(enforced.blockedProviders).not.toContain("llmgateway");
		expect(enforced.blockedProviders).not.toContain("custom");
	});

	it("preserves an existing blockedProviders list", () => {
		const enforced = applyDpaRequirement(
			{ ...GDPR_POLICY, blockedProviders: ["groq"] },
			new Set(["openai", "groq"]),
		);
		expect(enforced.blockedProviders).toContain("groq");
		expect(isProviderIdCompliant("groq", enforced)).toBe(false);
		expect(isProviderIdCompliant("openai", enforced)).toBe(true);
	});
});

describe("isWebSearchEngineCompliant", () => {
	it("applies org and key policies together", () => {
		const policy = getActiveCompliancePolicy(
			{
				id: "org-test",
				plan: "enterprise",
				providerCompliancePolicy: { enabled: true, requireSoc2: true },
			},
			{ providerCompliancePolicy: { enabled: true, blockApiTraining: true } },
		)!;
		expect(isWebSearchEngineCompliant("perplexity", policy)).toBe(true);
		expect(isWebSearchEngineCompliant("exa", policy)).toBe(false);
	});

	it("fails closed under zero data retention", () => {
		const policy = { enabled: true, zeroDataRetention: true };
		expect(isWebSearchEngineCompliant("perplexity", policy)).toBe(false);
		expect(isWebSearchEngineCompliant("exa", policy)).toBe(false);
	});
});
