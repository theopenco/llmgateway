import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { invalidatePublicResponse } from "@/lib/public-response-cache.js";

import { db, tables } from "@llmgateway/db";

const HOUR_MS = 60 * 60_000;

async function clearHistory() {
	await Promise.all(
		["24h", "7d", "30d"].map((window) =>
			invalidatePublicResponse(`models-stats:${window}`),
		),
	);
	await db.delete(tables.modelHistoryHourly);
	await db.delete(tables.modelProviderMappingHistoryHourly);
}
beforeEach(clearHistory);
afterEach(async () => {
	vi.useRealTimers();
	await clearHistory();
});

test.each([
	["24h", 24],
	["7d", 168],
	["30d", 720],
] as const)(
	"compares equal complete UTC hours for %s",
	async (window, hours) => {
		vi.setSystemTime(new Date("2026-06-02T12:45:00Z"));
		const end = Date.parse("2026-06-02T12:00:00Z");
		const previous = -2 * hours;
		const at = (offset: number) => {
			const ms = offset * HOUR_MS;
			return new Date(end + ms);
		};
		const rows = [
			[previous - 1, 900],
			[previous, 10],
			[-hours - 1, 10],
			[-hours, 15],
			[-1, 15],
			[0, 900],
			[1, 900],
		].map(([offset, totalTokens]) => ({
			modelId: "gpt-4o",
			hourTimestamp: at(offset),
			totalTokens,
			logsCount: 1,
			usedMode: "credits" as const,
		}));
		await db.insert(tables.modelHistoryHourly).values(rows);
		await db.insert(tables.modelProviderMappingHistoryHourly).values(
			rows.map((row) => ({
				...row,
				providerId: "openai",
				modelProviderMappingId: "gpt-4o::openai",
			})),
		);
		const response = await app.request(`/public/models/stats?window=${window}`);
		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.totals).toEqual({ totalTokens: 30, totalRequests: 2 });
		expect(data.models).toEqual([
			{
				modelId: "gpt-4o",
				totalTokens: 30,
				totalRequests: 2,
				trendPercent: 50,
			},
		]);
		expect(data.providers).toEqual([
			{ providerId: "openai", totalTokens: 30, totalRequests: 2 },
		]);
		const expectedPoints = [-hours, -1].map((offset) => {
			const time = at(offset);
			if (window === "30d") {
				time.setUTCHours(0, 0, 0, 0);
			}
			return { timestamp: time.toISOString(), totalTokens: 15 };
		});
		expect(data.series[0].points).toEqual(expectedPoints);
	},
);
