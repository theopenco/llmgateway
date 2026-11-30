import { afterEach, describe, expect, it, vi } from "vitest";

import { loadTrafficReport, measureTrafficBaseline } from "./growth-traffic.js";

const window = {
	weeks: 12,
	now: new Date("2026-11-25T12:00:00Z"),
	// Locked on a Monday: the four weeks from July 6 are its baseline.
	baselineEnd: new Date("2026-08-03T00:00:00Z"),
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("loadTrafficReport", () => {
	it("reports not configured without a personal key", async () => {
		vi.stubEnv("POSTHOG_PERSONAL_API_KEY", "");
		vi.stubEnv("POSTHOG_PROJECT_ID", "");
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		expect(await loadTrafficReport(window)).toMatchObject({
			configured: false,
			baselineWeekly: null,
			weekly: [],
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("queries PostHog without test accounts and maps the rows", async () => {
		vi.stubEnv("POSTHOG_PERSONAL_API_KEY", "phx_test");
		vi.stubEnv("POSTHOG_PROJECT_ID", "42");
		vi.stubEnv("POSTHOG_API_HOST", "https://eu.posthog.com/");
		const bodies: { query: { query: string; filters: unknown } }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit) => {
				expect(url).toBe("https://eu.posthog.com/api/projects/42/query/");
				expect(init.headers).toMatchObject({
					Authorization: "Bearer phx_test",
				});
				const body = JSON.parse(String(init.body));
				bodies.push(body);
				const query: string = body.query.query;
				const results = query.includes("$host")
					? [
							["2026-11-16T00:00:00Z", "llmgateway.io", 8, 3],
							["2026-11-16T00:00:00Z", null, 2, 2],
						]
					: query.includes("toStartOfWeek")
						? [
								["2026-07-06", 10],
								["2026-07-13", 6],
								// Someone on both sites counts once.
								["2026-11-16", 4],
							]
						: query.includes("referring_domain")
							? [[null, 7]]
							: [["newsletter", null, 13, 2]];
				return new Response(JSON.stringify({ results }));
			}),
		);
		const report = await loadTrafficReport(window);
		expect(bodies).toHaveLength(4);
		for (const body of bodies) {
			expect(body.query.filters).toEqual({ filterTestAccounts: true });
			expect(body.query.query).toContain("{filters}");
		}
		// Sites are charted for the window; unique visitors also cover the
		// baseline weeks, far before it.
		expect(bodies[0]!.query.query).toContain(
			"timestamp >= toDateTime('2026-09-07 00:00:00', 'UTC')",
		);
		expect(bodies[1]!.query.query).toContain(
			"(timestamp >= toDateTime('2026-09-07 00:00:00', 'UTC') OR (timestamp >= toDateTime('2026-07-06 00:00:00', 'UTC') AND timestamp < toDateTime('2026-08-03 00:00:00', 'UTC')))",
		);
		expect(report).toEqual({
			configured: true,
			error: null,
			weeks: [
				"2026-09-07",
				"2026-09-14",
				"2026-09-21",
				"2026-09-28",
				"2026-10-05",
				"2026-10-12",
				"2026-10-19",
				"2026-10-26",
				"2026-11-02",
				"2026-11-09",
				"2026-11-16",
				"2026-11-23",
			],
			weeklyVisitors: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0],
			// (10 + 6) visitors over the four baseline weeks.
			baselineWeekly: 4,
			weekly: [
				{
					weekStart: "2026-11-16",
					host: "llmgateway.io",
					pageviews: 8,
					visitors: 3,
				},
				{
					weekStart: "2026-11-16",
					host: "(unknown)",
					pageviews: 2,
					visitors: 2,
				},
			],
			referrers: [{ domain: "$direct", visitors: 7 }],
			campaigns: [
				{ source: "newsletter", campaign: "(none)", visitors: 13, signups: 2 },
			],
		});
	});

	it("uses the baseline saved with the goal instead of measuring it", async () => {
		vi.stubEnv("POSTHOG_PERSONAL_API_KEY", "phx_test");
		vi.stubEnv("POSTHOG_PROJECT_ID", "42");
		const queries: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				queries.push(JSON.parse(String(init.body)).query.query);
				return new Response(JSON.stringify({ results: [] }));
			}),
		);
		const report = await loadTrafficReport({ ...window, savedBaseline: 1234 });
		expect(report.baselineWeekly).toBe(1234);
		expect(queries.some((query) => query.includes("2026-07-06"))).toBe(false);
	});

	it("measures the baseline to store with a goal", async () => {
		vi.stubEnv("POSTHOG_PERSONAL_API_KEY", "phx_test");
		vi.stubEnv("POSTHOG_PROJECT_ID", "42");
		const queries: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				queries.push(JSON.parse(String(init.body)).query.query);
				return new Response(
					JSON.stringify({
						results: [
							["2026-07-06", 10],
							["2026-07-20", 30],
						],
					}),
				);
			}),
		);
		// Four whole weeks; the two without traffic count as zero.
		expect(await measureTrafficBaseline(window.baselineEnd)).toBe(10);
		expect(queries[0]).toContain(
			"timestamp >= toDateTime('2026-07-06 00:00:00', 'UTC') AND timestamp < toDateTime('2026-08-03 00:00:00', 'UTC')",
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 500 })),
		);
		expect(await measureTrafficBaseline(window.baselineEnd)).toBeNull();
	});

	it("degrades to an error message when PostHog fails", async () => {
		vi.stubEnv("POSTHOG_PERSONAL_API_KEY", "phx_test");
		vi.stubEnv("POSTHOG_PROJECT_ID", "42");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 403 })),
		);
		const report = await loadTrafficReport(window);
		expect(report.configured).toBe(true);
		expect(report.error).toMatch(/PostHog/);
		expect(report.weekly).toEqual([]);
	});
});
