import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { invalidatePublicResponse } from "@/lib/public-response-cache.js";
import { rankingCacheKey, rankingRefreshMs } from "@/lib/ranking-history.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import {
	rankingWindows,
	type RankingWindow,
} from "@llmgateway/shared/ranking-period";

const HOUR_MS = 60 * 60_000;
const keys = new Set(
	[2024, 2026, 2027].flatMap((year) =>
		rankingWindows.map((window) =>
			rankingCacheKey(
				"models-stats:v3",
				window,
				new Date(Date.UTC(year, 0, 2)),
			),
		),
	),
);

for (const year of [2024, 2026, 2027]) {
	keys.add(
		rankingCacheKey(
			"models-stats:v3",
			"last-year",
			new Date(Date.UTC(year, 0, 1)),
		),
	);
}

async function clearHistory() {
	await Promise.all(Array.from(keys, (key) => invalidatePublicResponse(key)));
	await db.delete(tables.modelHistoryHourly);
	await db
		.delete(tables.aggregationProgress)
		.where(eq(tables.aggregationProgress.job, "hourly-usage"));
}

beforeEach(clearHistory);
afterEach(async () => {
	vi.useRealTimers();
	await clearHistory();
});

async function seed(rows: Array<[string, number, string?]>, until?: string) {
	await db.insert(tables.modelHistoryHourly).values(
		rows.map(([date, totalTokens, modelId = "gpt-4o"]) => ({
			modelId,
			hourTimestamp: new Date(date),
			totalTokens,
			logsCount: totalTokens > 0 ? 1 : 0,
		})),
	);
	if (until) {
		const first = rows.map(([date]) => date).sort()[0];
		await markHours(first, until);
	}
}

async function stats(window: RankingWindow) {
	const response = await app.request(`/public/models/stats?window=${window}`);
	expect(response.status).toBe(200);
	return await response.json();
}

test.each([
	["24h", 24],
	["7d", 168],
	["30d", 720],
	["60d", 1440],
	["90d", 2160],
] as const)(
	"compares equal complete UTC hours for %s",
	async (window, hours) => {
		vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
		const end = Date.parse("2026-12-30T12:00:00Z");
		const at = (offset: number) => {
			const delta = offset * HOUR_MS;
			return new Date(end + delta);
		};
		const previousStart = -2 * hours;
		await seed(
			[
				[previousStart - 1, 900],
				[previousStart, 10],
				[-hours - 1, 10],
				[-hours, 15],
				[-1, 15],
				[0, 900],
				[1, 900],
			].map(([offset, tokens]) => [at(offset).toISOString(), tokens]),
			at(1).toISOString(),
		);
		const data = await stats(window);
		expect(data.totals).toEqual({ totalTokens: 30, totalRequests: 2 });
		expect(data.models).toEqual([
			{
				modelId: "gpt-4o",
				totalTokens: 30,
				totalRequests: 2,
				trendPercent: 50,
			},
		]);
		expect(data.coverage).toMatchObject({
			partial: false,
			comparisonAvailable: true,
		});
		expect(data.series[0].points).toEqual(
			[-hours, -1].map((offset) => {
				const time = at(offset);
				if (hours >= 720) {
					time.setUTCHours(0, 0, 0, 0);
				}
				return { timestamp: time.toISOString(), totalTokens: 15 };
			}),
		);
	},
);

test("compares UTC calendar years and moves both windows at UTC New Year", async () => {
	await seed(
		[
			["2024-01-01T00:00:00Z", 10],
			["2024-12-31T23:00:00Z", 10],
			["2025-01-01T00:00:00Z", 20],
			["2025-12-30T11:00:00Z", 10],
			["2025-12-30T12:00:00Z", 10],
			["2025-12-31T23:00:00Z", 10],
			["2026-01-01T00:00:00Z", 30],
			["2026-12-30T11:00:00Z", 30],
			["2026-12-30T12:00:00Z", 40],
			["2026-12-31T23:00:00Z", 20],
			["2027-01-01T00:00:00Z", 30],
			["2027-01-01T01:00:00Z", 900],
		],
		"2027-01-01T00:00:00Z",
	);
	vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
	const thisYear = await stats("this-year");
	expect(thisYear.models[0]).toMatchObject({
		totalTokens: 60,
		trendPercent: 100,
	});
	expect(thisYear.series[0].points).toEqual([
		{ timestamp: "2026-01-01T00:00:00.000Z", totalTokens: 30 },
		{ timestamp: "2026-12-01T00:00:00.000Z", totalTokens: 30 },
	]);
	expect((await stats("last-year")).models[0]).toMatchObject({
		totalTokens: 50,
		trendPercent: 150,
	});
	vi.setSystemTime(new Date("2027-01-01T01:30:00Z"));
	expect((await stats("this-year")).models[0]).toMatchObject({
		totalTokens: 30,
		trendPercent: 0,
	});
	expect((await stats("last-year")).models[0]).toMatchObject({
		totalTokens: 120,
		trendPercent: 140,
	});
});

test("compares leap day with the final day of February when last year was not a leap year", async () => {
	vi.setSystemTime(new Date("2024-02-29T10:45:00Z"));
	await seed(
		[
			["2023-01-01T00:00:00Z", 10],
			["2023-02-28T09:00:00Z", 10],
			["2023-02-28T10:00:00Z", 900],
			["2024-02-29T09:00:00Z", 40],
		],
		"2024-02-29T09:00:00Z",
	);
	expect((await stats("this-year")).models[0]).toMatchObject({
		totalTokens: 40,
		trendPercent: 100,
	});
});

test("reports the first available hour and suppresses incomplete comparisons", async () => {
	vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
	await seed(
		[
			["2026-08-01T00:00:00Z", 0],
			["2026-09-01T00:00:00Z", 10],
			["2026-12-29T00:00:00Z", 20],
		],
		"2026-12-30T11:00:00Z",
	);
	const startsAt = "2026-08-01T00:00:00.000Z";
	const partial = await stats("this-year");
	expect(partial.coverage).toEqual({
		startsAt,
		partial: true,
		comparisonAvailable: false,
	});
	expect(partial.models[0]).toMatchObject({
		totalTokens: 30,
		trendPercent: null,
	});
	const rolling = await stats("90d");
	expect(rolling.coverage).toEqual({
		startsAt,
		partial: false,
		comparisonAvailable: false,
	});
	expect(rolling.models[0]).toMatchObject({
		totalTokens: 20,
		trendPercent: null,
	});
	const missing = await stats("last-year");
	expect(missing.coverage).toEqual({
		startsAt,
		partial: true,
		comparisonAvailable: false,
	});
	expect(missing.models).toEqual([]);
});

test("does not infer a trend when the comparison period has no traffic", async () => {
	vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
	const startsAt = "2025-01-01T00:00:00.000Z";
	await seed(
		[
			[startsAt, 0],
			["2026-12-29T00:00:00Z", 20],
		],
		"2026-12-30T11:00:00Z",
	);
	const data = await stats("this-year");
	expect(data.coverage).toEqual({
		startsAt,
		partial: false,
		comparisonAvailable: false,
	});
	expect(data.models[0]).toMatchObject({ totalTokens: 20, trendPercent: null });
});

test("groups model traffic by family without using provider history", async () => {
	vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
	const hour = "2026-12-29T00:00:00Z";
	await seed([
		[hour, 40, "gpt-4o"],
		[hour, 15, "gpt-4o-mini"],
		[hour, 20, "deepseek-v3.2"],
		[hour, 900, "auto"],
		[hour, 900, "custom-org-example"],
	]);
	const data = await stats("7d");
	expect(data.families).toEqual([
		{ family: "openai", totalTokens: 55 },
		{ family: "deepseek", totalTokens: 20 },
	]);
	expect(data.totals).toEqual({ totalTokens: 75, totalRequests: 3 });
	expect(data).not.toHaveProperty("providers");
});

test.each(["missing", "unfinished"])(
	"suppresses a comparison when a previous hour is %s",
	async (state) => {
		vi.setSystemTime(new Date("2026-12-30T12:45:00Z"));
		const previousStart = "2026-12-28T12:00:00Z";
		await seed(
			[
				[previousStart, 10],
				["2026-12-29T11:00:00Z", 10],
				["2026-12-29T12:00:00Z", 20],
			],
			"2026-12-30T11:00:00Z",
		);
		if (state === "missing") {
			await db
				.delete(tables.aggregationProgress)
				.where(
					eq(
						tables.aggregationProgress.bucketTimestamp,
						new Date("2026-12-28T13:00:00Z"),
					),
				);
		} else {
			await db
				.update(tables.aggregationProgress)
				.set({ finalizedAt: null })
				.where(
					eq(
						tables.aggregationProgress.bucketTimestamp,
						new Date(previousStart),
					),
				);
		}
		const data = await stats("24h");
		expect(data.coverage).toMatchObject({
			partial: false,
			comparisonAvailable: false,
		});
		expect(data.models[0]).toMatchObject({
			totalTokens: 20,
			trendPercent: null,
		});
	},
);

async function markHours(first: string, until: string) {
	await db.execute(sql`
		INSERT INTO ${tables.aggregationProgress} (job, bucket_timestamp, finalized_at)
		SELECT 'hourly-usage', hour, hour + interval '1 hour'
		FROM generate_series(${first}::timestamp, ${until}::timestamp, interval '1 hour') hours(hour)
	`);
}

test("uses finalized idle hours as coverage and waits for the latest closed hour to settle", async () => {
	vi.setSystemTime(new Date("2026-12-30T12:04:00Z"));
	const startsAt = "2026-12-28T11:00:00.000Z";
	await seed([
		["2026-12-29T00:00:00Z", 10],
		["2026-12-30T10:00:00Z", 20],
		["2026-12-30T11:00:00Z", 900],
	]);
	await markHours(startsAt, "2026-12-30T10:00:00Z");
	const data = await stats("24h");
	expect(data.coverage).toEqual({
		startsAt,
		partial: false,
		comparisonAvailable: true,
	});
	expect(data.models[0]).toMatchObject({ totalTokens: 20, trendPercent: 100 });
});

test("does not reuse an unsettled last-year cache entry after the UTC rollover hour", () => {
	const rollover = new Date("2027-01-01T00:01:00Z");
	const settled = new Date("2027-01-01T01:00:00Z");
	expect(rankingRefreshMs("last-year", rollover)).toBe(300_000);
	expect(rankingRefreshMs("last-year", settled)).toBe(21_600_000);
	expect(rankingCacheKey("models-stats:v3", "last-year", rollover)).not.toBe(
		rankingCacheKey("models-stats:v3", "last-year", settled),
	);
});
