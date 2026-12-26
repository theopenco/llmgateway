import { db, sql } from "@llmgateway/db";

export const GROWTH_METRICS = [
	"signups",
	"activatedOrgs",
	"payingOrgs",
	"revenue",
	"enterpriseLeads",
	"referrals",
	"outreachSent",
	"outreachReplies",
] as const;
export type GrowthMetric = (typeof GROWTH_METRICS)[number];

export type DailySeries = Record<GrowthMetric, Map<string, number>>;

/**
 * Prefix of the messageId of an attempt closed by a mark by hand. Whether it
 * went out is unknown, and the mark has its own row, so totals leave it out.
 */
export const SETTLED_SEND_REF = "settled:";

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
const BASELINE_DAYS = 28;

// Every completed row of these types is money received.
export const GROWTH_REVENUE_TYPES = [
	"credit_topup",
	"credit_manual_payment",
	"enterprise_license_fee",
	"subscription_start",
	"dev_plan_start",
	"dev_plan_upgrade",
	"dev_plan_renewal",
	"dev_plan_reset_pass",
	"chat_plan_start",
	"chat_plan_upgrade",
	"chat_plan_renewal",
] as const;

export interface GrowthGoal {
	// The baseline is the 28 days before this instant, so the target stays put
	// while growth happens.
	baselineEnd: string;
	multiplier: number;
	deadline: string | null;
	// Weekly baselines measured when the goal was saved. Activations and
	// deleted prospects can change past days later, so a saved target never
	// moves unless the baseline is reset.
	baseline?: Partial<Record<GrowthMetric, number>>;
	// Weekly unique visitors measured the same way; null when PostHog could
	// not be read at save time, and the panel measures it live meanwhile.
	trafficBaseline?: number | null;
}

/** `date` moved by a number of days (negative goes back). */
export function shiftDays(date: Date, days: number): Date {
	const offset = days * DAY_MS;
	return new Date(date.getTime() + offset);
}

export function startOfUtcDay(date: Date): Date {
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
	);
}

// Monday 00:00 UTC of the week holding `date`.
export function startOfUtcWeek(date: Date): Date {
	const day = startOfUtcDay(date);
	const sinceMonday = (day.getUTCDay() + 6) % 7;
	return shiftDays(day, -sinceMonday);
}

export function dayKey(date: Date): string {
	return date.toISOString().slice(0, 10);
}

export function emptySeries(): DailySeries {
	return Object.fromEntries(
		GROWTH_METRICS.map((metric) => [metric, new Map<string, number>()]),
	) as DailySeries;
}

// Sum of whole UTC days in [from, to).
export function sumDays(
	series: Map<string, number>,
	from: Date,
	to: Date,
): number {
	let total = 0;
	for (
		let day = startOfUtcDay(from).getTime();
		day < to.getTime();
		day += DAY_MS
	) {
		total += series.get(dayKey(new Date(day))) ?? 0;
	}
	return total;
}

export type WeeklyRow = { weekStart: string } & Record<GrowthMetric, number>;

export function weeklyRows(
	series: DailySeries,
	now: Date,
	weeks: number,
): WeeklyRow[] {
	const currentWeek = startOfUtcWeek(now);
	const rows: WeeklyRow[] = [];
	for (let index = weeks - 1; index >= 0; index--) {
		const start = shiftDays(currentWeek, -7 * index);
		const end = new Date(start.getTime() + WEEK_MS);
		const row = { weekStart: dayKey(start) } as WeeklyRow;
		for (const metric of GROWTH_METRICS) {
			row[metric] = round(sumDays(series[metric], start, end));
		}
		rows.push(row);
	}
	return rows;
}

export interface MetricKpi {
	metric: GrowthMetric;
	last7d: number;
	previous7d: number;
	baselineWeekly: number;
	targetWeekly: number;
	// last7d as a share of the weekly target, 0-100+.
	progressPct: number;
}

export function computeKpis(
	series: DailySeries,
	goal: GrowthGoal,
	now: Date,
): MetricKpi[] {
	const today = startOfUtcDay(now);
	const tomorrow = new Date(today.getTime() + DAY_MS);
	const weekAgo = new Date(tomorrow.getTime() - WEEK_MS);
	const twoWeeksAgo = new Date(weekAgo.getTime() - WEEK_MS);
	const baselineEnd = startOfUtcDay(new Date(goal.baselineEnd));
	const baselineStart = shiftDays(baselineEnd, -BASELINE_DAYS);
	return GROWTH_METRICS.map((metric) => {
		const last7d = sumDays(series[metric], weekAgo, tomorrow);
		const baselineWeekly =
			goal.baseline?.[metric] ??
			(sumDays(series[metric], baselineStart, baselineEnd) / BASELINE_DAYS) * 7;
		const targetWeekly = baselineWeekly * goal.multiplier;
		return {
			metric,
			last7d: round(last7d),
			previous7d: round(sumDays(series[metric], twoWeeksAgo, weekAgo)),
			baselineWeekly: round(baselineWeekly),
			targetWeekly: round(targetWeekly),
			progressPct:
				targetWeekly > 0 ? Math.round((last7d / targetWeekly) * 100) : 0,
		};
	});
}

/** Weekly baselines to store with a goal, from a series covering them. */
export function measureBaseline(
	series: DailySeries,
	baselineEnd: string,
): Partial<Record<GrowthMetric, number>> {
	const end = startOfUtcDay(new Date(baselineEnd));
	const start = shiftDays(end, -BASELINE_DAYS);
	return Object.fromEntries(
		GROWTH_METRICS.map((metric) => [
			metric,
			(sumDays(series[metric], start, end) / BASELINE_DAYS) * 7,
		]),
	);
}

export function defaultGoal(now: Date): GrowthGoal {
	return {
		baselineEnd: startOfUtcDay(now).toISOString(),
		multiplier: 10,
		deadline: null,
	};
}

export function parseGoal(value: string | null | undefined): GrowthGoal | null {
	if (!value) {
		return null;
	}
	try {
		const parsed = JSON.parse(value) as Partial<GrowthGoal>;
		if (
			typeof parsed.baselineEnd !== "string" ||
			Number.isNaN(Date.parse(parsed.baselineEnd)) ||
			typeof parsed.multiplier !== "number" ||
			parsed.multiplier <= 0
		) {
			return null;
		}
		const baseline = Object.fromEntries(
			GROWTH_METRICS.flatMap((metric) => {
				const value: unknown = parsed.baseline?.[metric];
				return typeof value === "number" && Number.isFinite(value)
					? [[metric, value]]
					: [];
			}),
		) as Partial<Record<GrowthMetric, number>>;
		return {
			baselineEnd: parsed.baselineEnd,
			multiplier: parsed.multiplier,
			deadline:
				typeof parsed.deadline === "string" &&
				!Number.isNaN(Date.parse(parsed.deadline))
					? parsed.deadline
					: null,
			...(Object.keys(baseline).length > 0 ? { baseline } : {}),
			...(typeof parsed.trafficBaseline === "number" &&
			Number.isFinite(parsed.trafficBaseline)
				? { trafficBaseline: parsed.trafficBaseline }
				: {}),
		};
	} catch {
		return null;
	}
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

interface DayRow extends Record<string, unknown> {
	day: string;
	value: string | number;
}

type Executor = Pick<typeof db, "execute">;

async function daily(
	executor: Executor,
	query: ReturnType<typeof sql>,
): Promise<Map<string, number>> {
	const { rows } = await executor.execute<DayRow>(query);
	return new Map(rows.map((row) => [row.day, Number(row.value)]));
}

const dayExpr = (column: string) =>
	sql.raw(`to_char(date_trunc('day', ${column}), 'YYYY-MM-DD')`);

/** Daily counts for every growth metric from `from` (inclusive) to now. */
export async function loadDailySeries(
	from: Date,
	// A transaction holding a connection passes itself, so it never waits on
	// a second one from the pool.
	executor: Executor = db,
): Promise<DailySeries> {
	// pg serialises a Date in the host's time zone; timestamps are stored in UTC.
	const since = sql`${from.toISOString()}::timestamp`;
	const revenueTypes = sql.join(
		GROWTH_REVENUE_TYPES.map((type) => sql`${type}`),
		sql`, `,
	);
	const [
		signups,
		activatedOrgs,
		payingOrgs,
		revenue,
		enterpriseLeads,
		referrals,
		outreachSent,
		outreachReplies,
	] = await Promise.all([
		daily(
			executor,
			sql`
			SELECT ${dayExpr("created_at")} AS day, count(*) AS value
			FROM "user" WHERE created_at >= ${since} GROUP BY 1`,
		),
		// Organizations that sent a request within a week of being created,
		// read from the hourly aggregates rather than the log table, so the
		// cutoff is to the hour: the hour holding day 7 counts in full.
		daily(
			executor,
			sql`
			SELECT ${dayExpr("o.created_at")} AS day, count(*) AS value
			FROM organization o
			WHERE o.created_at >= ${since}
				AND EXISTS (
					SELECT 1 FROM project p
					JOIN project_hourly_stats s ON s.project_id = p.id
					WHERE p.organization_id = o.id
						AND s.hour_timestamp >= date_trunc('hour', o.created_at)
						AND s.hour_timestamp < o.created_at + interval '7 days'
						AND s.request_count > 0
				)
			GROUP BY 1`,
		),
		// Organizations whose first payment ever falls in the window.
		daily(
			executor,
			sql`
			SELECT ${dayExpr("t.created_at")} AS day, count(DISTINCT t.organization_id) AS value
			FROM transaction t
			WHERE t.status = 'completed' AND t.amount > 0 AND t.type IN (${revenueTypes})
				AND t.created_at >= ${since}
				AND NOT EXISTS (
					SELECT 1 FROM transaction earlier
					WHERE earlier.organization_id = t.organization_id
						AND earlier.status = 'completed' AND earlier.amount > 0
						AND earlier.type IN (${revenueTypes})
						AND earlier.created_at < t.created_at
				)
			GROUP BY 1`,
		),
		daily(
			executor,
			sql`
			SELECT ${dayExpr("created_at")} AS day, coalesce(sum(amount), 0) AS value
			FROM transaction
			WHERE status = 'completed' AND type IN (${revenueTypes}) AND created_at >= ${since}
			GROUP BY 1`,
		),
		daily(
			executor,
			sql`
			SELECT ${dayExpr("created_at")} AS day, count(*) AS value
			FROM enterprise_contact_submission
			WHERE spam_filter_status = 'delivered' AND created_at >= ${since}
			GROUP BY 1`,
		),
		daily(
			executor,
			sql`
			SELECT ${dayExpr("created_at")} AS day, count(*) AS value
			FROM referral WHERE created_at >= ${since} GROUP BY 1`,
		),
		// Emails that went out, on the day of the attempt Resend accepted (or
		// the day they were sent by hand). Dry runs and live sends Resend never
		// accepted are left out, and so are attempts a mark by hand closed.
		daily(
			executor,
			sql`
			SELECT ${dayExpr("attempted_at")} AS day, count(*) AS value
			FROM growth_send
			WHERE (mode = 'manual' OR (mode IN ('live', 'gmail') AND message_id NOT LIKE ${`${SETTLED_SEND_REF}%`}))
				AND attempted_at >= ${since}
			GROUP BY 1`,
		),
		daily(
			executor,
			sql`
			SELECT ${dayExpr("created_at")} AS day, count(*) AS value
			FROM growth_touch WHERE kind = 'reply' AND created_at >= ${since} GROUP BY 1`,
		),
	]);
	return {
		signups,
		activatedOrgs,
		payingOrgs,
		revenue,
		enterpriseLeads,
		referrals,
		outreachSent,
		outreachReplies,
	};
}

export interface SignupMix {
	kind: "default" | "chat" | "devpass";
	count: number;
}

export async function loadSignupMix(from: Date): Promise<SignupMix[]> {
	const { rows } = await db.execute<{ kind: SignupMix["kind"]; count: string }>(
		sql`SELECT kind, count(*) AS count FROM organization WHERE created_at >= ${from.toISOString()}::timestamp GROUP BY kind`,
	);
	return rows.map((row) => ({ kind: row.kind, count: Number(row.count) }));
}
