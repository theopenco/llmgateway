// Tenants the corpus needs, written straight into the isolated database. Every id starts with
// `parity-` and every statement is an upsert, so seeding twice changes nothing.
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

import { FOUR, FOUR_PROVIDERS, NICKNAMED, textModels } from "./providers.mjs";
import { pg, WORKTREE } from "./stack.mjs";
import { DECISION_TENANTS } from "./decisions-seed.mjs";
import { POLICY_TENANTS } from "./policies-seed.mjs";
import { CHAIN_TENANTS, promptRows } from "./chains-seed.mjs";
import { RIVAL_TENANTS } from "./rivals-seed.mjs";
import {
	GRAPH_TENANTS,
	ROUTES_TENANTS,
	SMART_TENANTS,
} from "./routes-seed.mjs";
import { SINGLE_TENANTS } from "./single-seed.mjs";
import { LOADS_TENANTS } from "./loads-seed.mjs";

export const SECRET = "llmgateway-dev-api-key-hash-secret";
/** `ONBOARDING_SPONSOR_SECRET` of the gateways that have one. */
export const SPONSOR_SECRET = "parity-sponsor";

/** Plain pay-as-you-go tenants the ordinary cases rotate over. */
export const ROTATING_TENANTS = 24;

const daysAgo = (days) =>
	`${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)} 00:00:00.25`;
const MONTHLY = (limit) => ({
	period_usage_limit: limit,
	period_usage_duration_value: 1,
	period_usage_duration_unit: "month",
});
/** Columns per account age; without a date the tenant is almost a year old. */
const AGES = [
	{ created_at: daysAgo(0), credits: "5" },
	{ created_at: daysAgo(12) },
	{ created_at: daysAgo(45) },
	{},
];

export const hashToken = (value) =>
	createHmac("sha256", SECRET).update(value).digest("hex");

/**
 * Overrides per tenant: `org`, `project`, `key` are extra columns; `rules` are API key IAM rules, and
 * `member` and `team` have { columns, rules } of their own; `routes` dynamic routes by name, `rateLimits` are rows of the organization's
 * rate limits, `providerKeys` its own provider keys, `customModels` what it says about the models of the first of
 * them, `spent` what the API key has cost so far, `without` the tables it has no row in.
 */
/** Rows with values the dashboard never writes, but that the database takes. */
export const ODD_ROWS = {
	odd_ranges: {
		rules: [["allow_ip_cidrs", { ipCidrs: ["0313.0x7100/0x10", "::/129"] }]],
	},
	odd_price: { rules: [["allow_pricing", { maxInputPrice: "1e-9" }]] },
	odd_price_null: { rules: [["allow_pricing", { maxOutputPrice: null }]] },
	odd_value_null: { rules: [["deny_models", null]] },
	odd_value_list: { rules: [["allow_models", ["gpt-4o-mini"]]] },
	odd_kind: { org: { kind: "partner" } },
	odd_kind_plan: {
		org: { kind: "partner", dev_plan: "pro", dev_plan_credits_limit: "90" },
	},
	odd_kind_chat: { org: { kind: "partner", chat_plan: "plus" } },
	odd_kind_broke: { org: { kind: "partner", credits: "0" } },
	odd_limit: { key: { usage_limit: "NaN", usage: "5" } },
	odd_period_limit: {
		key: {
			period_usage_limit: "NaN",
			period_usage_duration_value: 1,
			period_usage_duration_unit: "day",
			current_period_usage: "5",
			current_period_started_at: new Date().toISOString(),
		},
	},
	odd_long_period: {
		key: {
			period_usage_limit: "1",
			period_usage_duration_value: 100_000,
			period_usage_duration_unit: "month",
			current_period_usage: "2",
			current_period_started_at: "2020-01-01 00:00:00",
		},
	},
	odd_past_period: {
		key: {
			period_usage_limit: "1",
			period_usage_duration_value: -3,
			period_usage_duration_unit: "week",
			current_period_usage: "2",
			current_period_started_at: new Date().toISOString(),
		},
	},
	odd_expiry_past: { key: { expires_at: "0044-03-15 12:00:00 BC" } },
	odd_budget: {
		project: {
			usage_limit: "Infinity",
			period_usage_limit: "1",
			period_usage_duration_value: 0,
			period_usage_duration_unit: "day",
		},
	},
	odd_credits: { org: { credits: "NaN" } },
};

/** Stands for the port of the scripted provider. */
const UPSTREAM_PORT = "{port}";
const OPENAI_KEY = [
	{ provider: "openai", base_url: `http://127.0.0.1:${UPSTREAM_PORT}` },
];
/** Hosts a customer named that a gateway must not call, or cannot. */
const sharing = (scope) => ({
	org: { plan: "enterprise", enterprise_features: ["shared_sessions"] },
	project: {
		shared_sessions: JSON.stringify({
			enabled: true,
			scope,
			injectContext: false,
			retentionDays: 30,
		}),
	},
});
export const OWN_HOSTS = {
	ownhost_internal: `http://localhost:${UPSTREAM_PORT}`,
	ownhost_unknown: "http://no-such-host.invalid",
};
const SPECIAL = {
	nocredits: { org: { credits: "0" } },
	cache_off: { project: { provider_cache_control_mode: "off" } },
	cache_passthrough: {
		project: { provider_cache_control_mode: "passthrough" },
	},
	negative: { org: { credits: "-3.5" } },
	lowcredits: { org: { credits: "0.000001", created_at: daysAgo(0) } },
	pinnedtier: { org: { trust_tier_override: 1 } },
	filterexempt: {
		org: { trust_tier_override: 1, content_filter_exempt: true },
	},
	pinnednoretention: {
		org: { trust_tier_override: 1, retention_level: "none" },
	},
	pinnedpro: { org: { trust_tier_override: 1, plan: "pro" } },
	keyoff: { key: { status: "inactive" } },
	keydeleted: { key: { status: "deleted" } },
	keyexpired: { key: { expires_at: "2026-02-01 00:00:00" } },
	orgoff: { org: { status: "inactive" } },
	orgdeleted: { org: { status: "deleted" } },
	projectoff: { project: { status: "inactive" } },
	projectdeleted: { project: { status: "deleted" } },
	keylimit: { key: { usage_limit: "1", usage: "1.5" } },
	keylimitok: { key: { usage_limit: "100", usage: "1.5" } },
	keyperiod: {
		key: {
			period_usage_limit: "1",
			period_usage_duration_value: 1,
			period_usage_duration_unit: "month",
			current_period_usage: "2",
		},
	},
	projectlimit: { project: { usage_limit: "100" } },
	iamdeny: { rules: [["deny_models", { models: ["gpt-4o-mini"] }]] },
	// Every way to name the model a namesake of carriers.mjs is called after, and one that is none.
	...Object.fromEntries(
		Object.entries({
			model: NICKNAMED.id,
			name: NICKNAMED.names[0],
			other_name: NICKNAMED.names[1],
			stranger: FOUR.id,
		}).map(([kind, id]) => [
			`iam_namesake_${kind}`,
			{ rules: [["deny_models", { models: [id] }]] },
		]),
	),
	iamallow: { rules: [["allow_models", { models: ["gpt-4o-mini"] }]] },
	iamprovider: { rules: [["deny_providers", { providers: ["openai"] }]] },
	noretention: { org: { retention_level: "none" } },
	hybrid: { project: { mode: "hybrid" } },
	apikeysmode: { project: { mode: "api-keys" } },
	byok: { project: { mode: "api-keys" }, providerKeys: OPENAI_KEY },
	hybridbyok: { project: { mode: "hybrid" }, providerKeys: OPENAI_KEY },
	...ODD_ROWS,
	...Object.fromEntries(
		Object.entries(OWN_HOSTS).map(([name, base_url]) => [
			name,
			{
				project: { mode: "api-keys" },
				providerKeys: [{ provider: "openai", base_url }],
			},
		]),
	),
	enterprise: { org: { plan: "enterprise" } },
	// Of the cases about stored responses, which write to its storage themselves.
	respond: {},
	respondzdr: {
		org: {
			plan: "enterprise",
			provider_compliance_policy: { enabled: true, zeroDataRetention: true },
		},
	},
	respondusers: { project: { end_user_enabled: true } },
	pro: { org: { plan: "pro" } },
	moderationcapped: {
		rateLimits: [
			{ provider: "openai", model: "openai-moderation", max_rpm: 1 },
		],
	},
	orgrpm: {
		rateLimits: [{ provider: "openai", model: "gpt-4o-mini", max_rpm: 1 }],
	},
	caching: { project: { caching_enabled: true, cache_duration_seconds: 60 } },
	cachingnone: {
		org: { retention_level: "none" },
		project: { caching_enabled: true, cache_duration_seconds: 60 },
	},
	cachinglong: {
		project: { caching_enabled: true, cache_duration_seconds: 31536000 },
	},
	cachingzero: {
		project: { caching_enabled: true, cache_duration_seconds: 0 },
	},
	unicode: {
		org: { name: "Ünïcödé 組織 🚀" },
		project: { name: 'quotes " and \\ slashes' },
	},
	invalidate: {},
	// Projects whose coding sessions are shared: with their developer only, and with everybody.
	sharesown: sharing("member"),
	sharesall: sharing("project"),
	sharesout: { ...sharing("project"), without: ["user_organization"] },
	projectspent: { project: { usage_limit: "2" }, spent: "5" },
	projectperiod: { project: MONTHLY("2"), spent: "5" },
	projectperiodok: { project: MONTHLY("20"), spent: "5" },
	memberspent: { member: { columns: { usage_limit: "2" } }, spent: "5" },
	memberperiod: { member: { columns: MONTHLY("2") }, spent: "5" },
	memberperiodok: { member: { columns: MONTHLY("20") }, spent: "5" },
	teamspent: {
		member: { columns: { role: "developer" } },
		team: { columns: { usage_limit: "2" } },
		spent: "5",
	},
	// Members who only reach the projects they, and their team, were given.
	developer: { member: { columns: { role: "developer" } } },
	developerout: {
		member: { columns: { role: "developer" } },
		without: ["user_project"],
	},
	projectadmin: { member: { columns: { role: "project_admin" } } },
	teamin: { team: {} },
	teamout: { team: {}, without: ["organization_team_project"] },
	outsider: { without: ["user_organization"] },
	developerspent: {
		org: { default_developer_usage_limit: "2" },
		member: { columns: { role: "developer" } },
		spent: "5",
	},
};

const [FIRST, SECOND, THIRD] = FOUR_PROVIDERS;
/** What `auto` may pick: it prefers Anthropic's models. */
const AUTO_MODELS = textModels
	.filter(({ providers }) =>
		providers.some(({ providerId }) => providerId === "anthropic"),
	)
	.map(({ id }) => id);

/** Per rule type, a value that lets FOUR and `auto` through and one that stops FOUR. */
const RULE_VALUES = {
	allow_models: [
		{ models: [FOUR.id, ...AUTO_MODELS] },
		{ models: AUTO_MODELS },
	],
	deny_models: [{ models: ["claude-haiku-4-5"] }, { models: [FOUR.id] }],
	allow_providers: [
		{ providers: [SECOND, THIRD, "anthropic"] },
		{ providers: ["groq"] },
	],
	deny_providers: [{ providers: [FIRST] }, { providers: FOUR_PROVIDERS }],
	allow_pricing: [
		{ pricingType: "paid", maxInputPrice: 0.001, maxOutputPrice: 0.001 },
		{ maxOutputPrice: 0.0000001 },
	],
	deny_pricing: [{ pricingType: "free" }, { pricingType: "paid" }],
	allow_ip_cidrs: [
		{ ipCidrs: ["203.0.113.0/24"] },
		{ ipCidrs: ["198.51.100.0/24", "2001:db8::/32"] },
	],
	deny_ip_cidrs: [
		{ ipCidrs: ["198.51.100.0/24"] },
		{ ipCidrs: ["203.0.113.7/32"] },
	],
};
const SCOPES = {
	key: (rules) => ({ rules }),
	member: (rules) => ({ member: { rules } }),
	team: (rules) => ({ team: { rules } }),
};

/** Tenants with one rule each: iam_<scope>_<rule type>_<passes|stops>. */
export const IAM_TENANTS = {
	...Object.fromEntries(
		Object.entries(SCOPES).flatMap(([scope, build]) =>
			Object.entries(RULE_VALUES).flatMap(([type, [passes, stops]]) => [
				[`iam_${scope}_${type}_passes`, build([[type, passes]])],
				[`iam_${scope}_${type}_stops`, build([[type, stops]])],
			]),
		),
	),
	// Three scopes at once, each of which leaves fewer providers to the next.
	iam_all_scopes: {
		team: { rules: [["deny_providers", { providers: [FIRST] }]] },
		member: { rules: [["deny_providers", { providers: [SECOND] }]] },
		rules: [["allow_providers", { providers: [FIRST, THIRD] }]],
	},
	iam_nothing_left: {
		team: { rules: [["allow_providers", { providers: [FIRST] }]] },
		rules: [["deny_providers", { providers: [FIRST] }]],
	},
	iam_two_allow_rules: {
		rules: [
			["allow_providers", { providers: [SECOND] }],
			["allow_providers", { providers: [THIRD] }],
		],
	},
	iam_inactive_and_empty: { rules: [["allow_models", {}]] },
};

const vertexKey = (region) => ({
	provider: "google-vertex",
	options: {
		google_vertex_project_id: "customer-project",
		google_vertex_region: region,
	},
});
const KEY_SETS = {
	none: [],
	one: [{ provider: SECOND }],
	several: [
		{ provider: SECOND, description: "first" },
		{ provider: SECOND, description: "second", sort_order: 1 },
		{ provider: THIRD },
		{ provider: "anthropic" },
	],
	roundrobin: [
		{ provider: SECOND, selection_strategy: "round_robin" },
		{ provider: SECOND, selection_strategy: "round_robin" },
	],
	foreign: [{ provider: "groq" }],
	disabled: [{ provider: SECOND, status: "inactive" }],
	allowed: [{ provider: SECOND, allowed_models: [FOUR.id] }],
	notallowed: [{ provider: SECOND, allowed_models: ["gpt-4o-mini"] }],
	baseurl: [
		{ provider: SECOND, base_url: "https://byok.parity.test/custom/v9" },
	],
	region: [
		{ provider: "alibaba", options: { alibaba_region: "cn-beijing" } },
		{ provider: "aws-bedrock", options: { aws_bedrock_region: "eu" } },
	],
	// Only keys of its default region carry a processing tier.
	vertex: ["us-central1", "global"].map(vertexKey),
	vertexaway: [vertexKey("us-central1")],
	settings: [
		{
			provider: "azure",
			options: { azure_resource: "customer-resource" },
		},
		{
			provider: "cloudflare",
			options: { cloudflare_account_id: "f".repeat(32) },
		},
		{
			provider: "google-vertex",
			options: { google_vertex_project_id: "customer-project" },
		},
	],
	capped: [{ provider: SECOND, max_rpm: 1 }, { provider: THIRD }],
	modelcapped: [
		{
			provider: SECOND,
			model_rate_limits: JSON.stringify({ [FOUR.id]: { maxRpm: 1 } }),
		},
	],
};

/** Organizations with provider keys of their own: byok_<set> and hybrid_<set>. */
export const KEY_TENANTS = Object.fromEntries(
	Object.entries(KEY_SETS).flatMap(([name, providerKeys]) => [
		[`byok_${name}`, { project: { mode: "api-keys" }, providerKeys }],
		[`hybrid_${name}`, { project: { mode: "hybrid" }, providerKeys }],
	]),
);

const limitOf = (provider, columns) => ({ provider, model: null, ...columns });

/** Organizations whose rate limits per provider and model stop some candidates or all of them. */
const limitAll = (columns) => ({
	rateLimits: FOUR_PROVIDERS.map((id) => limitOf(id, columns)),
});

/** Organizations whose rate limits per provider and model stop some candidates or all of them. */
export const LIMIT_TENANTS = {
	limit_first: { rateLimits: [limitOf(FIRST, { max_rpm: 1 })] },
	limit_model: {
		rateLimits: [{ provider: null, model: FOUR.id, max_rpm: 1 }],
	},
	limit_two: {
		rateLimits: [
			limitOf(FIRST, { max_rpm: 1 }),
			limitOf(SECOND, { max_rpd: 1 }),
		],
	},
	limit_all: limitAll({ max_rpm: 1 }),
	limit_lax: limitAll({ max_rpm: 1, mode: "lax" }),
	limit_soft: limitAll({ max_rpm: 1, mode: "soft" }),
	limit_tokens: limitAll({ max_tpm: 100 }),
	limit_tokens_day: { rateLimits: [limitOf(FIRST, { max_tpd: 100 })] },
};

const hoursAgo = (hours) =>
	new Date(Date.now() - hours * 3_600_000)
		.toISOString()
		.replace("T", " ")
		.slice(0, 23);
const CODING = {
	kind: "devpass",
	dev_plan: "pro",
	dev_plan_credits_limit: "158",
	dev_plan_expires_at: hoursAgo(-300),
	credits: "0",
};
const CHATTING = {
	kind: "chat",
	chat_plan: "plus",
	chat_plan_credits_limit: "20",
	chat_plan_expires_at: hoursAgo(-300),
	credits: "0",
};
const DAY_SPENT = {
	dev_plan_daily_credits_used: "50",
	dev_plan_day_start: hoursAgo(2.5),
};
const WEEK_SPENT = {
	dev_plan_premium_credits_used: "50",
	dev_plan_premium_week_start: hoursAgo(50.5),
};

/** Organizations with a coding or a chat plan, fresh, spent or over. */
export const PLAN_TENANTS = {
	dev_fresh: { org: CODING },
	dev_caching: { org: CODING, project: { caching_enabled: true } },
	dev_spent: { org: { ...CODING, dev_plan_credits_used: "158" } },
	dev_spent_waiting: {
		org: { ...CODING, dev_plan_credits_used: "160", credits: "12.345" },
	},
	dev_spent_overflows: {
		org: {
			...CODING,
			dev_plan_credits_used: "160",
			dev_plan_payg_enabled: true,
			credits: "12",
		},
	},
	dev_spent_empty: {
		org: {
			...CODING,
			dev_plan_credits_used: "158",
			dev_plan_payg_enabled: true,
		},
	},
	dev_day: { org: { ...CODING, ...DAY_SPENT, dev_plan: "max" } },
	dev_day_overflows: {
		org: {
			...CODING,
			...DAY_SPENT,
			dev_plan_payg_enabled: true,
			credits: "3",
		},
	},
	dev_week: {
		org: { ...CODING, ...WEEK_SPENT, dev_plan: "lite", credits: "3" },
	},
	dev_ended: { org: { ...CODING, dev_plan: "none", credits: "50" } },
	dev_ended_empty: { org: { ...CODING, dev_plan: "none" } },
	dev_fast: {
		org: CODING,
		project: { default_routing_strategy: "throughput" },
	},
	dev_hybrid: { org: CODING, project: { mode: "hybrid" } },
	dev_flex: { org: { ...CODING, dev_plan_service_tier: "flex" } },
	dev_flex_hybrid: {
		org: { ...CODING, dev_plan_service_tier: "flex" },
		project: { mode: "hybrid" },
		providerKeys: KEY_SETS.vertex,
	},
	dev_hybrid_spent: {
		org: { ...CODING, dev_plan_credits_used: "158" },
		project: { mode: "hybrid" },
	},
	dev_hybrid_week: {
		org: { ...CODING, ...WEEK_SPENT },
		project: { mode: "hybrid" },
	},
	dev_byok: {
		org: { ...CODING, ...DAY_SPENT },
		project: { mode: "api-keys" },
		providerKeys: KEY_SETS.several,
	},
	// A row from before organizations had a kind.
	dev_legacy: { org: { ...CODING, kind: "default", credits: "3" } },
	dev_unretained: {
		org: {
			...CODING,
			dev_plan_credits_used: "160",
			retention_level: "none",
		},
	},
	chat_starter: { org: { ...CHATTING, chat_plan: "starter" } },
	chat_plus: { org: CHATTING },
	chat_spent: { org: { ...CHATTING, chat_plan_credits_used: "20.01" } },
	chat_spent_paying: {
		org: { ...CHATTING, chat_plan_credits_used: "20.01", credits: "4" },
	},
	chat_hybrid_spent: {
		org: {
			...CHATTING,
			chat_plan_credits_used: "20",
			chat_plan_expires_at: null,
		},
		project: { mode: "hybrid" },
	},
};

const licensed = (features, more = {}) => ({
	...more,
	org: {
		plan: "enterprise",
		// Outside of production the raw request is logged for whoever keeps payloads.
		retention_level: "none",
		...(features && { enterprise_features: features }),
	},
});
const ROUTING_WEIGHTS = JSON.stringify({ price: 0.2, uptime: 0.8 });

/** Organizations with the enterprise plan, by its features and the settings that come with them. */
export const LICENSED_TENANTS = {
	licensed_unset: licensed(),
	licensed_none: licensed([]),
	licensed_models: licensed(["enterprise_models"]),
	licensed_routing: licensed(["advanced_routing"]),
	licensed_routing_off: licensed(["advanced_routing"], {
		routing: { enabled: false, weights: ROUTING_WEIGHTS },
	}),
	licensed_routing_empty: licensed(["advanced_routing"], {
		routing: { enabled: true },
	}),
	licensed_guarded: licensed(["guardrails"]),
	licensed_guards_off: licensed(["guardrails"], {
		guardrails: { organization: { enabled: false } },
	}),
	licensed_guards_own: licensed(["guardrails", "advanced_routing"], {
		guardrails: {
			organization: { enabled: true },
			project: { enabled: false, inherit_organization: false },
		},
	}),
	licensed_providers: licensed(["custom_providers"], {
		project: { mode: "hybrid" },
		providerKeys: KEY_SETS.several,
	}),
	licensed_shared: licensed(["shared_sessions"], {
		project: { shared_sessions: true },
	}),
};

const sharingChats = (
	settings = {},
	{ features = ["shared_sessions"], org, project, ...more } = {},
) => {
	const tenant = licensed(features, {
		...more,
		project: {
			...project,
			shared_sessions: JSON.stringify({
				enabled: true,
				scope: "member",
				injectContext: true,
				retentionDays: 7,
				...settings,
			}),
		},
	});
	return { ...tenant, org: { ...tenant.org, ...org } };
};
/** Organizations whose coding sessions go on where others ended. */
export const SHARING_TENANTS = {
	sharing_own: sharingChats(),
	sharing_all: sharingChats({ scope: "project" }),
	sharing_quiet: sharingChats({ injectContext: false }),
	sharing_cached: sharingChats(
		{},
		{ project: { caching_enabled: true, cache_duration_seconds: 60 } },
	),
	sharing_off: sharingChats({ enabled: false }),
	sharing_broken: sharingChats({ retentionDays: 31 }),
	sharing_unpaid: sharingChats({}, { features: ["guardrails"] }),
	sharing_playground: sharingChats({}, { key: { kind: "playground" } }),
	sharing_forgets: sharingChats(
		{},
		{
			org: {
				provider_compliance_policy: JSON.stringify({
					enabled: true,
					zeroDataRetention: true,
				}),
			},
		},
	),
};

const routed = (groups, more) =>
	licensed(["advanced_routing"], {
		...more,
		routing: {
			enabled: true,
			...Object.fromEntries(
				Object.entries(groups).map(([column, group]) => [
					column,
					JSON.stringify(group),
				]),
			),
		},
	});
const NO_WEIGHTS = {
	price: 0,
	imagePrice: 0,
	uptime: 0,
	throughput: 0,
	latency: 0,
	cache: 0,
};
/** Organizations with projects that set how they are routed. */
export const ROUTING_TENANTS = {
	routing_price: routed({
		weights: { price: 3, uptime: 0.2, throughput: 0, latency: null },
	}),
	routing_speed: routed({
		weights: { price: 0, uptime: 0, throughput: 0.75, latency: 2 },
	}),
	routing_cache: routed({
		weights: { cache: 0.9 },
		thresholds: {
			cachePromptTokens: 1,
			cacheHitRate: 0.7,
			cacheOutputRatio: 0.05,
		},
	}),
	routing_cache_rate: routed({
		thresholds: { cachePromptTokens: 1, cacheHitRate: 0.35 },
	}),
	routing_weightless: routed({ weights: NO_WEIGHTS }),
	routing_thresholds: routed({
		thresholds: {
			uptimePenalty: 99.5,
			defaultUptime: 70,
			defaultLatency: 10,
			defaultThroughput: 400,
			explorationRate: 0,
		},
	}),
	routing_explores: routed({ thresholds: { explorationRate: 1 } }),
	routing_priorities: routed({
		provider_priorities: {
			[FIRST]: 0,
			[SECOND]: 0.4,
			[THIRD]: 0.95,
			unheard: 0.1,
		},
	}),
	routing_none_left: routed({
		provider_priorities: {
			...Object.fromEntries(FOUR_PROVIDERS.map((id) => [id, 0])),
			anthropic: 0,
			openai: 0,
		},
	}),
	routing_tolerant: routed({
		retry: { lowUptimeFallbackThreshold: 10, maxRetries: 0 },
	}),
	routing_strict: routed({
		retry: { lowUptimeFallbackThreshold: 99.9, maxRetries: 1 },
	}),
	routing_persistent: routed({ retry: { maxRetries: 10 } }),
	routing_impatient: routed({
		timeouts: { plainMs: 1_000, streamingMs: 1_000 },
	}),
	routing_impatient_whole: routed({ timeouts: { gatewayMs: 1_250 } }),
	routing_impatient_odd: routed({ timeouts: { gatewayMs: 1_251 } }),
	routing_history: routed({
		history: {
			windowMinutes: 500,
			tier1Minutes: 30,
			tier2Minutes: 2,
			tier1Weight: 0.5,
			tier2Weight: 7,
			tier3Weight: 0,
		},
	}),
	routing_history_short: routed({ history: { windowMinutes: 10 } }),
	routing_loose: routed({ sticky: { enabled: false } }),
	routing_sticky: routed({
		sticky: { ttlSeconds: 77, uptimeThreshold: 50, scoreMargin: 10 },
	}),
	routing_fickle: routed({ sticky: { uptimeThreshold: 100, scoreMargin: 0 } }),
	routing_sessionless: routed({ session: { enabled: false } }),
	routing_session: routed({
		session: { ttlSeconds: 88, uptimeThreshold: 20 },
		retry: { lowUptimeFallbackThreshold: 60 },
	}),
	routing_hybrid: routed(
		{
			provider_priorities: { [FIRST]: 0.5, [THIRD]: 0 },
			retry: { maxRetries: 3 },
		},
		{ project: { mode: "hybrid" }, providerKeys: KEY_SETS.several },
	),
	routing_by_price: routed(
		{ weights: { cache: 5, price: 0 }, provider_priorities: { [SECOND]: 0.2 } },
		{ project: { default_routing_strategy: "price" } },
	),
};

/** A dynamic route and the version of it that is live. The two rows point at each other. */
function graphRows(
	name,
	route,
	{ graph, version = 3, isDraft, ...columns },
	stamps,
) {
	const id = `parity-route-${name}-${route}`;
	const row = {
		id,
		project_id: `parity-project-${name}`,
		name: route,
		...stamps,
		...columns,
	};
	return [
		["dynamic_route", row],
		[
			"dynamic_route_version",
			{
				id: `${id}-version`,
				route_id: id,
				version,
				graph: JSON.stringify(graph),
				created_at: stamps.created_at,
			},
		],
		...(isDraft
			? []
			: [["dynamic_route", { ...row, published_version_id: `${id}-version` }]]),
	];
}

function featureRows(name, { routing, routes = {}, guardrails = {} }, stamps) {
	return [
		...Object.entries(routes).flatMap(([route, graph]) =>
			graphRows(name, route, graph, stamps),
		),
		...(routing
			? [
					[
						"routing_config",
						{
							id: `parity-routing-${name}`,
							project_id: `parity-project-${name}`,
							...stamps,
							...routing,
						},
					],
				]
			: []),
		...Object.entries(guardrails).map(([scope, columns]) => [
			"guardrail_config",
			{
				id: `parity-guardrails-${name}-${scope}`,
				organization_id: orgId(name),
				...(scope === "project" && { project_id: `parity-project-${name}` }),
				...stamps,
				...columns,
			},
		]),
	];
}

const YOUNG = { created_at: hoursAgo(2) };
const inHours = (hours) => hoursAgo(-hours);
const guest = (wallet = {}, session = {}, more = {}) => ({
	guest: { wallet, session, customer: more.customer },
	org: { ...YOUNG, credits: "3", retention_level: "none", ...more.org },
	project: { end_user_enabled: true, ...more.project },
	...(more.key && { key: more.key }),
});

/** Projects whose end users pay from a wallet, by what is the matter with the wallet or the session. */
export const GUEST_TENANTS = {
	guest_paying: guest(),
	guest_of_nobody_rich: guest({}, {}, { org: { credits: "0" } }),
	guest_old: guest({}, {}, { org: { created_at: "2024-01-01 00:00:00" } }),
	guest_retained: guest({}, {}, { org: { retention_level: "retain" } }),
	guest_blocked: guest({}, {}, { org: { status: "deleted" } }),
	guest_hybrid: {
		...guest({}, {}, { project: { mode: "hybrid" }, org: { credits: "7" } }),
		providerKeys: KEY_SETS.several,
	},
	guest_enterprise: guest({}, {}, { org: { plan: "enterprise" } }),
	guest_devpass: guest({}, {}, { org: CODING }),
	guest_chat: guest({}, {}, { org: { ...CHATTING } }),
	guest_poor: guest({ balance: "0.0001" }),
	guest_empty: guest({ balance: "0" }),
	guest_indebted: guest({ balance: "-0.5" }),
	guest_frozen: guest({ status: "frozen" }),
	guest_test: guest({ mode: "test" }),
	guest_blocked_customer: guest({}, {}, { customer: { status: "blocked" } }),
	guest_archived: guest({}, {}, { project: { status: "deleted" } }),
	guest_switched_off: guest({}, {}, { project: { end_user_enabled: false } }),
	guest_expired: guest({}, { expires_at: hoursAgo(1) }),
	guest_ended: guest({}, { status: "inactive" }),
	guest_no_key: guest({}, {}, { key: { status: "inactive" } }),
	guest_spent: guest({}, { usage_limit: "1", usage: "1" }),
	guest_spent_period: guest(
		{},
		{
			period_usage_limit: "1",
			period_usage_duration_value: 1,
			period_usage_duration_unit: "day",
			current_period_usage: "1.5",
			current_period_started_at: hoursAgo(1),
		},
	),
	guest_origin: guest(
		{},
		{},
		{ project: { allowed_origins: '["https://shop.example"]' } },
	),
	guest_scoped: guest({}, { scope: JSON.stringify({ models: [FOUR.id] }) }),
	guest_scoped_auto: guest({}, { scope: JSON.stringify({ models: ["auto"] }) }),
	guest_scoped_none: guest({}, { scope: JSON.stringify({ models: [] }) }),
	/** A member's own key whose rows are billed to a wallet. */
	wallet_key: { wallet: {}, org: YOUNG },
	guest_project_spent: guest({}, {}, { project: { usage_limit: "0.000001" } }),
	guest_restricted: guest(
		{},
		{ scope: JSON.stringify({ models: [FOUR.id] }) },
		{
			org: {
				provider_access_restriction: JSON.stringify({
					mode: "allow",
					providers: [SECOND],
					models: [],
					mappings: [],
				}),
			},
		},
	),
};

/** The wallet, the end user and, unless a member's own key is billed to the wallet, the session. */
function guestRows(name, tenant, stamps) {
	const owner = {
		organization_id: orgId(name),
		project_id: `parity-project-${name}`,
	};
	const customer = `parity-customer-${name}`;
	const wallet = `parity-wallet-${name}`;
	return [
		[
			"end_customer",
			{
				id: customer,
				...owner,
				external_id: `customer-${name}`,
				...stamps,
				...tenant.guest?.customer,
			},
		],
		[
			"wallet",
			{
				id: wallet,
				...owner,
				end_customer_id: customer,
				balance: "5",
				...stamps,
				...(tenant.guest?.wallet ?? tenant.wallet),
			},
		],
		...(tenant.guest
			? [
					[
						"end_user_session",
						{
							id: `parity-session-${name}`,
							...owner,
							token_hash: hashToken(token(name)),
							expires_at: inHours(20),
							end_customer_id: customer,
							wallet_id: wallet,
							created_by: `parity-user-${name}`,
							...stamps,
							...tenant.guest.session,
						},
					],
				]
			: []),
	];
}

/** A limit all organizations share. The model has a limit nobody else runs into: one request a minute. */
export const SHARED_LIMIT = textModels.find(
	({ id, providers }) => providers.length === 3 && id !== FOUR.id,
).id;
const GLOBAL_ROWS = [
	[
		"rate_limit",
		{
			id: "parity-limit-global",
			organization_id: null,
			provider: null,
			model: SHARED_LIMIT,
			max_rpm: 1,
			enforcement: "global",
		},
	],
];

export const token = (name) =>
	name in GUEST_TENANTS || /^mix_.*guest/.test(name)
		? `es_parity_${name}`
		: `parity-token-${name}`;
export const orgId = (name) => `parity-org-${name}`;

export function rotatingTenant(index) {
	return `t${String((index % ROTATING_TENANTS) + 1).padStart(2, "0")}`;
}

export function upsert(table, row) {
	const columns = Object.keys(row);
	const quoted = columns.map((column) => `"${column}"`);
	const values = columns.map((_, index) => `$${index + 1}`);
	const updates = quoted
		.filter((column) => column !== '"id"')
		.map((column) => `${column} = excluded.${column}`);
	return {
		text: `insert into "${table}" (${quoted.join(", ")}) values (${values.join(", ")}) on conflict (id) do update set ${updates.join(", ")}`,
		values: columns.map((column) => row[column]),
	};
}

export async function connectDatabase(connectionString) {
	const client = new pg.Client({ connectionString });
	await client.connect();
	return client;
}

function tenantRows(name, tenant, stamp, secrets) {
	const stamps = { created_at: stamp, updated_at: stamp };
	const memberId = `parity-member-${name}`;
	const teamId = `parity-team-${name}`;
	const rule =
		(table, owner, prefix) =>
		([type, value], index) => [
			table,
			{
				id: `parity-${prefix}-${name}-${index}`,
				...owner,
				rule_type: type,
				rule_value: JSON.stringify(value),
				...stamps,
			},
		];
	const hour = `${new Date().toISOString().slice(0, 13).replace("T", " ")}:00:00`;
	return [
		[
			"user",
			{
				id: `parity-user-${name}`,
				email: `parity-${name}@example.com`,
				name: `Parity ${name}`,
				...stamps,
				...tenant.user,
			},
		],
		[
			"organization",
			{
				id: orgId(name),
				name: `Parity ${name}`,
				billing_email: `parity-${name}@example.com`,
				safety_identifier: `org_parity_${name}`,
				credits: "100",
				retention_level: "retain",
				...stamps,
				...tenant.org,
			},
		],
		...(tenant.team
			? [
					[
						"organization_team",
						{
							id: teamId,
							organization_id: orgId(name),
							name: `Team ${name}`,
							...stamps,
							...tenant.team.columns,
						},
					],
				]
			: []),
		[
			"user_organization",
			{
				id: memberId,
				user_id: `parity-user-${name}`,
				organization_id: orgId(name),
				// Only developers can be in a team.
				...(tenant.team
					? { role: "developer", team_id: teamId }
					: { role: "owner" }),
				...stamps,
				...tenant.member?.columns,
			},
		],
		[
			"project",
			{
				id: `parity-project-${name}`,
				name: `Parity ${name}`,
				organization_id: orgId(name),
				mode: "credits",
				...stamps,
				...tenant.project,
			},
		],
		...(tenant.guest || tenant.wallet ? guestRows(name, tenant, stamps) : []),
		...featureRows(name, tenant, stamps),
		[
			"api_key",
			{
				id: `parity-key-${name}`,
				project_id: `parity-project-${name}`,
				created_by: `parity-user-${name}`,
				description: `Parity ${name}`,
				token_hash: hashToken(
					tenant.guest ? `parity-guests-${name}` : token(name),
				),
				token_masked: `${token(name).slice(0, 12)}•••••`,
				...(tenant.guest && { key_type: "end_user_customer" }),
				...((tenant.guest || tenant.wallet) && {
					end_customer_wallet_id: `parity-wallet-${name}`,
				}),
				...stamps,
				...(tenant.spent && { usage: tenant.spent }),
				...tenant.key,
				...(tenant.key?.period_usage_limit
					? {
							current_period_started_at: `${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)} 00:00:00`,
						}
					: {}),
			},
		],
		...(tenant.spent
			? [
					[
						"api_key_hourly_stats",
						{
							id: `parity-hour-${name}`,
							api_key_id: `parity-key-${name}`,
							project_id: `parity-project-${name}`,
							hour_timestamp: hour,
							cost: tenant.spent,
						},
					],
				]
			: []),
		// A developer has to be let into a project by name, and the team, if there is one, as well.
		...(tenant.team
			? [
					[
						"organization_team_project",
						{
							id: `parity-team-project-${name}`,
							team_id: teamId,
							project_id: `parity-project-${name}`,
						},
					],
				]
			: []),
		...(tenant.team ||
		["developer", "project_admin"].includes(tenant.member?.columns?.role)
			? [
					[
						"user_project",
						{
							id: `parity-user-project-${name}`,
							user_organization_id: memberId,
							project_id: `parity-project-${name}`,
						},
					],
				]
			: []),
		...(tenant.rules ?? []).map(
			rule("api_key_iam_rule", { api_key_id: `parity-key-${name}` }, "rule"),
		),
		...(tenant.member?.rules ?? []).map(
			rule("user_iam_rule", { user_organization_id: memberId }, "member-rule"),
		),
		...(tenant.team?.rules ?? []).map(
			rule("organization_team_iam_rule", { team_id: teamId }, "team-rule"),
		),
		...(tenant.rateLimits ?? []).map((limit, index) => [
			"rate_limit",
			{
				id: `parity-limit-${name}${index || ""}`,
				organization_id: orgId(name),
				...stamps,
				...limit,
			},
		]),
		...(tenant.providerKeys ?? []).map((key, index) => {
			const id = `parity-provider-key-${name}${index || ""}`;
			const secret = `sk-parity-${name}${index || ""}-not-a-real-key`;
			return [
				"provider_key",
				{
					id,
					organization_id: orgId(name),
					token_masked: "sk-parity-•••••",
					token_hash: hashToken(secret),
					// The ciphertext uses a fresh IV, so an existing row keeps its own.
					token_ciphertext:
						secrets.kept.get(id) ?? secrets.encrypt(secret, id, orgId(name)),
					...stamps,
					...key,
				},
			];
		}),
		...promptRows(
			name,
			orgId(name),
			`parity-project-${name}`,
			tenant.prompts ?? [],
			stamp,
		),
		...(tenant.customModels ?? []).map((model) => [
			"custom_model",
			{
				id: `parity-custom-${name}-${model.model_name}`,
				provider_key_id: `parity-provider-key-${name}`,
				organization_id: orgId(name),
				...stamps,
				...model,
			},
		]),
	].filter(([table]) => !tenant.without?.includes(table));
}

export async function seed(client, upstreamPort, { isPrivate, more = {} }) {
	process.env.GATEWAY_API_KEY_HASH_SECRET ??= SECRET;
	const { encryptProviderKey } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
			.href
	);
	const tenants = Object.fromEntries(
		Array.from({ length: ROTATING_TENANTS }, (_, index) => [
			rotatingTenant(index),
			// Trust tiers follow account age and decide limits, spend holds (tiers 0 to 2) and the
			// content filter level, so the ordinary cases cover tiers 0, 1, 2 and 4.
			{ org: AGES[index % AGES.length] },
		]),
	);
	Object.assign(
		tenants,
		SPECIAL,
		IAM_TENANTS,
		KEY_TENANTS,
		LIMIT_TENANTS,
		ROUTES_TENANTS,
		DECISION_TENANTS,
		CHAIN_TENANTS,
		RIVAL_TENANTS,
		SMART_TENANTS,
		GRAPH_TENANTS,
		PLAN_TENANTS,
		SINGLE_TENANTS,
		GUEST_TENANTS,
		LICENSED_TENANTS,
		SHARING_TENANTS,
		ROUTING_TENANTS,
		POLICY_TENANTS,
		LOADS_TENANTS,
		more,
	);
	const { rows: existing } = await client.query(
		`select id, token_ciphertext from "provider_key" where id like 'parity-%'`,
	);
	const secrets = {
		encrypt: encryptProviderKey,
		kept: new Map(existing.map((row) => [row.id, row.token_ciphertext])),
	};
	await client.query("begin");
	// What a run that was stopped left behind would serve every tenant.
	await client.query(
		"delete from provider_key where id like 'parity-managed-%'",
	);
	for (const [index, [name, tenant]] of Object.entries(tenants).entries()) {
		// Postgres prints .5, .123456 or no fraction at all, and each form must survive the caches.
		const fraction = ["", ".5", ".123456", ".120000", ".000001"][index % 5];
		const stamp = `2026-01-0${(index % 9) + 1} 10:20:30${fraction}`;
		for (const [table, row] of tenantRows(name, tenant, stamp, secrets)) {
			if (row.base_url) {
				row.base_url = row.base_url.replace(UPSTREAM_PORT, upstreamPort);
			}
			await client.query(upsert(table, row));
		}
	}
	// These touch requests of every organization, which other users of a shared database would notice.
	for (const [table, row] of isPrivate ? GLOBAL_ROWS : []) {
		await client.query(upsert(table, row));
	}
	await client.query("commit");
}

/** The Redis half of the application's `RedisCache.onMutate` for `tables`. */
export async function invalidateTables(redis, tables) {
	const now = Date.now().toString();
	for (const table of tables) {
		await redis.set(`drizzle:tables:${table}`, now);
	}
	for (const table of tables) {
		const keys = await redis.smembers(`drizzle:table_keys:${table}`);
		if (keys.length > 0) {
			await redis.unlink(...keys);
			await redis.srem(`drizzle:table_keys:${table}`, ...keys);
		}
		const mirrors = await redis.smembers(`swr:v2:tables:${table}`);
		if (mirrors.length > 0) {
			await redis.unlink(
				...mirrors,
				...mirrors.map((key) => key.replace("swr:v2:", "swr:v2:throttle:")),
			);
		}
		await redis.del(`swr:v2:tables:${table}`);
	}
}

const ciphertexts = new Map();

/** Every encryption is another text, and both gateways have to find the same row. */
export async function ciphertextOf(
	id,
	token = `sk-${id}`,
	owner = "llmgateway:managed",
) {
	const name = [id, token, owner].join(" ");
	if (!ciphertexts.has(name)) {
		const { encryptProviderKey } = await import(
			pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
				.href
		);
		ciphertexts.set(name, encryptProviderKey(token, id, owner));
	}
	return ciphertexts.get(name);
}
