import { afterEach, describe, expect, it, vi } from "vitest";

import { loadTrafficReport } from "./growth-traffic.js";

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
		expect(await loadTrafficReport(12)).toMatchObject({
			configured: false,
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
					? [["2026-11-16T00:00:00Z", null, 10, 4]]
					: query.includes("referring_domain")
						? [[null, 7]]
						: [["newsletter", null, 13, 2]];
				return new Response(JSON.stringify({ results }));
			}),
		);
		const report = await loadTrafficReport(12);
		expect(bodies).toHaveLength(3);
		for (const body of bodies) {
			expect(body.query.filters).toEqual({ filterTestAccounts: true });
			expect(body.query.query).toContain("{filters}");
		}
		expect(report).toEqual({
			configured: true,
			error: null,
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
		const report = await loadTrafficReport(12);
		expect(report.configured).toBe(true);
		expect(report.error).toMatch(/PostHog/);
		expect(report.weekly).toEqual([]);
	});
});
