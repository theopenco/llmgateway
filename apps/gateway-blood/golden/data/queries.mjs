// Goldens for gateway.queries: every statement the core path runs, from the real query helpers.
import { createRequire } from "node:module";

import { dbRequire, dist, rawRows, record, redis, save } from "./lib.mjs";

const cached = await dist("apps/gateway/dist/lib/cached-queries.js");
const limits = await dist("apps/gateway/dist/lib/org-rate-limit.js");
const db = await dist("packages/db/dist/index.js");
const {
	getProviderMetricsFromHistory,
	isCachingEnabled,
	SCHEMA_CACHE_VERSION,
	cdb,
} = db;
const { DEFAULT_ROUTING_HISTORY } = await dist(
	"packages/shared/dist/routing-defaults.js",
);
const { RedisCache } = await dist("packages/db/dist/redis-cache.js");

const { prepareValue } = createRequire(dbRequire.resolve("pg"))("./utils.js");
const wire = (value) => (value instanceof Date ? prepareValue(value) : value);

const sets = [
	{
		org: "test-org-id",
		user: "test-user-id",
		project: "test-project-id",
		key: "test-api-key-id",
		token: "test-token",
		provider: "openai",
		model: "gpt-4o-mini",
	},
	{
		org: 'org "é"\n',
		user: "用户😀",
		project: "p\\1\u0001",
		key: "k:'x'",
		token: "llmgtwy_ünï",
		provider: "a/b",
		model: 'm$1, $2 {"x":[1]}\u2028\u007f',
	},
	{
		org: "0",
		user: "",
		project: "",
		key: "",
		token: "x",
		provider: "p",
		model: "claude-x",
	},
	{
		org: "O".repeat(300),
		user: "u",
		project: "p",
		key: "k",
		token: "t".repeat(200),
		provider: "mistral",
		model: "z-ai/glm-4.6",
	},
];

const queries = [];
async function capture(names, set, step, extra = {}) {
	await redis.flushall();
	const { statements, commands, coalesce } = await record(step);
	const reads = commands.filter(([name]) => name === "get" || name === "mget");
	const puts = [];
	for (const args of commands) {
		if (args[0] === "setex") {
			puts.push([args]);
		} else if (args[0] === "sadd" || args[0] === "expire") {
			puts.at(-1).push(args);
		}
	}
	if ([statements, reads, puts].some((list) => list.length !== names.length)) {
		throw new Error(
			`${names}: ${statements.length} statements, ${reads.length} reads, ${puts.length} puts`,
		);
	}
	for (const [index, name] of names.entries()) {
		const read = reads[index];
		const put = puts.find(([setex]) => setex[1] === read[1]);
		const statement = statements[index];
		const entry = JSON.parse(put[0][3]);
		const raw = await rawRows(
			statement.sql,
			statement.params.map(prepareValue),
		);
		queries.push({
			name,
			set,
			...extra,
			sql: statement.sql,
			params: statement.params.map(wire),
			coalesce: coalesce[0],
			read,
			put,
			now: entry.timestamp,
			oids: raw.oids,
			rows: raw.rows,
			rowsJson: JSON.stringify(entry.data),
		});
	}
}

const realNow = Date.now;
const secret = process.env.GATEWAY_API_KEY_HASH_SECRET;
for (const set of sets) {
	const { org, user, project, key, token, provider, model } = set;
	const steps = [
		[["api_key"], () => cached.findApiKeyByToken(token)],
		[["project"], () => cached.findProjectById(project)],
		[["organization"], () => cached.findOrganizationCachedById(org)],
		[["organization_fresh"], () => cached.findOrganizationByIdFresh(org)],
		[
			["credits_spent", "credits_refunded"],
			() => limits.loadOrganizationLifetimeSpend(org),
		],
		[["airside_listings"], () => cached.findAirsidePairsByBareName(model)],
		[
			["member_access"],
			() => cached.memberHasEffectiveProjectAccess(user, org, project),
		],
		[["member_budget"], () => cached.findUserOrganizationBudget(user, org)],
		[["managed_key_scopes"], () => cached.findManagedProviderAvailability()],
		[["active_provider_keys"], () => cached.findActiveProviderKeys(org)],
		[["member_iam_rules"], () => cached.findActiveUserIamRules(user, org)],
		[["api_key_iam_rules"], () => cached.findActiveIamRules(key)],
		[["team_iam_rules"], () => cached.findActiveTeamIamRules(user, org)],
		[
			["rate_limits", "provider_draft"],
			() => cached.findEffectiveRateLimit(org, provider, model),
		],
		[["provider_keys"], () => cached.listEligibleProviderKeys(org, provider)],
		[
			["discounts", "carrier_discounts"],
			() => cached.findEffectiveDiscount(org, provider, model),
		],
		[
			["carrier_margins"],
			() => cached.findAirsideRoutingSettings(provider, model),
		],
		[
			["score_multipliers"],
			() => cached.findEffectiveRoutingScoreMultiplier(provider, model),
		],
		[
			["managed_provider_keys"],
			() => cached.listManagedProviderKeys(provider, org),
		],
		// Any id does; the queries only differ by it.
		[["provider_key_caps"], () => cached.findProviderKeyRateLimits(key)],
		[["content_filter_setting"], () => cached.getContentFilterSettings()],
		[["caching_settings"], () => isCachingEnabled(project)],
	];
	for (const [names, step] of steps) {
		await capture(names, set, step);
	}
	const now = realNow() + queries.length * 7_777_777;
	Date.now = () => now;
	await capture(["provider_metrics"], set, () =>
		getProviderMetricsFromHistory(
			[{ modelId: model, providerId: provider }],
			DEFAULT_ROUTING_HISTORY,
		),
	);
	Date.now = realNow;
}

process.env.GATEWAY_API_KEY_HASH_SECRET = ` new-secret , ${secret},`;
await capture(
	["api_key"],
	sets[0],
	() => cached.findApiKeyByToken("test-token"),
	{
		secrets: process.env.GATEWAY_API_KEY_HASH_SECRET,
	},
);
process.env.GATEWAY_API_KEY_HASH_SECRET = secret;
process.env.GATEWAY_RATE_LIMIT_SPEND_CACHE_SECONDS = "30";
await capture(
	["credits_spent", "credits_refunded"],
	sets[0],
	() => limits.loadOrganizationLifetimeSpend("test-org-id"),
	{ spendTtl: 30 },
);
delete process.env.GATEWAY_RATE_LIMIT_SPEND_CACHE_SECONDS;

// Every column type the statements above return, with awkward values, through drizzle's cache.
const literals = [
	"true",
	"false",
	"null::bool",
	"(-32768)::int2",
	"2147483647::int4",
	"(-2147483648)::int4",
	"0::int4",
	"null::int4",
	"9223372036854775807::int8",
	"(-9223372036854775808)::int8",
	"0::int8",
	"5::oid",
	"0.10::numeric",
	"123456789012345678901234567890.123456789::numeric",
	"'NaN'::numeric",
	"(-0.000001)::numeric",
	"1e-10::numeric",
	"0::numeric",
	"0.1::float4",
	"1e-7::float8",
	"1e300::float8",
	"'NaN'::float8",
	"'-Infinity'::float8",
	"3::float8",
	"123456789.125::float8",
	"1e21::float8",
	"''::text",
	"'plain'::text",
	"E'quote \" back \\\\ nl \\n tab \\t cr \\r bell \\x07 bs \\b ff \\f del \\x7f'::text",
	"'é 用户 😀 \u2028'::text",
	"null::text",
	"'v'::varchar",
	"'[1,2]'::text",
	"'2026-12-23 23:31:16.00547'::timestamp",
	"'2026-12-23'::timestamp",
	"'infinity'::timestamp",
	"'2026-01-02 03:04:05.123456+02'::timestamptz",
	"'2026-02-28'::date",
	"null::timestamp",
	`'{"b" : 1.0, "a":[ true, null, 1e21,1E-7, -0, "\\u00e9\\ud83d\\ude00\\u0001\\/" ], "c":{}}'::json`,
	`'{"b" : 1.50, "a":[]}'::jsonb`,
	"'null'::json",
	`'"text"'::jsonb`,
	"'12345678901234567890'::json",
	"null::jsonb",
	"'[]'::jsonb",
	"'{}'::text[]",
	`array['a','b c',null,'NULL','q"uo\\te','é😀','', 'x,y', '{z}']::text[]`,
	"null::text[]",
	"array['one']::varchar[]",
	"'6b0f0000-0000-4000-8000-000000000001'::uuid",
];
const typed = [];
await redis.flushall();
for (const [index, literal] of literals.entries()) {
	const { statements, commands } = await record(() =>
		cdb
			.select({ value: db.sql.raw(literal) })
			.from(db.sql.raw(`(select ${index}) t`)),
	);
	const put = commands.find(([name]) => name === "setex");
	const raw = await rawRows(statements[0].sql, statements[0].params);
	typed.push({
		literal,
		oids: raw.oids,
		rows: raw.rows,
		rowsJson: JSON.stringify(JSON.parse(put[3]).data),
	});
}
const wide = await rawRows(
	`select ${literals.join(", ")} from generate_series(1, 2)`,
);
const wideRow = `[${typed.map((item) => item.rowsJson.slice(2, -2)).join(",")}]`;
typed.push({
	literal: "every column, two rows",
	oids: wide.oids,
	rows: wide.rows,
	rowsJson: `[${wideRow},${wideRow}]`,
});

// What RedisCache.get makes of an entry and its tables' last-write stamps.
const { redisClient } = await dist("packages/cache/dist/index.js");
const cache = new RedisCache(redisClient);
const lookups = [];
const entry = (timestamp, data = [["é", 1, null]]) =>
	JSON.stringify({ data, timestamp, tables: ["a", "b"] });
for (const [value, stamps, checks] of [
	[entry(1000), [null, null], true],
	[entry(1000), ["999", null], true],
	[entry(1000), ["1000", "5"], true],
	[entry(1000), ["5", "1001"], true],
	[entry(1000), ["1001", null], false],
	[entry(1798065575100), ["1798065575101", "3"], true],
	[entry(1798065575100), ["1798065575099", "3"], true],
	[entry(1000, []), [null, null], true],
	[null, ["5", null], true],
	["", [null, null], true],
	["not json", [null, null], true],
	["null", [null, null], true],
	["{}", [null, null], true],
	['{"data":[[1]]}', ["5", null], true],
	[entry(1000), [" 1001xyz", null], true],
]) {
	await redis.flushall();
	if (value !== null) {
		await redis.set(`drizzle:cache:${SCHEMA_CACHE_VERSION}:k`, value);
	}
	for (const [index, table] of ["a", "b"].entries()) {
		if (stamps[index] !== null) {
			await redis.set(`drizzle:tables:${table}`, stamps[index]);
		}
	}
	const { value: data, commands } = await record(() =>
		cache.get("k", ["a", "b"], false, checks),
	);
	lookups.push({
		entry: value,
		stamps,
		checks,
		outcome:
			data !== undefined
				? "hit"
				: commands.some(([name]) => name === "del")
					? "stale"
					: "miss",
		data: data === undefined ? null : JSON.stringify(data),
	});
}

save("queries", { version: SCHEMA_CACHE_VERSION, queries, typed, lookups });
process.exit(0);
