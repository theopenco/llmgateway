import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	aggregationProgress,
	contentFilterHourlyStats,
	contentFilterVerdict,
	db,
	eq,
	log,
} from "@llmgateway/db";

import { calculateContentFilterStatsForHour } from "./content-filter-stats-aggregator.js";
import {
	dropContentFilterVerdicts,
	syncContentFilterVerdicts,
} from "./content-filter-verdicts.js";

import type {
	GatewayContentFilterEvaluation,
	InferInsertModel,
} from "@llmgateway/db";

const HOUR = new Date("2026-08-07T10:00:00.000Z");
const PREVIOUS_HOUR = new Date("2026-08-07T09:00:00.000Z");

let logCounter = 0;

function evaluation(
	overrides: Partial<GatewayContentFilterEvaluation> = {},
): GatewayContentFilterEvaluation {
	return {
		sampled: true,
		provider: "openai",
		tier: 0,
		overridden: false,
		level: "strict",
		violation: false,
		action: "passed",
		enforced: false,
		exemptReason: "global_log_only",
		flagged: false,
		matchedCategories: [],
		categoryScores: {},
		moderationFailed: false,
		...overrides,
	};
}

function logRow(
	createdAt: string,
	overrides: Partial<InferInsertModel<typeof log>> = {},
): InferInsertModel<typeof log> {
	logCounter += 1;
	return {
		id: `cfv-log-${logCounter}`,
		requestId: `cfv-req-${logCounter}`,
		organizationId: "cfv-org",
		projectId: "cfv-proj",
		apiKeyId: "cfv-key",
		duration: 100,
		requestedModel: "gpt-5.6-sol",
		usedModel: "openai/gpt-5.6-sol",
		usedProvider: "openai",
		responseSize: 10,
		hasError: false,
		mode: "credits",
		usedMode: "credits",
		createdAt: new Date(createdAt),
		gatewayContentFilterEvaluation: evaluation(),
		...overrides,
	};
}

async function sampledCount() {
	const [row] = await db
		.select({ sampledCount: contentFilterHourlyStats.sampledCount })
		.from(contentFilterHourlyStats)
		.where(eq(contentFilterHourlyStats.category, "all"));
	return row?.sampledCount ?? 0;
}

describe("content filter verdicts", () => {
	beforeEach(async () => {
		await db.delete(contentFilterHourlyStats);
		await db.delete(contentFilterVerdict);
		await db.delete(aggregationProgress);
		await db.delete(log);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("copies only rows logged since the last pass until the settled recopy", async () => {
		await db.insert(log).values(logRow("2026-08-07T10:15:00Z"));
		vi.setSystemTime(new Date("2026-08-07T10:30:00Z"));
		await calculateContentFilterStatsForHour(HOUR);
		expect(await sampledCount()).toBe(1);

		// Inserted late, behind the watermark: left for the settled recopy.
		await db.insert(log).values(logRow("2026-08-07T10:10:00Z"));
		await db.insert(log).values(logRow("2026-08-07T10:29:00Z"));
		vi.setSystemTime(new Date("2026-08-07T10:40:00Z"));
		expect(await syncContentFilterVerdicts(HOUR)).toEqual({ copied: 1 });
		await calculateContentFilterStatsForHour(HOUR);
		expect(await sampledCount()).toBe(2);

		vi.setSystemTime(new Date("2026-08-07T11:06:00Z"));
		await calculateContentFilterStatsForHour(HOUR, { final: true });
		expect(await sampledCount()).toBe(3);
		// The settled recopy runs once.
		expect(await syncContentFilterVerdicts(HOUR, { final: true })).toEqual({
			copied: 0,
		});
	});

	it("keeps one row per model and one first row per request across passes", async () => {
		vi.setSystemTime(new Date("2026-08-07T11:06:00Z"));
		await db
			.insert(log)
			.values(logRow("2026-08-07T10:15:00Z", { requestId: "cfv-retried" }));
		await syncContentFilterVerdicts(HOUR);
		await db.delete(aggregationProgress);
		await db.insert(log).values([
			logRow("2026-08-07T10:15:05Z", { requestId: "cfv-retried" }),
			logRow("2026-08-07T10:15:10Z", {
				requestId: "cfv-retried",
				usedModel: "anthropic/claude-sonnet-5",
				usedProvider: "anthropic",
			}),
		]);
		await syncContentFilterVerdicts(HOUR);

		const rows = (
			await db
				.select({
					usedProvider: contentFilterVerdict.usedProvider,
					firstForRequest: contentFilterVerdict.firstForRequest,
					createdAt: contentFilterVerdict.createdAt,
				})
				.from(contentFilterVerdict)
		).sort((a, b) => a.usedProvider.localeCompare(b.usedProvider));
		expect(rows).toEqual([
			{
				usedProvider: "anthropic",
				firstForRequest: false,
				createdAt: new Date("2026-08-07T10:15:10Z"),
			},
			{
				usedProvider: "openai",
				firstForRequest: true,
				createdAt: new Date("2026-08-07T10:15:05Z"),
			},
		]);
	});

	it("drops the hour and earlier finalized hours only", async () => {
		vi.setSystemTime(new Date("2026-08-07T11:06:00Z"));
		const EARLIER = new Date("2026-08-07T08:00:00.000Z");
		await db
			.insert(log)
			.values([
				logRow("2026-08-07T08:15:00Z"),
				logRow("2026-08-07T09:15:00Z"),
				logRow("2026-08-07T10:15:00Z"),
			]);
		for (const hour of [EARLIER, PREVIOUS_HOUR, HOUR]) {
			await syncContentFilterVerdicts(hour);
		}
		await db.insert(aggregationProgress).values([
			{
				job: "content-filter",
				bucketTimestamp: EARLIER,
				finalizedAt: new Date(),
			},
			{ job: "content-filter", bucketTimestamp: PREVIOUS_HOUR },
		]);

		await dropContentFilterVerdicts(HOUR);

		const hours = await db
			.select({ hour: contentFilterVerdict.hourTimestamp })
			.from(contentFilterVerdict);
		expect(hours).toEqual([{ hour: PREVIOUS_HOUR }]);
		const watermarks = await db
			.select({ hour: aggregationProgress.bucketTimestamp })
			.from(aggregationProgress)
			.where(eq(aggregationProgress.job, "content-filter-verdicts"));
		expect(watermarks).toEqual([{ hour: PREVIOUS_HOUR }]);
	});
});
