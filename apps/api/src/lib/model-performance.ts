import {
	and,
	db,
	eq,
	countMappingHistoryOnce,
	gt,
	gte,
	isNull,
	lte,
	modelProviderMappingHistoryHourly as history,
	or,
	tables,
} from "@llmgateway/db";
import { deriveStabilityMetrics } from "@llmgateway/shared";

export const MODEL_WINDOW_HOURS = 24;
const HOUR_MS = 60 * 60_000;

const emptyTotals = {
	logsCount: 0,
	clientErrorsCount: 0,
	gatewayErrorsCount: 0,
	upstreamErrorsCount: 0,
	cachedCount: 0,
	requestCount: 0,
	totalTokens: 0,
	effectiveTtftMs: 0,
	effectiveTtftCount: 0,
	responseDurationMs: 0,
	responseCount: 0,
	throughputDurationMs: 0,
	throughputOutputTokens: 0,
};

type Totals = typeof emptyTotals;
const counters = Object.keys(emptyTotals) as (keyof Totals)[];

function add(target: Totals, row: Totals) {
	for (const key of counters) {
		target[key] += row[key];
	}
}

function modelPerformance(totals: Totals) {
	const stability = deriveStabilityMetrics({
		logsCount: totals.requestCount,
		clientErrorsCount: 0,
		gatewayErrorsCount: totals.gatewayErrorsCount,
		upstreamErrorsCount: totals.upstreamErrorsCount,
	});
	return {
		...stability,
		ttftCount: totals.effectiveTtftCount,
		avgTtft:
			totals.effectiveTtftCount > 0
				? totals.effectiveTtftMs / totals.effectiveTtftCount
				: null,
		avgDuration:
			totals.responseCount > 0
				? totals.responseDurationMs / totals.responseCount
				: null,
		tokensPerSecond:
			totals.throughputDurationMs > 0 && totals.throughputOutputTokens > 0
				? (totals.throughputOutputTokens * 1000) / totals.throughputDurationMs
				: null,
	};
}

export async function loadModelPerformance(modelId: string) {
	const now = new Date();
	const currentHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
	const precedingHoursMs = (MODEL_WINDOW_HOURS - 1) * HOUR_MS;
	const since = currentHour - precedingHoursMs;
	const mapping = tables.modelProviderMapping;
	const provider = tables.provider;
	const [active, rows] = await Promise.all([
		db
			.select({ providerId: mapping.providerId, providerName: provider.name })
			.from(mapping)
			.innerJoin(provider, eq(mapping.providerId, provider.id))
			.where(
				and(
					eq(mapping.modelId, modelId),
					eq(mapping.status, "active"),
					eq(provider.status, "active"),
					or(isNull(mapping.deactivatedAt), gt(mapping.deactivatedAt, now)),
				),
			),
		db
			.select({
				providerId: history.providerId,
				providerName: provider.name,
				hourTimestamp: history.hourTimestamp,
				logsCount: history.logsCount,
				clientErrorsCount: history.clientErrorsCount,
				gatewayErrorsCount: history.performanceGatewayErrors,
				upstreamErrorsCount: history.performanceUpstreamErrors,
				cachedCount: history.cachedCount,
				requestCount: history.performanceRequestCount,
				totalTokens: history.totalTokens,
				effectiveTtftMs: history.effectiveTtftMs,
				effectiveTtftCount: history.effectiveTtftCount,
				responseDurationMs: history.responseDurationMs,
				responseCount: history.responseCount,
				throughputDurationMs: history.throughputDurationMs,
				throughputOutputTokens: history.throughputOutputTokens,
			})
			.from(history)
			.innerJoin(provider, eq(history.providerId, provider.id))
			.where(
				and(
					eq(history.modelId, modelId),
					gte(history.hourTimestamp, new Date(since)),
					lte(history.hourTimestamp, now),
					eq(history.usedMode, "credits"),
					countMappingHistoryOnce(history, history.hourTimestamp),
				),
			),
	]);

	const providers = new Map<
		string,
		{
			providerId: string;
			providerName: string;
			totals: Totals;
			hours: Map<number, Totals>;
		}
	>();
	for (const row of [...active, ...rows]) {
		if (!providers.has(row.providerId)) {
			providers.set(row.providerId, {
				providerId: row.providerId,
				providerName: row.providerName ?? row.providerId,
				totals: { ...emptyTotals },
				hours: new Map(),
			});
		}
	}
	for (const row of rows) {
		const entry = providers.get(row.providerId)!;
		const timestamp =
			Math.floor(row.hourTimestamp.getTime() / HOUR_MS) * HOUR_MS;
		const hour = entry.hours.get(timestamp) ?? { ...emptyTotals };
		add(hour, row);
		entry.hours.set(timestamp, hour);
		add(entry.totals, row);
	}
	return Array.from(providers.values()).map(
		({ providerId, providerName, totals, hours }) => ({
			providerId,
			providerName,
			totals,
			metrics: modelPerformance(totals),
			points: () =>
				Array.from({ length: MODEL_WINDOW_HOURS }, (_, index) => {
					const offset = index * HOUR_MS;
					const timestamp = since + offset;
					const hour = hours.get(timestamp) ?? emptyTotals;
					const { errorsCount, avgTtft, avgDuration } = modelPerformance(hour);
					return {
						timestamp: new Date(timestamp).toISOString(),
						logsCount: hour.logsCount,
						errorsCount,
						clientErrorsCount: hour.clientErrorsCount,
						gatewayErrorsCount: hour.gatewayErrorsCount,
						upstreamErrorsCount: hour.upstreamErrorsCount,
						cachedCount: hour.cachedCount,
						avgTtft,
						avgDuration,
						totalTokens: hour.totalTokens,
					};
				}),
		}),
	);
}
