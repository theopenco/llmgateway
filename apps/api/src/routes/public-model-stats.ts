import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { cachedPublicResponse } from "@/lib/public-response-cache.js";
import {
	firstRankingHour,
	hasCompleteRankingHistory,
	rankingBounds,
	rankingCacheKey,
	rankingCoverage,
	rankingCoverageSchema,
	rankingModelHistoryFilter,
	rankingModels,
	rankingModelTotals,
	rankingRefreshMs,
	rankingWindowSchema,
} from "@/lib/ranking-history.js";
import { createRoute } from "@/utils/create-route.js";

import { and, db, inArray, modelHistoryHourly, sql } from "@llmgateway/db";
import {
	rankingBucket,
	type RankingWindow,
} from "@llmgateway/shared/ranking-period";

import type { ServerTypes } from "@/vars.js";

export const publicModelStats = new OpenAPIHono<ServerTypes>();

const listRoute = createRoute({
	method: "get",
	path: "/",
	request: { query: z.object({ window: rankingWindowSchema.default("7d") }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						window: rankingWindowSchema,
						coverage: rankingCoverageSchema.extend({
							comparisonAvailable: z.boolean(),
						}),
						totals: z.object({
							totalTokens: z.number(),
							totalRequests: z.number(),
						}),
						models: z.array(
							z.object({
								modelId: z.string(),
								totalTokens: z.number(),
								totalRequests: z.number(),
								trendPercent: z.number().nullable(),
							}),
						),
						families: z.array(
							z.object({ family: z.string(), totalTokens: z.number() }),
						),
						series: z.array(
							z.object({
								modelId: z.string(),
								points: z.array(
									z.object({ timestamp: z.string(), totalTokens: z.number() }),
								),
							}),
						),
					}),
				},
			},
			description:
				"Public model rankings by token volume, family market share, and a time series for the top models.",
		},
	},
});

const SERIES_MODEL_LIMIT = 10;

publicModelStats.openapi(listRoute, async (c) => {
	const { window } = c.req.valid("query");
	const now = new Date();
	return c.json(
		await cachedPublicResponse(
			rankingCacheKey("models-stats:v3", window, now),
			{ refreshAfterMs: rankingRefreshMs(window) },
			() => loadModelStats(window, now),
		),
	);
});

async function loadModelStats(window: RankingWindow, now: Date) {
	const { start, end, previousStart, previousEnd } = rankingBounds(window, now);
	const firstHour = await firstRankingHour();
	const [currentRows, currentComplete, previousComplete] = await Promise.all([
		rankingModelTotals(start, end),
		firstHour !== null &&
			firstHour <= start &&
			hasCompleteRankingHistory(start, end),
		firstHour !== null &&
			firstHour <= previousStart &&
			previousEnd > previousStart &&
			hasCompleteRankingHistory(previousStart, previousEnd),
	]);
	const coverage = {
		...rankingCoverage(firstHour, start),
		partial: !currentComplete,
	};
	const canCompare = currentComplete && previousComplete;
	const previousRows = canCompare
		? await rankingModelTotals(previousStart, previousEnd)
		: [];
	const previousByModel = new Map(
		previousRows
			.filter(
				(row) => rankingModels.has(row.modelId) && Number(row.totalTokens) > 0,
			)
			.map((row) => [row.modelId, Number(row.totalTokens)]),
	);
	const comparisonAvailable = canCompare && previousByModel.size > 0;
	const models = currentRows
		.flatMap((row) => {
			const totalTokens = Number(row.totalTokens);
			const family = rankingModels.get(row.modelId)?.family;
			if (totalTokens <= 0 || !family) {
				return [];
			}
			const previousTokens = previousByModel.get(row.modelId);
			return [
				{
					family,
					modelId: row.modelId,
					totalTokens,
					totalRequests: Number(row.totalRequests),
					trendPercent: previousTokens
						? ((totalTokens - previousTokens) / previousTokens) * 100
						: null,
				},
			];
		})
		.sort(
			(a, b) =>
				b.totalTokens - a.totalTokens || a.modelId.localeCompare(b.modelId),
		);

	const tokensByFamily = new Map<string, number>();
	const totals = { totalTokens: 0, totalRequests: 0 };
	for (const model of models) {
		tokensByFamily.set(
			model.family,
			(tokensByFamily.get(model.family) ?? 0) + model.totalTokens,
		);
		totals.totalTokens += model.totalTokens;
		totals.totalRequests += model.totalRequests;
	}
	const families = Array.from(tokensByFamily, ([family, totalTokens]) => ({
		family,
		totalTokens,
	})).sort((a, b) => b.totalTokens - a.totalTokens);

	const topModelIds = models
		.slice(0, SERIES_MODEL_LIMIT)
		.map((model) => model.modelId);
	const mh = modelHistoryHourly;
	const bucket =
		sql<Date>`date_trunc(${rankingBucket(window)}, ${mh.hourTimestamp})`.mapWith(
			mh.hourTimestamp,
		);
	const seriesRows = topModelIds.length
		? await db
				.select({
					modelId: mh.modelId,
					bucket,
					totalTokens: sql<string>`SUM(${mh.totalTokens})`,
				})
				.from(mh)
				.where(
					and(
						rankingModelHistoryFilter(start, end),
						inArray(mh.modelId, topModelIds),
					),
				)
				.groupBy(mh.modelId, sql`2`)
				.orderBy(sql`2`)
		: [];
	const pointsByModel = new Map<
		string,
		Array<{ timestamp: string; totalTokens: number }>
	>();
	for (const row of seriesRows) {
		const points = pointsByModel.get(row.modelId) ?? [];
		points.push({
			timestamp: row.bucket.toISOString(),
			totalTokens: Number(row.totalTokens),
		});
		pointsByModel.set(row.modelId, points);
	}
	const series = topModelIds.map((modelId) => ({
		modelId,
		points: pointsByModel.get(modelId) ?? [],
	}));
	return {
		window,
		coverage: { ...coverage, comparisonAvailable },
		totals,
		models: models.map(
			({ modelId, totalTokens, totalRequests, trendPercent }) => ({
				modelId,
				totalTokens,
				totalRequests,
				trendPercent,
			}),
		),
		families,
		series,
	};
}
