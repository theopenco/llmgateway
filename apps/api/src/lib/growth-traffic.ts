import { logger } from "@llmgateway/logger";

import {
	dayKey,
	shiftDays,
	startOfUtcWeek,
	WEEK_MS,
} from "./growth-metrics.js";

export interface TrafficReport {
	configured: boolean;
	error: string | null;
	// Every UTC week (Monday) in the window, oldest first, including weeks
	// without traffic.
	weeks: string[];
	// Unique visitors across every site, per week of `weeks`: a person who
	// visits two sites counts once.
	weeklyVisitors: number[];
	// Average of the same over the whole weeks in the 28 days before the
	// goal's baseline was locked; null when no week fits.
	baselineWeekly: number | null;
	weekly: {
		weekStart: string;
		host: string;
		pageviews: number;
		visitors: number;
	}[];
	referrers: { domain: string; visitors: number }[];
	campaigns: {
		source: string;
		campaign: string;
		visitors: number;
		signups: number;
	}[];
}

const EMPTY = { weekly: [], referrers: [], campaigns: [] };

interface PosthogConfig {
	host: string;
	projectId: string;
	apiKey: string;
}

function posthogConfig(): PosthogConfig | null {
	const apiKey = process.env.POSTHOG_PERSONAL_API_KEY;
	const projectId = process.env.POSTHOG_PROJECT_ID;
	if (!apiKey || !projectId) {
		return null;
	}
	return {
		host: (process.env.POSTHOG_API_HOST || "https://us.posthog.com").replace(
			/\/+$/,
			"",
		),
		projectId,
		apiKey,
	};
}

async function hogql(
	config: PosthogConfig,
	query: string,
): Promise<unknown[][]> {
	const response = await fetch(
		`${config.host}/api/projects/${encodeURIComponent(config.projectId)}/query/`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				"Content-Type": "application/json",
			},
			// {filters} drops the project's test accounts and spam referrers.
			body: JSON.stringify({
				query: {
					kind: "HogQLQuery",
					query,
					filters: { filterTestAccounts: true },
				},
			}),
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
		},
	);
	if (!response.ok) {
		throw new Error(`PostHog query failed with HTTP ${response.status}`);
	}
	const body = (await response.json()) as { results?: unknown[][] };
	return body.results ?? [];
}

const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => Number(value) || 0;

const literal = (date: Date) =>
	`toDateTime('${date.toISOString().slice(0, 19).replace("T", " ")}', 'UTC')`;
const WEEK_EXPR = "toStartOfWeek(toTimeZone(timestamp, 'UTC'), 1)";

// Whole UTC weeks inside the 28 days before the baseline was locked.
function baselineWeeksBefore(baselineEnd: Date): {
	firstBaselineWeek: Date;
	baselineWeeks: Set<string>;
} {
	const baselineFrom = shiftDays(baselineEnd, -28);
	let firstBaselineWeek = startOfUtcWeek(baselineFrom);
	if (firstBaselineWeek < baselineFrom) {
		firstBaselineWeek = shiftDays(firstBaselineWeek, 7);
	}
	const baselineWeeks = new Set<string>();
	for (
		let start = firstBaselineWeek;
		start.getTime() + WEEK_MS <= baselineEnd.getTime();
		start = shiftDays(start, 7)
	) {
		baselineWeeks.add(dayKey(start));
	}
	return { firstBaselineWeek, baselineWeeks };
}

/**
 * Average weekly unique visitors across sites before `baselineEnd`, to store
 * with the goal. Null when PostHog is not configured or does not answer; the
 * traffic panel then measures it live until the next goal save.
 */
export async function measureTrafficBaseline(
	baselineEnd: Date,
): Promise<number | null> {
	const config = posthogConfig();
	const { firstBaselineWeek, baselineWeeks } = baselineWeeksBefore(baselineEnd);
	if (!config || baselineWeeks.size === 0) {
		return null;
	}
	try {
		const rows = await hogql(
			config,
			`SELECT ${WEEK_EXPR} AS week, count(DISTINCT person_id) AS visitors
			FROM events
			WHERE {filters} AND event = '$pageview' AND timestamp >= ${literal(firstBaselineWeek)} AND timestamp < ${literal(baselineEnd)}
			GROUP BY week ORDER BY week LIMIT 100`,
		);
		let total = 0;
		for (const [start, visitors] of rows) {
			if (baselineWeeks.has(str(start).slice(0, 10))) {
				total += num(visitors);
			}
		}
		return total / baselineWeeks.size;
	} catch (error) {
		logger.warn("Growth traffic baseline failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * Pageviews, unique visitors, referrers and UTM campaigns from PostHog, for
 * the 10x traffic goal. Needs POSTHOG_PERSONAL_API_KEY (query:read) and
 * POSTHOG_PROJECT_ID; without them the report says it is not configured.
 */
export async function loadTrafficReport(options: {
	weeks: number;
	now: Date;
	baselineEnd: Date;
	// Measured when the goal was saved; when set, the baseline is not
	// measured again.
	savedBaseline?: number;
}): Promise<TrafficReport> {
	const windowStart = shiftDays(
		startOfUtcWeek(options.now),
		-7 * (options.weeks - 1),
	);
	const weeks = Array.from({ length: options.weeks }, (_, index) =>
		dayKey(shiftDays(windowStart, 7 * index)),
	);
	const { firstBaselineWeek, baselineWeeks } = baselineWeeksBefore(
		options.baselineEnd,
	);
	const config = posthogConfig();
	if (!config) {
		return {
			configured: false,
			error: null,
			weeks,
			weeklyVisitors: weeks.map(() => 0),
			baselineWeekly: null,
			...EMPTY,
		};
	}
	// The window, plus the baseline weeks, which can be far older than it.
	const range =
		options.savedBaseline === undefined
			? `(timestamp >= ${literal(windowStart)} OR (timestamp >= ${literal(firstBaselineWeek)} AND timestamp < ${literal(options.baselineEnd)}))`
			: `timestamp >= ${literal(windowStart)}`;
	try {
		const [weekly, totals, referrers, campaigns] = await Promise.all([
			hogql(
				config,
				`SELECT ${WEEK_EXPR} AS week, properties.$host AS host, count() AS pageviews, count(DISTINCT person_id) AS visitors
				FROM events
				WHERE {filters} AND event = '$pageview' AND timestamp >= ${literal(windowStart)}
				GROUP BY week, host ORDER BY week LIMIT 5000`,
			),
			hogql(
				config,
				`SELECT ${WEEK_EXPR} AS week, count(DISTINCT person_id) AS visitors
				FROM events
				WHERE {filters} AND event = '$pageview' AND ${range}
				GROUP BY week ORDER BY week LIMIT 500`,
			),
			hogql(
				config,
				`SELECT properties.$referring_domain AS domain, count(DISTINCT person_id) AS visitors
				FROM events
				WHERE {filters} AND event = '$pageview' AND timestamp >= now() - INTERVAL 30 DAY
				GROUP BY domain ORDER BY visitors DESC LIMIT 15`,
			),
			hogql(
				config,
				`SELECT person.properties.$initial_utm_source AS source, person.properties.$initial_utm_campaign AS campaign,
					count(DISTINCT if(event = '$pageview', person_id, NULL)) AS visitors,
					count(DISTINCT if(event = 'account_created', person_id, NULL)) AS signups
				FROM events
				WHERE {filters} AND timestamp >= now() - INTERVAL 30 DAY
					AND event IN ('$pageview', 'account_created')
					AND person.properties.$initial_utm_source IS NOT NULL
				GROUP BY source, campaign ORDER BY visitors DESC LIMIT 25`,
			),
		]);
		const visitorsByWeek = new Map(
			totals.map(([start, visitors]) => [
				str(start).slice(0, 10),
				num(visitors),
			]),
		);
		let baselineVisitors = 0;
		for (const start of baselineWeeks) {
			baselineVisitors += visitorsByWeek.get(start) ?? 0;
		}
		return {
			configured: true,
			error: null,
			weeks,
			weeklyVisitors: weeks.map((start) => visitorsByWeek.get(start) ?? 0),
			baselineWeekly:
				options.savedBaseline ??
				(baselineWeeks.size > 0 ? baselineVisitors / baselineWeeks.size : null),
			weekly: weekly.map(([start, host, pageviews, visitors]) => ({
				weekStart: str(start).slice(0, 10),
				host: str(host) || "(unknown)",
				pageviews: num(pageviews),
				visitors: num(visitors),
			})),
			referrers: referrers.map(([domain, visitors]) => ({
				domain: str(domain) || "$direct",
				visitors: num(visitors),
			})),
			campaigns: campaigns.map(([source, campaign, visitors, signups]) => ({
				source: str(source),
				campaign: str(campaign) || "(none)",
				visitors: num(visitors),
				signups: num(signups),
			})),
		};
	} catch (error) {
		logger.warn("Growth traffic report failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return {
			configured: true,
			error: "PostHog did not answer; check the API key and project id.",
			weeks,
			weeklyVisitors: weeks.map(() => 0),
			baselineWeekly: null,
			...EMPTY,
		};
	}
}
