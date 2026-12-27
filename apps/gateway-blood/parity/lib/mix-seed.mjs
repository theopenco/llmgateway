// Organizations with several features at once, for corpus/mix.mjs: the columns of each feature laid over each other.
import { CHAIN_TENANTS } from "./chains-seed.mjs";
import { FOUR, FOUR_PROVIDERS } from "./providers.mjs";
import {
	CUSTOM_TENANTS,
	GRAPH_TENANTS,
	SMART_TENANTS,
} from "./routes-seed.mjs";
import { GUEST_TENANTS, PLAN_TENANTS, SHARING_TENANTS } from "./seed.mjs";

const [FIRST, SECOND, THIRD] = FOUR_PROVIDERS;
const enterprise = (...features) => ({
	plan: "enterprise",
	retention_level: "none",
	enterprise_features: features,
});
const policy = (rules) => ({
	org: {
		provider_compliance_policy: JSON.stringify({ enabled: true, ...rules }),
	},
});
const vouched = { org: { trust_tier_override: 1 } };
/** A provider of its own that also has a model of the catalogue, for less. */
const own = {
	project: { mode: "hybrid" },
	providerKeys: CUSTOM_TENANTS.custom_own.providerKeys.slice(0, 1),
	customModels: [
		...CUSTOM_TENANTS.custom_own.customModels,
		{
			model_name: FOUR.id,
			input_price: "0.00000001",
			output_price: "0.00000002",
			vision: true,
			tools: true,
			reasoning: true,
			json_output: true,
		},
	],
};
const routed = (name) => ({
	routes: { [name]: GRAPH_TENANTS.graphs.routes[name] },
	org: enterprise("advanced_routing"),
});
const guarded = {
	org: enterprise("guardrails"),
	guardrails: { organization: { enabled: true } },
};

const FEATURE_TENANTS = {
	smart: SMART_TENANTS.smart_jev,
	route: routed("by-order"),
	detour: over(own, routed("own-priced")),
	custom: own,
	rival: { ...own, org: enterprise("custom_providers") },
	prompt: { prompts: CHAIN_TENANTS.prompts.prompts },
	filter: vouched,
	flagged: vouched,
	guarded,
	stopped: guarded,
	policy: policy({ blockedProviders: [SECOND, "azure"] }),
	forgets: policy({ zeroDataRetention: true }),
	devpass: PLAN_TENANTS.dev_fresh,
	chatplan: PLAN_TENANTS.chat_plus,
	guest: GUEST_TENANTS.guest_paying,
	unpaid: { org: { credits: "0" } },
	sponsored: { org: { credits: "0" } },
	coding: SHARING_TENANTS.sharing_own,
	cached: { project: { caching_enabled: true, cache_duration_seconds: 60 } },
	denied: { rules: [["deny_providers", { providers: [FIRST, "azure"] }]] },
	limited: {
		rateLimits: [
			{ provider: FIRST, model: FOUR.id, max_rpm: 0, mode: "lax" },
			{ provider: "openai", model: "gpt-5.4-mini", max_rpm: 0, mode: "lax" },
			{ provider: THIRD, model: FOUR.id, max_rpm: 0, mode: "soft" },
		],
	},
	budgeted: {
		member: { columns: { usage_limit: "20" } },
		project: { usage_limit: "20" },
		spent: "5",
	},
	barred: {
		rules: [["allow_models", { models: ["no-such-model"] }]],
	},
	nobody: policy({ allowedProviders: ["nobody"] }),
	overspent: { project: { usage_limit: "2" }, spent: "5" },
};

/** Lays `b` over `a`: rows and features of both, and of a column both set the later one. */
function over(a, b) {
	if (Array.isArray(a) && Array.isArray(b)) {
		return [...new Set([...a, ...b])];
	}
	if (a && b && typeof a === "object" && typeof b === "object") {
		return Object.fromEntries(
			[...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [
				key,
				over(a[key], b[key]),
			]),
		);
	}
	return b ?? a;
}

const named = new Map();
export const MIX_TENANTS = {};

/**
 * The organization with all of `features`, the same one for the same columns, and the gateways for it: a feature of the
 * enterprise plan can only be had without a licence outside of production.
 */
export function tenantOf(features) {
	const having = features.filter((name) => FEATURE_TENANTS[name]);
	const tenant = having.map((name) => FEATURE_TENANTS[name]).reduce(over, {});
	const key = JSON.stringify(tenant);
	if (!named.has(key)) {
		const name = `mix_${having.join("_") || "plain"}`;
		named.set(key, name);
		MIX_TENANTS[name] = tenant;
	}
	return {
		tenant: named.get(key),
		env: tenant.org?.plan === "enterprise" ? "mix_licensed" : "mix",
	};
}
