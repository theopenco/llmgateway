import { describe, expect, it } from "vitest";

import {
	getRateLimitHeaders,
	forwardRateLimitHeaders,
} from "@/lib/rate-limit-headers.js";

describe("rate limit headers", () => {
	it("expresses request quotas and reset delays as structured fields", () => {
		const headers = getRateLimitHeaders({
			limit: 600,
			remaining: 599,
			reset: 60,
			window: 60,
		});
		expect(headers["RateLimit-Policy"]).toBe('"requests";q=600;w=60');
		expect(headers.RateLimit).toBe('"requests";r=599;t=60');
		expect(headers["RateLimit-Reset"]).toBe("60");
		expect(Number(headers["X-RateLimit-Reset"])).toBeGreaterThanOrEqual(
			Math.floor(Date.now() / 1000) + 59,
		);
	});

	it("distinguishes concurrent requests from a timed request quota", () => {
		const headers = getRateLimitHeaders({
			policy: "concurrency",
			limit: 100,
			remaining: 0,
			reset: 1,
		});
		expect(headers["RateLimit-Policy"]).toBe(
			'"concurrency";q=100;qu="concurrent-requests"',
		);
		expect(headers.RateLimit).toBe('"concurrency";r=0;t=1');
	});
});

describe("forwardRateLimitHeaders", () => {
	it("copies only gateway limit headers, also from a successful hop", () => {
		const gateHeaders = {
			...getRateLimitHeaders({ limit: 20, remaining: 19, reset: 60 }),
			"Retry-After": "5",
		};
		const response = new Response("{}", {
			status: 200,
			headers: {
				...gateHeaders,
				"Content-Type": "application/json",
				"X-RateLimit-Remaining-Tokens": "0",
				"x-ratelimit-limit-requests": "99999",
				"anthropic-ratelimit-requests-reset": "2099-01-01T00:00:00Z",
			},
		});
		const copied: Record<string, string | undefined> = {};

		forwardRateLimitHeaders(
			{
				header: (name: string, value?: string) => {
					copied[name] = value;
				},
			},
			response,
		);

		expect(copied).toEqual(
			Object.fromEntries(
				Object.entries(gateHeaders).map(([name, value]) => [
					name.toLowerCase(),
					value,
				]),
			),
		);
	});
});
