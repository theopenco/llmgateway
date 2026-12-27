// Goldens for gateway.auth, gateway.limits and gateway.spend. The gates run inside a small Hono app
// with the real middleware, error rendering and Redis scripts, so responses and commands are TypeScript's.
import { createRequire } from "node:module";

import { dist, record, redis, save } from "./lib.mjs";

const gatewayRequire = createRequire(
	`${process.env.WT}/apps/gateway/package.json`,
);
const { Hono } = await import(gatewayRequire.resolve("hono"));

const shared = await dist("packages/shared/dist/index.js");
const hash = await dist("packages/shared/dist/api-key-hash.js");
const { parseApiTokenFromHeaders, extractApiToken } = await dist(
	"apps/gateway/dist/lib/extract-api-token.js",
);
const { renderGatewayError, buildOpenAIErrorBody } = await dist(
	"apps/gateway/dist/lib/error-response.js",
);
const { orgRateLimitMiddleware } = await dist(
	"apps/gateway/dist/middleware/org-rate-limit.js",
);
const { assertSpendLimit, recordSpend } = await dist(
	"apps/gateway/dist/lib/spend-limit.js",
);
const hold = await dist("apps/gateway/dist/lib/spend-reservation.js");
const { findOrganizationCachedById } = await dist(
	"apps/gateway/dist/lib/cached-queries.js",
);
const { getAvailableCredits } = await dist(
	"apps/gateway/dist/chat/tools/resolve-provider-context.js",
);

const realNow = Date.now;
const at = async (now, step) => {
	Date.now = () => now;
	try {
		return await step();
	} finally {
		Date.now = realNow;
	}
};
const withEnv = async (env, step) => {
	const before = { ...process.env };
	Object.assign(process.env, env);
	try {
		return await step();
	} finally {
		for (const key of Object.keys(env)) {
			if (before[key] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = before[key];
			}
		}
	}
};

// --- auth ---
const headerValues = [
	null,
	"",
	"Bearer test-token",
	"bearer test-token",
	"BEARER    test-token   ",
	"  Bearer\ttest-token",
	"Bearer a b",
	"Bearer ",
	"Bearer",
	"Bearertoken",
	"Basic abc",
	"Bearer tök\u00a0en",
	"\u00a0Bearer tök\u00ffen\u00a0",
	"Bearer a\u0085b",
	"xBearer token",
	"Bearer x,y;z=",
	"\t\u000bBearer v\r\n",
];
const tokens = [];
for (const authorization of headerValues) {
	for (const key of [null, "", "k-1", " spaced é "]) {
		tokens.push({
			authorization,
			key,
			token: parseApiTokenFromHeaders((name) =>
				name === "Authorization" ? authorization : key,
			),
		});
	}
}
const fingerprints = [];
for (const secrets of [
	"llmgateway-dev-api-key-hash-secret",
	" new , old ,,",
	"s",
	"é".repeat(80),
]) {
	for (const token of ["test-token", "", "ünï😀", "x".repeat(500)]) {
		process.env.GATEWAY_API_KEY_HASH_SECRET = secrets;
		fingerprints.push({
			secrets,
			token,
			hashes: hash.getApiKeyFingerprints(token),
		});
	}
}
process.env.GATEWAY_API_KEY_HASH_SECRET = "llmgateway-dev-api-key-hash-secret";
const errors = [
	400, 401, 402, 403, 404, 408, 409, 410, 413, 415, 429, 499, 500, 502, 503,
	504, 529,
].map((status) => ({
	status,
	message: `m "${status}" é\n`,
	body: JSON.stringify(
		buildOpenAIErrorBody({ message: `m "${status}" é\n`, status }),
	),
}));
let missing;
try {
	extractApiToken({ req: { header: () => undefined } });
} catch (error) {
	missing = { status: error.status, message: error.message };
}
save("auth", { tokens, fingerprints, errors, missing: [missing] });

// --- tiers and settings ---
const DAY = 86_400_000;
const now = 1_798_065_577_243;
const envs = [
	{},
	{ GATEWAY_RATE_LIMITS_ENABLED: "false" },
	{ GATEWAY_RATE_LIMITS_ENABLED: "TRUE" },
	{ GATEWAY_RATE_LIMITS_ENABLED: "" },
	{ E2E_TEST: "true" },
	{
		E2E_TEST: "true",
		GATEWAY_RATE_LIMITS_ENABLED: "true",
		GATEWAY_SPEND_CAPS_ENABLED: "true",
		GATEWAY_SPEND_HOLD_MODE: "enforce",
	},
	{ NODE_ENV: "test" },
	{ GATEWAY_SPEND_CAPS_ENABLED: "no", GATEWAY_SPEND_HOLD_MODE: "Enforce" },
	{ GATEWAY_SPEND_HOLD_MODE: "off", GATEWAY_SPEND_HOLD_MAX_TIER: "4" },
	{
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "7",
		GATEWAY_RATE_LIMIT_WINDOW_SECONDS: "10.5",
	},
	{
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "0",
		GATEWAY_ORG_INFLIGHT_STALE_SECONDS: "0.4",
	},
	{
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "-1",
		GATEWAY_RATE_LIMIT_WINDOW_SECONDS: "abc",
		GATEWAY_ORG_INFLIGHT_STALE_SECONDS: "Infinity",
	},
	{
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: " 1e3 ",
		GATEWAY_RATE_LIMIT_WINDOW_SECONDS: "  ",
		GATEWAY_SPEND_HOLD_MAX_TIER: "",
	},
	{
		GATEWAY_SPEND_TIER_1_AGE_DAYS: "2",
		GATEWAY_SPEND_TIER_3_SPEND_USD: "50.5",
		GATEWAY_SPEND_TIER_3_MIN_AGE_DAYS: "0",
		GATEWAY_SPEND_TIER_0_RPM_MULTIPLIER: "0.333",
		GATEWAY_SPEND_TIER_0_INFLIGHT_LIMIT: "0",
		GATEWAY_SPEND_TIER_2_INFLIGHT_LIMIT: "3",
		GATEWAY_SPEND_TIER_4_DAILY_CAP_USD: "1.25",
		GATEWAY_SPEND_TIER_4_MONTHLY_CAP_USD: "2e2",
	},
];
const chat = shared.resolvePathRateLimit("/v1/chat/completions", "POST");
const settings = [];
const pick = (tier) => [
	tier.tier,
	tier.rpmMultiplier,
	tier.inflightLimit,
	tier.dailyCapUsd,
	tier.monthlyCapUsd,
];
const orgs = [];
for (const days of [
	-1, 0, 0.5, 1, 2.999, 3, 6.99, 7, 14, 29.9, 30, 59, 60, 89.99, 90, 4000,
]) {
	for (const spend of [0, 9.99, 10, 100, 999.999999, 1000, 5000, 1e9]) {
		orgs.push({ createdAt: Math.round(now - days * DAY), pin: null, spend });
	}
}
for (const pin of [-3, 0, 1, 2, 3, 4, 9]) {
	orgs.push({ createdAt: now, pin, spend: 0 });
}
for (const env of envs) {
	await withEnv(env, async () => {
		settings.push({
			env,
			enabled: shared.isOrgRateLimitEnabled(),
			caps: shared.isSpendCapEnabled(),
			mode: hold.getSpendHoldMode(),
			maxTier: hold.getSpendHoldMaxTier(),
			window: shared.getRateLimitEnvNumber(
				"GATEWAY_RATE_LIMIT_WINDOW_SECONDS",
				60,
			),
			rpm: shared.getBaseLimit(chat, "regular"),
			stale: shared.getOrgInflightStaleSeconds(),
			inflight: shared.getOrgInflightLimit("regular", false),
			tiers: orgs.map((org) =>
				pick(
					shared.getOrgSpendTier(
						{ createdAt: new Date(org.createdAt), trustTierOverride: org.pin },
						org.spend,
						now,
					),
				),
			),
		});
	});
}
const dates = [
	0,
	-1,
	951_782_399_999,
	951_782_400_000,
	1_709_164_800_000,
	now,
	1_798_675_199_999,
	1_798_675_200_000,
	4_102_444_799_999,
].map((ms) => ({
	ms,
	daily: shared.spendDailyKey("o", ms),
	monthly: shared.spendMonthlyKey("o", ms),
}));

// --- gates ---
const organization = await findOrganizationCachedById("test-org-id");
const requests = [];
async function request(
	name,
	{
		env = {},
		org = {},
		prepare,
		free = false,
		estimate = 0.008849,
		time = now,
		spent = "0",
		handler = true,
	},
) {
	await redis.flushall();
	const row = { ...organization, ...org };
	// The middleware and the gates read the same organization, seeded through the query cache.
	const seeded = await record(() => findOrganizationCachedById("test-org-id"));
	const setex = seeded.commands.find(([command]) => command === "setex");
	const entry = JSON.parse(setex[3]);
	const columns = seeded.statements[0].sql
		.slice(7, seeded.statements[0].sql.indexOf(" from "))
		.split(", ");
	entry.timestamp = 9e15;
	entry.data[0][columns.indexOf('"created_at"')] = row.createdAt
		.toISOString()
		.replace("T", " ")
		.replace("Z", "");
	entry.data[0][columns.indexOf('"trust_tier_override"')] =
		row.trustTierOverride;
	entry.data[0][columns.indexOf('"credits"')] = row.credits;
	await redis.set(setex[1], JSON.stringify(entry));
	const spendKey = setex[1].replace("org:test-org-id", "org-spend:test-org-id");
	await redis.set(
		spendKey,
		JSON.stringify({ data: [[spent]], timestamp: 9e15, tables: [] }),
	);
	await redis.set(
		setex[1].replace("org:test-org-id", "org-spend-refunds:test-org-id"),
		JSON.stringify({ data: [["0"]], timestamp: 9e15, tables: [] }),
	);
	await prepare?.();

	const app = new Hono();
	app.use("*", orgRateLimitMiddleware);
	app.post("/v1/chat/completions", async (c) => {
		if (handler) {
			await assertSpendLimit(c, row, free);
			await hold.assertSpendHold(c, {
				org: row,
				availableCreditsUsd: getAvailableCredits(row).totalAvailableCredits,
				estimate: async () => estimate,
			});
		}
		return c.json({ ok: true });
	});
	app.onError((error, c) =>
		"getResponse" in error
			? renderGatewayError(c, error.status, error.message, error.code)
			: c.text(String(error), 599),
	);
	const outcome = await withEnv(env, () =>
		at(time, () =>
			record(async () => {
				const response = await app.request("/v1/chat/completions", {
					method: "POST",
					headers: { authorization: "Bearer test-token" },
				});
				return {
					status: response.status,
					headers: [...response.headers].filter(([header]) =>
						/ratelimit|retry-after/.test(header),
					),
					body: await response.text(),
				};
			}),
		),
	);
	const commands = outcome.commands.filter(
		([command, key]) => command === "eval" || !/^drizzle:/.test(key ?? ""),
	);
	const caps = outcome.commands.find(
		([command, key]) => command === "mget" && key.startsWith("spend_cap:"),
	);
	requests.push({
		name,
		caps: caps ? { args: [...caps], reply: await caps.reply } : null,
		env,
		now: time,
		free,
		estimate,
		createdAt: row.createdAt.getTime(),
		pin: row.trustTierOverride,
		credits: row.credits,
		spent,
		handler,
		commands: await Promise.all(
			commands
				.filter(([command]) =>
					["eval", "zrem", "hdel", "hincrby", "expire"].includes(command),
				)
				.map(async (args) => ({
					args: [...args],
					reply: args[0] === "eval" ? await args.reply : null,
				})),
		),
		...outcome.value,
	});
}

const fill = (key, count, score) => async () => {
	const args = [];
	for (let index = 0; index < count; index++) {
		args.push(score + index, `${score + index}:seed${index}`);
	}
	if (args.length > 0) {
		await redis.zadd(key, ...args);
	}
};
const path = "rate_limit:org_path:test-org-id:chat_completions";
const slots = "rate_limit:org_inflight:test-org-id";
const young = { createdAt: new Date(now - 3_600_000) };
const aged = (days) => ({ createdAt: new Date(now - days * DAY) });
const others =
	(...amounts) =>
	async () => {
		const [seconds] = await redis.time();
		for (const [index, amount] of amounts.entries()) {
			await redis.hset(
				"spend_hold:test-org-id",
				`other${index}`,
				`${amount}|${Number(seconds) * 1000 + 600_000}`,
			);
		}
	};
const enforce = { GATEWAY_SPEND_HOLD_MODE: "enforce" };

await request("first request", { org: young });
await request("some already counted", {
	org: young,
	prepare: fill(path, 41, now - 30_000),
});
await request("expired members are trimmed", {
	org: young,
	prepare: fill(path, 700, now - 61_000),
});
await request("window full", {
	org: young,
	prepare: fill(path, 600, now - 42_500),
});
await request("window full, oldest about to leave", {
	org: young,
	prepare: fill(path, 600, now - 59_999),
});
await request("tier 2 doubles twice", {
	org: aged(31),
	prepare: fill(path, 600, now - 42_500),
});
await request("spend reaches a tier", {
	org: aged(4),
	spent: "150.25",
	prepare: fill(path, 600, now - 42_500),
});
await request("small window from the environment", {
	org: young,
	env: {
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "3",
		GATEWAY_RATE_LIMIT_WINDOW_SECONDS: "10.5",
	},
	prepare: fill(path, 2, now - 4_000),
});
await request("small window full", {
	org: young,
	env: {
		GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "3",
		GATEWAY_RATE_LIMIT_WINDOW_SECONDS: "10.5",
	},
	prepare: fill(path, 3, now - 4_000),
});
await request("path unlimited", {
	org: young,
	env: { GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "0" },
});
await request("multiplier zero", {
	org: young,
	env: { GATEWAY_SPEND_TIER_0_RPM_MULTIPLIER: "0" },
});
await request("limiter off", {
	org: young,
	env: { GATEWAY_RATE_LIMITS_ENABLED: "false" },
});
await request("concurrency full", {
	org: young,
	prepare: fill(slots, 5, now - 1_000),
});
await request("concurrency raised by tier", {
	org: aged(8),
	prepare: fill(slots, 5, now - 1_000),
});
await request("concurrency full at tier", {
	org: aged(8),
	prepare: fill(slots, 10, now - 1_000),
});
await request("concurrency unlimited at tier", {
	org: aged(8),
	env: { GATEWAY_SPEND_TIER_1_INFLIGHT_LIMIT: "0" },
	prepare: fill(slots, 5, now - 1_000),
});
await request("concurrency unlimited at base", {
	org: young,
	env: { GATEWAY_SPEND_TIER_0_INFLIGHT_LIMIT: "0" },
	prepare: fill(slots, 9, now - 1_000),
});
await request("leaked slots are reaped", {
	org: young,
	prepare: fill(slots, 5, now - 1_900_000),
});
const spend = (daily, monthly) => async () => {
	const { spendDailyKey, spendMonthlyKey } = shared;
	await redis.set(spendDailyKey("test-org-id", now), daily);
	await redis.set(spendMonthlyKey("test-org-id", now), monthly);
};
await request("under both caps", {
	org: young,
	prepare: spend("24.999999", "249"),
});
await request("daily cap", { org: young, prepare: spend("25", "25") });
await request("daily cap over", {
	org: aged(8),
	prepare: spend("100.000001", "2000"),
});
await request("monthly cap", { org: young, prepare: spend("3.5", "250.1") });
await request("caps off", {
	org: young,
	env: { GATEWAY_SPEND_CAPS_ENABLED: "false" },
	prepare: spend("25", "250"),
});
await request("free model", {
	org: young,
	free: true,
	prepare: spend("25", "250"),
});
await request("garbage counters", { org: young, prepare: spend("abc", "") });
await request("fractional cap", {
	org: young,
	env: { GATEWAY_SPEND_TIER_0_DAILY_CAP_USD: "0.5" },
	prepare: spend("0.5", "1"),
});
await request("hold next to others", {
	org: young,
	prepare: others(1_000_000, 250_000),
});
await request("shadow over balance", {
	org: young,
	prepare: others(4_999_000),
});
await request("enforced over balance", {
	org: young,
	env: enforce,
	prepare: others(4_999_000, 1),
});
await request("enforced fits exactly", {
	org: { ...young, credits: "0.018849" },
	env: enforce,
	prepare: others(10_000),
});
await request("enforced over daily", {
	org: { ...young, credits: "5000" },
	env: enforce,
	estimate: 1.005,
	prepare: async () => {
		await others(20_000_000)();
		await spend("4.5", "4.5")();
	},
});
await request("enforced over monthly", {
	org: { ...young, credits: "5000.125" },
	env: enforce,
	estimate: 12.345678,
	prepare: async () => {
		await others(2_500_000)();
		await spend("1", "249")();
	},
});
await request("hold off", {
	org: young,
	env: { GATEWAY_SPEND_HOLD_MODE: "off" },
});
await request("hold above the top tier", { org: aged(61) });
await request("hold at a raised top tier", {
	org: aged(61),
	env: {
		GATEWAY_SPEND_HOLD_MAX_TIER: "3",
		GATEWAY_SPEND_HOLD_LEASE_SECONDS: "20.0004",
	},
});
await request("short lease is raised", {
	org: young,
	env: { GATEWAY_SPEND_HOLD_LEASE_SECONDS: "1" },
});
await request("no estimate", { org: young, estimate: null });
await request("tiny estimate", {
	org: { ...young, credits: "0.0000005" },
	estimate: 1e-9,
});
await request("large balance", {
	org: { ...young, credits: "123456789.123456789" },
	estimate: 0.0000125,
});
await request("holds without caps", {
	org: young,
	env: { GATEWAY_SPEND_CAPS_ENABLED: "false" },
	prepare: others(1),
});
await request("last second of the day", {
	org: { createdAt: new Date(1_798_675_199_000) },
	time: 1_798_675_199_500,
	prepare: async () => {
		await redis.set("spend_cap:daily:test-org-id:2026-12-30", "25");
		await redis.set("spend_cap:daily:test-org-id:2026-12-31", "25");
	},
});

// --- after the response ---
const records = [];
for (const [cost, env] of [
	[0.000012715, {}],
	[4.3e-7, {}],
	[1, {}],
	[12.5, {}],
	[123456.789, {}],
	[0.1 + 0.2, {}],
	[0, {}],
	[-1, {}],
	[Number.NaN, {}],
	[0.5, { GATEWAY_SPEND_CAPS_ENABLED: "false" }],
]) {
	await redis.flushall();
	const { commands } = await withEnv(env, () =>
		at(now, () => record(() => recordSpend("test-org-id", cost))),
	);
	const activity = commands.filter(([command]) => command === "set");
	records.push({
		cost: Number.isNaN(cost) ? null : cost,
		env,
		now,
		commands: [
			...commands.filter(([command]) => command !== "set"),
			...activity,
		],
	});
}
const credits = [];
for (const value of [
	"5",
	"0",
	"0.00",
	"-1.5",
	"0.000000000000000001",
	"1e-7",
	"123456789012.123456789012",
	"0.1",
	"-0",
]) {
	credits.push({
		value,
		available: getAvailableCredits({ ...organization, credits: value })
			.totalAvailableCredits,
	});
}

save("limits", {
	now,
	orgs,
	settings,
	dates,
	requests,
	records,
	credits,
	renew: [hold.spendHoldScripts.renew],
});
process.exit(0);
