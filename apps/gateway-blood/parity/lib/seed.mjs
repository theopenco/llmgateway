// Tenants the corpus needs, written straight into the isolated database. Every id starts with
// `parity-` and every statement is an upsert, so seeding twice changes nothing.
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

import { FOUR, FOUR_PROVIDERS, textModels } from "./providers.mjs";
import { pg, WORKTREE } from "./stack.mjs";

const SECRET = "llmgateway-dev-api-key-hash-secret";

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

const hashToken = (value) =>
	createHmac("sha256", SECRET).update(value).digest("hex");

/**
 * Overrides per tenant: `org`, `project`, `key` are extra columns; `rules` are API key IAM rules, and
 * `member` and `team` have { columns, rules } of their own; `rateLimits` are rows of the organization's
 * rate limits, `providerKeys` its own provider keys, `spent` what the API key has cost so far.
 */
const LOCAL_UPSTREAM = "the scripted provider";
const OPENAI_KEY = [{ provider: "openai", base_url: LOCAL_UPSTREAM }];
const SPECIAL = {
	nocredits: { org: { credits: "0" } },
	negative: { org: { credits: "-3.5" } },
	lowcredits: { org: { credits: "0.000001", created_at: daysAgo(0) } },
	pinnedtier: { org: { trust_tier_override: 1 } },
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
	iamallow: { rules: [["allow_models", { models: ["gpt-4o-mini"] }]] },
	iamprovider: { rules: [["deny_providers", { providers: ["openai"] }]] },
	noretention: { org: { retention_level: "none" } },
	hybrid: { project: { mode: "hybrid" } },
	apikeysmode: { project: { mode: "api-keys" } },
	byok: { project: { mode: "api-keys" }, providerKeys: OPENAI_KEY },
	hybridbyok: { project: { mode: "hybrid" }, providerKeys: OPENAI_KEY },
	enterprise: { org: { plan: "enterprise" } },
	pro: { org: { plan: "pro" } },
	orgrpm: {
		rateLimits: [{ provider: "openai", model: "gpt-4o-mini", max_rpm: 1 }],
	},
	caching: { project: { caching_enabled: true, cache_duration_seconds: 60 } },
	unicode: {
		org: { name: "Ünïcödé 組織 🚀" },
		project: { name: 'quotes " and \\ slashes' },
	},
	invalidate: {},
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

export const token = (name) => `parity-token-${name}`;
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
		[
			"api_key",
			{
				id: `parity-key-${name}`,
				project_id: `parity-project-${name}`,
				created_by: `parity-user-${name}`,
				description: `Parity ${name}`,
				token_hash: hashToken(token(name)),
				token_masked: `${token(name).slice(0, 12)}•••••`,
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
		...(tenant.team || tenant.member?.columns?.role === "developer"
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
	];
}

export async function seed(client, upstreamPort, { isPrivate }) {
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
	Object.assign(tenants, SPECIAL, IAM_TENANTS, KEY_TENANTS, LIMIT_TENANTS);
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
			if (row.base_url === LOCAL_UPSTREAM) {
				row.base_url = `http://127.0.0.1:${upstreamPort}`;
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
