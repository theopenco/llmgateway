import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

function hoursAgo(hours: number): Date {
	const date = new Date();
	date.setUTCMinutes(0, 0, 0);
	const offsetMs = hours * 3_600_000;
	date.setTime(date.getTime() - offsetMs);
	return date;
}

function buckets(...counts: [number, number][]): number[] {
	const result = Array.from({ length: 11 }, () => 0);
	for (const [bucket, count] of counts) {
		result[bucket] = count;
	}
	return result;
}

function row(overrides: {
	classifier?: string;
	role?: "deciding" | "shadow";
	level?: string;
	category: string;
	scoreBuckets: number[];
	hours?: number;
}) {
	return {
		hourTimestamp: hoursAgo(overrides.hours ?? 1),
		category: overrides.category,
		classifier: overrides.classifier ?? "openai",
		role: overrides.role ?? "deciding",
		internalScope: "",
		level: overrides.level ?? "strict",
		scoreBuckets: overrides.scoreBuckets,
	};
}

describe("admin content filter score histograms", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.contentFilterHourlyScoreStats).values([
			row({
				category: "sexual/minors",
				scoreBuckets: buckets([0, 90], [2, 3], [3, 2]),
				hours: 2,
			}),
			row({
				category: "sexual/minors",
				scoreBuckets: buckets([0, 10], [9, 1]),
				hours: 30,
			}),
			// Shadow runs of the same classifier add up with its deciding runs.
			row({
				category: "sexual/minors",
				role: "shadow",
				scoreBuckets: buckets([3, 4]),
				hours: 3,
			}),
			row({
				category: "violence",
				level: "lenient",
				scoreBuckets: buckets([8, 5]),
			}),
			// Outside the 7d window.
			row({
				category: "sexual/minors",
				scoreBuckets: buckets([10, 999]),
				hours: 24 * 8,
			}),
		]);
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	test("sums histograms per classifier, level and category across hours and roles", async () => {
		const res = await app.request("/admin/content-filter/scores?window=7d", {
			headers: { Cookie: cookie },
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.window).toBe("7d");
		expect(body.bucketEdges).toEqual([
			0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 0.9, 0.95,
		]);
		expect(typeof body.csamScoreThreshold).toBe("number");
		expect(body.earliestHour).toBe(hoursAgo(30).toISOString());
		expect(body.histograms).toEqual([
			{
				classifier: "openai",
				internalScope: "",
				level: "lenient",
				category: "violence",
				buckets: buckets([8, 5]),
				scoredCount: 5,
			},
			{
				classifier: "openai",
				internalScope: "",
				level: "strict",
				category: "sexual/minors",
				buckets: buckets([0, 100], [2, 3], [3, 6], [9, 1]),
				scoredCount: 110,
			},
		]);
	});

	test("narrows to the 24h window", async () => {
		const res = await app.request("/admin/content-filter/scores?window=24h", {
			headers: { Cookie: cookie },
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(
			body.histograms.find(
				(h: { category: string }) => h.category === "sexual/minors",
			),
		).toMatchObject({
			buckets: buckets([0, 90], [2, 3], [3, 6]),
			scoredCount: 99,
		});
	});

	test("rejects non-admins", async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "someone-else@example.com";
		const res = await app.request("/admin/content-filter/scores", {
			headers: { Cookie: cookie },
		});
		expect(res.status).toBe(403);
	});
});
