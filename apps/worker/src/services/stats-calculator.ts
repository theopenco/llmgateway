import {
	db,
	provider,
	model,
	modelProviderMapping,
	modelProviderMappingHistory,
	modelHistory,
	modelProviderMappingHistoryHourly,
	modelHistoryHourly,
	aggregationProgress,
	routingElectionHourly,
	notInArray,
	isNotNull,
	isNull,
	log,
	sql,
	asc,
	systemSetting,
	getMappingHistoryCutover,
	MAPPING_HISTORY_CUTOVER_SETTING_ID,
	countMappingHistoryOnce,
	eq,
	ne,
	or,
	gte,
	lt,
	lte,
	aliasedTable,
	and,
	inArray,
	ROUTED_SERVICE_TIERS,
	TIER_ROUTING_METRIC_COLUMNS,
	TIER_ROUTING_METRIC_NAMES,
	tierRoutingMetricColumn,
	type Column,
	type SQL,
	type TierRoutingMetric,
	type TierRoutingMetricColumn,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { MODEL_ERROR_RATE_ALERTS_MAX_WINDOW_MINUTES } from "@llmgateway/shared";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

import { calculateContentFilterErrorStatsForHour } from "./content-filter-error-stats-aggregator.js";
import { calculateContentFilterStatsForHour } from "./content-filter-stats-aggregator.js";
import {
	excludeAirsideInference,
	excludeGatewayContentFilterBlocks,
	excludeRecoveredSameProviderRegionRetry,
} from "./log-filters.js";
import { formatUTCTimestamp } from "./project-stats-aggregator.js";
import { calculateRoutingTelemetryForHour } from "./routing-telemetry-aggregator.js";

// Environment variable for backfill duration in seconds (defaults to 300 seconds = 5 minutes)
const BACKFILL_DURATION_SECONDS =
	Number(process.env.BACKFILL_DURATION_SECONDS) || 300;

// Safety cap on how many hourly buckets a single backfill pass will compute,
// so a large gap (or a corrupt timestamp) can't tie the worker up indefinitely.
const HOURLY_BACKFILL_MAX_ITERATIONS =
	Number(process.env.HOURLY_BACKFILL_MAX_ITERATIONS) || 24 * 400;

// Minute history is pruned after this many days; the hourly rollups are kept.
export const MODEL_HISTORY_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MODEL_HISTORY_RETENTION_MS = MODEL_HISTORY_RETENTION_DAYS * DAY_MS;

export function getModelHistoryRetentionCutoff(): Date {
	return new Date(Date.now() - MODEL_HISTORY_RETENTION_MS);
}

// The in-progress hour's usage rollups refresh every minute, but the two
// diagnostics that read `log` for the whole hour (routing telemetry and content
// filter stats) are far heavier and only feed admin dashboards, so they refresh
// this often instead. A closed hour runs them once after it settles.
const CURRENT_HOUR_DIAGNOSTICS_INTERVAL_MS =
	(Number(process.env.CURRENT_HOUR_DIAGNOSTICS_INTERVAL_SECONDS) || 300) * 1000;

const ONE_MINUTE_MS = 60 * 1000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const usedModelWithRegionSql = sql<string>`split_part(${log.usedModel}, '/', 2)`;
const usedBaseModelSql = sql<string>`split_part(${usedModelWithRegionSql}, ':', 1)`;
const usedRegionSql = sql<
	string | null
>`nullif(split_part(${usedModelWithRegionSql}, ':', 2), '')`;
// Where the requested tier came from. routingMetadata is a `json` column, so it
// needs an explicit jsonb cast before `->>`. Absent on rows written before the
// field existed, which `coalesce` treats as an explicit request.
const serviceTierSourceSql = sql<
	string | null
>`(${log.routingMetadata}::jsonb ->> 'serviceTierSource')`;
const HISTORY_USAGE_MODES = ["credits", "api-keys"] as const;
type HistoryUsageMode = (typeof HISTORY_USAGE_MODES)[number];

// A mapping ID identifies one model/provider pair. Keep its historical labels
// without adding redundant grouping keys that inflate PostgreSQL's estimates.
const mappingHistoryLabels = {
	modelId: sql<string>`min(${modelProviderMappingHistory.modelId})`,
	providerId: sql<string>`min(${modelProviderMappingHistory.providerId})`,
};

// Per-tier routing slices of the mapping history (see TIER_ROUTING_METRICS).
function tierRoutingMetricsSql(): Record<
	TierRoutingMetricColumn,
	SQL.Aliased<number>
> {
	const fields = {} as Record<TierRoutingMetricColumn, SQL.Aliased<number>>;
	for (const tier of ROUTED_SERVICE_TIERS) {
		const inTier = sql`${log.requestedServiceTier} = ${tier}`;
		const countWhere = (condition?: SQL) =>
			condition
				? sql`count(*) filter (where ${inTier} and ${condition})`
				: sql`count(*) filter (where ${inTier})`;
		const sumWhere = (expr: SQL | Column) =>
			sql`coalesce(sum(${expr}) filter (where ${inTier}), 0)`;
		const expressions: Record<TierRoutingMetric, SQL> = {
			LogsCount: countWhere(),
			ClientErrorsCount: countWhere(
				sql`${log.unifiedFinishReason} = 'client_error'`,
			),
			GatewayErrorsCount: countWhere(
				sql`${log.unifiedFinishReason} = 'gateway_error'`,
			),
			UpstreamErrorsCount: countWhere(
				sql`${log.unifiedFinishReason} = 'upstream_error'`,
			),
			TotalOutputTokens: sumWhere(
				sql`case when ${log.cached} = false then cast(${log.completionTokens} as integer) else 0 end`,
			),
			TotalDuration: sumWhere(log.duration),
			TotalTimeToFirstToken: sumWhere(log.timeToFirstToken),
			TotalTimeToFirstReasoningToken: sumWhere(log.timeToFirstReasoningToken),
			TimeToFirstTokenCount: sql`count(${log.timeToFirstToken}) filter (where ${inTier})`,
			TimeToFirstReasoningTokenCount: sql`count(${log.timeToFirstReasoningToken}) filter (where ${inTier})`,
		};
		for (const metric of TIER_ROUTING_METRIC_NAMES) {
			const column = tierRoutingMetricColumn(tier, metric);
			fields[column] = sql<number>`(${expressions[metric]})::int`.as(column);
		}
	}
	return fields;
}

function emptyTierRoutingMetrics(): Record<TierRoutingMetricColumn, number> {
	const metrics = {} as Record<TierRoutingMetricColumn, number>;
	for (const column of TIER_ROUTING_METRIC_COLUMNS) {
		metrics[column] = 0;
	}
	return metrics;
}

function pickTierRoutingMetrics(
	stat: MappingMinuteStats | undefined,
): Record<TierRoutingMetricColumn, number> {
	const metrics = emptyTierRoutingMetrics();
	for (const column of TIER_ROUTING_METRIC_COLUMNS) {
		metrics[column] = stat?.[column] ?? 0;
	}
	return metrics;
}

const PERFORMANCE_COLUMNS = [
	"performanceRequestCount",
	"performanceGatewayErrors",
	"performanceUpstreamErrors",
	"effectiveTtftMs",
	"effectiveTtftCount",
	"responseDurationMs",
	"responseCount",
	"throughputDurationMs",
	"throughputOutputTokens",
] as const;

function performanceSamplesSql() {
	const eligible = sql`${log.cached} IS NOT TRUE AND ${log.canceled} IS NOT TRUE
		AND coalesce(${log.unifiedFinishReason}, '') NOT IN ('client_error', 'canceled')`;
	const providerTimed = sql`case when ${log.streamed} and ${log.timeToFirstToken} is null and ${log.timeToFirstReasoningToken} is null
		then (${log.routingMetadata} ->> 'providerTimingUnavailable') is distinct from 'true'
		else true end`;
	const success = sql`${eligible} AND ${log.hasError} IS NOT TRUE AND ${log.duration} > 0 AND ${providerTimed}
		AND coalesce(${log.unifiedFinishReason}, '') NOT IN ('gateway_error', 'upstream_error')`;
	const firstToken = sql`least(${log.timeToFirstToken}, ${log.timeToFirstReasoningToken})`;
	const timedStream = sql`${success} AND ${log.streamed} AND ${firstToken} BETWEEN 0 AND ${log.duration}`;
	const generated = sql`${success} AND ${log.completionTokens} > 0`;
	const sum = (value: Column | SQL, filter: SQL) =>
		sql`coalesce(sum(${value}) filter (where ${filter}), 0)`.mapWith(Number);
	const count = (filter: SQL) =>
		sql`count(*) filter (where ${filter})`.mapWith(Number);
	return {
		performanceRequestCount: count(eligible),
		performanceGatewayErrors: count(
			sql`${eligible} AND ${log.unifiedFinishReason} = 'gateway_error'`,
		),
		performanceUpstreamErrors: count(
			sql`${eligible} AND ${log.unifiedFinishReason} = 'upstream_error'`,
		),
		effectiveTtftMs: sum(firstToken, timedStream),
		effectiveTtftCount: count(timedStream),
		responseDurationMs: sum(log.duration, success),
		responseCount: count(success),
		throughputDurationMs: sum(log.duration, generated),
		throughputOutputTokens: sum(log.completionTokens, generated),
	};
}

const ALERT_EXCLUDED_COLUMNS = [
	"alertExcludedLogsCount",
	"alertExcludedClientErrorsCount",
	"alertExcludedGatewayErrorsCount",
	"alertExcludedUpstreamErrorsCount",
	"alertExcludedRetriedGatewayErrorsCount",
	"alertExcludedRetriedUpstreamErrorsCount",
] as const;
type AlertExcludedColumn = (typeof ALERT_EXCLUDED_COLUMNS)[number];

/** Every period in which a managed credential was excluded from error alerts. */
async function findAlertExclusions() {
	// Any status: a key turned off since keeps its requests excluded.
	const keys = await db.query.providerKey.findMany({
		where: {
			managed: { eq: true },
			errorAlertExclusions: { isNotNull: true },
		},
		columns: { id: true, errorAlertExclusions: true },
	});
	return keys.flatMap(({ id, errorAlertExclusions }) =>
		(errorAlertExclusions ?? []).map((period) => ({
			providerKeyId: id,
			...period,
		})),
	);
}
type AlertExclusions = Awaited<ReturnType<typeof findAlertExclusions>>;

/**
 * The counts logged while the credential serving them was excluded from error
 * alerts, for rows stored before `end`. Decided by when the gateway logged each
 * request, not by the current setting or by when the worker got to storing it,
 * so neither a replay nor a backed-up queue changes the answer.
 */
function alertExcludedCountsSql(
	exclusions: AlertExclusions,
	end: Date,
): Record<AlertExcludedColumn, SQL.Aliased<number>> {
	const loggedAt = sql`coalesce(${log.queuedAt}, ${log.createdAt})`;
	const served = or(
		...exclusions
			.filter(({ from }) => new Date(from) < end)
			.map(({ providerKeyId, from, until }) =>
				and(
					eq(log.providerKeyId, providerKeyId),
					sql`${loggedAt} >= ${from}::timestamp`,
					until ? sql`${loggedAt} < ${until}::timestamp` : undefined,
				),
			),
	);
	const count = (column: AlertExcludedColumn, condition?: SQL) =>
		(served
			? sql<number>`(count(*) filter (where ${and(served, condition)}))::int`
			: sql<number>`0::int`
		).as(column);
	const gatewayError = sql`${log.unifiedFinishReason} = 'gateway_error'`;
	const upstreamError = sql`${log.unifiedFinishReason} = 'upstream_error'`;
	const retried = sql`${log.retried} = true`;
	return {
		alertExcludedLogsCount: count("alertExcludedLogsCount"),
		alertExcludedClientErrorsCount: count(
			"alertExcludedClientErrorsCount",
			sql`${log.unifiedFinishReason} = 'client_error'`,
		),
		alertExcludedGatewayErrorsCount: count(
			"alertExcludedGatewayErrorsCount",
			gatewayError,
		),
		alertExcludedUpstreamErrorsCount: count(
			"alertExcludedUpstreamErrorsCount",
			upstreamError,
		),
		alertExcludedRetriedGatewayErrorsCount: count(
			"alertExcludedRetriedGatewayErrorsCount",
			and(retried, gatewayError),
		),
		alertExcludedRetriedUpstreamErrorsCount: count(
			"alertExcludedRetriedUpstreamErrorsCount",
			and(retried, upstreamError),
		),
	};
}

function pickAlertExcludedCounts(
	stat?: MappingMinuteStats,
): Record<AlertExcludedColumn, number> {
	const counts = {} as Record<AlertExcludedColumn, number>;
	for (const column of ALERT_EXCLUDED_COLUMNS) {
		counts[column] = stat?.[column] ?? 0;
	}
	return counts;
}

interface MappingMinuteStats extends Record<
	| TierRoutingMetricColumn
	| (typeof PERFORMANCE_COLUMNS)[number]
	| AlertExcludedColumn,
	number
> {
	modelId: string | null;
	providerId: string | null;
	region: string | null;
	usedMode: HistoryUsageMode;
	logsCount: number;
	errorsCount: number;
	clientErrorsCount: number;
	gatewayErrorsCount: number;
	upstreamErrorsCount: number;
	retriedGatewayErrorsCount: number;
	retriedUpstreamErrorsCount: number;
	completedCount: number;
	lengthLimitCount: number;
	contentFilterCount: number;
	toolCallsCount: number;
	canceledCount: number;
	unknownFinishCount: number;
	cachedCount: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalTokens: number;
	totalReasoningTokens: number;
	totalCachedTokens: number;
	totalCacheWriteTokens: number;
	totalDuration: number;
	totalTimeToFirstToken: number;
	totalTimeToFirstReasoningToken: number;
	timeToFirstTokenCount: number;
	timeToFirstReasoningTokenCount: number;
	totalCost: number;
	totalInputCost: number;
	totalOutputCost: number;
	totalCachedInputCost: number;
	totalCacheWriteInputCost: number;
	serviceTierExplicitCount: number;
	serviceTierImplicitCount: number;
	serviceTierServedCount: number;
	serviceTierUnconfirmedCount: number;
}

function createEmptyMappingMinuteStats(
	modelId: string,
	providerId: string,
	usedMode: HistoryUsageMode,
): MappingMinuteStats {
	return {
		modelId,
		providerId,
		region: null,
		usedMode,
		logsCount: 0,
		errorsCount: 0,
		clientErrorsCount: 0,
		gatewayErrorsCount: 0,
		upstreamErrorsCount: 0,
		retriedGatewayErrorsCount: 0,
		retriedUpstreamErrorsCount: 0,
		completedCount: 0,
		lengthLimitCount: 0,
		contentFilterCount: 0,
		toolCallsCount: 0,
		canceledCount: 0,
		unknownFinishCount: 0,
		cachedCount: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalTokens: 0,
		totalReasoningTokens: 0,
		totalCachedTokens: 0,
		totalCacheWriteTokens: 0,
		totalDuration: 0,
		totalTimeToFirstToken: 0,
		totalTimeToFirstReasoningToken: 0,
		timeToFirstTokenCount: 0,
		timeToFirstReasoningTokenCount: 0,
		totalCost: 0,
		totalInputCost: 0,
		totalOutputCost: 0,
		totalCachedInputCost: 0,
		totalCacheWriteInputCost: 0,
		serviceTierExplicitCount: 0,
		serviceTierImplicitCount: 0,
		serviceTierServedCount: 0,
		serviceTierUnconfirmedCount: 0,
		performanceRequestCount: 0,
		performanceGatewayErrors: 0,
		performanceUpstreamErrors: 0,
		effectiveTtftMs: 0,
		effectiveTtftCount: 0,
		responseDurationMs: 0,
		responseCount: 0,
		throughputDurationMs: 0,
		throughputOutputTokens: 0,
		...pickAlertExcludedCounts(),
		...emptyTierRoutingMetrics(),
	};
}

function mergeMappingMinuteStats(
	target: MappingMinuteStats,
	source: MappingMinuteStats,
): MappingMinuteStats {
	target.logsCount += source.logsCount;
	target.errorsCount += source.errorsCount;
	target.clientErrorsCount += source.clientErrorsCount;
	target.gatewayErrorsCount += source.gatewayErrorsCount;
	target.upstreamErrorsCount += source.upstreamErrorsCount;
	target.retriedGatewayErrorsCount += source.retriedGatewayErrorsCount;
	target.retriedUpstreamErrorsCount += source.retriedUpstreamErrorsCount;
	target.completedCount += source.completedCount;
	target.lengthLimitCount += source.lengthLimitCount;
	target.contentFilterCount += source.contentFilterCount;
	target.toolCallsCount += source.toolCallsCount;
	target.canceledCount += source.canceledCount;
	target.unknownFinishCount += source.unknownFinishCount;
	target.cachedCount += source.cachedCount;
	target.totalInputTokens += source.totalInputTokens;
	target.totalOutputTokens += source.totalOutputTokens;
	target.totalTokens += source.totalTokens;
	target.totalReasoningTokens += source.totalReasoningTokens;
	target.totalCachedTokens += source.totalCachedTokens;
	target.totalCacheWriteTokens += source.totalCacheWriteTokens;
	target.totalDuration += source.totalDuration;
	target.totalTimeToFirstToken += source.totalTimeToFirstToken;
	target.totalTimeToFirstReasoningToken +=
		source.totalTimeToFirstReasoningToken;
	target.timeToFirstTokenCount += source.timeToFirstTokenCount;
	target.timeToFirstReasoningTokenCount +=
		source.timeToFirstReasoningTokenCount;
	target.totalCost += source.totalCost;
	target.totalInputCost += source.totalInputCost;
	target.totalOutputCost += source.totalOutputCost;
	target.totalCachedInputCost += source.totalCachedInputCost;
	target.totalCacheWriteInputCost += source.totalCacheWriteInputCost;
	target.serviceTierExplicitCount += source.serviceTierExplicitCount;
	target.serviceTierImplicitCount += source.serviceTierImplicitCount;
	target.serviceTierServedCount += source.serviceTierServedCount;
	target.serviceTierUnconfirmedCount += source.serviceTierUnconfirmedCount;
	for (const column of PERFORMANCE_COLUMNS) {
		target[column] += source[column];
	}
	for (const column of ALERT_EXCLUDED_COLUMNS) {
		target[column] += source[column];
	}
	for (const column of TIER_ROUTING_METRIC_COLUMNS) {
		target[column] += source[column];
	}
	return target;
}

/**
 * Legacy layout, written for minutes before the cutover (see
 * MAPPING_HISTORY_CUTOVER_SETTING_ID): each region-less root row also carries
 * its regional mappings' traffic. Both worker versions write it until then, so
 * they can overlap during a deploy without mixing layouts within a bucket.
 */
function mergeRegionalStatsIntoRoots(
	allMappings: Array<{
		modelId: string;
		providerId: string;
		region: string | null;
	}>,
	activeMappingsMap: Map<string, MappingMinuteStats>,
) {
	const regionalMappingsByRootKey = new Map<
		string,
		Array<{ modelId: string; providerId: string; region: string }>
	>();
	for (const mapping of allMappings) {
		if (!mapping.region) {
			continue;
		}

		const rootKey = `${mapping.modelId}-${mapping.providerId}-`;
		const regionalMappings = regionalMappingsByRootKey.get(rootKey) ?? [];
		regionalMappings.push({
			modelId: mapping.modelId,
			providerId: mapping.providerId,
			region: mapping.region,
		});
		regionalMappingsByRootKey.set(rootKey, regionalMappings);
	}

	for (const mapping of allMappings) {
		if (mapping.region) {
			continue;
		}

		const rootKey = `${mapping.modelId}-${mapping.providerId}-`;
		const regionalMappings = regionalMappingsByRootKey.get(rootKey);
		if (!regionalMappings || regionalMappings.length === 0) {
			continue;
		}

		for (const usedMode of HISTORY_USAGE_MODES) {
			const modeRootKey = `${rootKey}-${usedMode}`;
			const existingRootStat = activeMappingsMap.get(modeRootKey);
			let aggregateStat = existingRootStat
				? { ...existingRootStat, region: null }
				: createEmptyMappingMinuteStats(
						mapping.modelId,
						mapping.providerId,
						usedMode,
					);

			let hasRegionalTraffic = false;
			for (const regionalMapping of regionalMappings) {
				const regionalKey = `${regionalMapping.modelId}-${regionalMapping.providerId}-${regionalMapping.region}-${usedMode}`;
				const regionalStat = activeMappingsMap.get(regionalKey);
				if (!regionalStat) {
					continue;
				}

				aggregateStat = mergeMappingMinuteStats(aggregateStat, regionalStat);
				hasRegionalTraffic = true;
			}

			if (existingRootStat || hasRegionalTraffic) {
				activeMappingsMap.set(modeRootKey, aggregateStat);
			}
		}
	}
}

// Metrics shared by minute and hourly history upserts.
const HISTORY_METRIC_COLUMNS = [
	"logsCount",
	"errorsCount",
	"clientErrorsCount",
	"gatewayErrorsCount",
	"upstreamErrorsCount",
	"completedCount",
	"lengthLimitCount",
	"contentFilterCount",
	"toolCallsCount",
	"canceledCount",
	"unknownFinishCount",
	"cachedCount",
	"totalInputTokens",
	"totalOutputTokens",
	"totalTokens",
	"totalReasoningTokens",
	"totalCachedTokens",
	"totalCacheWriteTokens",
	"totalDuration",
	"totalTimeToFirstToken",
	"totalTimeToFirstReasoningToken",
	"timeToFirstTokenCount",
	"timeToFirstReasoningTokenCount",
	"totalCost",
	"totalInputCost",
	"totalOutputCost",
	"totalCachedInputCost",
	"totalCacheWriteInputCost",
	"serviceTierExplicitCount",
	"serviceTierImplicitCount",
	"serviceTierServedCount",
	"serviceTierUnconfirmedCount",
] as const;

const MAPPING_HOURLY_METRIC_COLUMNS = [
	...HISTORY_METRIC_COLUMNS,
	...PERFORMANCE_COLUMNS,
] as const;

// Only the minute mapping history tracks retried errors and alert-excluded
// counts (error-rate alerts) and the per-tier routing slices.
const MAPPING_HISTORY_METRIC_COLUMNS = [
	...MAPPING_HOURLY_METRIC_COLUMNS,
	"retriedGatewayErrorsCount",
	"retriedUpstreamErrorsCount",
	...ALERT_EXCLUDED_COLUMNS,
	...TIER_ROUTING_METRIC_COLUMNS,
] as const;

// Stay below the 65,535 bind limit even for the widest minute mapping rows.
const HISTORY_UPSERT_CHUNK_SIZE = 800;

// The current-minute loop recomputes the in-progress minute every few seconds,
// but between ticks only the handful of rows that saw traffic change. The
// upsert's WHERE already leaves unchanged rows alone, yet Postgres still probes
// the unique index and compares every column for each of the thousands of
// candidate rows per tick. Remember what the last tick wrote per minute and
// only send rows whose metrics differ. Keyed by minute, so a new minute starts
// with a full write; only the current
// and previous minute are kept. The once-per-minute pass bypasses this cache.
type MinuteWriteCache = Map<string, string> & { processed?: boolean };
const minuteWriteCaches = new Map<string, Map<number, MinuteWriteCache>>();

function getMinuteWriteCache(
	table: string,
	minuteMs: number,
): MinuteWriteCache {
	let perMinute = minuteWriteCaches.get(table);
	if (!perMinute) {
		perMinute = new Map();
		minuteWriteCaches.set(table, perMinute);
	}
	let cache = perMinute.get(minuteMs);
	if (!cache) {
		cache = new Map();
		perMinute.set(minuteMs, cache);
		for (const key of perMinute.keys()) {
			if (key < minuteMs - ONE_MINUTE_MS) {
				perMinute.delete(key);
			}
		}
	}
	return cache;
}

/** Forget what the current-minute loop last wrote (tests). */
export function resetMinuteWriteCache() {
	minuteWriteCaches.clear();
}

/**
 * Chunked upsert of one minute's rows. With a cache, rows whose metrics match
 * what this process last wrote for the minute are skipped, and the cache is
 * updated only after the write succeeds so a failed tick is retried in full.
 */
async function upsertMinuteRows<T extends Record<string, unknown>>(opts: {
	rows: T[];
	keyOf: (row: T) => string;
	metricKeys: readonly (keyof T & string)[];
	cache: MinuteWriteCache | undefined;
	write: (chunk: T[]) => Promise<void>;
}): Promise<number> {
	const { rows, keyOf, metricKeys, cache, write } = opts;
	const serialize = (row: T) =>
		metricKeys.map((key) => String(row[key])).join("|");
	const pending = cache
		? rows.filter((row) => cache.get(keyOf(row)) !== serialize(row))
		: rows;
	for (let i = 0; i < pending.length; i += HISTORY_UPSERT_CHUNK_SIZE) {
		await write(pending.slice(i, i + HISTORY_UPSERT_CHUNK_SIZE));
	}
	if (cache) {
		for (const row of pending) {
			cache.set(keyOf(row), serialize(row));
		}
	}
	return pending.length;
}

function buildHistoryUpsert<K extends string>(
	columns: Record<K, Column>,
	keys: readonly K[],
): { set: Record<string, SQL>; setWhere: SQL } {
	const set: Record<string, SQL> = {};
	for (const key of keys) {
		set[key] = sql`excluded.${sql.identifier(columns[key].name)}`;
	}
	set.updatedAt = sql`now()`;
	// Repeated refreshes usually leave most rows unchanged. Compare every metric
	// so late corrections still apply even when request counts stay the same.
	const existing = keys.map((key) => columns[key]);
	const incoming = keys.map((key) => set[key]);
	return {
		set,
		setWhere: sql`row(${sql.join(existing, sql`, `)}) is distinct from row(${sql.join(incoming, sql`, `)})`,
	};
}

/**
 * Helper function to round any date to the start of its minute (00 seconds, 00 milliseconds)
 */
function roundToMinuteStart(date: Date): Date {
	return new Date(Math.floor(date.getTime() / ONE_MINUTE_MS) * ONE_MINUTE_MS);
}

/**
 * Helper function to get the start of the current minute (rounded down)
 */
function getCurrentMinuteStart(): Date {
	const now = new Date();
	return roundToMinuteStart(now);
}

/**
 * Helper function to get the previous minute start
 */
function getPreviousMinuteStart(): Date {
	const currentMinute = getCurrentMinuteStart();
	return new Date(currentMinute.getTime() - ONE_MINUTE_MS);
}

/**
 * Helper function to round any date to the start of its hour (00 minutes, 00
 * seconds, 00 milliseconds) in UTC, independent of the worker time zone.
 */
function roundToHourStart(date: Date): Date {
	return new Date(Math.floor(date.getTime() / ONE_HOUR_MS) * ONE_HOUR_MS);
}

/**
 * Helper function to get the start of the current hour (rounded down)
 */
function getCurrentHourStart(): Date {
	return roundToHourStart(new Date());
}

/**
 * Calculate and store 1-minute historical data for models for a specific minute
 * @param targetMinute The specific minute to calculate history for
 */
interface MinuteHistoryOptions {
	// Skip rows unchanged since this process last wrote the same minute; see
	// upsertMinuteRows. Only the frequent current-minute refresh sets this.
	incremental?: boolean;
}

async function calculateModelHistoryForMinute(
	targetMinute: Date,
	options: MinuteHistoryOptions = {},
) {
	const roundedTargetMinute = roundToMinuteStart(targetMinute);
	if (roundedTargetMinute < getLogRetentionCutoff()) {
		return { totalModels: 0, activeModels: 0, inactiveModels: 0 };
	}
	const writeCache = options.incremental
		? getMinuteWriteCache("model_history", roundedTargetMinute.getTime())
		: undefined;
	const minuteAlreadyWritten = writeCache?.processed === true;

	const minuteEnd = new Date(roundedTargetMinute.getTime() + ONE_MINUTE_MS);
	const database = db;

	// Get logs from the specified minute, aggregated by base model.
	// Note: usedModel contains "provider/model[:region]" in logs.
	const modelStats = await database
		.select({
			modelId: usedBaseModelSql.as("modelId"),
			usedMode: log.usedMode,
			logsCount: sql<number>`count(*)::int`.as("logsCount"),
			errorsCount:
				sql<number>`sum(case when ${log.hasError} = true then 1 else 0 end)::int`.as(
					"errorsCount",
				),
			clientErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
					"clientErrorsCount",
				),
			gatewayErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
					"gatewayErrorsCount",
				),
			upstreamErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
					"upstreamErrorsCount",
				),
			completedCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'completed' then 1 else 0 end)::int`.as(
					"completedCount",
				),
			lengthLimitCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'length_limit' then 1 else 0 end)::int`.as(
					"lengthLimitCount",
				),
			contentFilterCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'content_filter' then 1 else 0 end)::int`.as(
					"contentFilterCount",
				),
			toolCallsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'tool_calls' then 1 else 0 end)::int`.as(
					"toolCallsCount",
				),
			canceledCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'canceled' then 1 else 0 end)::int`.as(
					"canceledCount",
				),
			unknownFinishCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'unknown' or ${log.unifiedFinishReason} is null then 1 else 0 end)::int`.as(
					"unknownFinishCount",
				),
			cachedCount:
				sql<number>`sum(case when ${log.cached} = true then 1 else 0 end)::int`.as(
					"cachedCount",
				),
			// For token calculations, ignore cached requests
			totalInputTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.promptTokens} as integer) else 0 end), 0)::int`.as(
					"totalInputTokens",
				),
			totalOutputTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.completionTokens} as integer) else 0 end), 0)::int`.as(
					"totalOutputTokens",
				),
			totalTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.totalTokens} as integer) else 0 end), 0)::int`.as(
					"totalTokens",
				),
			totalReasoningTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.reasoningTokens} as integer) else 0 end), 0)::int`.as(
					"totalReasoningTokens",
				),
			totalCachedTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.cachedTokens} as integer) else 0 end), 0)::int`.as(
					"totalCachedTokens",
				),
			totalCacheWriteTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.cacheWriteTokens} as integer) else 0 end), 0)::int`.as(
					"totalCacheWriteTokens",
				),
			totalDuration: sql<number>`coalesce(sum(${log.duration}), 0)::int`.as(
				"totalDuration",
			),
			totalTimeToFirstToken:
				sql<number>`coalesce(sum(${log.timeToFirstToken}), 0)::int`.as(
					"totalTimeToFirstToken",
				),
			totalTimeToFirstReasoningToken:
				sql<number>`coalesce(sum(${log.timeToFirstReasoningToken}), 0)::int`.as(
					"totalTimeToFirstReasoningToken",
				),
			// Only streamed, non-cached, successful requests record a
			// time-to-first-token, so the averages must divide by how many samples
			// there actually were rather than by the request count.
			timeToFirstTokenCount:
				sql<number>`count(${log.timeToFirstToken})::int`.as(
					"timeToFirstTokenCount",
				),
			timeToFirstReasoningTokenCount:
				sql<number>`count(${log.timeToFirstReasoningToken})::int`.as(
					"timeToFirstReasoningTokenCount",
				),
			totalCost:
				sql<number>`coalesce(sum(cast(${log.cost} as double precision)), 0)`.as(
					"totalCost",
				),
			totalInputCost:
				sql<number>`coalesce(sum(cast(${log.inputCost} as double precision)), 0)`.as(
					"totalInputCost",
				),
			totalOutputCost:
				sql<number>`coalesce(sum(cast(${log.outputCost} as double precision)), 0)`.as(
					"totalOutputCost",
				),
			totalCachedInputCost:
				sql<number>`coalesce(sum(cast(${log.cachedInputCost} as double precision)), 0)`.as(
					"totalCachedInputCost",
				),
			totalCacheWriteInputCost:
				sql<number>`coalesce(sum(cast(${log.cacheWriteInputCost} as double precision)), 0)`.as(
					"totalCacheWriteInputCost",
				),
			// Service-tier coverage. `requestedServiceTier` holds the tier the gateway
			// actually asked for, which for a coding-plan org may be a default the
			// client never sent — `routingMetadata.serviceTierSource` is the only
			// thing that separates the two, so `implicit` reads it. `unconfirmed`
			// counts premium-tier requests the response never confirmed: a Google
			// downgrade to standard and a provider that reports no tier at all look
			// identical here, and both bill at the standard rate, so it is
			// deliberately not called a downgrade.
			serviceTierExplicitCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and coalesce(${serviceTierSourceSql}, 'request') = 'request' then 1 else 0 end)::int`.as(
					"serviceTierExplicitCount",
				),
			serviceTierImplicitCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and ${serviceTierSourceSql} = 'coding-plan-default' then 1 else 0 end)::int`.as(
					"serviceTierImplicitCount",
				),
			serviceTierServedCount:
				sql<number>`sum(case when ${log.usedServiceTier} is not null then 1 else 0 end)::int`.as(
					"serviceTierServedCount",
				),
			serviceTierUnconfirmedCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and ${log.usedServiceTier} is null then 1 else 0 end)::int`.as(
					"serviceTierUnconfirmedCount",
				),
		})
		.from(log)
		.where(
			and(
				gte(log.createdAt, roundedTargetMinute),
				lt(log.createdAt, minuteEnd),
				excludeRecoveredSameProviderRegionRetry(),
				excludeAirsideInference(),
				excludeGatewayContentFilterBlocks(),
			),
		)
		.groupBy(usedBaseModelSql, log.usedMode);

	// Only active catalogue entries receive usage history.
	const allModels = await database
		.select({
			modelId: model.id,
		})
		.from(model)
		.where(eq(model.status, "active"));

	// Create a map of models that had logs
	const activeModelsMap = new Map<string, (typeof modelStats)[0]>();
	const activeModelIds = new Set<string>();
	for (const stat of modelStats) {
		if (stat.modelId) {
			activeModelsMap.set(`${stat.modelId}-${stat.usedMode}`, stat);
			activeModelIds.add(stat.modelId);
		}
	}

	// Process all models
	const processedModels = new Set<string>();
	const modelHistoryValues: (typeof modelHistory.$inferInsert)[] = [];

	for (const modelEntry of allModels) {
		for (const usedMode of HISTORY_USAGE_MODES) {
			const historyKey = `${modelEntry.modelId}-${usedMode}`;
			if (processedModels.has(historyKey)) {
				continue;
			}
			processedModels.add(historyKey);

			const stat = activeModelsMap.get(historyKey);

			const logsCount = stat?.logsCount ?? 0;
			if (logsCount === 0) {
				continue;
			}
			const errorsCount = stat?.errorsCount ?? 0;
			const clientErrorsCount = stat?.clientErrorsCount ?? 0;
			const gatewayErrorsCount = stat?.gatewayErrorsCount ?? 0;
			const upstreamErrorsCount = stat?.upstreamErrorsCount ?? 0;
			const completedCount = stat?.completedCount ?? 0;
			const lengthLimitCount = stat?.lengthLimitCount ?? 0;
			const contentFilterCount = stat?.contentFilterCount ?? 0;
			const toolCallsCount = stat?.toolCallsCount ?? 0;
			const canceledCount = stat?.canceledCount ?? 0;
			const unknownFinishCount = stat?.unknownFinishCount ?? 0;
			const cachedCount = stat?.cachedCount ?? 0;
			const totalInputTokens = stat?.totalInputTokens ?? 0;
			const totalOutputTokens = stat?.totalOutputTokens ?? 0;
			const totalTokens = stat?.totalTokens ?? 0;
			const totalReasoningTokens = stat?.totalReasoningTokens ?? 0;
			const totalCachedTokens = stat?.totalCachedTokens ?? 0;
			const totalCacheWriteTokens = stat?.totalCacheWriteTokens ?? 0;
			const totalDuration = stat?.totalDuration ?? 0;
			const totalTimeToFirstToken = stat?.totalTimeToFirstToken ?? 0;
			const totalTimeToFirstReasoningToken =
				stat?.totalTimeToFirstReasoningToken ?? 0;
			const timeToFirstTokenCount = stat?.timeToFirstTokenCount ?? 0;
			const timeToFirstReasoningTokenCount =
				stat?.timeToFirstReasoningTokenCount ?? 0;
			const totalCost = stat?.totalCost ?? 0;
			const totalInputCost = stat?.totalInputCost ?? 0;
			const totalOutputCost = stat?.totalOutputCost ?? 0;
			const totalCachedInputCost = stat?.totalCachedInputCost ?? 0;
			const totalCacheWriteInputCost = stat?.totalCacheWriteInputCost ?? 0;
			const serviceTierExplicitCount = stat?.serviceTierExplicitCount ?? 0;
			const serviceTierImplicitCount = stat?.serviceTierImplicitCount ?? 0;
			const serviceTierServedCount = stat?.serviceTierServedCount ?? 0;
			const serviceTierUnconfirmedCount =
				stat?.serviceTierUnconfirmedCount ?? 0;

			// Collect the history record for this minute; written in one bulk upsert
			// below instead of a per-model round-trip.
			modelHistoryValues.push({
				modelId: modelEntry.modelId,
				usedMode,
				minuteTimestamp: roundedTargetMinute,
				logsCount,
				errorsCount,
				clientErrorsCount,
				gatewayErrorsCount,
				upstreamErrorsCount,
				completedCount,
				lengthLimitCount,
				contentFilterCount,
				toolCallsCount,
				canceledCount,
				unknownFinishCount,
				cachedCount,
				totalInputTokens,
				totalOutputTokens,
				totalTokens,
				totalReasoningTokens,
				totalCachedTokens,
				totalCacheWriteTokens,
				totalDuration,
				totalTimeToFirstToken,
				totalTimeToFirstReasoningToken,
				timeToFirstTokenCount,
				timeToFirstReasoningTokenCount,
				totalCost,
				totalInputCost,
				totalOutputCost,
				totalCachedInputCost,
				totalCacheWriteInputCost,
				serviceTierExplicitCount,
				serviceTierImplicitCount,
				serviceTierServedCount,
				serviceTierUnconfirmedCount,
			});
		}
	}

	const modelHistoryUpsert = buildHistoryUpsert(
		modelHistory,
		HISTORY_METRIC_COLUMNS,
	);
	await upsertMinuteRows({
		rows: modelHistoryValues,
		keyOf: (row) => `${row.modelId}|${row.usedMode}`,
		metricKeys: HISTORY_METRIC_COLUMNS,
		cache: writeCache,
		write: (chunk) =>
			database
				.insert(modelHistory)
				.values(chunk)
				.onConflictDoUpdate({
					target: [
						modelHistory.modelId,
						modelHistory.minuteTimestamp,
						modelHistory.usedMode,
					],
					...modelHistoryUpsert,
				})
				.then(() => undefined),
	});
	// Once the per-mode rows are complete, remove the legacy blended bucket for
	// this minute so the default All view cannot count both representations.
	// A minute this process already wrote has no legacy rows left to remove.
	if (!minuteAlreadyWritten) {
		await database
			.delete(modelHistory)
			.where(
				and(
					eq(modelHistory.minuteTimestamp, roundedTargetMinute),
					eq(modelHistory.usedMode, "unknown"),
				),
			);
	}

	const presentKeys = modelHistoryValues.map(
		(row) => `${row.modelId}|${row.usedMode}`,
	);
	const presentKeySet = new Set(presentKeys);
	if (
		!minuteAlreadyWritten ||
		[...(writeCache?.keys() ?? [])].some((key) => !presentKeySet.has(key))
	) {
		await database.delete(modelHistory).where(
			and(
				eq(modelHistory.minuteTimestamp, roundedTargetMinute),
				inArray(
					modelHistory.modelId,
					allModels.map((row) => row.modelId),
				),
				inArray(modelHistory.usedMode, [...HISTORY_USAGE_MODES]),
				presentKeys.length
					? notInArray(
							sql`concat(${modelHistory.modelId}, '|', ${modelHistory.usedMode})`,
							presentKeys,
						)
					: undefined,
			),
		);
	}
	if (writeCache) {
		for (const key of writeCache.keys()) {
			if (!presentKeySet.has(key)) {
				writeCache.delete(key);
			}
		}
		writeCache.processed = true;
	}

	return {
		totalModels: allModels.length,
		activeModels: activeModelIds.size,
		inactiveModels: allModels.length - activeModelIds.size,
	};
}

/**
 * Calculate and store 1-minute historical data for model-provider mappings for a specific minute
 * @param targetMinute The specific minute to calculate history for
 */
async function calculateHistoryForMinute(
	targetMinute: Date,
	options: MinuteHistoryOptions = {},
) {
	const roundedTargetMinute = roundToMinuteStart(targetMinute);
	if (roundedTargetMinute < getLogRetentionCutoff()) {
		return {
			totalMappings: 0,
			activeMappings: 0,
			inactiveMappings: 0,
			exactLayout: false,
			alertExclusionsCounted: false,
		};
	}
	const writeCache = options.incremental
		? getMinuteWriteCache(
				"model_provider_mapping_history",
				roundedTargetMinute.getTime(),
			)
		: undefined;
	const minuteAlreadyWritten = writeCache?.processed === true;

	const minuteEnd = new Date(roundedTargetMinute.getTime() + ONE_MINUTE_MS);
	const database = db;

	const alertExclusions = await findAlertExclusions();

	// Get logs from the specified minute and normalize them back into the
	// (base model, provider, region) tuple used by model_provider_mapping.
	const mappingStats = await database
		.select({
			modelId: usedBaseModelSql.as("modelId"),
			providerId: log.usedProvider,
			region: usedRegionSql.as("region"),
			usedMode: log.usedMode,
			logsCount: sql<number>`count(*)::int`.as("logsCount"),
			errorsCount:
				sql<number>`sum(case when ${log.hasError} = true then 1 else 0 end)::int`.as(
					"errorsCount",
				),
			clientErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
					"clientErrorsCount",
				),
			gatewayErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
					"gatewayErrorsCount",
				),
			upstreamErrorsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
					"upstreamErrorsCount",
				),
			retriedGatewayErrorsCount:
				sql<number>`sum(case when ${log.retried} = true and ${log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
					"retriedGatewayErrorsCount",
				),
			retriedUpstreamErrorsCount:
				sql<number>`sum(case when ${log.retried} = true and ${log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
					"retriedUpstreamErrorsCount",
				),
			completedCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'completed' then 1 else 0 end)::int`.as(
					"completedCount",
				),
			lengthLimitCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'length_limit' then 1 else 0 end)::int`.as(
					"lengthLimitCount",
				),
			contentFilterCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'content_filter' then 1 else 0 end)::int`.as(
					"contentFilterCount",
				),
			toolCallsCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'tool_calls' then 1 else 0 end)::int`.as(
					"toolCallsCount",
				),
			canceledCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'canceled' then 1 else 0 end)::int`.as(
					"canceledCount",
				),
			unknownFinishCount:
				sql<number>`sum(case when ${log.unifiedFinishReason} = 'unknown' or ${log.unifiedFinishReason} is null then 1 else 0 end)::int`.as(
					"unknownFinishCount",
				),
			cachedCount:
				sql<number>`sum(case when ${log.cached} = true then 1 else 0 end)::int`.as(
					"cachedCount",
				),
			// For token calculations, ignore cached requests
			totalInputTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.promptTokens} as integer) else 0 end), 0)::int`.as(
					"totalInputTokens",
				),
			totalOutputTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.completionTokens} as integer) else 0 end), 0)::int`.as(
					"totalOutputTokens",
				),
			totalTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.totalTokens} as integer) else 0 end), 0)::int`.as(
					"totalTokens",
				),
			totalReasoningTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.reasoningTokens} as integer) else 0 end), 0)::int`.as(
					"totalReasoningTokens",
				),
			totalCachedTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.cachedTokens} as integer) else 0 end), 0)::int`.as(
					"totalCachedTokens",
				),
			totalCacheWriteTokens:
				sql<number>`coalesce(sum(case when ${log.cached} = false then cast(${log.cacheWriteTokens} as integer) else 0 end), 0)::int`.as(
					"totalCacheWriteTokens",
				),
			totalDuration: sql<number>`coalesce(sum(${log.duration}), 0)::int`.as(
				"totalDuration",
			),
			totalTimeToFirstToken:
				sql<number>`coalesce(sum(${log.timeToFirstToken}), 0)::int`.as(
					"totalTimeToFirstToken",
				),
			totalTimeToFirstReasoningToken:
				sql<number>`coalesce(sum(${log.timeToFirstReasoningToken}), 0)::int`.as(
					"totalTimeToFirstReasoningToken",
				),
			// Only streamed, non-cached, successful requests record a
			// time-to-first-token, so the averages must divide by how many samples
			// there actually were rather than by the request count.
			timeToFirstTokenCount:
				sql<number>`count(${log.timeToFirstToken})::int`.as(
					"timeToFirstTokenCount",
				),
			timeToFirstReasoningTokenCount:
				sql<number>`count(${log.timeToFirstReasoningToken})::int`.as(
					"timeToFirstReasoningTokenCount",
				),
			totalCost:
				sql<number>`coalesce(sum(cast(${log.cost} as double precision)), 0)`.as(
					"totalCost",
				),
			totalInputCost:
				sql<number>`coalesce(sum(cast(${log.inputCost} as double precision)), 0)`.as(
					"totalInputCost",
				),
			totalOutputCost:
				sql<number>`coalesce(sum(cast(${log.outputCost} as double precision)), 0)`.as(
					"totalOutputCost",
				),
			totalCachedInputCost:
				sql<number>`coalesce(sum(cast(${log.cachedInputCost} as double precision)), 0)`.as(
					"totalCachedInputCost",
				),
			totalCacheWriteInputCost:
				sql<number>`coalesce(sum(cast(${log.cacheWriteInputCost} as double precision)), 0)`.as(
					"totalCacheWriteInputCost",
				),
			// Service-tier coverage. `requestedServiceTier` holds the tier the gateway
			// actually asked for, which for a coding-plan org may be a default the
			// client never sent — `routingMetadata.serviceTierSource` is the only
			// thing that separates the two, so `implicit` reads it. `unconfirmed`
			// counts premium-tier requests the response never confirmed: a Google
			// downgrade to standard and a provider that reports no tier at all look
			// identical here, and both bill at the standard rate, so it is
			// deliberately not called a downgrade.
			serviceTierExplicitCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and coalesce(${serviceTierSourceSql}, 'request') = 'request' then 1 else 0 end)::int`.as(
					"serviceTierExplicitCount",
				),
			serviceTierImplicitCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and ${serviceTierSourceSql} = 'coding-plan-default' then 1 else 0 end)::int`.as(
					"serviceTierImplicitCount",
				),
			serviceTierServedCount:
				sql<number>`sum(case when ${log.usedServiceTier} is not null then 1 else 0 end)::int`.as(
					"serviceTierServedCount",
				),
			serviceTierUnconfirmedCount:
				sql<number>`sum(case when ${log.requestedServiceTier} is not null and ${log.usedServiceTier} is null then 1 else 0 end)::int`.as(
					"serviceTierUnconfirmedCount",
				),
			...performanceSamplesSql(),
			...alertExcludedCountsSql(alertExclusions, minuteEnd),
			...tierRoutingMetricsSql(),
		})
		.from(log)
		.where(
			and(
				gte(log.createdAt, roundedTargetMinute),
				lt(log.createdAt, minuteEnd),
				excludeRecoveredSameProviderRegionRetry(),
				excludeAirsideInference(),
				excludeGatewayContentFilterBlocks(),
			),
		)
		.groupBy(usedBaseModelSql, log.usedProvider, usedRegionSql, log.usedMode);

	// From the cutover on, each log lands on exactly one mapping: the regional
	// one when it names a region, the region-less root otherwise.
	const cutover = await getMappingHistoryCutover();
	const exactLayout = cutover !== null && roundedTargetMinute >= cutover;

	// Only active catalogue mappings receive usage history. A full rewrite in
	// the exact layout also covers mappings deactivated since the minute was
	// last written, so a legacy row of theirs (a root still holding its
	// regions' traffic) is rewritten or removed instead of left behind.
	const mappingFields = {
		id: modelProviderMapping.id, // The mapping ID
		modelId: modelProviderMapping.modelId, // LLMGateway model name
		providerId: modelProviderMapping.providerId,
		region: modelProviderMapping.region,
	};
	const allMappings = await database
		.select(mappingFields)
		.from(modelProviderMapping)
		.where(
			exactLayout && !options.incremental
				? or(
						eq(modelProviderMapping.status, "active"),
						inArray(
							modelProviderMapping.id,
							database
								.selectDistinct({
									id: modelProviderMappingHistory.modelProviderMappingId,
								})
								.from(modelProviderMappingHistory)
								.where(
									eq(
										modelProviderMappingHistory.minuteTimestamp,
										roundedTargetMinute,
									),
								),
						),
					)
				: eq(modelProviderMapping.status, "active"),
		);

	// Create a map of active mappings that had logs
	const activeMappingsMap = new Map<string, MappingMinuteStats>();
	for (const stat of mappingStats) {
		if (stat.modelId && stat.providerId) {
			const key = `${stat.modelId}-${stat.providerId}-${stat.region ?? ""}-${stat.usedMode}`;
			activeMappingsMap.set(key, stat);
		}
	}

	if (!exactLayout) {
		mergeRegionalStatsIntoRoots(allMappings, activeMappingsMap);
	}

	// Process all model-provider mappings
	const processedMappings = new Set<string>();
	const mappingHistoryValues: (typeof modelProviderMappingHistory.$inferInsert)[] =
		[];

	const activeMappingIds = new Set<string>();

	for (const mapping of allMappings) {
		for (const usedMode of HISTORY_USAGE_MODES) {
			const historyKey = `${mapping.id}-${usedMode}`;
			if (processedMappings.has(historyKey)) {
				continue;
			}
			processedMappings.add(historyKey);

			const key = `${mapping.modelId}-${mapping.providerId}-${mapping.region ?? ""}-${usedMode}`;
			const stat = activeMappingsMap.get(key);

			const logsCount = stat?.logsCount ?? 0;
			if (logsCount === 0) {
				continue;
			}
			const errorsCount = stat?.errorsCount ?? 0;
			const clientErrorsCount = stat?.clientErrorsCount ?? 0;
			const gatewayErrorsCount = stat?.gatewayErrorsCount ?? 0;
			const upstreamErrorsCount = stat?.upstreamErrorsCount ?? 0;
			const retriedGatewayErrorsCount = stat?.retriedGatewayErrorsCount ?? 0;
			const retriedUpstreamErrorsCount = stat?.retriedUpstreamErrorsCount ?? 0;
			const completedCount = stat?.completedCount ?? 0;
			const lengthLimitCount = stat?.lengthLimitCount ?? 0;
			const contentFilterCount = stat?.contentFilterCount ?? 0;
			const toolCallsCount = stat?.toolCallsCount ?? 0;
			const canceledCount = stat?.canceledCount ?? 0;
			const unknownFinishCount = stat?.unknownFinishCount ?? 0;
			const cachedCount = stat?.cachedCount ?? 0;
			const totalInputTokens = stat?.totalInputTokens ?? 0;
			const totalOutputTokens = stat?.totalOutputTokens ?? 0;
			const totalTokens = stat?.totalTokens ?? 0;
			const totalReasoningTokens = stat?.totalReasoningTokens ?? 0;
			const totalCachedTokens = stat?.totalCachedTokens ?? 0;
			const totalCacheWriteTokens = stat?.totalCacheWriteTokens ?? 0;
			const totalDuration = stat?.totalDuration ?? 0;
			const totalTimeToFirstToken = stat?.totalTimeToFirstToken ?? 0;
			const totalTimeToFirstReasoningToken =
				stat?.totalTimeToFirstReasoningToken ?? 0;
			const timeToFirstTokenCount = stat?.timeToFirstTokenCount ?? 0;
			const timeToFirstReasoningTokenCount =
				stat?.timeToFirstReasoningTokenCount ?? 0;
			const totalCost = stat?.totalCost ?? 0;
			const totalInputCost = stat?.totalInputCost ?? 0;
			const totalOutputCost = stat?.totalOutputCost ?? 0;
			const totalCachedInputCost = stat?.totalCachedInputCost ?? 0;
			const totalCacheWriteInputCost = stat?.totalCacheWriteInputCost ?? 0;
			const serviceTierExplicitCount = stat?.serviceTierExplicitCount ?? 0;
			const serviceTierImplicitCount = stat?.serviceTierImplicitCount ?? 0;
			const serviceTierServedCount = stat?.serviceTierServedCount ?? 0;
			const serviceTierUnconfirmedCount =
				stat?.serviceTierUnconfirmedCount ?? 0;

			if (logsCount > 0) {
				activeMappingIds.add(mapping.id);
			}

			// Collect the history record for this minute; written in one bulk upsert
			// below instead of a per-mapping round-trip.
			mappingHistoryValues.push({
				modelId: mapping.modelId, // LLMGateway model name
				providerId: mapping.providerId,
				modelProviderMappingId: mapping.id, // Exact model_provider_mapping.id
				usedMode,
				minuteTimestamp: roundedTargetMinute,
				logsCount,
				errorsCount,
				clientErrorsCount,
				gatewayErrorsCount,
				upstreamErrorsCount,
				retriedGatewayErrorsCount,
				retriedUpstreamErrorsCount,
				completedCount,
				lengthLimitCount,
				contentFilterCount,
				toolCallsCount,
				canceledCount,
				unknownFinishCount,
				cachedCount,
				totalInputTokens,
				totalOutputTokens,
				totalTokens,
				totalReasoningTokens,
				totalCachedTokens,
				totalCacheWriteTokens,
				totalDuration,
				totalTimeToFirstToken,
				totalTimeToFirstReasoningToken,
				timeToFirstTokenCount,
				timeToFirstReasoningTokenCount,
				totalCost,
				totalInputCost,
				totalOutputCost,
				totalCachedInputCost,
				totalCacheWriteInputCost,
				serviceTierExplicitCount,
				serviceTierImplicitCount,
				serviceTierServedCount,
				serviceTierUnconfirmedCount,
				performanceRequestCount: stat?.performanceRequestCount ?? 0,
				performanceGatewayErrors: stat?.performanceGatewayErrors ?? 0,
				performanceUpstreamErrors: stat?.performanceUpstreamErrors ?? 0,
				effectiveTtftMs: stat?.effectiveTtftMs ?? 0,
				effectiveTtftCount: stat?.effectiveTtftCount ?? 0,
				responseDurationMs: stat?.responseDurationMs ?? 0,
				responseCount: stat?.responseCount ?? 0,
				throughputDurationMs: stat?.throughputDurationMs ?? 0,
				throughputOutputTokens: stat?.throughputOutputTokens ?? 0,
				...pickAlertExcludedCounts(stat),
				...pickTierRoutingMetrics(stat),
			});
		}
	}

	const mappingHistoryUpsert = buildHistoryUpsert(
		modelProviderMappingHistory,
		MAPPING_HISTORY_METRIC_COLUMNS,
	);
	await upsertMinuteRows({
		rows: mappingHistoryValues,
		keyOf: (row) => `${row.modelProviderMappingId}|${row.usedMode}`,
		metricKeys: MAPPING_HISTORY_METRIC_COLUMNS,
		cache: writeCache,
		write: (chunk) =>
			database
				.insert(modelProviderMappingHistory)
				.values(chunk)
				.onConflictDoUpdate({
					target: [
						modelProviderMappingHistory.modelProviderMappingId,
						modelProviderMappingHistory.minuteTimestamp,
						modelProviderMappingHistory.usedMode,
					],
					...mappingHistoryUpsert,
				})
				.then(() => undefined),
	});
	if (!minuteAlreadyWritten) {
		await database
			.delete(modelProviderMappingHistory)
			.where(
				and(
					eq(modelProviderMappingHistory.minuteTimestamp, roundedTargetMinute),
					eq(modelProviderMappingHistory.usedMode, "unknown"),
				),
			);
	}

	const presentKeys = mappingHistoryValues.map(
		(row) => `${row.modelProviderMappingId}|${row.usedMode}`,
	);
	const presentKeySet = new Set(presentKeys);
	if (
		!minuteAlreadyWritten ||
		[...(writeCache?.keys() ?? [])].some((key) => !presentKeySet.has(key))
	) {
		await database.delete(modelProviderMappingHistory).where(
			and(
				eq(modelProviderMappingHistory.minuteTimestamp, roundedTargetMinute),
				inArray(
					modelProviderMappingHistory.modelProviderMappingId,
					allMappings.map((row) => row.id),
				),
				inArray(modelProviderMappingHistory.usedMode, [...HISTORY_USAGE_MODES]),
				presentKeys.length
					? notInArray(
							sql`concat(${modelProviderMappingHistory.modelProviderMappingId}, '|', ${modelProviderMappingHistory.usedMode})`,
							presentKeys,
						)
					: undefined,
			),
		);
	}
	if (writeCache) {
		for (const key of writeCache.keys()) {
			if (!presentKeySet.has(key)) {
				writeCache.delete(key);
			}
		}
		writeCache.processed = true;
	}

	return {
		totalMappings: allMappings.length,
		activeMappings: activeMappingIds.size,
		inactiveMappings: allMappings.length - activeMappingIds.size,
		exactLayout,
		alertExclusionsCounted: alertExclusions.length > 0,
	};
}

// Marks a minute this version wrote in the exact mapping-history layout.
const EXACT_LAYOUT_JOB = "mapping-exact-layout";
// Marks a minute whose alert-excluded counts were computed. Written only while
// some credential has exclusion periods.
const ALERT_EXCLUSIONS_JOB = "mapping-alert-exclusions";

type MinuteMarkerJob = typeof EXACT_LAYOUT_JOB | typeof ALERT_EXCLUSIONS_JOB;
type AggregationJob =
	| "minute-usage"
	| "hourly-usage"
	| "routing"
	| "content-filter"
	| MinuteMarkerJob;

async function beginProgress(job: AggregationJob, bucket: Date) {
	await db
		.insert(aggregationProgress)
		.values({ job, bucketTimestamp: bucket })
		.onConflictDoUpdate({
			target: [aggregationProgress.job, aggregationProgress.bucketTimestamp],
			set: { finalizedAt: null },
		});
}

/**
 * `refreshedAt`, when given, records when the work started instead of now and
 * never moves an existing timestamp back, so a write by another worker that
 * landed during this one stays newer.
 */
async function recordProgress(
	job: AggregationJob,
	bucket: Date,
	finalized: boolean,
	refreshedAt?: Date,
) {
	const now = new Date();
	await db
		.insert(aggregationProgress)
		.values({
			job,
			bucketTimestamp: bucket,
			refreshedAt: refreshedAt ?? now,
			finalizedAt: finalized ? now : null,
		})
		.onConflictDoUpdate({
			target: [aggregationProgress.job, aggregationProgress.bucketTimestamp],
			set: {
				refreshedAt: refreshedAt
					? sql`greatest(${aggregationProgress.refreshedAt}, ${refreshedAt.toISOString()}::timestamp)`
					: now,
				...(finalized ? { finalizedAt: now } : {}),
			},
		});
}

// Live refresh and recovery must not overwrite each other with older snapshots.
const bucketWork = new Map<string, Promise<unknown>>();
async function serializeBucket<T>(
	key: string,
	work: () => Promise<T>,
): Promise<T> {
	const previous = bucketWork.get(key);
	const next = (async () => {
		if (previous) {
			try {
				await previous;
			} catch {
				/* The owner reports the failure; retry this bucket. */
			}
		}
		return await work();
	})();
	bucketWork.set(key, next);
	try {
		return await next;
	} finally {
		if (bucketWork.get(key) === next) {
			bucketWork.delete(key);
		}
	}
}

async function refreshMinute(minute: Date, incremental = false) {
	return await serializeBucket(
		`usage:${roundToHourStart(minute).getTime()}`,
		async () => {
			const startedAt = new Date();
			await beginProgress("minute-usage", minute);
			await db
				.update(aggregationProgress)
				.set({ finalizedAt: null })
				.where(
					and(
						eq(aggregationProgress.job, "hourly-usage"),
						eq(aggregationProgress.bucketTimestamp, roundToHourStart(minute)),
					),
				);
			const mappingResult = await calculateHistoryForMinute(minute, {
				incremental,
			});
			const modelResult = await calculateModelHistoryForMinute(minute, {
				incremental,
			});
			// Marked minutes stamp their progress and markers with the start of
			// this refresh. A pre-change worker writing the minute any time
			// after that, even before this refresh records its progress, leaves
			// the progress newer than the marker (see
			// repairLegacyMinutesAfterCutover and reconcileAlertExclusions).
			const markers: MinuteMarkerJob[] = [];
			if (mappingResult.exactLayout) {
				markers.push(EXACT_LAYOUT_JOB);
			}
			if (mappingResult.alertExclusionsCounted) {
				markers.push(ALERT_EXCLUSIONS_JOB);
			}
			await recordProgress(
				"minute-usage",
				minute,
				!incremental,
				markers.length > 0 ? startedAt : undefined,
			);
			for (const marker of markers) {
				await recordProgress(marker, minute, true, startedAt);
			}
			return { mappingResult, modelResult };
		},
	);
}

// Long enough for every pre-change worker pod to have stopped before the
// cutover in a normal rollout. One still writing after it is repaired by
// repairLegacyMinutesAfterCutover.
const MAPPING_HISTORY_CUTOVER_DELAY_MS = 2 * ONE_HOUR_MS;

/**
 * Records the exact-layout cutover once: the first hour boundary at least
 * MAPPING_HISTORY_CUTOVER_DELAY_MS ahead. On an hour boundary, every hourly
 * rollup holds a single layout too.
 */
export async function ensureMappingHistoryCutover(now = new Date()) {
	const cutover = new Date(
		Math.ceil(
			(now.getTime() + MAPPING_HISTORY_CUTOVER_DELAY_MS) / ONE_HOUR_MS,
		) * ONE_HOUR_MS,
	);
	await db
		.insert(systemSetting)
		.values({
			id: MAPPING_HISTORY_CUTOVER_SETTING_ID,
			enabled: true,
			value: cutover.toISOString(),
		})
		.onConflictDoNothing();
}

// Persist the discovery boundary before starting live writers. A pending boundary
// survives a failed/capped recovery and cannot be advanced by current-bucket work.
export async function initializeMinuteRecovery() {
	await ensureMappingHistoryCutover();
	const cutoff = new Date(
		Math.ceil(
			Math.max(
				getLogRetentionCutoff().getTime(),
				getModelHistoryRetentionCutoff().getTime(),
			) / ONE_MINUTE_MS,
		) * ONE_MINUTE_MS,
	);
	const progress = await db
		.select()
		.from(aggregationProgress)
		.where(
			and(
				eq(aggregationProgress.job, "minute-usage"),
				gte(aggregationProgress.bucketTimestamp, cutoff),
			),
		)
		.orderBy(asc(aggregationProgress.bucketTimestamp))
		.limit(1);
	if (progress[0]) {
		return progress[0].bucketTimestamp;
	}
	const latestMapping = await db
		.select({ timestamp: modelProviderMappingHistory.minuteTimestamp })
		.from(modelProviderMappingHistory)
		.where(gte(modelProviderMappingHistory.minuteTimestamp, cutoff))
		.orderBy(sql`${modelProviderMappingHistory.minuteTimestamp} desc`)
		.limit(1);
	const latestModel = await db
		.select({ timestamp: modelHistory.minuteTimestamp })
		.from(modelHistory)
		.where(gte(modelHistory.minuteTimestamp, cutoff))
		.orderBy(sql`${modelHistory.minuteTimestamp} desc`)
		.limit(1);
	const legacy = [
		latestMapping[0]?.timestamp,
		latestModel[0]?.timestamp,
	].filter((date): date is Date => date !== undefined);
	const backfillMs = BACKFILL_DURATION_SECONDS * 1000;
	const start = new Date(
		Math.max(
			cutoff.getTime(),
			legacy.length
				? Math.min(...legacy.map((date) => date.getTime()))
				: roundToMinuteStart(new Date(Date.now() - backfillMs)).getTime(),
		),
	);
	await db
		.insert(aggregationProgress)
		.values({ job: "minute-usage", bucketTimestamp: start })
		.onConflictDoNothing();
	return start;
}

export async function backfillHistoryIfNeeded(maxBuckets = 1440) {
	const start = await initializeMinuteRecovery();
	const end = getPreviousMinuteStart();
	const complete = await db
		.select()
		.from(aggregationProgress)
		.where(
			and(
				eq(aggregationProgress.job, "minute-usage"),
				gte(aggregationProgress.bucketTimestamp, start),
				isNotNull(aggregationProgress.finalizedAt),
			),
		);
	const completed = new Set(
		complete.map((row) => row.bucketTimestamp.getTime()),
	);
	let computed = 0;
	for (let ms = start.getTime(); ms <= end.getTime(); ms += ONE_MINUTE_MS) {
		if (completed.has(ms)) {
			continue;
		}
		if (computed >= maxBuckets) {
			return false;
		}
		await refreshMinute(new Date(ms));
		computed++;
	}
	const remaining = maxBuckets - computed;
	if (remaining === 0) {
		return true;
	}
	return (await repairLegacyMinutesAfterCutover(remaining)) < remaining;
}

/**
 * Minutes from `from` through `through` last written without the `job` marker, oldest
 * first. Drops the markers before `from`.
 */
async function findUnmarkedMinutes(
	job: MinuteMarkerJob,
	from: Date,
	through: Date,
	limit: number,
): Promise<{ minute: Date }[]> {
	await db
		.delete(aggregationProgress)
		.where(
			and(
				eq(aggregationProgress.job, job),
				lt(aggregationProgress.bucketTimestamp, from),
			),
		);
	const marker = aliasedTable(aggregationProgress, "minute_marker");
	return await db
		.select({ minute: aggregationProgress.bucketTimestamp })
		.from(aggregationProgress)
		.leftJoin(
			marker,
			and(
				eq(marker.job, job),
				eq(marker.bucketTimestamp, aggregationProgress.bucketTimestamp),
			),
		)
		.where(
			and(
				eq(aggregationProgress.job, "minute-usage"),
				gte(aggregationProgress.bucketTimestamp, from),
				lte(aggregationProgress.bucketTimestamp, through),
				isNotNull(aggregationProgress.refreshedAt),
				or(
					isNull(marker.refreshedAt),
					lt(marker.refreshedAt, aggregationProgress.refreshedAt),
				),
			),
		)
		.orderBy(asc(aggregationProgress.bucketTimestamp))
		.limit(limit);
}

const RECONCILE_MAX_MINUTES = 120;

/**
 * Recounts minutes a worker without alert exclusions wrote last: old pods still
 * running in a rollout, or a revert followed by a re-land. They record the same
 * progress but leave the excluded counts at zero. Looks only at minutes the
 * widest alert rule can read and no earlier than the first exclusion, so it
 * reads no `log` rows unless such a minute exists.
 * Returns false when more than `maxMinutes` were found and some are left.
 */
export async function reconcileAlertExclusions(
	maxMinutes = RECONCILE_MAX_MINUTES,
): Promise<boolean> {
	const exclusions = await findAlertExclusions();
	if (exclusions.length === 0) {
		return true;
	}
	const windowMs = MODEL_ERROR_RATE_ALERTS_MAX_WINDOW_MINUTES * ONE_MINUTE_MS;
	const from = roundToMinuteStart(
		new Date(
			Math.max(
				Date.now() - windowMs,
				Math.min(...exclusions.map((period) => Date.parse(period.from))),
			),
		),
	);
	const currentMinute = getCurrentMinuteStart();
	const stale = await findUnmarkedMinutes(
		ALERT_EXCLUSIONS_JOB,
		from,
		currentMinute,
		maxMinutes + 1,
	);
	const minutes = stale.slice(0, maxMinutes);
	for (const { minute } of minutes) {
		await refreshMinute(minute, minute >= currentMinute);
	}
	if (minutes.length > 0) {
		logger.info(
			`Recounted alert exclusions for ${minutes.length} history minutes`,
		);
	}
	return stale.length <= maxMinutes;
}

/**
 * Rewrites, from `log`, minutes at or after the cutover that a pre-change
 * worker wrote last, in the legacy layout: a rollout still running old pods
 * past the cutover, or a revert followed by a re-land. Each minute this version
 * writes there gets an exact-layout marker stamped with the start of the
 * write, so a minute whose progress is newer than its marker (or has none) was
 * also written by an older worker since; rebuilding it is safe either way. Hours holding a repaired minute are reopened and re-rolled
 * by the hourly backfill. Only whole hours inside log retention are rebuilt:
 * older minutes, and those of the hour that straddles the retention edge, are
 * left as written.
 * Returns how many minutes it repaired, at most `maxBuckets`.
 */
export async function repairLegacyMinutesAfterCutover(maxBuckets: number) {
	const cutover = await getMappingHistoryCutover();
	if (!cutover) {
		return 0;
	}
	// Whole hours only: rebuilding a minute reopens its hour, and an hour whose
	// first minutes are already pruned would be re-rolled from the rest.
	const retained =
		Math.ceil(getLogRetentionCutoff().getTime() / ONE_HOUR_MS) * ONE_HOUR_MS;
	const from = new Date(Math.max(cutover.getTime(), retained));
	const stale = await findUnmarkedMinutes(
		EXACT_LAYOUT_JOB,
		from,
		getPreviousMinuteStart(),
		maxBuckets,
	);
	for (const { minute } of stale) {
		await refreshMinute(minute);
	}
	if (stale.length > 0) {
		logger.warn(
			`Rewrote ${stale.length} legacy-layout history minutes after the cutover`,
		);
	}
	return stale.length;
}

/**
 * Refresh the last closed minute and record successful completion.
 */
export async function calculateMinutelyHistory() {
	const previousMinuteStart = getPreviousMinuteStart();

	logger.debug(
		`Starting minutely history calculation for ${previousMinuteStart.toISOString()}...`,
	);

	try {
		const { mappingResult, modelResult } =
			await refreshMinute(previousMinuteStart);

		logger.debug(
			`Recorded history for ${mappingResult.totalMappings} model-provider mappings (${mappingResult.activeMappings} active, ${mappingResult.inactiveMappings} inactive) and ${modelResult.totalModels} models (${modelResult.activeModels} active, ${modelResult.inactiveModels} inactive)`,
		);
	} catch (error) {
		logger.error("Error calculating minutely history:", error as Error);
		throw error;
	}
}

/**
 * Calculate and store real-time history for the current minute.
 * This is called frequently (e.g., every 5 seconds) to ensure metrics
 * reflect the latest data for smart routing decisions.
 */
export async function calculateCurrentMinuteHistory() {
	const currentMinuteStart = getCurrentMinuteStart();

	try {
		const { mappingResult, modelResult } = await refreshMinute(
			currentMinuteStart,
			true,
		);

		logger.debug(
			`Updated current minute history for ${currentMinuteStart.toISOString()}: ${mappingResult.activeMappings} active mappings, ${modelResult.activeModels} active models`,
		);
	} catch (error) {
		logger.error("Error calculating current minute history:", error as Error);
		throw error;
	}
}

/**
 * Roll up one hour of model_history (the 60 minute rows) into a single
 * model_history_hourly row per model. Idempotent: re-running an hour recomputes
 * its totals from the current minute data and overwrites the existing row.
 * @param targetHour Any time within the hour to aggregate
 */
async function calculateModelHistoryForHour(targetHour: Date) {
	const roundedHour = roundToHourStart(targetHour);
	const hourEnd = new Date(roundedHour.getTime() + ONE_HOUR_MS);
	const database = db;

	const hourlyStats = await database
		.select({
			modelId: modelHistory.modelId,
			usedMode: modelHistory.usedMode,
			logsCount: sql<number>`coalesce(sum(${modelHistory.logsCount}), 0)::int`,
			errorsCount: sql<number>`coalesce(sum(${modelHistory.errorsCount}), 0)::int`,
			clientErrorsCount: sql<number>`coalesce(sum(${modelHistory.clientErrorsCount}), 0)::int`,
			gatewayErrorsCount: sql<number>`coalesce(sum(${modelHistory.gatewayErrorsCount}), 0)::int`,
			upstreamErrorsCount: sql<number>`coalesce(sum(${modelHistory.upstreamErrorsCount}), 0)::int`,
			completedCount: sql<number>`coalesce(sum(${modelHistory.completedCount}), 0)::int`,
			lengthLimitCount: sql<number>`coalesce(sum(${modelHistory.lengthLimitCount}), 0)::int`,
			contentFilterCount: sql<number>`coalesce(sum(${modelHistory.contentFilterCount}), 0)::int`,
			toolCallsCount: sql<number>`coalesce(sum(${modelHistory.toolCallsCount}), 0)::int`,
			canceledCount: sql<number>`coalesce(sum(${modelHistory.canceledCount}), 0)::int`,
			unknownFinishCount: sql<number>`coalesce(sum(${modelHistory.unknownFinishCount}), 0)::int`,
			cachedCount: sql<number>`coalesce(sum(${modelHistory.cachedCount}), 0)::int`,
			totalInputTokens: sql<number>`coalesce(sum(${modelHistory.totalInputTokens}), 0)::bigint`,
			totalOutputTokens: sql<number>`coalesce(sum(${modelHistory.totalOutputTokens}), 0)::bigint`,
			totalTokens: sql<number>`coalesce(sum(${modelHistory.totalTokens}), 0)::bigint`,
			totalReasoningTokens: sql<number>`coalesce(sum(${modelHistory.totalReasoningTokens}), 0)::bigint`,
			totalCachedTokens: sql<number>`coalesce(sum(${modelHistory.totalCachedTokens}), 0)::bigint`,
			totalCacheWriteTokens: sql<number>`coalesce(sum(${modelHistory.totalCacheWriteTokens}), 0)::bigint`,
			totalDuration: sql<number>`coalesce(sum(${modelHistory.totalDuration}), 0)::bigint`,
			totalTimeToFirstToken: sql<number>`coalesce(sum(${modelHistory.totalTimeToFirstToken}), 0)::bigint`,
			totalTimeToFirstReasoningToken: sql<number>`coalesce(sum(${modelHistory.totalTimeToFirstReasoningToken}), 0)::bigint`,
			timeToFirstTokenCount: sql<number>`coalesce(sum(${modelHistory.timeToFirstTokenCount}), 0)::int`,
			timeToFirstReasoningTokenCount: sql<number>`coalesce(sum(${modelHistory.timeToFirstReasoningTokenCount}), 0)::int`,
			totalCost: sql<number>`coalesce(sum(cast(${modelHistory.totalCost} as double precision)), 0)`,
			totalInputCost: sql<number>`coalesce(sum(cast(${modelHistory.totalInputCost} as double precision)), 0)`,
			totalOutputCost: sql<number>`coalesce(sum(cast(${modelHistory.totalOutputCost} as double precision)), 0)`,
			totalCachedInputCost: sql<number>`coalesce(sum(cast(${modelHistory.totalCachedInputCost} as double precision)), 0)`,
			totalCacheWriteInputCost: sql<number>`coalesce(sum(cast(${modelHistory.totalCacheWriteInputCost} as double precision)), 0)`,
			serviceTierExplicitCount: sql<number>`coalesce(sum(${modelHistory.serviceTierExplicitCount}), 0)::int`,
			serviceTierImplicitCount: sql<number>`coalesce(sum(${modelHistory.serviceTierImplicitCount}), 0)::int`,
			serviceTierServedCount: sql<number>`coalesce(sum(${modelHistory.serviceTierServedCount}), 0)::int`,
			serviceTierUnconfirmedCount: sql<number>`coalesce(sum(${modelHistory.serviceTierUnconfirmedCount}), 0)::int`,
		})
		.from(modelHistory)
		.where(
			and(
				gte(modelHistory.minuteTimestamp, roundedHour),
				lt(modelHistory.minuteTimestamp, hourEnd),
			),
		)
		.groupBy(modelHistory.modelId, modelHistory.usedMode)
		.having(sql`sum(${modelHistory.logsCount}) > 0`);

	const historyValues = hourlyStats.map((row) => ({
		...row,
		hourTimestamp: roundedHour,
	}));
	const historyUpsert = buildHistoryUpsert(
		modelHistoryHourly,
		HISTORY_METRIC_COLUMNS,
	);
	for (let i = 0; i < historyValues.length; i += HISTORY_UPSERT_CHUNK_SIZE) {
		await database
			.insert(modelHistoryHourly)
			.values(historyValues.slice(i, i + HISTORY_UPSERT_CHUNK_SIZE))
			.onConflictDoUpdate({
				target: [
					modelHistoryHourly.modelId,
					modelHistoryHourly.hourTimestamp,
					modelHistoryHourly.usedMode,
				],
				...historyUpsert,
			});
	}
	const legacyModelIds = new Set(
		hourlyStats
			.filter((row) => row.usedMode === "unknown")
			.map((row) => row.modelId),
	);
	const replacedModelIds = [
		...new Set(
			hourlyStats
				.filter((row) => row.usedMode !== "unknown")
				.map((row) => row.modelId),
		),
	].filter((modelId) => !legacyModelIds.has(modelId));
	if (replacedModelIds.length > 0) {
		await database
			.delete(modelHistoryHourly)
			.where(
				and(
					eq(modelHistoryHourly.hourTimestamp, roundedHour),
					eq(modelHistoryHourly.usedMode, "unknown"),
					inArray(modelHistoryHourly.modelId, replacedModelIds),
				),
			);
	}
	const presentKeys = hourlyStats.map(
		(row) => `${row.modelId}|${row.usedMode}`,
	);
	await database
		.delete(modelHistoryHourly)
		.where(
			and(
				eq(modelHistoryHourly.hourTimestamp, roundedHour),
				presentKeys.length
					? notInArray(
							sql`concat(${modelHistoryHourly.modelId}, '|', ${modelHistoryHourly.usedMode})`,
							presentKeys,
						)
					: undefined,
			),
		);

	return {
		totalModels: new Set(hourlyStats.map((row) => row.modelId)).size,
	};
}

/**
 * Roll up one hour of model_provider_mapping_history (the 60 minute rows) into a
 * single model_provider_mapping_history_hourly row per mapping. Idempotent.
 * @param targetHour Any time within the hour to aggregate
 */
async function calculateMappingHistoryForHour(targetHour: Date) {
	const roundedHour = roundToHourStart(targetHour);
	const hourEnd = new Date(roundedHour.getTime() + ONE_HOUR_MS);
	const database = db;

	const hourlyPerformance = {} as Record<
		(typeof PERFORMANCE_COLUMNS)[number],
		SQL<number>
	>;
	for (const column of PERFORMANCE_COLUMNS) {
		hourlyPerformance[column] =
			sql`sum(${modelProviderMappingHistory[column]})`.mapWith(Number);
	}
	const hourlyStats = await database
		.select({
			modelProviderMappingId:
				modelProviderMappingHistory.modelProviderMappingId,
			...mappingHistoryLabels,
			...hourlyPerformance,
			usedMode: modelProviderMappingHistory.usedMode,
			logsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.logsCount}), 0)::int`,
			errorsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.errorsCount}), 0)::int`,
			clientErrorsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.clientErrorsCount}), 0)::int`,
			gatewayErrorsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.gatewayErrorsCount}), 0)::int`,
			upstreamErrorsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.upstreamErrorsCount}), 0)::int`,
			completedCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.completedCount}), 0)::int`,
			lengthLimitCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.lengthLimitCount}), 0)::int`,
			contentFilterCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.contentFilterCount}), 0)::int`,
			toolCallsCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.toolCallsCount}), 0)::int`,
			canceledCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.canceledCount}), 0)::int`,
			unknownFinishCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.unknownFinishCount}), 0)::int`,
			cachedCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.cachedCount}), 0)::int`,
			totalInputTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalInputTokens}), 0)::bigint`,
			totalOutputTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalOutputTokens}), 0)::bigint`,
			totalTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalTokens}), 0)::bigint`,
			totalReasoningTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalReasoningTokens}), 0)::bigint`,
			totalCachedTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalCachedTokens}), 0)::bigint`,
			totalCacheWriteTokens: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalCacheWriteTokens}), 0)::bigint`,
			totalDuration: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalDuration}), 0)::bigint`,
			totalTimeToFirstToken: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalTimeToFirstToken}), 0)::bigint`,
			totalTimeToFirstReasoningToken: sql<number>`coalesce(sum(${modelProviderMappingHistory.totalTimeToFirstReasoningToken}), 0)::bigint`,
			timeToFirstTokenCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.timeToFirstTokenCount}), 0)::int`,
			timeToFirstReasoningTokenCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.timeToFirstReasoningTokenCount}), 0)::int`,
			totalCost: sql<number>`coalesce(sum(cast(${modelProviderMappingHistory.totalCost} as double precision)), 0)`,
			totalInputCost: sql<number>`coalesce(sum(cast(${modelProviderMappingHistory.totalInputCost} as double precision)), 0)`,
			totalOutputCost: sql<number>`coalesce(sum(cast(${modelProviderMappingHistory.totalOutputCost} as double precision)), 0)`,
			totalCachedInputCost: sql<number>`coalesce(sum(cast(${modelProviderMappingHistory.totalCachedInputCost} as double precision)), 0)`,
			totalCacheWriteInputCost: sql<number>`coalesce(sum(cast(${modelProviderMappingHistory.totalCacheWriteInputCost} as double precision)), 0)`,
			serviceTierExplicitCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.serviceTierExplicitCount}), 0)::int`,
			serviceTierImplicitCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.serviceTierImplicitCount}), 0)::int`,
			serviceTierServedCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.serviceTierServedCount}), 0)::int`,
			serviceTierUnconfirmedCount: sql<number>`coalesce(sum(${modelProviderMappingHistory.serviceTierUnconfirmedCount}), 0)::int`,
		})
		.from(modelProviderMappingHistory)
		.where(
			and(
				gte(modelProviderMappingHistory.minuteTimestamp, roundedHour),
				lt(modelProviderMappingHistory.minuteTimestamp, hourEnd),
			),
		)
		.groupBy(
			modelProviderMappingHistory.modelProviderMappingId,
			modelProviderMappingHistory.usedMode,
		)
		.having(sql`sum(${modelProviderMappingHistory.logsCount}) > 0`);

	const historyValues = hourlyStats.map((row) => ({
		...row,
		hourTimestamp: roundedHour,
	}));
	const historyUpsert = buildHistoryUpsert(
		modelProviderMappingHistoryHourly,
		MAPPING_HOURLY_METRIC_COLUMNS,
	);
	for (let i = 0; i < historyValues.length; i += HISTORY_UPSERT_CHUNK_SIZE) {
		await database
			.insert(modelProviderMappingHistoryHourly)
			.values(historyValues.slice(i, i + HISTORY_UPSERT_CHUNK_SIZE))
			.onConflictDoUpdate({
				target: [
					modelProviderMappingHistoryHourly.modelProviderMappingId,
					modelProviderMappingHistoryHourly.hourTimestamp,
					modelProviderMappingHistoryHourly.usedMode,
				],
				...historyUpsert,
			});
	}
	const legacyMappingIds = new Set(
		hourlyStats
			.filter((row) => row.usedMode === "unknown")
			.map((row) => row.modelProviderMappingId),
	);
	const replacedMappingIds = [
		...new Set(
			hourlyStats
				.filter((row) => row.usedMode !== "unknown")
				.map((row) => row.modelProviderMappingId),
		),
	].filter((mappingId) => !legacyMappingIds.has(mappingId));
	if (replacedMappingIds.length > 0) {
		await database
			.delete(modelProviderMappingHistoryHourly)
			.where(
				and(
					eq(modelProviderMappingHistoryHourly.hourTimestamp, roundedHour),
					eq(modelProviderMappingHistoryHourly.usedMode, "unknown"),
					inArray(
						modelProviderMappingHistoryHourly.modelProviderMappingId,
						replacedMappingIds,
					),
				),
			);
	}
	const presentKeys = hourlyStats.map(
		(row) => `${row.modelProviderMappingId}|${row.usedMode}`,
	);
	await database
		.delete(modelProviderMappingHistoryHourly)
		.where(
			and(
				eq(modelProviderMappingHistoryHourly.hourTimestamp, roundedHour),
				presentKeys.length
					? notInArray(
							sql`concat(${modelProviderMappingHistoryHourly.modelProviderMappingId}, '|', ${modelProviderMappingHistoryHourly.usedMode})`,
							presentKeys,
						)
					: undefined,
			),
		);

	return {
		totalMappings: new Set(hourlyStats.map((row) => row.modelProviderMappingId))
			.size,
	};
}

/**
 * Roll up a single hour of minute history into the hourly summary tables, plus
 * the routing telemetry for that hour. Routing telemetry rides along here rather
 * than on its own schedule so it is covered by the same backfill pass.
 */
async function refreshHour(
	targetHour: Date,
	options: {
		diagnostics?: boolean;
		usage?: boolean;
		routing?: boolean;
		contentFilter?: boolean;
	} = {},
) {
	const finalized =
		Date.now() >= targetHour.getTime() + ONE_HOUR_MS + HOURLY_SETTLE_MS;
	const { mappingResult, modelResult } = await serializeBucket(
		`usage:${targetHour.getTime()}`,
		async () => {
			if (options.usage === false) {
				return { mappingResult: null, modelResult: null };
			}
			await beginProgress("hourly-usage", targetHour);
			const mappingResult = await calculateMappingHistoryForHour(targetHour);
			const modelResult = await calculateModelHistoryForHour(targetHour);
			const pending = await db
				.select()
				.from(aggregationProgress)
				.where(
					and(
						eq(aggregationProgress.job, "minute-usage"),
						gte(aggregationProgress.bucketTimestamp, targetHour),
						lt(
							aggregationProgress.bucketTimestamp,
							new Date(targetHour.getTime() + ONE_HOUR_MS),
						),
						isNull(aggregationProgress.finalizedAt),
					),
				)
				.limit(1);
			await recordProgress(
				"hourly-usage",
				targetHour,
				finalized && pending.length === 0,
			);
			return { mappingResult, modelResult };
		},
	);
	if (options.diagnostics === false || targetHour < getLogRetentionCutoff()) {
		return {
			mappingResult,
			modelResult,
			routingResult: null,
			contentFilterResult: null,
		};
	}
	// Routing telemetry is diagnostic, and it reads `log` rather than the minute
	// history the two rollups above are built from. A failure in it must not cost
	// us the hour's usage and cost stats, so it is logged and skipped instead of
	// propagating. Unfinalized progress makes the next recovery pass retry it.
	let routingResult: Awaited<
		ReturnType<typeof calculateRoutingTelemetryForHour>
	> | null = null;
	try {
		if (options.routing !== false) {
			await beginProgress("routing", targetHour);
			routingResult = await calculateRoutingTelemetryForHour(targetHour);
			await recordProgress("routing", targetHour, finalized);
		}
	} catch (error) {
		logger.error(
			`Error calculating routing telemetry for ${targetHour.toISOString()}:`,
			error as Error,
		);
	}
	// Same posture: a diagnostic rollup over `log` that must never cost the hour
	// its usage stats.
	let contentFilterResult: Awaited<
		ReturnType<typeof calculateContentFilterStatsForHour>
	> | null = null;
	try {
		if (options.contentFilter !== false) {
			await beginProgress("content-filter", targetHour);
			contentFilterResult =
				await calculateContentFilterStatsForHour(targetHour);
			await calculateContentFilterErrorStatsForHour(targetHour);
			await recordProgress("content-filter", targetHour, finalized);
		}
	} catch (error) {
		logger.error(
			`Error calculating content filter stats for ${targetHour.toISOString()}:`,
			error as Error,
		);
	}
	return { mappingResult, modelResult, routingResult, contentFilterResult };
}

function calculateHistoryForHour(
	targetHour: Date,
	options: Parameters<typeof refreshHour>[1] = {},
) {
	return serializeBucket(`hour:${targetHour.getTime()}`, () =>
		refreshHour(targetHour, options),
	);
}

// A closed hour keeps being rolled up until this long after it ends, so logs
// still being inserted from the queue are counted, then once more and never
// again. Persisted progress also skips finalized work after a restart.
const HOURLY_SETTLE_MS = 5 * 60 * 1000;

/**
 * Calculate the hourly summary for the previous (now-complete) hour until it
 * settles, and refresh the current in-progress hour so dashboards see recent
 * data without waiting for the hour to close. Called once per minutely tick.
 */
export async function calculateHourlyHistory() {
	const currentHourStart = getCurrentHourStart();
	const previousHourStart = new Date(currentHourStart.getTime() - ONE_HOUR_MS);

	try {
		const progress = await db
			.select()
			.from(aggregationProgress)
			.where(
				and(
					inArray(aggregationProgress.job, [
						"hourly-usage",
						"routing",
						"content-filter",
					] satisfies AggregationJob[]),
					inArray(aggregationProgress.bucketTimestamp, [
						previousHourStart,
						currentHourStart,
					]),
				),
			);
		const row = (job: AggregationJob, bucket: Date) =>
			progress.find(
				(entry) =>
					entry.job === job &&
					entry.bucketTimestamp.getTime() === bucket.getTime(),
			);
		const done = (job: AggregationJob) =>
			Boolean(row(job, previousHourStart)?.finalizedAt);
		const now = Date.now();
		// The closed hour's diagnostics rescan its `log` rows, so run them once,
		// after the settle window, instead of every minute until then. Until then
		// the hour keeps its last in-progress snapshot.
		const settled = now >= currentHourStart.getTime() + HOURLY_SETTLE_MS;
		await calculateHistoryForHour(previousHourStart, {
			usage: !done("hourly-usage"),
			routing: settled && !done("routing"),
			contentFilter: settled && !done("content-filter"),
		});
		// Throttle on the persisted refresh time, so a restart or a second
		// replica does not rescan the in-progress hour early.
		const lastDiagnostics = Math.min(
			row("routing", currentHourStart)?.refreshedAt?.getTime() ?? 0,
			row("content-filter", currentHourStart)?.refreshedAt?.getTime() ?? 0,
		);
		await calculateHistoryForHour(currentHourStart, {
			diagnostics:
				now - lastDiagnostics >= CURRENT_HOUR_DIAGNOSTICS_INTERVAL_MS,
		});

		logger.debug(
			`Recorded hourly history for ${previousHourStart.toISOString()} and ${currentHourStart.toISOString()}`,
		);
	} catch (error) {
		logger.error("Error calculating hourly history:", error as Error);
		throw error;
	}
}

/** Runs one hour's rollup; resolves false when it cannot run now. */
export type HourlyRollupGuard = (
	work: () => Promise<unknown>,
) => Promise<boolean>;

const runNow: HourlyRollupGuard = async (work) => {
	await work();
	return true;
};

/** Recover individual buckets; current refreshes never serve as a watermark. */
export async function backfillHourlyHistoryIfNeeded(
	maxBuckets = HOURLY_BACKFILL_MAX_ITERATIONS,
	guard: HourlyRollupGuard = runNow,
) {
	const cutoff = getModelHistoryRetentionCutoff();
	const [mapping, models, progress] = await Promise.all([
		db
			.select({ timestamp: modelProviderMappingHistory.minuteTimestamp })
			.from(modelProviderMappingHistory)
			.where(gte(modelProviderMappingHistory.minuteTimestamp, cutoff))
			.orderBy(asc(modelProviderMappingHistory.minuteTimestamp))
			.limit(1),
		db
			.select({ timestamp: modelHistory.minuteTimestamp })
			.from(modelHistory)
			.where(gte(modelHistory.minuteTimestamp, cutoff))
			.orderBy(asc(modelHistory.minuteTimestamp))
			.limit(1),
		db
			.select()
			.from(aggregationProgress)
			.where(
				and(
					// Keep the finalized hour even after its first minutes expire.
					gte(aggregationProgress.bucketTimestamp, roundToHourStart(cutoff)),
					ne(aggregationProgress.job, EXACT_LAYOUT_JOB),
					or(
						ne(aggregationProgress.job, "minute-usage"),
						gte(aggregationProgress.bucketTimestamp, cutoff),
					),
				),
			),
	]);
	const sources = [
		mapping[0]?.timestamp,
		models[0]?.timestamp,
		...progress
			.filter((row) => row.job === "minute-usage")
			.map((row) => row.bucketTimestamp),
	].filter((date): date is Date => date !== undefined);
	if (!sources.length) {
		return true;
	}
	const start = roundToHourStart(
		new Date(Math.min(...sources.map((date) => date.getTime()))),
	);
	const end = getCurrentHourStart().getTime() - ONE_HOUR_MS;
	const done = new Set(
		progress
			.filter((row) => row.finalizedAt)
			.map((row) => `${row.job}:${row.bucketTimestamp.getTime()}`),
	);
	// Adopt legacy completed hours once; sparse periods rely only on progress.
	const legacyHours = async (
		table:
			| typeof modelHistoryHourly
			| typeof modelProviderMappingHistoryHourly
			| typeof routingElectionHourly,
	) => {
		const rows = await db
			.select({
				timestamp: sql<Date>`candidate.timestamp`.mapWith(table.hourTimestamp),
			})
			.from(
				sql`generate_series(${formatUTCTimestamp(start)}::timestamp, ${formatUTCTimestamp(new Date(end))}::timestamp, interval '1 hour') candidate(timestamp)`,
			)
			.where(
				sql`exists (select 1 from ${table} where ${table.hourTimestamp} = candidate.timestamp)`,
			);
		return new Set(rows.map((row) => row.timestamp.getTime()));
	};
	const [legacyModels, legacyMappings, legacyRouting] = await Promise.all([
		legacyHours(modelHistoryHourly),
		legacyHours(modelProviderMappingHistoryHourly),
		legacyHours(routingElectionHourly),
	]);
	const known = new Set(
		progress.map((row) => `${row.job}:${row.bucketTimestamp.getTime()}`),
	);
	const hours: number[] = [];
	for (let ms = start.getTime(); ms <= end; ms += ONE_HOUR_MS) {
		hours.push(ms);
		const finalized = ms + ONE_HOUR_MS + HOURLY_SETTLE_MS <= Date.now();
		if (
			finalized &&
			!known.has(`hourly-usage:${ms}`) &&
			legacyModels.has(ms) &&
			legacyMappings.has(ms)
		) {
			await recordProgress("hourly-usage", new Date(ms), true);
			done.add(`hourly-usage:${ms}`);
		}
		if (
			finalized &&
			ms >= getLogRetentionCutoff().getTime() &&
			!known.has(`routing:${ms}`) &&
			legacyRouting.has(ms)
		) {
			await recordProgress("routing", new Date(ms), true);
			done.add(`routing:${ms}`);
		}
	}
	// Failed diagnostics must not exhaust the budget before missing usage.
	hours.sort((a, b) => {
		const priority =
			Number(done.has(`hourly-usage:${a}`)) -
			Number(done.has(`hourly-usage:${b}`));
		return priority || a - b;
	});
	let computed = 0;
	let usageComplete = true;
	for (const ms of hours) {
		const usage = !done.has(`hourly-usage:${ms}`);
		// An unsettled hour's diagnostics wait for the minutely pass to run them
		// once, so a restart does not rescan it early.
		const diagnostics =
			ms >= getLogRetentionCutoff().getTime() &&
			ms + ONE_HOUR_MS + HOURLY_SETTLE_MS <= Date.now();
		const routing = diagnostics && !done.has(`routing:${ms}`);
		const contentFilter = diagnostics && !done.has(`content-filter:${ms}`);
		if (!usage && !routing && !contentFilter) {
			continue;
		}
		if (computed >= maxBuckets) {
			return false;
		}
		// A pending minute means recovery was capped or failed. Do not finalize
		// the containing hour until the minute recovery has repaired it.
		const pending = progress.some(
			(row) =>
				row.job === "minute-usage" &&
				!row.finalizedAt &&
				row.bucketTimestamp.getTime() >= ms &&
				row.bucketTimestamp.getTime() < ms + ONE_HOUR_MS,
		);
		if (pending && ms + ONE_HOUR_MS + HOURLY_SETTLE_MS <= Date.now()) {
			usageComplete = false;
			continue;
		}
		const ran = await guard(() =>
			calculateHistoryForHour(new Date(ms), {
				usage,
				diagnostics,
				routing,
				contentFilter,
			}),
		);
		if (!ran) {
			// Another replica holds the hour; retry on the next pass.
			return false;
		}
		computed++;
	}
	return usageComplete;
}

/**
 * Roll up the last hour of model_provider_mapping_history into unweighted
 * counters on `provider`, `model`, and `modelProviderMapping`. Used for
 * admin/UI displays only — routing decisions no longer read these columns
 * (the gateway aggregates from history on-demand using per-project tier
 * weights, see packages/db/src/provider-metrics-history.ts).
 */
const STATS_ROLLUP_WINDOW_MINUTES = 60;

interface RollingStats {
	totalLogs: number;
	totalErrors: number;
	totalClientErrors: number;
	totalGatewayErrors: number;
	totalUpstreamErrors: number;
	totalCached: number;
}

// The rolling counters are rewritten for every catalogue row each minute, but
// most of them are idle and unchanged. An update that writes identical values
// still produces a new tuple version plus index entries on tables the gateway
// reads for every request, so only touch rows whose counters moved. Nothing
// reads model or mapping `statsUpdatedAt` for freshness; the provider rows
// (which the health notifier does read) are left on their unconditional path.
function rollingStatsChanged(
	table: {
		logsCount: Column;
		errorsCount: Column;
		clientErrorsCount: Column;
		gatewayErrorsCount: Column;
		upstreamErrorsCount: Column;
		cachedCount: Column;
	},
	stats: RollingStats,
): SQL {
	return sql`(${table.logsCount}, ${table.errorsCount}, ${table.clientErrorsCount}, ${table.gatewayErrorsCount}, ${table.upstreamErrorsCount}, ${table.cachedCount}) is distinct from (${stats.totalLogs}::int, ${stats.totalErrors}::int, ${stats.totalClientErrors}::int, ${stats.totalGatewayErrors}::int, ${stats.totalUpstreamErrors}::int, ${stats.totalCached}::int)`;
}

const ROLLING_STATS_UPDATE_CHUNK_SIZE = 1000;

const ROLLING_STATS_COLUMNS = [
	["logsCount", "logs"],
	["errorsCount", "errors"],
	["clientErrorsCount", "client_errors"],
	["gatewayErrorsCount", "gateway_errors"],
	["upstreamErrorsCount", "upstream_errors"],
	["cachedCount", "cached"],
] as const;

async function updateRollingStats(
	table: typeof provider | typeof model | typeof modelProviderMapping,
	rows: Array<[string, RollingStats]>,
	onlyChanged: boolean,
	updatedAt: Date,
): Promise<void> {
	const timestamp = sql`${formatUTCTimestamp(updatedAt)}::timestamp`;
	const assignments = sql.join(
		ROLLING_STATS_COLUMNS.map(
			([key, alias]) =>
				sql`${sql.identifier(table[key].name)} = v.${sql.identifier(alias)}`,
		),
		sql`, `,
	);
	const changed = onlyChanged
		? sql` and (${sql.join(
				ROLLING_STATS_COLUMNS.map(([key]) => table[key]),
				sql`, `,
			)}) is distinct from (${sql.join(
				ROLLING_STATS_COLUMNS.map(
					([, alias]) => sql`v.${sql.identifier(alias)}`,
				),
				sql`, `,
			)})`
		: sql``;
	const sortedRows = [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (
		let offset = 0;
		offset < sortedRows.length;
		offset += ROLLING_STATS_UPDATE_CHUNK_SIZE
	) {
		const values = sql.join(
			sortedRows
				.slice(offset, offset + ROLLING_STATS_UPDATE_CHUNK_SIZE)
				.map(
					([id, stats]) =>
						sql`(${id}::text, ${stats.totalLogs}::int, ${stats.totalErrors}::int, ${stats.totalClientErrors}::int, ${stats.totalGatewayErrors}::int, ${stats.totalUpstreamErrors}::int, ${stats.totalCached}::int)`,
				),
			sql`, `,
		);
		await db.execute(
			sql`update ${table} set ${assignments}, ${sql.identifier(table.statsUpdatedAt.name)} = ${timestamp}, ${sql.identifier(table.updatedAt.name)} = ${timestamp} from (values ${values}) as v(id, logs, errors, client_errors, gateway_errors, upstream_errors, cached) where ${table.id} = v.id${changed}`,
		);
	}
}

export async function calculateAggregatedStatistics() {
	logger.debug("Starting aggregated statistics calculation...");

	try {
		const database = db;
		const now = new Date();
		const minuteMs = 60 * 1000;
		const windowMs = STATS_ROLLUP_WINDOW_MINUTES * minuteMs;
		const oneHourAgo = new Date(now.getTime() - windowMs);
		// Provider and model totals sum across mappings, so they skip rows whose
		// requests a legacy root row also counts; per-mapping totals keep them.
		const countedOnce = countMappingHistoryOnce(
			modelProviderMappingHistory,
			modelProviderMappingHistory.minuteTimestamp,
		);
		const sumOnce = (column: Column) =>
			sql<number>`coalesce(sum(case when ${countedOnce} then ${column} else 0 end), 0)::bigint`;

		const mappingAggregates = await database
			.select({
				modelProviderMappingId:
					modelProviderMappingHistory.modelProviderMappingId,
				...mappingHistoryLabels,
				totalLogs:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.logsCount}), 0)::bigint`.as(
						"total_logs",
					),
				totalErrors:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.errorsCount}), 0)::bigint`.as(
						"total_errors",
					),
				totalClientErrors:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.clientErrorsCount}), 0)::bigint`.as(
						"total_client_errors",
					),
				totalGatewayErrors:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.gatewayErrorsCount}), 0)::bigint`.as(
						"total_gateway_errors",
					),
				totalUpstreamErrors:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.upstreamErrorsCount}), 0)::bigint`.as(
						"total_upstream_errors",
					),
				totalCached:
					sql<number>`coalesce(sum(${modelProviderMappingHistory.cachedCount}), 0)::bigint`.as(
						"total_cached",
					),
				onceLogs: sumOnce(modelProviderMappingHistory.logsCount).as(
					"once_logs",
				),
				onceErrors: sumOnce(modelProviderMappingHistory.errorsCount).as(
					"once_errors",
				),
				onceClientErrors: sumOnce(
					modelProviderMappingHistory.clientErrorsCount,
				).as("once_client_errors"),
				onceGatewayErrors: sumOnce(
					modelProviderMappingHistory.gatewayErrorsCount,
				).as("once_gateway_errors"),
				onceUpstreamErrors: sumOnce(
					modelProviderMappingHistory.upstreamErrorsCount,
				).as("once_upstream_errors"),
				onceCached: sumOnce(modelProviderMappingHistory.cachedCount).as(
					"once_cached",
				),
			})
			.from(modelProviderMappingHistory)
			.where(
				and(
					gte(modelProviderMappingHistory.minuteTimestamp, oneHourAgo),
					// BYOK failures reflect the customer's key, not the provider.
					eq(modelProviderMappingHistory.usedMode, "credits"),
				),
			)
			.groupBy(modelProviderMappingHistory.modelProviderMappingId);

		interface RollupAgg {
			totalLogs: number;
			totalErrors: number;
			totalClientErrors: number;
			totalGatewayErrors: number;
			totalUpstreamErrors: number;
			totalCached: number;
		}

		const providerMap = new Map<string, RollupAgg>();
		const modelMap = new Map<string, RollupAgg>();

		const addToRollup = (
			target: Map<string, RollupAgg>,
			key: string,
			totalLogs: number,
			totalErrors: number,
			totalClientErrors: number,
			totalGatewayErrors: number,
			totalUpstreamErrors: number,
			totalCached: number,
		) => {
			let agg = target.get(key);
			if (!agg) {
				agg = {
					totalLogs: 0,
					totalErrors: 0,
					totalClientErrors: 0,
					totalGatewayErrors: 0,
					totalUpstreamErrors: 0,
					totalCached: 0,
				};
				target.set(key, agg);
			}
			agg.totalLogs += totalLogs;
			agg.totalErrors += totalErrors;
			agg.totalClientErrors += totalClientErrors;
			agg.totalGatewayErrors += totalGatewayErrors;
			agg.totalUpstreamErrors += totalUpstreamErrors;
			agg.totalCached += totalCached;
		};

		for (const row of mappingAggregates) {
			const totalLogs = Number(row.onceLogs ?? 0);
			const totalErrors = Number(row.onceErrors ?? 0);
			const totalClientErrors = Number(row.onceClientErrors ?? 0);
			const totalGatewayErrors = Number(row.onceGatewayErrors ?? 0);
			const totalUpstreamErrors = Number(row.onceUpstreamErrors ?? 0);
			const totalCached = Number(row.onceCached ?? 0);

			if (row.providerId) {
				addToRollup(
					providerMap,
					row.providerId,
					totalLogs,
					totalErrors,
					totalClientErrors,
					totalGatewayErrors,
					totalUpstreamErrors,
					totalCached,
				);
			}
			if (row.modelId) {
				addToRollup(
					modelMap,
					row.modelId,
					totalLogs,
					totalErrors,
					totalClientErrors,
					totalGatewayErrors,
					totalUpstreamErrors,
					totalCached,
				);
			}
		}

		await updateRollingStats(provider, [...providerMap], false, new Date());

		logger.debug(`Updated statistics for ${providerMap.size} providers`);

		await updateRollingStats(model, [...modelMap], true, new Date());

		logger.debug(`Updated statistics for ${modelMap.size} models`);

		const mappingRows: Array<[string, RollingStats]> = [];
		for (const row of mappingAggregates) {
			const mappingId = row.modelProviderMappingId;
			if (!mappingId) {
				continue;
			}
			mappingRows.push([
				mappingId,
				{
					totalLogs: Number(row.totalLogs ?? 0),
					totalErrors: Number(row.totalErrors ?? 0),
					totalClientErrors: Number(row.totalClientErrors ?? 0),
					totalGatewayErrors: Number(row.totalGatewayErrors ?? 0),
					totalUpstreamErrors: Number(row.totalUpstreamErrors ?? 0),
					totalCached: Number(row.totalCached ?? 0),
				},
			]);
		}
		await updateRollingStats(
			modelProviderMapping,
			mappingRows,
			true,
			new Date(),
		);
		const mappingUpdateCount = mappingRows.length;

		const idle: RollingStats = {
			totalLogs: 0,
			totalErrors: 0,
			totalClientErrors: 0,
			totalGatewayErrors: 0,
			totalUpstreamErrors: 0,
			totalCached: 0,
		};
		for (const [table, ids] of [
			[
				modelProviderMapping,
				mappingAggregates.map((row) => row.modelProviderMappingId),
			],
			[model, [...modelMap.keys()]],
			[provider, [...providerMap.keys()]],
		] as const) {
			await database
				.update(table)
				.set({
					logsCount: 0,
					errorsCount: 0,
					clientErrorsCount: 0,
					gatewayErrorsCount: 0,
					upstreamErrorsCount: 0,
					cachedCount: 0,
					statsUpdatedAt: now,
					updatedAt: now,
				})
				.where(
					and(
						eq(table.status, "active"),
						ids.length ? notInArray(table.id, [...ids]) : undefined,
						rollingStatsChanged(table, idle),
					),
				);
		}

		logger.debug(
			`Updated statistics for ${mappingUpdateCount} model-provider mappings`,
		);
		logger.debug("Aggregated statistics calculation completed successfully");
	} catch (error) {
		logger.error("Error calculating aggregated statistics:", error as Error);
		throw error;
	}
}
