// Tenants for typed decisions, whose models no other endpoint serves: keys of their own, caps and rules about them.

const own = (...providerKeys) => ({
	project: { mode: "api-keys" },
	providerKeys,
});
const JEV = "jev-1.14.0";

export const DECISION_TENANTS = {
	decides: own(
		...[
			"typesafe",
			"openai",
			"perplexity",
			"deepinfra",
			"google-ai-studio",
		].map((provider) => ({ provider })),
		{ provider: "azure", options: { azure_resource: "customer-resource" } },
		{
			provider: "cloudflare",
			options: { cloudflare_account_id: "f".repeat(32) },
		},
	),
	decides_twice: own(
		{ provider: "typesafe" },
		{ provider: "typesafe", sort_order: 1 },
	),
	decides_hybrid: {
		project: { mode: "hybrid" },
		providerKeys: [{ provider: "typesafe" }],
	},
	decides_poor: {
		project: { mode: "hybrid" },
		org: { credits: "0", retention_level: "none" },
	},
	decides_wrong: own(
		{ provider: "azure", options: { azure_resource: "no_host!" } },
		{ provider: "cloudflare", options: {} },
	),
	decides_elsewhere: own(
		{ provider: "azure", base_url: "https://own.parity.test/openai/" },
		{ provider: "cloudflare", base_url: "https://own.parity.test/ai//" },
		{ provider: "deepinfra", base_url: "https://own.parity.test/v1/openai/" },
	),
	decides_abroad: own({
		provider: "aws-bedrock",
		options: { aws_bedrock_region: "eu", aws_bedrock_region_prefix: "eu." },
	}),
	decides_capped: {
		rateLimits: [
			{ provider: "typesafe", model: null, max_rpm: 1 },
			{ provider: null, model: "gpt-6-luna-decisions", max_rpm: 0 },
			{ provider: "perplexity", model: null, max_rpm: 1, max_rpd: 1 },
		],
	},
	decides_alias: { rules: [["allow_models", { models: ["jev-latest"] }]] },
	decides_not_jev: { rules: [["deny_models", { models: [JEV] }]] },
	decides_not_here: {
		rules: [["deny_providers", { providers: ["typesafe"] }]],
	},
	decides_cheap: { rules: [["allow_pricing", { maxInputPrice: 1e-8 }]] },
	decides_paid: { rules: [["allow_pricing", { pricingType: "free" }]] },
	decides_strictly: {
		org: {
			provider_compliance_policy: JSON.stringify({
				enabled: true,
				zeroDataRetention: true,
			}),
		},
	},
};
