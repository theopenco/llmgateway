// Goldens for gateway.plans: what the compiled TypeScript lets organizations with a coding or chat plan spend, and
// how it words each refusal. Without a database every discount is 0, so premium models are asked for on their own.
import { writeFileSync } from "node:fs";

process.env.DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
const { TESTDATA, WT } = process.env;
const dist = async (path) => await import(`${WT}/${path}`);
const plans = await dist(
	"apps/gateway/dist/chat/tools/resolve-provider-context.js",
);
const { getOrganizationEnvVariant, models } = await dist(
	"packages/models/dist/index.js",
);
const shared = await dist("packages/shared/dist/index.js");
const { getPlanClass, isPremiumModel } = shared;

// The checks read the clock themselves.
const RealDate = Date;
let now = 0;
globalThis.Date = class extends RealDate {
	constructor(...args) {
		super(...(args.length > 0 ? args : [now]));
	}
	static now() {
		return now;
	}
};

/** `[status, message]` of what `check` throws, else null. */
const refusalOf = async (check) => {
	try {
		await check();
		return null;
	} catch (error) {
		return error.status ? [error.status, error.message] : [500, null];
	}
};

const premium = models.find(({ id }) => isPremiumModel(id));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOWS = ["2026-12-31T23:59:59.999Z", "2028-02-29T00:00:00.000Z"].map(
	(text) => new RealDate(text).getTime(),
);
const PLAIN = {
	id: "org",
	kind: "default",
	plan: "free",
	credits: "0",
	devPlan: "none",
	devPlanPaygEnabled: false,
	devPlanCreditsLimit: "0",
	devPlanCreditsUsed: "0",
	devPlanPremiumCreditsUsed: "0",
	devPlanPremiumWeekStart: null,
	devPlanDailyCreditsUsed: "0",
	devPlanDayStart: null,
	devPlanExpiresAt: null,
	chatPlan: "none",
	chatPlanCreditsLimit: "0",
	chatPlanCreditsUsed: "0",
	chatPlanExpiresAt: null,
};

const organizations = [];
const add = (at, columns) => organizations.push([at, { ...PLAIN, ...columns }]);
for (const at of NOWS) {
	for (const kind of ["default", "devpass", "chat"]) {
		for (const devPlan of ["none", "lite", "gold"]) {
			for (const chatPlan of ["none", "starter", "pro"]) {
				add(at, { kind, devPlan, chatPlan, devPlanCreditsLimit: "58" });
			}
		}
	}
	const expiry = new RealDate(at + 40 * DAY);
	for (const credits of ["0", "-0.5", "0.004", "1.005"]) {
		for (const devPlanPaygEnabled of [false, true]) {
			for (const used of ["57.99999", "58", "60"]) {
				add(at, {
					kind: "devpass",
					devPlan: "pro",
					credits,
					devPlanPaygEnabled,
					devPlanCreditsLimit: "58",
					devPlanCreditsUsed: used,
					devPlanExpiresAt: used === "60" ? null : expiry,
				});
				add(at, {
					kind: "chat",
					chatPlan: "plus",
					credits,
					chatPlanCreditsLimit: "58",
					chatPlanCreditsUsed: used,
					chatPlanExpiresAt: used === "60" ? null : expiry,
				});
			}
		}
	}
	for (const devPlan of ["lite", "pro", "max"]) {
		for (const limit of ["0", "58", "123.456789012345678901"]) {
			for (const [credits, devPlanPaygEnabled] of [
				["0", false],
				["3", false],
				["0", true],
				["3", true],
			]) {
				// Just below and just above the caps, and in windows about to end.
				for (const [used, since] of [
					["4.6", 0],
					["4.65", HOUR],
					["1000", DAY - 1],
					["1000", DAY],
					["1000", 6 * DAY],
					["1000", 7 * DAY - HOUR],
					["1000", 7 * DAY],
					["1000", null],
				]) {
					const start = since === null ? null : new RealDate(at - since);
					add(at, {
						kind: "devpass",
						devPlan,
						credits,
						devPlanPaygEnabled,
						devPlanCreditsLimit: limit,
						devPlanPremiumCreditsUsed: used,
						devPlanPremiumWeekStart: start,
						devPlanDailyCreditsUsed: used,
						devPlanDayStart: start,
					});
				}
			}
		}
	}
}

const cases = [];
for (const multiplier of [undefined, "2.5"]) {
	if (multiplier === undefined) {
		delete process.env.DEV_PLAN_CREDITS_MULTIPLIER;
	} else {
		process.env.DEV_PLAN_CREDITS_MULTIPLIER = multiplier;
	}
	for (const [at, organization] of organizations) {
		if (multiplier !== undefined && organization.devPlanCreditsLimit !== "0") {
			continue;
		}
		now = at;
		const left = plans.getAvailableCredits(organization);
		cases.push({
			now,
			multiplier,
			organization,
			class: getPlanClass(organization),
			plans: getOrganizationEnvVariant(organization) === "plans",
			left: Object.values(left).map((credits) => credits),
			exhausted: ["", "No API key set for provider. "].map((prefix) => {
				// The steps of chat.ts, which has no function for them.
				if (
					organization.chatPlan !== "none" &&
					left.chatPlanCreditsRemaining <= 0 &&
					left.devPlanCreditsRemaining <= 0
				) {
					const renewal = organization.chatPlanExpiresAt
						? organization.chatPlanExpiresAt.toLocaleDateString()
						: "your next billing date";
					return [
						402,
						`${prefix}Chat Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewal}.`,
					];
				}
				if (
					organization.devPlan !== "none" &&
					left.devPlanCreditsRemaining <= 0
				) {
					const error = plans.buildDevPlanCreditLimitError(
						organization,
						prefix,
					);
					return [error.status, error.message];
				}
				return null;
			}),
			weekly: await refusalOf(() =>
				plans.assertDevPlanPremiumCapNotExceeded(organization, premium),
			),
			daily: await refusalOf(() =>
				plans.assertDevPlanDailyCapNotExceeded(organization),
			),
		});
	}
}

const premiums = [];
for (const { id, providers } of models.filter(({ id }) => isPremiumModel(id))) {
	const ids = [...new Set(providers.map(({ providerId }) => providerId))];
	for (const discount of ["0", "0.2", "0.5", "1", "1.5"]) {
		for (const spared of [null, ids[0]]) {
			premiums.push({
				id,
				discount,
				spared,
				premium: isPremiumModel(id, (provider) =>
					provider === spared ? "0" : discount,
				),
			});
		}
	}
}

const limits = [];
const CHAT = shared.resolvePathRateLimit("/v1/chat/completions", "POST");
for (const env of [
	{},
	{
		GATEWAY_RATE_LIMIT_DEV_CHAT_COMPLETIONS_RPM: "7.9",
		GATEWAY_RATE_LIMIT_CHATPLAN_CHAT_COMPLETIONS_RPM: "0",
		GATEWAY_ORG_INFLIGHT_LIMIT_DEV: "3",
		GATEWAY_ORG_INFLIGHT_LIMIT_CHATPLAN: "x",
		GATEWAY_ORG_IMAGES_INFLIGHT_LIMIT_DEV: "-1",
		GATEWAY_ORG_IMAGES_INFLIGHT_LIMIT_CHATPLAN: "9",
	},
]) {
	Object.assign(process.env, env);
	for (const [kind, plan] of [
		["devpass", "dev"],
		["chat", "chat"],
	]) {
		limits.push({
			env,
			kind,
			rpm: Math.floor(shared.getBaseLimit(CHAT, plan)),
			inflight: shared.getOrgInflightLimit(plan, false),
			images: shared.getOrgMediaInflightLimit("images", plan, false),
		});
	}
	for (const name of Object.keys(env)) {
		delete process.env[name];
	}
}

/** Organizations share most columns: only what differs from the plain one is kept. */
const compact = ({ organization, ...rest }) => ({
	...rest,
	organization: Object.fromEntries(
		Object.entries(organization).filter(([key, value]) => value !== PLAIN[key]),
	),
});
const { describe, rules } = await import("../../scripts/export/plans.mjs");
const seen = new Set();
const thinned = cases.filter((found) => {
	// One of each kind of outcome per limit, tier and time.
	const { credits, devPlan, devPlanCreditsLimit, kind } = found.organization;
	const key = JSON.stringify([
		...[found.now, found.multiplier, kind, devPlan, devPlanCreditsLimit],
		...[credits, found.class, found.plans, found.left, found.exhausted],
		...[found.weekly, found.daily],
	]);
	return !seen.has(key) && seen.add(key);
});
writeFileSync(
	`${TESTDATA}/plans.json`,
	`${JSON.stringify({
		rules,
		models: Object.fromEntries(
			[...new Set(premiums.map(({ id }) => id))].map((id) => [
				id,
				describe(models.find((model) => model.id === id)),
			]),
		),
		premiums,
		limits,
		cases: thinned.map(compact),
	})}\n`,
);
console.log(
	`plans: ${thinned.length} of ${cases.length} cases, ${premiums.length} prices`,
);
process.exit(0);
