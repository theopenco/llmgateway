// Tenants for the ways to name a model that is not simply one of the catalogue: free ones first.

const VERIFIED = { email_verified: true };
/** What the tenants of the free models have beside a verified address. */
const FREE = {
	plain: {},
	nocredits: { org: { credits: "0", retention_level: "none" } },
	nocredits_retains: { org: { credits: "0" } },
	keyspent: { key: { usage_limit: "1", usage: "1.5" } },
	keyexpired: { key: { expires_at: "2026-02-01 00:00:00" } },
	memberspent: { member: { columns: { usage_limit: "2" } }, spent: "5" },
	projectspent: { project: { usage_limit: "2" }, spent: "5" },
	hybrid: { project: { mode: "hybrid" } },
	hybrid_nocredits: {
		org: { credits: "0", retention_level: "none" },
		project: { mode: "hybrid" },
	},
	byok: {
		project: { mode: "api-keys" },
		providerKeys: [{ provider: "zai" }],
	},
	enterprise: { org: { plan: "enterprise" } },
	paidonly: { rules: [["deny_pricing", { pricingType: "free" }]] },
	freeonly: { rules: [["allow_pricing", { pricingType: "free" }]] },
};

/** Providers a tenant added itself. `{port}` stands for the port of the scripted provider. */
const custom = (name, columns) => ({
	provider: "custom",
	name,
	base_url: "http://127.0.0.1:{port}",
	...columns,
});
const PRICED = { input_price: "0.000002", output_price: "0.000007" };
/** What the tenants say about the models of their provider `acme`. */
const DESCRIBED = {
	priced: {
		...PRICED,
		cached_input_price: "0.0000005",
		cache_read_input_price: "0.0000003",
		cache_write_input_price: "0.0000025",
		cache_write_input_price1h: "0.000004",
		request_price: "0.001",
		web_search_price: "0.01",
		context_size: 200_000,
		max_output: 8000,
		streaming: "true",
		vision: true,
		tools: true,
		reasoning: true,
		json_output: true,
		audio: true,
	},
	"input-only": { input_price: "0.000002" },
	"cached-only": { cached_input_price: "0.0000005" },
	unpriced: { display_name: "Without prices" },
	zero: { input_price: "0", output_price: "0.0" },
	small: { ...PRICED, context_size: 3000, max_output: 50 },
	tiny: { context_size: 20 },
	unable: {
		vision: false,
		tools: false,
		reasoning: false,
		json_output: false,
		audio: false,
		streaming: "false",
	},
	streams: { ...PRICED, streaming: "only" },
	picky: {
		...PRICED,
		supported_parameters: JSON.stringify(["temperature", "max_tokens"]),
	},
	takes_effort: {
		supported_parameters: JSON.stringify(["effort", "max_tokens"]),
	},
	picks_nothing: { supported_parameters: "[]" },
	thinks: { ...PRICED, reasoning: true },
	off: { ...PRICED, status: "inactive" },
	"gpt-4o-mini": PRICED,
	"gpt-5.5": { ...PRICED, reasoning: true },
};
const customModels = Object.entries(DESCRIBED).map(([model_name, columns]) => ({
	model_name,
	...columns,
}));
const ACME = [custom("acme")];
const OWN = { project: { mode: "api-keys" }, providerKeys: ACME, customModels };
const denied = (...rule) => ({ ...OWN, rules: [rule] });

/** Tenants with providers of their own. The models described are those of the first key. */
export const CUSTOM_TENANTS = {
	custom_own: {
		...OWN,
		providerKeys: [
			custom("acme"),
			custom("strict", { custom_models_only: true }),
			custom("slashes", { base_url: "http://127.0.0.1:{port}//" }),
			custom("deep", { base_url: "http://127.0.0.1:{port}/api/v9" }),
			custom("whole", {
				base_url: "http://127.0.0.1:{port}/api/chat/completions",
			}),
			custom("whole-slash", {
				base_url: "http://127.0.0.1:{port}/api/chat/completions/",
			}),
			custom("whole-query", {
				base_url: "http://127.0.0.1:{port}/api/chat/completions?v=2",
			}),
			custom("markers", { forward_cache_control: true }),
			custom("listed", { allowed_models: ["other"] }),
			custom("spent", { usage_limit: "1", usage: "2" }),
			custom("few", { max_rpm: 1 }),
			custom("few-softly", { max_rpm: 1, rate_limit_mode: "soft" }),
			custom("few-per-model", {
				model_rate_limits: JSON.stringify({ m: { maxRpm: 1 } }),
			}),
			custom("off", { status: "inactive" }),
			custom("gone", { base_url: "http://127.0.0.1:1" }),
			custom("baseless", { base_url: null }),
			custom("acme-2"),
			custom("plain", { base_url: "http://plain.parity.test/v9" }),
			custom("plain-port", { base_url: "http://plain.parity.test:8080" }),
			custom("secure", { base_url: "https://secure.parity.test" }),
		],
	},
	custom_hybrid: { ...OWN, project: { mode: "hybrid" } },
	custom_hybrid_broke: {
		...OWN,
		project: { mode: "hybrid" },
		org: { credits: "0", retention_level: "none" },
	},
	custom_credits: { ...OWN, project: { mode: "credits" } },
	custom_none: { project: { mode: "api-keys" } },
	custom_enterprise: { ...OWN, org: { plan: "enterprise" } },
	custom_unretained: { ...OWN, org: { retention_level: "none" } },
	custom_keyspent: { ...OWN, key: { usage_limit: "1", usage: "1.5" } },
	custom_keyexpired: { ...OWN, key: { expires_at: "2026-02-01 00:00:00" } },
	custom_memberspent: {
		...OWN,
		member: { columns: { usage_limit: "2" } },
		spent: "5",
	},
	custom_projectspent: {
		...OWN,
		project: { mode: "api-keys", usage_limit: "2" },
		spent: "5",
	},
	custom_deny: denied("deny_providers", { providers: ["custom"] }),
	custom_deny_name: denied("deny_providers", { providers: ["custom:acme"] }),
	custom_deny_other: denied("deny_providers", { providers: ["custom:other"] }),
	custom_allow_name: denied("allow_providers", { providers: ["custom:acme"] }),
	custom_allow_other: denied("allow_providers", { providers: ["openai"] }),
	custom_deny_model: denied("deny_models", { models: ["acme/priced"] }),
	custom_deny_bare: denied("deny_models", { models: ["priced"] }),
	custom_allow_model: denied("allow_models", { models: ["acme/priced"] }),
	custom_deny_custom: denied("deny_models", { models: ["custom"] }),
	custom_free_only: denied("allow_pricing", { pricingType: "free" }),
	custom_cheap_only: denied("allow_pricing", { maxInputPrice: 0.000001 }),
};

export const ROUTES_TENANTS = {
	...CUSTOM_TENANTS,
	free_unverified: {},
	free_byok_unverified: FREE.byok,
	...Object.fromEntries(
		Object.entries(FREE).map(([name, tenant]) => [
			`free_${name}`,
			{ ...tenant, user: VERIFIED },
		]),
	),
};
/** Models `smart` may stand for, of several prices and providers. */
export const SMART_MODELS = [
	"claude-haiku-4-5",
	"gpt-4o-mini",
	"gpt-5-mini",
	"claude-sonnet-4-6",
];
const smartly = (config) => ({
	smart_routing_config: JSON.stringify({ models: SMART_MODELS, ...config }),
});

/** Policies that rule out the classifier, some of the providers, all of them, a model, and the name `smart` itself. */
const POLICIES = {
	unrated: { blockedProviders: ["typesafe"] },
	one: { allowedProviders: ["anthropic", "typesafe"] },
	nobody: { allowedProviders: ["nobody"] },
	model: { blockedModels: ["claude-haiku-4-5", "gpt-4o-mini"] },
	name: { blockedModels: ["smart", "auto"] },
	keeps_nothing: { zeroDataRetention: true },
};
const policed = (rules) => ({
	provider_compliance_policy: JSON.stringify({ enabled: true, ...rules }),
});
const withPolicies = (prefix, tenant) =>
	Object.fromEntries(
		Object.entries(POLICIES).map(([name, rules]) => [
			`${prefix}_policy_${name}`,
			{ ...tenant, org: { ...tenant.org, ...policed(rules) } },
		]),
	);

export const SMART_TENANTS = {
	...withPolicies("smart", { org: smartly({ classifier: "jev" }) }),
	smart_unset: {},
	smart_devpass: {
		org: { kind: "devpass", dev_plan: "pro", dev_plan_credits_limit: "90" },
	},
	smart_none: { org: smartly({ classifier: "none" }) },
	smart_jev: { org: smartly({ classifier: "jev" }) },
	smart_fallback: {
		org: smartly({ classifier: "jev", fallbackModel: "claude-sonnet-4-6" }),
	},
	smart_none_retained: {
		org: { ...smartly({ classifier: "jev" }), retention_level: "none" },
	},
	smart_project: {
		org: smartly({ classifier: "none" }),
		project: smartly({ classifier: "jev", models: SMART_MODELS.slice(0, 2) }),
	},
	smart_single: {
		org: smartly({ classifier: "jev", models: ["claude-sonnet-4-6"] }),
	},
	// No provider of theirs is stable enough to be ranked.
	smart_unstable: {
		org: smartly({ classifier: "none", models: ["glm-4.5", "kimi-k2"] }),
	},
	smart_unknown: {
		org: smartly({ classifier: "jev", models: ["no-such-model"] }),
	},
	smart_free: {
		org: smartly({
			classifier: "jev",
			models: [...SMART_MODELS, "glm-4.5-flash"],
		}),
	},
	smart_retired: {
		org: smartly({ classifier: "jev", models: ["gpt-4o-search-preview"] }),
	},
	smart_byok: {
		org: smartly({ classifier: "jev" }),
		project: { mode: "api-keys" },
		providerKeys: [{ provider: "anthropic" }],
	},
	smart_byok_broke: {
		org: {
			...smartly({ classifier: "jev" }),
			credits: "0",
			retention_level: "none",
		},
		project: { mode: "api-keys" },
		providerKeys: [{ provider: "anthropic" }],
	},
	smart_denied: {
		org: smartly({ classifier: "jev" }),
		rules: [["deny_models", { models: ["claude-haiku-4-5", "gpt-4o-mini"] }]],
	},
};

const node = (id, model, providers) => ({
	id,
	type: "model",
	model,
	...(providers && { providers }),
});
const CHEAP = "gpt-4o-mini";
const DEAR = "claude-haiku-4-5";
export const to = (model, providers) => ({
	graph: { entry: "only", nodes: [node("only", model, providers)] },
});
const when = (source, path, op, value) => ({
	field: { source, path },
	op,
	...(value !== undefined && { value }),
	next: "yes",
});
/** Goes to the dearer model when one of the conditions holds. */
const choosing = (...conditions) => ({
	graph: {
		entry: "ask",
		nodes: [
			{ id: "ask", type: "conditional", conditions, else: "no" },
			node("yes", DEAR),
			node("no", CHEAP),
		],
	},
});
const rating = (on, ...values) => ({
	graph: {
		entry: "rate",
		nodes: [
			{
				id: "rate",
				type: "classifier",
				classifier: "jev",
				on,
				cases: values.map((value) => ({ value, next: "yes" })),
				else: "no",
			},
			node("yes", DEAR),
			node("no", CHEAP),
		],
	},
});

/** Dynamic routes by their names, with what a request has to say to be sent to the dearer model. */
const GRAPHS = {
	plain: to(CHEAP),
	free: to("glm-4.5-flash"),
	"by-order": to(DEAR, ["aws-bedrock", "anthropic"]),
	"one-provider": to(DEAR, ["anthropic"]),
	"nobody-there": to(DEAR, ["openai"]),
	"no-such-model": to("no-such-model"),
	"a-voice": to("tts-1"),
	thinks: to("gpt-5-mini"),
	unstable: to("glm-4.5"),
	retired: to("gpt-4o-search-preview"),
	"own-priced": to("acme/priced"),
	"own-unpriced": to("acme/m"),
	"own-auto": to("acme/auto"),
	"own-missing": to("nobody/m"),
	"header-eq": choosing(when("header", "X-Team", "eq", "red")),
	"header-neq": choosing(when("header", "x-team", "neq", "red")),
	"header-in": choosing(when("header", "x-team", "in", ["blue", "red"])),
	"header-contains": choosing(when("header", "x-team", "contains", "e")),
	"header-gt": choosing(when("header", "x-size", "gt", 10)),
	"header-exists": choosing(when("header", "x-team", "exists")),
	"body-eq": choosing(when("body", "metadata.tier", "eq", "gold")),
	"body-number": choosing(when("body", "max_tokens", "gt", 100)),
	"body-small": choosing(when("body", "max_tokens", "lt", 100)),
	"body-bool": choosing(when("body", "stream", "eq", true)),
	"body-deep": choosing(when("body", "messages.0.role", "eq", "system")),
	"body-object": choosing(when("body", "messages", "contains", "a")),
	"body-exists": choosing(when("body", "metadata.tier", "exists")),
	"meta-plan": choosing(when("metadata", "plan", "eq", "enterprise")),
	"meta-ids": choosing(
		when("metadata", "orgId", "eq", "nobody"),
		when("metadata", "projectId", "contains", "nobody"),
		when("metadata", "apiKeyId", "contains", "parity-key"),
	),
	"by-difficulty": rating("difficulty", "high", "medium"),
	"by-task": rating("task", "coding"),
	"by-output": rating("outputType", "prose"),
	split: {
		graph: {
			entry: "share",
			nodes: [
				{
					id: "share",
					type: "percentage",
					splits: [
						{ weight: 1, next: "yes" },
						{ weight: 1.5, next: "no" },
					],
				},
				node("yes", DEAR),
				node("no", CHEAP),
			],
		},
	},
	"rated-end": {
		graph: {
			entry: "rate",
			nodes: [
				{
					id: "rate",
					type: "classifier",
					classifier: "jev",
					on: "difficulty",
					cases: [{ value: "high", next: "yes" }],
					else: "no",
				},
				node("yes", DEAR),
				{ id: "no", type: "end" },
			],
		},
	},
	ends: { graph: { entry: "stop", nodes: [{ id: "stop", type: "end" }] } },
	astray: { graph: { entry: "nowhere", nodes: [node("only", CHEAP)] } },
	circles: {
		graph: {
			entry: "ask",
			nodes: [
				{
					id: "ask",
					type: "conditional",
					conditions: [when("header", "x-team", "exists")],
					else: "ask",
				},
				node("yes", CHEAP),
			],
		},
	},
	"switched-off": { ...to(CHEAP), enabled: false },
	draft: { ...to(CHEAP), isDraft: true },
};
const routed = ({ features = [], org, ...more } = {}) => ({
	routes: GRAPHS,
	org: {
		plan: "enterprise",
		retention_level: "none",
		enterprise_features: ["advanced_routing", ...features],
		...org,
	},
	...more,
});

export const GRAPH_TENANTS = {
	...withPolicies("graphs", routed()),
	graphs: routed(),
	graphs_hybrid: routed({
		features: ["custom_providers"],
		project: { mode: "hybrid" },
		providerKeys: ACME,
		customModels,
	}),
	graphs_broke: routed({
		org: { credits: "0" },
		project: { mode: "api-keys" },
		providerKeys: [{ provider: "anthropic" }, { provider: "openai" }],
	}),
	graphs_denied: routed({
		rules: [["deny_providers", { providers: ["anthropic"] }]],
	}),
	graphs_denied_models: routed({
		rules: [["deny_models", { models: [CHEAP, DEAR] }]],
	}),
	graphs_limited: routed({
		rateLimits: [
			{ provider: "aws-bedrock", model: DEAR, max_rpm: 1 },
			{ provider: "openai", model: CHEAP, max_rpm: 1 },
			{ provider: "azure", model: CHEAP, max_rpm: 1 },
		],
	}),
};
