import { logger } from "@llmgateway/logger";

export interface TrafficReport {
	configured: boolean;
	error: string | null;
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

const EMPTY: Omit<TrafficReport, "configured" | "error"> = {
	weekly: [],
	referrers: [],
	campaigns: [],
};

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

/**
 * Pageviews, unique visitors, referrers and UTM campaigns from PostHog, for
 * the 10x traffic goal. Needs POSTHOG_PERSONAL_API_KEY (query:read) and
 * POSTHOG_PROJECT_ID; without them the report says it is not configured.
 */
export async function loadTrafficReport(weeks: number): Promise<TrafficReport> {
	const config = posthogConfig();
	if (!config) {
		return { configured: false, error: null, ...EMPTY };
	}
	try {
		const [weekly, referrers, campaigns] = await Promise.all([
			hogql(
				config,
				`SELECT toStartOfWeek(timestamp, 1) AS week, properties.$host AS host, count() AS pageviews, count(DISTINCT person_id) AS visitors
				FROM events
				WHERE {filters} AND event = '$pageview' AND timestamp >= toStartOfWeek(now(), 1) - INTERVAL ${weeks - 1} WEEK
				GROUP BY week, host ORDER BY week LIMIT 5000`,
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
		return {
			configured: true,
			error: null,
			weekly: weekly.map(([week, host, pageviews, visitors]) => ({
				weekStart: str(week).slice(0, 10),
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
			...EMPTY,
		};
	}
}
