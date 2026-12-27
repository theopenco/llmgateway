// Goldens for gateway.budget and the texts of gateway.spend: the real checks of the compiled
// TypeScript over keys, projects, members and times, and the queries they run.
import { writeFileSync } from "node:fs";

import { dist, record, redis } from "../data/lib.mjs";

const { GOLDEN_OUT } = process.env;
const limits = await dist("apps/gateway/dist/lib/api-key-usage-limits.js");
const queries = await dist("apps/gateway/dist/lib/cached-queries.js");
const db = await dist("packages/db/dist/index.js");
const shared = await dist("packages/shared/dist/index.js");

const thrown = async (step) => {
	try {
		await step();
		return null;
	} catch (error) {
		return [error.status, error.message, error.code ?? null];
	}
};
const at = (text) => new Date(text).getTime();
const NOWS = [
	at("2026-12-24T02:37:36.400Z"),
	at("2026-03-31T23:59:59.999Z"),
	at("2028-02-29T00:00:00.000Z"),
	at("2027-01-01T00:00:00.000Z"),
];
const SPANS = [
	[1, "hour"],
	[24, "hour"],
	[8760, "hour"],
	[1, "day"],
	[365, "day"],
	[2, "week"],
	[1, "month"],
	[2, "month"],
	[12, "month"],
	[25, "month"],
];

// --- keys ---
const keys = [];
for (const now of NOWS) {
	const starts = new Set([null]);
	for (const [value, unit] of SPANS) {
		const start = db
			.addApiKeyPeriodDuration(new Date(now), -value, unit)
			.getTime();
		for (const shift of [-86_400_000, -1, 0, 1, 86_400_000]) {
			starts.add(start + shift);
		}
	}
	for (const [value, unit] of [...SPANS, [null, "day"], [3, null]]) {
		for (const started of starts) {
			for (const [limit, used, period, spent] of [
				[null, "0", "1", "1"],
				[null, "0", "1", "0.99"],
				["2", "2.0000001", null, "0"],
				["2", "1.9999999", "0", "0"],
			]) {
				const key = {
					keyType: "user",
					expiresAt: null,
					usageLimit: limit,
					usage: used,
					periodUsageLimit: period,
					periodUsageDurationValue: value,
					periodUsageDurationUnit: unit,
					currentPeriodUsage: spent,
					currentPeriodStartedAt: started === null ? null : new Date(started),
				};
				const refusal = await thrown(() =>
					limits.assertApiKeyWithinUsageLimits(key, {}, new Date(now)),
				);
				keys.push([
					now,
					value,
					unit,
					started,
					limit,
					used,
					period,
					spent,
					refusal,
				]);
			}
		}
	}
}

// --- windows ---
const windows = [];
for (const now of [
	...NOWS,
	at("2026-05-31T12:30:00Z"),
	at("2026-12-31T23:00:00Z"),
	at("2024-03-30T05:00:00Z"),
]) {
	for (const [value, unit] of SPANS) {
		windows.push([
			now,
			value,
			unit,
			db.getHourlyBudgetWindowStart(value, unit, new Date(now)).getTime(),
		]);
	}
}

// --- members ---
const EMPTY = {
	usageLimit: null,
	periodUsageLimit: null,
	periodUsageDurationValue: null,
	periodUsageDurationUnit: null,
};
const BUDGETS = [
	EMPTY,
	{ ...EMPTY, usageLimit: "5" },
	{
		...EMPTY,
		periodUsageLimit: "3",
		periodUsageDurationValue: 1,
		periodUsageDurationUnit: "day",
	},
	{
		usageLimit: "0",
		periodUsageLimit: "9.5",
		periodUsageDurationValue: 2,
		periodUsageDurationUnit: "month",
	},
	{ ...EMPTY, periodUsageLimit: "4" },
];
const flat = (budget) => [
	budget.usageLimit,
	budget.periodUsageLimit,
	budget.periodUsageDurationValue,
	budget.periodUsageDurationUnit,
];
const members = [];
for (const role of ["owner", "developer", "project_admin"]) {
	for (const own of BUDGETS) {
		for (const team of [null, ...BUDGETS]) {
			for (const defaults of BUDGETS) {
				const policies = db.resolveMemberBudgetPolicies(
					role,
					{ maxApiKeys: null, ...own },
					{
						defaultDeveloperMaxApiKeys: null,
						defaultDeveloperUsageLimit: defaults.usageLimit,
						defaultDeveloperPeriodUsageLimit: defaults.periodUsageLimit,
						defaultDeveloperPeriodUsageDurationValue:
							defaults.periodUsageDurationValue,
						defaultDeveloperPeriodUsageDurationUnit:
							defaults.periodUsageDurationUnit,
					},
					team && { maxApiKeys: null, ...team },
				);
				const open = policies.every(
					({ budget }) => !budget.usageLimit && !budget.periodUsageLimit,
				);
				members.push({
					row: [
						role,
						null,
						...flat(own),
						team && "team",
						null,
						...flat(team ?? EMPTY),
					],
					defaults: flat(defaults),
					policies: open
						? []
						: policies.map(({ source, budget }) => [source, ...flat(budget)]),
				});
			}
		}
	}
}

// --- queries ---
const now = NOWS[0];
const asked = [];
async function ask(name, args, step) {
	await redis.flushall();
	const cold = await record(step);
	const [statement, ...others] = cold.statements;
	asked.push({
		name,
		args,
		sql: statement.sql,
		params: statement.params,
		others: others.length,
		read: cold.commands.find(
			([command]) => command === "mget" || command === "get",
		),
		write: cold.commands.filter(
			([command]) => !["mget", "get"].includes(command),
		),
		coalesce: cold.coalesce,
	});
}
const ORG = "refuse-org-teamok";
const PROJECT = "refuse-project-teamok";
const USER = "refuse-user-teamok";
await ask("organization_fresh", { org: ORG }, () =>
	queries.findOrganizationByIdFresh(ORG),
);
await ask("project_spend", { project: PROJECT }, () =>
	queries.getProjectLifetimeSpend(PROJECT),
);
await ask("member_keys", { user: USER, org: ORG }, () =>
	queries.getMemberKeyUsage(USER, ORG),
);
for (const [value, unit] of [
	[1, "month"],
	[24, "hour"],
]) {
	const args = { project: PROJECT, user: USER, org: ORG, value, unit, now };
	await ask("project_period_spend", args, () =>
		queries.getProjectPeriodSpend(PROJECT, unit, value, new Date(now)),
	);
	for (const ids of [
		["k-1"],
		["refuse-key-b", "refuse-key-é", "refuse-key-a"],
	]) {
		await ask("member_period_spend", { ...args, ids }, () =>
			queries.getMemberPeriodSpend(ORG, USER, ids, unit, value, new Date(now)),
		);
	}
}
await ask("carrier_margin", {}, () =>
	db.getAirsideRoutingSettings("llmgateway", ""),
);
// The two grants are read inside the function that reads the membership.
await redis.flushall();
const grants = await record(() =>
	queries.memberHasEffectiveProjectAccess(USER, ORG, PROJECT),
);
const grantReads = grants.commands.filter(([command]) => command === "mget");
for (const [index, name] of ["", "member_grant", "team_grant"].entries()) {
	if (name) {
		const { sql, params } = grants.statements[index];
		asked.push({
			name,
			args: {
				member: "refuse-member-teamok",
				team: "refuse-team-teamok",
				project: PROJECT,
				user: USER,
				org: ORG,
			},
			sql,
			params,
			others: 0,
			read: grantReads[index],
			write: null,
			coalesce: grants.coalesce,
		});
	}
}

// --- spend caps ---
const caps = [];
const { assertSpendLimit } = await dist("apps/gateway/dist/lib/spend-limit.js");
const realNow = Date.now;
for (const moment of [
	...NOWS,
	at("2026-12-31T23:59:59.001Z"),
	at("2026-11-30T00:00:00.000Z"),
	at("2028-02-01T10:00:00.500Z"),
	at("2026-12-01T00:00:00.000Z"),
]) {
	for (const [pin, daily, monthly] of [
		[0, "25", "0"],
		[1, "1", "1000"],
		[4, "15000.5", "999999"],
		[2, "499.99", "5000.01"],
	]) {
		await redis.flushall();
		await redis.set(shared.spendDailyKey("o-1", moment), daily);
		await redis.set(shared.spendMonthlyKey("o-1", moment), monthly);
		const headers = {};
		Date.now = () => moment;
		const refusal = await thrown(() =>
			assertSpendLimit(
				{ header: (name, value) => (headers[name.toLowerCase()] = value) },
				{
					id: "o-1",
					kind: "default",
					plan: "free",
					createdAt: new Date(0),
					trustTierOverride: pin,
				},
				false,
			),
		);
		Date.now = realNow;
		caps.push({ now: moment, pin, daily, monthly, refusal, headers });
	}
}

const out = { keys, windows, members, queries: asked, caps };
writeFileSync(
	`${GOLDEN_OUT}/refuse-budgets.json`,
	`${JSON.stringify(out, null, "\t")}\n`,
);
for (const [name, list] of Object.entries(out)) {
	console.log(`${name}: ${list.length}`);
}
process.exit(0);
