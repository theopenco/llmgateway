import { z } from "zod";

import { getActiveClaimedProviderIds } from "@/lib/airside-access.js";

import { and, db, desc, gte, inArray, sql, tables } from "@llmgateway/db";

export const companyStatsSchema = z.object({
	days: z.number(),
	providerIds: z.array(z.string()),
	totals: z.object({
		requestCount: z.number(),
		errorCount: z.number(),
		cacheCount: z.number(),
		inputTokens: z.number(),
		outputTokens: z.number(),
		totalTokens: z.number(),
		cost: z.number(),
	}),
	byModel: z.array(
		z.object({
			providerId: z.string(),
			model: z.string(),
			requestCount: z.number(),
			errorCount: z.number(),
			inputTokens: z.number(),
			outputTokens: z.number(),
			cost: z.number(),
		}),
	),
	daily: z.array(
		z.object({
			day: z.string(),
			requestCount: z.number(),
			errorCount: z.number(),
			outputTokens: z.number(),
			cost: z.number(),
		}),
	),
});

/** Usage of the company's active providers, from the hourly rollups. */
export async function queryCompanyStats(
	providerCompanyId: string,
	{ days, providerId }: { days: number; providerId?: string },
): Promise<z.infer<typeof companyStatsSchema>> {
	let providerIds = await getActiveClaimedProviderIds(providerCompanyId);
	if (providerId) {
		providerIds = providerIds.filter((p) => p === providerId);
	}

	const emptyTotals = {
		requestCount: 0,
		errorCount: 0,
		cacheCount: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		cost: 0,
	};
	if (providerIds.length === 0) {
		return {
			days,
			providerIds,
			totals: emptyTotals,
			byModel: [],
			daily: [],
		};
	}

	const mph = tables.projectHourlyModelStats;
	const windowMs = days * 86_400_000;
	const since = new Date(Date.now() - windowMs);
	since.setMinutes(0, 0, 0);
	const whereClause = and(
		inArray(mph.usedProvider, providerIds),
		gte(mph.hourTimestamp, since),
	);

	// Gateway + upstream errors only, as in deriveStabilityMetrics: a caller's
	// malformed request is not the provider's error.
	const errorSum = sql<number>`COALESCE(SUM(${mph.gatewayErrorCount} + ${mph.upstreamErrorCount}), 0)::int`;

	const dayExpr = sql<string>`date_trunc('day', ${mph.hourTimestamp})`;
	const [[totalsRow], byModelRows, dailyRows] = await Promise.all([
		db
			.select({
				requestCount: sql<number>`COALESCE(SUM(${mph.requestCount}), 0)::int`,
				errorCount: errorSum,
				cacheCount: sql<number>`COALESCE(SUM(${mph.cacheCount}), 0)::int`,
				inputTokens: sql<number>`COALESCE(SUM(${mph.inputTokens}), 0)::float8`,
				outputTokens: sql<number>`COALESCE(SUM(${mph.outputTokens}), 0)::float8`,
				totalTokens: sql<number>`COALESCE(SUM(${mph.totalTokens}), 0)::float8`,
				cost: sql<number>`COALESCE(SUM(${mph.cost}), 0)::float8`,
			})
			.from(mph)
			.where(whereClause),
		db
			.select({
				providerId: mph.usedProvider,
				model: mph.usedModel,
				requestCount: sql<number>`SUM(${mph.requestCount})::int`,
				errorCount: errorSum,
				inputTokens: sql<number>`SUM(${mph.inputTokens})::float8`,
				outputTokens: sql<number>`SUM(${mph.outputTokens})::float8`,
				cost: sql<number>`SUM(${mph.cost})::float8`,
			})
			.from(mph)
			.where(whereClause)
			.groupBy(mph.usedProvider, mph.usedModel)
			.orderBy(desc(sql`SUM(${mph.cost})`)),
		db
			.select({
				day: dayExpr,
				requestCount: sql<number>`SUM(${mph.requestCount})::int`,
				errorCount: errorSum,
				outputTokens: sql<number>`SUM(${mph.outputTokens})::float8`,
				cost: sql<number>`SUM(${mph.cost})::float8`,
			})
			.from(mph)
			.where(whereClause)
			.groupBy(dayExpr)
			.orderBy(dayExpr),
	]);

	return {
		days,
		providerIds,
		totals: totalsRow
			? {
					requestCount: totalsRow.requestCount,
					errorCount: totalsRow.errorCount,
					cacheCount: totalsRow.cacheCount,
					inputTokens: totalsRow.inputTokens,
					outputTokens: totalsRow.outputTokens,
					totalTokens: totalsRow.totalTokens,
					cost: totalsRow.cost,
				}
			: emptyTotals,
		// The gateway logs used_model as "provider/model"; seeded rollups use
		// bare names. Normalize for display.
		byModel: byModelRows.map((row) => ({
			...row,
			model: row.model.startsWith(`${row.providerId}/`)
				? row.model.slice(row.providerId.length + 1)
				: row.model,
		})),
		daily: dailyRows.map((row) => ({
			...row,
			day: new Date(row.day).toISOString(),
		})),
	};
}
