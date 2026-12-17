import { redisClient } from "@llmgateway/cache";
import {
	type AnyColumn,
	type SQL,
	getTableColumns,
	db,
	log,
	projectHourlyStats,
	projectHourlyModelStats,
	projectHourlySourceStats,
	projectHourlySourceModelStats,
	projectHourlyRoutingStats,
	projectHourlyWebSearchStats,
	apiKeyHourlyStats,
	apiKeyHourlyModelStats,
	apiKeyHourlySourceStats,
	providerKeyHourlyStats,
	apiKey,
	sql,
	and,
	isNull,
	isNotNull,
	eq,
	gt,
	inArray,
	or,
	chatBudgetHold,
	exists,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { excludeGatewayContentFilterBlocks } from "./log-filters.js";

// Configuration for project stats refresh interval (defaults to 60 seconds)
export const PROJECT_STATS_REFRESH_INTERVAL_SECONDS =
	Number(process.env.PROJECT_STATS_REFRESH_INTERVAL_SECONDS) || 60;

/**
 * Format a JS Date as a UTC timestamp string (YYYY-MM-DD HH:MM:SS).
 * Avoids the pg driver's local-timezone interpretation of `timestamp without timezone`
 * by keeping timestamps as strings and casting via `::timestamp` in SQL.
 */
export function formatUTCTimestamp(date: Date): string {
	return date.toISOString().slice(0, 19).replace("T", " ");
}

const ONE_HOUR_MS = 60 * 60 * 1000;

function getCurrentHourStartDate(): Date {
	const now = new Date();
	return new Date(
		Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate(),
			now.getUTCHours(),
		),
	);
}

/**
 * Get the current hour start as a UTC timestamp string
 */
function getCurrentHourStart(): string {
	return formatUTCTimestamp(getCurrentHourStartDate());
}

/**
 * SUM of a money column in double precision. Never `SUM(<real column>)` — that
 * accumulates in float4 and loses cents long before the hour is over.
 */
function sumLogMoney(column: AnyColumn, alias: string) {
	return sql<number>`coalesce(sum(cast(${column} as double precision)), 0)`.as(
		alias,
	);
}

/**
 * Gateway margin earned on platform-paid Airside traffic: SUM(cost * the
 * margin percent snapshotted onto the log row at request time). BYOK requests
 * pay the provider directly, cache hits incur no second provider charge, and
 * rows without a snapshot contribute nothing.
 * Only the provider-keyed stats tables carry this column, so it is not part of
 * getBaseAggregationFields().
 */
export function providerMarginAmountField() {
	return sql<number>`coalesce(sum(case when ${log.usedMode} = 'credits' and ${log.cached} is not true then cast(${log.cost} as double precision) * ${log.providerMarginPercent} else 0 end), 0)`.as(
		"providerMarginAmount",
	);
}

/**
 * Aggregation select fields shared by every stats table, excluding the
 * denormalized per-mode pairs. The global stats tables key on `used_mode`
 * directly (see globalModelStats) and so only need these.
 */
export function getBaseAggregationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		errorCount:
			sql<number>`sum(case when ${log.hasError} = true then 1 else 0 end)::int`.as(
				"errorCount",
			),
		cacheCount:
			sql<number>`sum(case when ${log.cached} = true then 1 else 0 end)::int`.as(
				"cacheCount",
			),
		streamedCount:
			sql<number>`sum(case when ${log.streamed} = true then 1 else 0 end)::int`.as(
				"streamedCount",
			),
		nonStreamedCount:
			sql<number>`sum(case when ${log.streamed} = false or ${log.streamed} is null then 1 else 0 end)::int`.as(
				"nonStreamedCount",
			),
		// Unified finish reason counts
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
		// Error type counts
		clientErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
				"clientErrorCount",
			),
		gatewayErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
				"gatewayErrorCount",
			),
		upstreamErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
				"upstreamErrorCount",
			),
		// Token counts
		inputTokens:
			sql<string>`coalesce(sum(cast(${log.promptTokens} as numeric)), 0)`.as(
				"inputTokens",
			),
		outputTokens:
			sql<string>`coalesce(sum(cast(${log.completionTokens} as numeric)), 0)`.as(
				"outputTokens",
			),
		totalTokens:
			sql<string>`coalesce(sum(cast(${log.totalTokens} as numeric)), 0)`.as(
				"totalTokens",
			),
		reasoningTokens:
			sql<string>`coalesce(sum(cast(${log.reasoningTokens} as numeric)), 0)`.as(
				"reasoningTokens",
			),
		cachedTokens:
			sql<string>`coalesce(sum(cast(${log.cachedTokens} as numeric)), 0)`.as(
				"cachedTokens",
			),
		cacheWriteTokens:
			sql<string>`coalesce(sum(cast(${log.cacheWriteTokens} as numeric)), 0)`.as(
				"cacheWriteTokens",
			),
		// Costs. `log.cost` and friends are float4, and Postgres accumulates
		// SUM(real) in float4 too — a busy hour is tens of thousands of rows, so the
		// running sum runs out of its ~7 significant digits and the bucket is stored
		// already-wrong. Casting to double precision first keeps the accumulation
		// accurate; the target column is still float4, so only the final value is
		// rounded rather than every partial sum along the way.
		cost: sumLogMoney(log.cost, "cost"),
		inputCost: sumLogMoney(log.inputCost, "inputCost"),
		outputCost: sumLogMoney(log.outputCost, "outputCost"),
		requestCost: sumLogMoney(log.requestCost, "requestCost"),
		webSearchCost: sumLogMoney(log.webSearchCost, "webSearchCost"),
		dataStorageCost: sumLogMoney(log.dataStorageCost, "dataStorageCost"),
		// Slightly overstated when a discount excludes web search: the
		// full-price search fee in `cost` is grossed up too.
		discountSavings: sql<number>`coalesce(
			sum(
				case
					when ${log.discount} > 0 and ${log.discount} < 1
					then cast(${log.cost} as double precision) * ${log.discount} / (1 - ${log.discount})
					else 0
				end
			),
			0
		)`.as("discountSavings"),
		imageInputCost: sumLogMoney(log.imageInputCost, "imageInputCost"),
		imageOutputCost: sumLogMoney(log.imageOutputCost, "imageOutputCost"),
		audioInputCost: sumLogMoney(log.audioInputCost, "audioInputCost"),
		audioOutputCost: sumLogMoney(log.audioOutputCost, "audioOutputCost"),
		videoOutputCost: sumLogMoney(log.videoOutputCost, "videoOutputCost"),
		cachedInputCost: sumLogMoney(log.cachedInputCost, "cachedInputCost"),
		cacheWriteInputCost: sumLogMoney(
			log.cacheWriteInputCost,
			"cacheWriteInputCost",
		),
	};
}

/**
 * Common aggregation select fields for the project/api-key hourly stats
 * tables, which carry the credits/BYOK split as denormalized column pairs.
 */
export function getCommonAggregationFields() {
	return {
		...getBaseAggregationFields(),
		// Latency. Sums plus their own sample counts, so the `accumulate` upsert
		// can add slices together — an average cannot be composed that way.
		// `sum(integer)` accumulates in bigint, so unlike the money columns there
		// is no float drift to guard against; the result is cast to bigint rather
		// than int because `::int` raises "integer out of range" once a busy
		// project-hour passes 2.1e9 ms instead of saturating.
		// Gateway content filter blocks never reach the provider, so their 0 ms
		// would drag the average down; they still count as requests.
		totalDuration:
			sql<number>`coalesce(sum(${log.duration}) filter (where ${excludeGatewayContentFilterBlocks()}), 0)::bigint`.as(
				"totalDuration",
			),
		// `log.duration` is NOT NULL, so this counts every request but those
		// blocks. It exists so buckets aggregated before these columns can be told
		// apart from buckets that genuinely averaged 0 ms.
		durationCount:
			sql<number>`(count(${log.duration}) filter (where ${excludeGatewayContentFilterBlocks()}))::int`.as(
				"durationCount",
			),
		// `count` skips nulls, and only streamed, non-cached, successful requests
		// record a first-token time, so each TTFT average divides by its own
		// samples. The reasoning pair is carried too so `avgEffectiveTtft` can
		// prefer it, exactly as it does for the model history tables.
		totalTimeToFirstToken:
			sql<number>`coalesce(sum(${log.timeToFirstToken}), 0)::bigint`.as(
				"totalTimeToFirstToken",
			),
		timeToFirstTokenCount: sql<number>`count(${log.timeToFirstToken})::int`.as(
			"timeToFirstTokenCount",
		),
		totalTimeToFirstReasoningToken:
			sql<number>`coalesce(sum(${log.timeToFirstReasoningToken}), 0)::bigint`.as(
				"totalTimeToFirstReasoningToken",
			),
		timeToFirstReasoningTokenCount:
			sql<number>`count(${log.timeToFirstReasoningToken})::int`.as(
				"timeToFirstReasoningTokenCount",
			),
		// Per-mode breakdowns
		creditsRequestCount:
			sql<number>`sum(case when ${log.usedMode} = 'credits' then 1 else 0 end)::int`.as(
				"creditsRequestCount",
			),
		apiKeysRequestCount:
			sql<number>`sum(case when ${log.usedMode} = 'api-keys' then 1 else 0 end)::int`.as(
				"apiKeysRequestCount",
			),
		creditsCost:
			sql<number>`coalesce(sum(case when ${log.usedMode} = 'credits' then cast(${log.cost} as double precision) else 0 end), 0)`.as(
				"creditsCost",
			),
		apiKeysCost:
			sql<number>`coalesce(sum(case when ${log.usedMode} = 'api-keys' then cast(${log.cost} as double precision) else 0 end), 0)`.as(
				"apiKeysCost",
			),
		creditsDataStorageCost:
			sql<number>`coalesce(sum(case when ${log.usedMode} = 'credits' then cast(${log.dataStorageCost} as double precision) else 0 end), 0)`.as(
				"creditsDataStorageCost",
			),
		apiKeysDataStorageCost:
			sql<number>`coalesce(sum(case when ${log.usedMode} = 'api-keys' then cast(${log.dataStorageCost} as double precision) else 0 end), 0)`.as(
				"apiKeysDataStorageCost",
			),
	};
}

/**
 * BYOK subset of the error and latency fields, carried by the project and
 * API key hourly (model) stats so every metric can be split by billing mode.
 */
export function getApiKeysModeFields() {
	const byok = sql`${log.usedMode} = 'api-keys'`;
	const errors = (reason: string, alias: string) =>
		sql<number>`sum(case when ${byok} and ${log.unifiedFinishReason} = ${reason} then 1 else 0 end)::int`.as(
			alias,
		);
	const total = (column: AnyColumn, alias: string) =>
		sql<number>`coalesce(sum(${column}) filter (where ${byok}), 0)::bigint`.as(
			alias,
		);
	const samples = (column: AnyColumn, alias: string) =>
		sql<number>`(count(${column}) filter (where ${byok}))::int`.as(alias);
	return {
		apiKeysClientErrorCount: errors("client_error", "apiKeysClientErrorCount"),
		apiKeysGatewayErrorCount: errors(
			"gateway_error",
			"apiKeysGatewayErrorCount",
		),
		apiKeysUpstreamErrorCount: errors(
			"upstream_error",
			"apiKeysUpstreamErrorCount",
		),
		apiKeysTotalDuration:
			sql<number>`coalesce(sum(${log.duration}) filter (where ${byok} and ${excludeGatewayContentFilterBlocks()}), 0)::bigint`.as(
				"apiKeysTotalDuration",
			),
		apiKeysDurationCount:
			sql<number>`(count(${log.duration}) filter (where ${byok} and ${excludeGatewayContentFilterBlocks()}))::int`.as(
				"apiKeysDurationCount",
			),
		apiKeysTotalTimeToFirstToken: total(
			log.timeToFirstToken,
			"apiKeysTotalTimeToFirstToken",
		),
		apiKeysTimeToFirstTokenCount: samples(
			log.timeToFirstToken,
			"apiKeysTimeToFirstTokenCount",
		),
		apiKeysTotalTimeToFirstReasoningToken: total(
			log.timeToFirstReasoningToken,
			"apiKeysTotalTimeToFirstReasoningToken",
		),
		apiKeysTimeToFirstReasoningTokenCount: samples(
			log.timeToFirstReasoningToken,
			"apiKeysTimeToFirstReasoningTokenCount",
		),
	};
}

/** Aggregation fields of the four tenant tables the BYOK split lives on. */
function getTenantAggregationFields() {
	return { ...getCommonAggregationFields(), ...getApiKeysModeFields() };
}

// Bound aggregation working sets and keep wide INSERTs below the parameter limit.
const STATS_READ_BATCH_SIZE = 100;
const STATS_WRITE_BATCH_SIZE = 500;

/**
 * Slice of an hour's logs to aggregate. Bounds are half-open UTC timestamp
 * strings; `accumulate` adds the slice onto the stored buckets instead of
 * replacing them, which is only correct when no other pass covered the slice.
 */
interface LogWindow {
	since?: string;
	until?: string;
	accumulate?: boolean;
}

function hourLogWindow(hourTimestamp: string, window: LogWindow) {
	return and(
		sql`${log.createdAt} >= ${hourTimestamp}::timestamp`,
		sql`${log.createdAt} < ${hourTimestamp}::timestamp + interval '1 hour'`,
		window.since
			? sql`${log.createdAt} >= ${window.since}::timestamp`
			: undefined,
		window.until
			? sql`${log.createdAt} < ${window.until}::timestamp`
			: undefined,
	);
}

function statsUpdate(
	columns: Record<string, AnyColumn>,
	fields: Record<string, unknown>,
	skipUnchanged = true,
	accumulate = false,
) {
	const set: Record<string, SQL> = {};
	const existing: AnyColumn[] = [];
	const incoming: SQL[] = [];
	for (const key of Object.keys(fields)) {
		const excluded = sql`excluded.${sql.identifier(columns[key].name)}`;
		set[key] = accumulate ? sql`${columns[key]} + ${excluded}` : excluded;
		existing.push(columns[key]);
		incoming.push(excluded);
	}
	return {
		set: { ...set, updatedAt: new Date() },
		setWhere:
			skipUnchanged && !accumulate
				? sql`row(${sql.join(existing, sql`, `)}) is distinct from row(${sql.join(incoming, sql`, `)})`
				: undefined,
	};
}

/**
 * Calculate hourly statistics for a batch of projects.
 * hourTimestamp is a UTC string (YYYY-MM-DD HH:MM:SS) to avoid JS Date timezone issues.
 */
async function recalculateProjectHourlyStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({ projectId: log.projectId, ...getTenantAggregationFields() })
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
			),
		)
		.groupBy(log.projectId);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(projectHourlyStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlyStats.projectId,
					projectHourlyStats.hourTimestamp,
				],
				// The parent timestamp is the stale-bucket watermark, even when totals match.
				...statsUpdate(
					getTableColumns(projectHourlyStats),
					getTenantAggregationFields(),
					false,
					window.accumulate,
				),
			});
	}
}

/**
 * Calculate hourly model statistics for a batch of projects.
 */
export async function recalculateProjectHourlyModelStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({
			projectId: log.projectId,
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			...getTenantAggregationFields(),
			providerMarginAmount: providerMarginAmountField(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
			),
		)
		.groupBy(log.projectId, log.usedModel, log.usedProvider);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(projectHourlyModelStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlyModelStats.projectId,
					projectHourlyModelStats.hourTimestamp,
					projectHourlyModelStats.usedModel,
					projectHourlyModelStats.usedProvider,
				],
				...statsUpdate(
					getTableColumns(projectHourlyModelStats),
					{
						...getTenantAggregationFields(),
						providerMarginAmount: providerMarginAmountField(),
					},
					true,
					window.accumulate,
				),
			});
	}
}

/**
 * Calculate hourly source statistics for a batch of projects.
 * NULL log.source is bucketed under the literal 'unknown'.
 */
async function recalculateProjectHourlySourceStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({
			projectId: log.projectId,
			source: sql<string>`coalesce(${log.source}, 'unknown')`.as("source"),
			...getCommonAggregationFields(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
			),
		)
		.groupBy(log.projectId, sql`coalesce(${log.source}, 'unknown')`);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(projectHourlySourceStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlySourceStats.projectId,
					projectHourlySourceStats.hourTimestamp,
					projectHourlySourceStats.source,
				],
				...statsUpdate(
					getTableColumns(projectHourlySourceStats),
					getCommonAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

function getSourceModelAggregationFields() {
	const base = getBaseAggregationFields();
	const common = getCommonAggregationFields();
	return {
		requestCount: base.requestCount,
		errorCount: base.errorCount,
		cacheCount: base.cacheCount,
		inputTokens: base.inputTokens,
		outputTokens: base.outputTokens,
		totalTokens: base.totalTokens,
		reasoningTokens: base.reasoningTokens,
		cachedTokens: base.cachedTokens,
		cacheWriteTokens: base.cacheWriteTokens,
		cost: base.cost,
		creditsRequestCount: common.creditsRequestCount,
		apiKeysRequestCount: common.apiKeysRequestCount,
		creditsCost: common.creditsCost,
		apiKeysCost: common.apiKeysCost,
	};
}

/**
 * Calculate hourly source × model statistics for a batch of projects.
 * NULL log.source is bucketed under the literal 'unknown'.
 */
export async function recalculateProjectHourlySourceModelStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const rows = await db
		.select({
			projectId: log.projectId,
			source: sql<string>`coalesce(${log.source}, 'unknown')`.as("source"),
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			...getSourceModelAggregationFields(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
			),
		)
		.groupBy(
			log.projectId,
			sql`coalesce(${log.source}, 'unknown')`,
			log.usedModel,
			log.usedProvider,
		);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await db
			.insert(projectHourlySourceModelStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlySourceModelStats.projectId,
					projectHourlySourceModelStats.hourTimestamp,
					projectHourlySourceModelStats.source,
					projectHourlySourceModelStats.usedModel,
					projectHourlySourceModelStats.usedProvider,
				],
				...statsUpdate(
					getTableColumns(projectHourlySourceModelStats),
					getSourceModelAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

function getRoutingAggregationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		inputTokens:
			sql<string>`coalesce(sum(cast(${log.promptTokens} as numeric)), 0)`.as(
				"inputTokens",
			),
		outputTokens:
			sql<string>`coalesce(sum(cast(${log.completionTokens} as numeric)), 0)`.as(
				"outputTokens",
			),
		cachedTokens:
			sql<string>`coalesce(sum(cast(${log.cachedTokens} as numeric)), 0)`.as(
				"cachedTokens",
			),
		cost: sumLogMoney(log.cost, "cost"),
		baselineCost: sumLogMoney(log.routingBaselineCost, "baselineCost"),
	};
}

/**
 * Calculate hourly routing savings for a batch of projects: routed requests
 * (those carrying a routing baseline) grouped by the requested route.
 */
export async function recalculateProjectHourlyRoutingStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const rows = await db
		.select({
			projectId: log.projectId,
			routeKey: log.requestedModel,
			...getRoutingAggregationFields(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
				isNotNull(log.routingBaselineCost),
			),
		)
		.groupBy(log.projectId, log.requestedModel);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await db
			.insert(projectHourlyRoutingStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlyRoutingStats.projectId,
					projectHourlyRoutingStats.hourTimestamp,
					projectHourlyRoutingStats.routeKey,
				],
				...statsUpdate(
					getTableColumns(projectHourlyRoutingStats),
					getRoutingAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

// Rows before `log.webSearchEngine` existed only searched natively, so the
// provider that served them is the engine.
const webSearchEngineExpr = sql<string>`coalesce(${log.webSearchEngine}, ${log.usedProvider})`;
const webSearchTypeExpr = sql<
	"native" | "gateway"
>`coalesce(${log.webSearchType}, 'native')`;

function getWebSearchAggregationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		searchCount: sql<number>`coalesce(sum(${log.webSearchCount}), 0)::int`.as(
			"searchCount",
		),
		webSearchCost: sumLogMoney(log.webSearchCost, "webSearchCost"),
		cost: sumLogMoney(log.cost, "cost"),
	};
}

/**
 * Calculate hourly web search usage for a batch of projects, per type (gateway
 * or native), engine (a gateway engine, or the provider for native search),
 * provider and mode.
 */
export async function recalculateProjectHourlyWebSearchStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const rows = await db
		.select({
			projectId: log.projectId,
			webSearchType: webSearchTypeExpr.as("webSearchType"),
			webSearchEngine: webSearchEngineExpr.as("webSearchEngine"),
			usedProvider: log.usedProvider,
			usedMode: log.usedMode,
			...getWebSearchAggregationFields(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
				or(isNotNull(log.webSearchEngine), gt(log.webSearchCost, 0)),
			),
		)
		.groupBy(
			log.projectId,
			webSearchTypeExpr,
			webSearchEngineExpr,
			log.usedProvider,
			log.usedMode,
		);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await db
			.insert(projectHourlyWebSearchStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					projectHourlyWebSearchStats.projectId,
					projectHourlyWebSearchStats.hourTimestamp,
					projectHourlyWebSearchStats.webSearchType,
					projectHourlyWebSearchStats.webSearchEngine,
					projectHourlyWebSearchStats.usedProvider,
					projectHourlyWebSearchStats.usedMode,
				],
				...statsUpdate(
					getTableColumns(projectHourlyWebSearchStats),
					getWebSearchAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

/**
 * Calculate hourly API key statistics for a batch of projects.
 */
async function recalculateApiKeyHourlyStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	// Only retire holds for logs visible in the exact snapshot used for the rollup.
	await db.transaction(
		async (database) => {
			const rows = await database
				.select({
					projectId: log.projectId,
					apiKeyId: log.apiKeyId,
					...getTenantAggregationFields(),
				})
				.from(log)
				.innerJoin(apiKey, eq(apiKey.id, log.apiKeyId))
				.where(
					and(
						inArray(log.projectId, projectIds),
						hourLogWindow(hourTimestamp, window),
						inArray(apiKey.keyType, ["user", "end_user_customer"]),
					),
				)
				.groupBy(log.projectId, log.apiKeyId);

			for (
				let offset = 0;
				offset < rows.length;
				offset += STATS_WRITE_BATCH_SIZE
			) {
				const batch = rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE);
				await database
					.insert(apiKeyHourlyStats)
					.values(
						batch.map((stat) => ({
							...stat,
							hourTimestamp: sql`${hourTimestamp}::timestamp`,
						})),
					)
					.onConflictDoUpdate({
						target: [
							apiKeyHourlyStats.apiKeyId,
							apiKeyHourlyStats.hourTimestamp,
						],
						...statsUpdate(
							getTableColumns(apiKeyHourlyStats),
							getTenantAggregationFields(),
							true,
							window.accumulate,
						),
					});
				await database.delete(chatBudgetHold).where(
					and(
						eq(chatBudgetHold.scope, "period"),

						inArray(
							chatBudgetHold.apiKeyId,
							batch.map(({ apiKeyId }) => apiKeyId),
						),
						exists(
							database
								.select({ id: log.id })
								.from(log)
								.where(
									and(
										eq(log.chatBudgetAttemptId, chatBudgetHold.attemptId),
										gt(log.cost, 0),
										eq(log.apiKeyId, chatBudgetHold.apiKeyId),
										inArray(log.projectId, projectIds),
										hourLogWindow(hourTimestamp, window),
									),
								),
						),
					),
				);
			}
		},
		{ isolationLevel: "repeatable read" },
	);
}

/**
 * Calculate hourly API key model statistics for a batch of projects.
 */
async function recalculateApiKeyHourlyModelStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({
			projectId: log.projectId,
			apiKeyId: log.apiKeyId,
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			...getTenantAggregationFields(),
		})
		.from(log)
		.innerJoin(apiKey, eq(apiKey.id, log.apiKeyId))
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
				inArray(apiKey.keyType, ["user", "end_user_customer"]),
			),
		)
		.groupBy(log.projectId, log.apiKeyId, log.usedModel, log.usedProvider);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(apiKeyHourlyModelStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					apiKeyHourlyModelStats.apiKeyId,
					apiKeyHourlyModelStats.hourTimestamp,
					apiKeyHourlyModelStats.usedModel,
					apiKeyHourlyModelStats.usedProvider,
				],
				...statsUpdate(
					getTableColumns(apiKeyHourlyModelStats),
					getTenantAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

export async function recalculateApiKeyHourlySourceStats(
	projectId: string,
	hourTimestamp: string,
) {
	await recalculateApiKeyHourlySourceStatsForProjects(
		[projectId],
		hourTimestamp,
	);
}

async function recalculateApiKeyHourlySourceStatsForProjects(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({
			projectId: log.projectId,
			apiKeyId: log.apiKeyId,
			source: sql<string>`coalesce(${log.source}, 'unknown')`.as("source"),
			...getCommonAggregationFields(),
		})
		.from(log)
		.innerJoin(apiKey, eq(apiKey.id, log.apiKeyId))
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
				inArray(apiKey.keyType, ["user", "end_user_customer"]),
			),
		)
		.groupBy(
			log.projectId,
			log.apiKeyId,
			sql`coalesce(${log.source}, 'unknown')`,
		);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(apiKeyHourlySourceStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					apiKeyHourlySourceStats.apiKeyId,
					apiKeyHourlySourceStats.hourTimestamp,
					apiKeyHourlySourceStats.source,
				],
				...statsUpdate(
					getTableColumns(apiKeyHourlySourceStats),
					getCommonAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

/**
 * Aggregation fields for provider-key spend. Deliberately a small subset of
 * {@link getCommonAggregationFields}: this table exists to answer "what did
 * this credential spend upstream, when, and for whom", so it carries the cost
 * column the billing worker attributes (`log.cost`) plus enough volume and
 * health signal to spot a runaway or failing key — not the full per-modality
 * cost breakdown, which stays on the project/api-key tables.
 */
function getProviderKeySpendAggregationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		errorCount:
			sql<number>`sum(case when ${log.hasError} = true then 1 else 0 end)::int`.as(
				"errorCount",
			),
		clientErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'client_error' then 1 else 0 end)::int`.as(
				"clientErrorCount",
			),
		gatewayErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'gateway_error' then 1 else 0 end)::int`.as(
				"gatewayErrorCount",
			),
		upstreamErrorCount:
			sql<number>`sum(case when ${log.unifiedFinishReason} = 'upstream_error' then 1 else 0 end)::int`.as(
				"upstreamErrorCount",
			),
		cacheCount:
			sql<number>`sum(case when ${log.cached} = true then 1 else 0 end)::int`.as(
				"cacheCount",
			),
		inputTokens:
			sql<string>`coalesce(sum(cast(${log.promptTokens} as numeric)), 0)`.as(
				"inputTokens",
			),
		outputTokens:
			sql<string>`coalesce(sum(cast(${log.completionTokens} as numeric)), 0)`.as(
				"outputTokens",
			),
		totalTokens:
			sql<string>`coalesce(sum(cast(${log.totalTokens} as numeric)), 0)`.as(
				"totalTokens",
			),
		cost: sumLogMoney(log.cost, "cost"),
	};
}

/**
 * Calculate hourly provider-key statistics for a batch of projects.
 * Exclude rows without an attributed credential.
 */
async function recalculateProviderKeyHourlyStats(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	const database = db;

	const rows = await database
		.select({
			projectId: log.projectId,
			// Cast through sql<string> rather than selecting the nullable column:
			// the isNotNull filter below guarantees it, but Drizzle still types the
			// raw column as string | null.
			providerKeyId: sql<string>`${log.providerKeyId}`.as("providerKeyId"),
			...getProviderKeySpendAggregationFields(),
		})
		.from(log)
		.where(
			and(
				inArray(log.projectId, projectIds),
				hourLogWindow(hourTimestamp, window),
				isNotNull(log.providerKeyId),
			),
		)
		.groupBy(log.projectId, log.providerKeyId);

	for (let offset = 0; offset < rows.length; offset += STATS_WRITE_BATCH_SIZE) {
		await database
			.insert(providerKeyHourlyStats)
			.values(
				rows.slice(offset, offset + STATS_WRITE_BATCH_SIZE).map((stat) => ({
					...stat,
					hourTimestamp: sql`${hourTimestamp}::timestamp`,
				})),
			)
			.onConflictDoUpdate({
				target: [
					providerKeyHourlyStats.providerKeyId,
					providerKeyHourlyStats.projectId,
					providerKeyHourlyStats.hourTimestamp,
				],
				...statsUpdate(
					getTableColumns(providerKeyHourlyStats),
					getProviderKeySpendAggregationFields(),
					true,
					window.accumulate,
				),
			});
	}
}

/**
 * Recalculate every aggregation table for an hour for a batch of projects.
 *
 * All three drivers (live current hour, stale re-processing, historical
 * backfill) go through this so a newly added stats table cannot be wired into
 * one path and silently forgotten in the others.
 */
export async function recalculateBucket(
	projectIds: string[],
	hourTimestamp: string,
	window: LogWindow = {},
) {
	await recalculateProjectHourlyModelStats(projectIds, hourTimestamp, window);
	await recalculateProjectHourlySourceStats(projectIds, hourTimestamp, window);
	await recalculateProjectHourlySourceModelStats(
		projectIds,
		hourTimestamp,
		window,
	);
	await recalculateProjectHourlyRoutingStats(projectIds, hourTimestamp, window);
	await recalculateProjectHourlyWebSearchStats(
		projectIds,
		hourTimestamp,
		window,
	);
	await recalculateApiKeyHourlyStats(projectIds, hourTimestamp, window);
	await recalculateApiKeyHourlyModelStats(projectIds, hourTimestamp, window);
	await recalculateApiKeyHourlySourceStatsForProjects(
		projectIds,
		hourTimestamp,
		window,
	);
	await recalculateProviderKeyHourlyStats(projectIds, hourTimestamp, window);
	// The parent row marks the bucket processed for the stale and backfill
	// scans, so it is written last: a failed dependent leaves it retryable.
	await recalculateProjectHourlyStats(projectIds, hourTimestamp, window);
}

/**
 * Recalculate one hour for every project with logs in the window.
 */
async function refreshHourStats(hourTimestamp: string, window: LogWindow) {
	const projects = await db
		.select({ projectId: log.projectId })
		.from(log)
		.where(hourLogWindow(hourTimestamp, window))
		.groupBy(log.projectId);

	for (
		let offset = 0;
		offset < projects.length;
		offset += STATS_READ_BATCH_SIZE
	) {
		await recalculateBucket(
			projects
				.slice(offset, offset + STATS_READ_BATCH_SIZE)
				.map(({ projectId }) => projectId),
			hourTimestamp,
			window,
		);
	}

	return projects.length;
}

async function recalculateBucketsByHour(
	buckets: { projectId: string; hourTimestamp: string }[],
	phase: string,
) {
	const projectsByHour = new Map<string, string[]>();
	for (const { projectId, hourTimestamp } of buckets) {
		const projectIds = projectsByHour.get(hourTimestamp) ?? [];
		projectIds.push(projectId);
		projectsByHour.set(hourTimestamp, projectIds);
	}
	for (const [hourTimestamp, projectIds] of projectsByHour) {
		for (
			let offset = 0;
			offset < projectIds.length;
			offset += STATS_READ_BATCH_SIZE
		) {
			await recalculateBucket(
				projectIds.slice(offset, offset + STATS_READ_BATCH_SIZE),
				hourTimestamp,
			);
		}
		logger.info(
			`[${phase}] Processed hour=${hourTimestamp}: ${projectIds.length} project buckets`,
		);
	}
}

// Batch size per run (shared by both phases)
const STATS_BATCH_SIZE = Number(process.env.STATS_BATCH_SIZE) || 100;

// Phase 1: Backfill — process hours with no stats rows yet
// STATS_BACKFILL_ENABLED: "true" or "false" (default)
// STATS_BACKFILL_DAYS: how far back to look (default: 30, 0 = unlimited)
const STATS_BACKFILL_ENABLED = process.env.STATS_BACKFILL_ENABLED === "true";
const STATS_BACKFILL_DAYS = Number(process.env.STATS_BACKFILL_DAYS) || 30;

// Phase 2: Stale detection — re-process hours where new logs arrived after aggregation
// STATS_STALE_ENABLED: "true" (default) or "false"
// STATS_STALE_DAYS: how far back to check for stale buckets (default: 7, 0 = unlimited)
const STATS_STALE_ENABLED = process.env.STATS_STALE_ENABLED !== "false";
const STATS_STALE_DAYS = Number(process.env.STATS_STALE_DAYS) || 7;

/**
 * Re-aggregate stale buckets (where new logs arrived after the last aggregation)
 * and backfill historical buckets that have no stats rows yet.
 */
export async function aggregateHistoricalStats() {
	const database = db;
	const currentHourStart = getCurrentHourStart();
	let totalBucketsProcessed = 0;

	try {
		const settledBuckets = await database
			.selectDistinct({
				projectId: apiKey.projectId,
				hourTimestamp:
					sql<string>`to_char(${chatBudgetHold.settledAt}, 'YYYY-MM-DD HH24:00:00')`.as(
						"hour",
					),
			})
			.from(chatBudgetHold)
			.innerJoin(apiKey, eq(apiKey.id, chatBudgetHold.apiKeyId))
			.where(
				and(
					eq(chatBudgetHold.scope, "period"),
					sql`${chatBudgetHold.settledAt} < ${currentHourStart}::timestamp - interval '1 hour'`,
				),
			)
			.orderBy(sql`"hour"`, apiKey.projectId)
			.limit(STATS_BATCH_SIZE);
		await recalculateBucketsByHour(settledBuckets, "chat-budget");
		totalBucketsProcessed += settledBuckets.length;

		// Phase 1: Re-process stale buckets where new logs arrived after the last aggregation.
		// This runs first so that recently-active hours stay accurate even while
		// a large backfill is in progress.
		// Iterates over the small project_hourly_stats table and uses a correlated
		// subquery to check if any log in that bucket is newer than updatedAt.
		// This leverages the (project_id, created_at) index for fast lookups.
		if (STATS_STALE_ENABLED) {
			const staleStart =
				STATS_STALE_DAYS > 0
					? formatUTCTimestamp(
							// eslint-disable-next-line no-mixed-operators
							new Date(Date.now() - STATS_STALE_DAYS * 24 * 60 * 60 * 1000),
						)
					: undefined;

			logger.info(
				`[stale] Scanning for stale buckets (lookback: ${staleStart ?? "unlimited"})`,
			);

			const staleBuckets = await database
				.select({
					projectId: projectHourlyStats.projectId,
					hourTimestamp:
						sql<string>`to_char(${projectHourlyStats.hourTimestamp}, 'YYYY-MM-DD HH24:MI:SS')`.as(
							"hourTimestamp",
						),
				})
				.from(projectHourlyStats)
				.where(
					and(
						staleStart
							? sql`${projectHourlyStats.hourTimestamp} >= ${staleStart}::timestamp`
							: undefined,
						// The live refresh owns the current hour.
						sql`${projectHourlyStats.hourTimestamp} < ${currentHourStart}::timestamp`,
						// A bucket can only be stale if it was last aggregated before its
						// hour ended: a log in [hour, hour+1h) can only be newer than
						// updatedAt when updatedAt < hour+1h. This is implied by the EXISTS
						// below, but stating it as a single-table predicate lets Postgres
						// prune settled buckets during the scan instead of running the
						// correlated log lookup for every recent bucket.
						sql`${projectHourlyStats.updatedAt} < ${projectHourlyStats.hourTimestamp} + interval '1 hour'`,
						sql`EXISTS (
							SELECT 1 FROM ${log}
							WHERE ${log.projectId} = ${projectHourlyStats.projectId}
								AND ${log.createdAt} >= ${projectHourlyStats.hourTimestamp}
								AND ${log.createdAt} < ${projectHourlyStats.hourTimestamp} + interval '1 hour'
								AND ${log.createdAt} > ${projectHourlyStats.updatedAt}
							LIMIT 1
						)`,
					),
				)
				.orderBy(projectHourlyStats.hourTimestamp)
				.limit(STATS_BATCH_SIZE);

			if (staleBuckets.length > 0) {
				logger.info(
					`[stale] Found ${staleBuckets.length} stale project-hour buckets with new logs (oldest: ${staleBuckets[0].hourTimestamp}, newest: ${staleBuckets[staleBuckets.length - 1].hourTimestamp})`,
				);

				await recalculateBucketsByHour(staleBuckets, "stale");

				totalBucketsProcessed += staleBuckets.length;

				if (staleBuckets.length === STATS_BATCH_SIZE) {
					logger.info(
						`[stale] Batch limit reached (${STATS_BATCH_SIZE}), more stale buckets may remain — will continue in next run`,
					);
				}
			} else {
				logger.debug("[stale] No stale buckets found");
			}
		}

		// Phase 2: Backfill - find project-hour buckets that have NO stats rows yet.
		// This runs after stale detection so that live data is always prioritised.
		if (STATS_BACKFILL_ENABLED) {
			const backfillStart =
				STATS_BACKFILL_DAYS > 0
					? formatUTCTimestamp(
							// eslint-disable-next-line no-mixed-operators
							new Date(Date.now() - STATS_BACKFILL_DAYS * 24 * 60 * 60 * 1000),
						)
					: undefined;

			logger.info(
				`[backfill] Scanning for unprocessed buckets (lookback: ${backfillStart ?? "unlimited"})`,
			);

			const backfillBuckets = await database
				.select({
					projectId: log.projectId,
					hourTimestamp:
						sql<string>`to_char(date_trunc('hour', ${log.createdAt}), 'YYYY-MM-DD HH24:MI:SS')`.as(
							"hourTimestamp",
						),
				})
				.from(log)
				.leftJoin(
					projectHourlyStats,
					and(
						sql`${projectHourlyStats.projectId} = ${log.projectId}`,
						sql`${projectHourlyStats.hourTimestamp} = date_trunc('hour', ${log.createdAt})`,
					),
				)
				.where(
					and(
						sql`${log.createdAt} < ${currentHourStart}::timestamp`,
						isNull(projectHourlyStats.projectId),
						backfillStart
							? sql`${log.createdAt} >= ${backfillStart}::timestamp`
							: undefined,
					),
				)
				.groupBy(log.projectId, sql`date_trunc('hour', ${log.createdAt})`)
				.orderBy(sql`date_trunc('hour', ${log.createdAt}) ASC`)
				.limit(STATS_BATCH_SIZE);

			if (backfillBuckets.length > 0) {
				logger.info(
					`[backfill] Found ${backfillBuckets.length} unprocessed project-hour buckets (oldest: ${backfillBuckets[0].hourTimestamp}, newest: ${backfillBuckets[backfillBuckets.length - 1].hourTimestamp})`,
				);

				await recalculateBucketsByHour(backfillBuckets, "backfill");

				totalBucketsProcessed += backfillBuckets.length;

				if (backfillBuckets.length === STATS_BATCH_SIZE) {
					logger.info(
						`[backfill] Batch limit reached (${STATS_BATCH_SIZE}), more unprocessed buckets may remain — will continue in next run`,
					);
				} else {
					logger.info(
						`[backfill] Complete: ${backfillBuckets.length} buckets processed`,
					);
				}
			} else {
				logger.debug("[backfill] No unprocessed buckets found");
			}
		}

		logger.info(
			`Stats aggregation complete: ${totalBucketsProcessed} total buckets processed`,
		);

		return {
			bucketsProcessed: totalBucketsProcessed,
		};
	} catch (error) {
		logger.error(
			"Error processing logs for stats aggregation",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

/**
 * Fully recompute the current hour's stats. `until` bounds the logs included so
 * a later incremental pass can continue from exactly that point.
 */
export async function refreshCurrentHourStats(until?: Date) {
	const currentHourStart = getCurrentHourStart();

	logger.info(`Refreshing current hour stats for ${currentHourStart}`);

	try {
		const projects = await refreshHourStats(currentHourStart, {
			until: until ? formatUTCTimestamp(until) : undefined,
		});

		logger.info(
			`Refreshed current hour stats (${currentHourStart}, ${projects} projects)`,
		);
	} catch (error) {
		logger.error(
			"Error refreshing current hour stats",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

// Live refresh cadence. The current hour is fully recomputed at most once per
// LIVE_FULL_REFRESH_MS; passes in between aggregate only the logs created since
// the previous pass and add them onto the stored buckets. `log.created_at` is
// the insert transaction's start time, so once a log is LIVE_SETTLE_MS old it is
// committed and consecutive passes see disjoint, gap-free slices.
const LIVE_SETTLE_MS = 10_000;
const LIVE_FULL_REFRESH_MS = 5 * 60 * 1000;
// Closed hours are re-checked for late logs at most this often.
const STALE_CHECK_INTERVAL_MS = 60 * 1000;

// Accumulating is only correct when every pass continues from the point the
// previous one stopped, whichever worker replica ran it. The watermark lives
// in Redis and the worker holds a lock around each pass; the key expires when
// a full refresh would be due anyway.
const LIVE_REFRESH_KEY = `project_stats_live_refresh_${process.env.NODE_ENV}`;

interface LiveRefreshState {
	watermark: string;
	fullRefreshedAt: number;
}

async function readLiveRefresh(): Promise<LiveRefreshState | undefined> {
	const raw = await redisClient.get(LIVE_REFRESH_KEY);
	return raw ? (JSON.parse(raw) as LiveRefreshState) : undefined;
}

async function writeLiveRefresh(state: LiveRefreshState) {
	await redisClient.set(
		LIVE_REFRESH_KEY,
		JSON.stringify(state),
		"PX",
		LIVE_FULL_REFRESH_MS,
	);
}

async function clearLiveRefresh() {
	await redisClient.del(LIVE_REFRESH_KEY);
}

let finalizedHour: string | undefined;
let lastStaleCheckAt = 0;

/** Forget the refresh watermarks (tests). */
export async function resetProjectStatsRefreshState() {
	await clearLiveRefresh();
	finalizedHour = undefined;
	lastStaleCheckAt = 0;
}

async function refreshLiveStats() {
	const now = Date.now();
	const until = formatUTCTimestamp(new Date(now - LIVE_SETTLE_MS));
	const state = await readLiveRefresh();

	if (!state || now - state.fullRefreshedAt >= LIVE_FULL_REFRESH_MS) {
		await refreshCurrentHourStats(new Date(now - LIVE_SETTLE_MS));
		await writeLiveRefresh({ watermark: until, fullRefreshedAt: now });
		return;
	}

	if (until <= state.watermark) {
		return;
	}

	const since = state.watermark;
	// Drop the watermark before adding the slice: if the pass fails partway,
	// the process dies, or the watermark write below fails, some tables may
	// already hold the slice, so the next pass must recompute rather than add
	// it again.
	await clearLiveRefresh();
	const projects = await refreshHourStats(getCurrentHourStart(), {
		since,
		until,
		accumulate: true,
	});
	await writeLiveRefresh({ ...state, watermark: until });

	logger.info(
		`Added live stats for ${projects} projects (${since} to ${until})`,
	);
}

/**
 * Recompute the hour that just closed once its logs have settled. This counts
 * anything that landed after the last live pass and moves the buckets'
 * updatedAt past the hour end, so they stop being stale-detection candidates.
 */
async function finalizePreviousHour() {
	const currentHourStart = getCurrentHourStartDate();
	const previousHourStart = formatUTCTimestamp(
		new Date(currentHourStart.getTime() - ONE_HOUR_MS),
	);

	if (
		finalizedHour === previousHourStart ||
		Date.now() - LIVE_SETTLE_MS < currentHourStart.getTime()
	) {
		return;
	}

	const projects = await refreshHourStats(previousHourStart, {});
	finalizedHour = previousHourStart;

	logger.info(
		`Finalized previous hour stats (${previousHourStart}, ${projects} projects)`,
	);
}

/**
 * Main refresh function called by the worker interval.
 * Order: current hour (live) → previous hour finalization → stale detection →
 * backfill (slow). This ensures live dashboard data is always fresh, even when
 * backfill is working through a large volume of historical buckets.
 */
export async function refreshProjectHourlyStats() {
	const start = Date.now();
	logger.info("Starting project hourly stats refresh...");

	try {
		// 1. Refresh current hour first — keeps the live dashboard up-to-date
		const liveStart = Date.now();
		await refreshLiveStats();
		logger.info(`Current hour stats refresh took ${Date.now() - liveStart}ms`);

		// 2. Settle the hour that just closed
		await finalizePreviousHour();

		// 3. Stale detection + backfill (stale runs first inside aggregateHistoricalStats)
		if (Date.now() - lastStaleCheckAt >= STALE_CHECK_INTERVAL_MS) {
			lastStaleCheckAt = Date.now();
			const recentStart = Date.now();
			await aggregateHistoricalStats();
			logger.info(
				`Stale detection + backfill took ${Date.now() - recentStart}ms`,
			);
		}

		logger.info(
			`Project hourly stats refresh complete in ${Date.now() - start}ms`,
		);
	} catch (error) {
		logger.error(
			"Error refreshing project hourly stats",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
