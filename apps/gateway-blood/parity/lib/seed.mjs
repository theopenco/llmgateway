// Tenants the corpus needs, written straight into the isolated database. Every id starts with
// `parity-` and every statement is an upsert, so seeding twice changes nothing.
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

import { pg, WORKTREE } from "./stack.mjs";

const SECRET = "llmgateway-dev-api-key-hash-secret";

/** Plain pay-as-you-go tenants the ordinary cases rotate over. */
export const ROTATING_TENANTS = 24;

const daysAgo = (days) =>
	`${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)} 00:00:00.25`;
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
 * Overrides per tenant: `org`, `project`, `key` are extra columns; `rules` are API key IAM rules;
 * `rateLimit` is an organization rate limit row; `providerKey` adds a BYOK key.
 */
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
	byok: { project: { mode: "api-keys" }, providerKey: true },
	hybridbyok: { project: { mode: "hybrid" }, providerKey: true },
	enterprise: { org: { plan: "enterprise" } },
	pro: { org: { plan: "pro" } },
	orgrpm: {
		rateLimit: { provider: "openai", model: "gpt-4o-mini", max_rpm: 1 },
	},
	caching: { project: { caching_enabled: true, cache_duration_seconds: 60 } },
	unicode: {
		org: { name: "Ünïcödé 組織 🚀" },
		project: { name: 'quotes " and \\ slashes' },
	},
	invalidate: {},
};

export const token = (name) => `parity-token-${name}`;
export const orgId = (name) => `parity-org-${name}`;

export function rotatingTenant(index) {
	return `t${String((index % ROTATING_TENANTS) + 1).padStart(2, "0")}`;
}

function upsert(table, row) {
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

export async function connectDatabase() {
	const client = new pg.Client({
		connectionString: "postgres://postgres:pw@127.0.0.1:6332/db",
	});
	await client.connect();
	// Runs share their tenants and change some of them, so a second run waits for the first.
	const { rows } = await client.query(
		"select pg_try_advisory_lock(7272389) as free",
	);
	if (!rows[0].free) {
		console.log("waiting for another parity run on this database…");
		await client.query("select pg_advisory_lock(7272389)");
	}
	return client;
}

function tenantRows(name, tenant, stamp) {
	const stamps = { created_at: stamp, updated_at: stamp };
	const rows = [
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
		[
			"user_organization",
			{
				id: `parity-member-${name}`,
				user_id: `parity-user-${name}`,
				organization_id: orgId(name),
				role: "owner",
				...stamps,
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
				...tenant.key,
				...(tenant.key?.period_usage_limit
					? {
							current_period_started_at: `${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)} 00:00:00`,
						}
					: {}),
			},
		],
	];
	for (const [index, [type, value]] of (tenant.rules ?? []).entries()) {
		rows.push([
			"api_key_iam_rule",
			{
				id: `parity-rule-${name}-${index}`,
				api_key_id: `parity-key-${name}`,
				rule_type: type,
				rule_value: JSON.stringify(value),
				...stamps,
			},
		]);
	}
	if (tenant.rateLimit) {
		rows.push([
			"rate_limit",
			{
				id: `parity-limit-${name}`,
				organization_id: orgId(name),
				...stamps,
				...tenant.rateLimit,
			},
		]);
	}
	return rows;
}

export async function seed(client, upstreamPort) {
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
	Object.assign(tenants, SPECIAL);
	await client.query("begin");
	for (const [index, [name, tenant]] of Object.entries(tenants).entries()) {
		// Postgres prints .5, .123456 or no fraction at all, and each form must survive the caches.
		const fraction = ["", ".5", ".123456", ".120000", ".000001"][index % 5];
		const stamp = `2026-01-0${(index % 9) + 1} 10:20:30${fraction}`;
		const rows = tenantRows(name, tenant, stamp);
		const after = [];
		const id = `parity-provider-key-${name}`;
		// The ciphertext uses a fresh IV, so an existing row is kept as it is.
		if (
			tenant.providerKey &&
			(await client.query('select 1 from "provider_key" where id = $1', [id]))
				.rowCount === 0
		) {
			const secret = `sk-parity-${name}-not-a-real-key`;
			rows.push([
				"provider_key",
				{
					id,
					organization_id: orgId(name),
					provider: "openai",
					token_ciphertext: encryptProviderKey(secret, id, orgId(name)),
					token_masked: "sk-parity-•••••",
					token_hash: hashToken(secret),
					created_at: stamp,
					updated_at: stamp,
				},
			]);
		}
		if (tenant.providerKey) {
			// Without a base URL a customer's key goes to api.openai.com, not to LLM_OPENAI_BASE_URL.
			after.push({
				text: 'update "provider_key" set base_url = $2 where id = $1',
				values: [id, `http://127.0.0.1:${upstreamPort}`],
			});
		}
		for (const [table, row] of rows) {
			await client.query(upsert(table, row));
		}
		for (const statement of after) {
			await client.query(statement);
		}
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
