import { afterEach, describe, expect, it, vi } from "vitest";

import { loadTrafficReport } from "./growth-traffic.js";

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
				const results = query.includes("toStartOfWeek")
					? [
							["2026-07-06T00:00:00Z", "llmgateway.io", 30, 10],
							["2026-07-13T00:00:00Z", null, 20, 6],
							["2026-11-16T00:00:00Z", null, 10, 4],
						]
					: query.includes("referring_domain")
						? [[null, 7]]
						: [["newsletter", null, 13, 2]];
				return new Response(JSON.stringify({ results }));
			}),
		);
		const report = await loadTrafficReport(window);
		expect(bodies).toHaveLength(3);
		for (const body of bodies) {
			expect(body.query.filters).toEqual({ filterTestAccounts: true });
			expect(body.query.query).toContain("{filters}");
		}
		// The weekly query reaches back to the baseline, far before the window.
		expect(bodies[0]!.query.query).toContain(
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
			// (10 + 6) visitors over the four baseline weeks.
			baselineWeekly: 4,
			// Baseline weeks outside the window are not charted.
			weekly: [
				{
					weekStart: "2026-11-16",
					host: "(unknown)",
					pageviews: 10,
					visitors: 4,
				},
			],
			referrers: [{ domain: "$direct", visitors: 7 }],
			campaigns: [
				{ source: "newsletter", campaign: "(none)", visitors: 13, signups: 2 },
			],
		});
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
