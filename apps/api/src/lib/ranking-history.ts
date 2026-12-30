import { z } from "zod";

import {
	aggregationProgress,
	and,
	asc,
	db,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	modelHistoryHourly,
	sql,
	type modelProviderMappingHistoryHourly,
} from "@llmgateway/db";
import { models, type ModelDefinition } from "@llmgateway/models";
import {
	HOURLY_USAGE_SETTLE_MS,
	rankingWindows,
	type RankingWindow,
} from "@llmgateway/shared/ranking-period";

export const rankingWindowSchema = z.enum(rankingWindows);
export const rankingCoverageSchema = z.object({
	startsAt: z.string().nullable(),
	startsLate: z.boolean(),
	partial: z.boolean(),
});

export const rankingModels = new Map(
	(models as readonly ModelDefinition[])
		.filter((model) => model.family !== "llmgateway")
		.map((model) => [model.id as string, model]),
);

const rollingDays = { "24h": 1, "7d": 7, "30d": 30, "60d": 60, "90d": 90 };
const MINUTE_MS = 60_000;

// Leave one worker settle interval for scheduling after an hour can finalize.
const RANKING_SETTLE_DELAY_MS = 2 * HOURLY_USAGE_SETTLE_MS;

export function settledRankingTime(now: Date) {
	const settledAt = new Date(now.getTime() - RANKING_SETTLE_DELAY_MS);
	settledAt.setUTCMinutes(0, 0, 0);
	return settledAt;
}

function isYearRolloverHour(settledAt: Date) {
	return (
		settledAt.getUTCMonth() === 0 &&
		settledAt.getUTCDate() === 1 &&
		settledAt.getUTCHours() === 0
	);
}

export function rankingRefreshMs(
	window: RankingWindow,
	settledAt: Date,
	now: Date,
) {
	if (window === "last-year") {
		return (isYearRolloverHour(settledAt) ? 5 : 360) * MINUTE_MS;
	}
	const minutes =
		window === "this-year" || window === "60d" || window === "90d" ? 30 : 5;
	const settledSince = settledAt.getTime() + RANKING_SETTLE_DELAY_MS;
	// Refresh entries computed before this cutoff, not ones computed at it.
	return Math.min(minutes * MINUTE_MS, now.getTime() - settledSince + 1);
}

export function rankingCacheKey(
	prefix: string,
	window: RankingWindow,
	settledAt: Date,
) {
	return window === "this-year" || window === "last-year"
		? `${prefix}:${window}:${settledAt.getUTCFullYear()}`
		: `${prefix}:${window}`;
}

function sameTimeLastYear(date: Date) {
	const previous = new Date(date);
	const year = date.getUTCFullYear() - 1;
	const lastDay = new Date(
		Date.UTC(year, date.getUTCMonth() + 1, 0),
	).getUTCDate();
	previous.setUTCFullYear(
		year,
		date.getUTCMonth(),
		Math.min(date.getUTCDate(), lastDay),
	);
	return previous;
}

export function rankingBounds(window: RankingWindow, settledAt: Date) {
	const year = settledAt.getUTCFullYear();
	const end = settledAt;
	if (window === "this-year") {
		const start = new Date(Date.UTC(year, 0, 1));
		return {
			start,
			end,
			previousStart: new Date(Date.UTC(year - 1, 0, 1)),
			previousEnd: sameTimeLastYear(end),
		};
	}
	if (window === "last-year") {
		const start = new Date(Date.UTC(year - 1, 0, 1));
		return {
			start,
			end: new Date(Date.UTC(year, 0, 1)),
			previousStart: new Date(Date.UTC(year - 2, 0, 1)),
			previousEnd: start,
		};
	}
	const start = new Date(end);
	start.setUTCDate(start.getUTCDate() - rollingDays[window]);
	const previousStart = new Date(start);
	previousStart.setUTCDate(previousStart.getUTCDate() - rollingDays[window]);
	return { start, end, previousStart, previousEnd: start };
}

type RankingHistoryTable =
	typeof modelHistoryHourly | typeof modelProviderMappingHistoryHourly;

async function firstRankingHour(table: RankingHistoryTable) {
	const progress = aggregationProgress;
	const [[history], [finalized]] = await Promise.all([
		db
			.select({ hour: table.hourTimestamp })
			.from(table)
			.orderBy(asc(table.hourTimestamp))
			.limit(1),
		db
			.select({ hour: progress.bucketTimestamp })
			.from(progress)
			.where(
				and(eq(progress.job, "hourly-usage"), isNotNull(progress.finalizedAt)),
			)
			.orderBy(asc(progress.bucketTimestamp))
			.limit(1),
	]);
	if (history && finalized) {
		return history.hour < finalized.hour ? history.hour : finalized.hour;
	}
	return history?.hour ?? finalized?.hour ?? null;
}

export async function rankingCoverage(
	start: Date,
	end: Date,
	table: RankingHistoryTable = modelHistoryHourly,
	firstHour?: Date | null,
) {
	const first =
		firstHour === undefined ? await firstRankingHour(table) : firstHour;
	const startsLate = first !== null && first > start;
	return {
		startsAt: first?.toISOString() ?? null,
		startsLate,
		partial:
			!first ||
			startsLate ||
			!(await hasCompleteRankingHistory(start, end, table)),
	};
}

export function rankingModelHistoryFilter(start: Date, end: Date) {
	return and(
		gte(modelHistoryHourly.hourTimestamp, start),
		lt(modelHistoryHourly.hourTimestamp, end),
		gt(modelHistoryHourly.logsCount, 0),
	);
}

export async function rankingModelTotals(
	start: Date,
	end: Date,
	modelIds?: string[],
) {
	const mh = modelHistoryHourly;
	return await db
		.select({
			modelId: mh.modelId,
			totalTokens: sql<string>`SUM(${mh.totalTokens})`,
			totalRequests: sql<string>`SUM(${mh.logsCount})`,
		})
		.from(mh)
		.where(
			and(
				rankingModelHistoryFilter(start, end),
				modelIds ? inArray(mh.modelId, modelIds) : undefined,
			),
		)
		.groupBy(mh.modelId);
}

async function hasCompleteRankingHistory(
	start: Date,
	end: Date,
	table: RankingHistoryTable,
) {
	const progress = aggregationProgress;
	const { rows } = await db.execute<{ incomplete: boolean }>(sql`
		SELECT EXISTS (
			SELECT 1
			FROM generate_series(${start.toISOString()}::timestamp, ${end.toISOString()}::timestamp - interval '1 hour', interval '1 hour') AS hours(bucket)
			LEFT JOIN ${progress}
				ON ${progress.job} = 'hourly-usage' AND ${progress.bucketTimestamp} = hours.bucket
			WHERE ${progress.finalizedAt} IS NULL
				AND (${progress.bucketTimestamp} IS NOT NULL OR NOT EXISTS (
					SELECT 1 FROM ${table} WHERE ${table.hourTimestamp} = hours.bucket
				))
		) AS incomplete
	`);
	return !rows[0].incomplete;
}
