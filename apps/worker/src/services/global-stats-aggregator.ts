import { isStopRequested } from "@/shutdown.js";

import {
	db,
	log,
	organization,
	globalModelStats,
	globalHourlyModelStats,
	globalHourlySourceStats,
	globalHourlyProviderKeyModelStats,
	globalProviderKeyModelStats,
	globalSourceStats,
	globalAggregationState,
	sql,
	and,
	eq,
	getTableColumns,
	isNotNull,
	type GlobalStatsOrgKind,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	formatUTCTimestamp,
	getBaseAggregationFields,
	providerMarginAmountField,
} from "./project-stats-aggregator.js";
import {
	getRetriedModerationFields,
	isRetriedModeration,
	retriedModerationAttempts,
	retriedModerationKey,
	retriedModerationKeyId,
} from "./retried-moderation-attempts.js";

export const GLOBAL_STATS_INTERVAL_SECONDS =
	Number(process.env.GLOBAL_STATS_INTERVAL_SECONDS) || 3600;

// Hours that have closed within this many minutes are still considered
// "in flight" — we wait this long after an hour ends before processing it,
// so log inserts that landed slightly after their createdAt aren't missed
// by the incremental path.
const SETTLING_BUFFER_MINUTES =
	Number(process.env.GLOBAL_STATS_SETTLING_BUFFER_MINUTES) || 5;

// On first run (no watermark yet), how far back to seed.
const INITIAL_LOOKBACK_DAYS =
	Number(process.env.GLOBAL_STATS_INITIAL_LOOKBACK_DAYS) || 30;

// Cap per tick so a large catch-up doesn't tie up the worker.
const MAX_BUCKETS_PER_TICK =
	Number(process.env.GLOBAL_STATS_MAX_BUCKETS_PER_TICK) || 100;

const HOUR_MS = 60 * 60 * 1000;

const UPSERT_CHUNK_SIZE = 500;

function chunkRows<T>(rows: T[]): T[][] {
	const chunks: T[][] = [];
	for (let offset = 0; offset < rows.length; offset += UPSERT_CHUNK_SIZE) {
		chunks.push(rows.slice(offset, offset + UPSERT_CHUNK_SIZE));
	}
	return chunks;
}
const DAY_MS = 24 * HOUR_MS;

// Bucket size for the incremental walker. Defaults to 1 hour for production,
// but can be shrunk in dev (e.g. 60s) to see test data flow through within
// seconds. Must evenly divide one day so buckets align to day boundaries.
//
// WARNING: changing this on a running deployment will corrupt aggregates
// because the watermark math assumes a fixed bucket size. Reset by deleting
// the global_aggregation_state row and the affected day's stats rows.
const BUCKET_SECONDS = Number(process.env.GLOBAL_STATS_BUCKET_SECONDS) || 3600;
const BUCKET_MS = BUCKET_SECONDS * 1000;

if (DAY_MS % BUCKET_MS !== 0) {
	throw new Error(
		`GLOBAL_STATS_BUCKET_SECONDS=${BUCKET_SECONDS} must evenly divide 86400 (one day in seconds)`,
	);
}

type AggregationScope = "global" | "provider-key" | "hourly";

const STATE_ROW_IDS = {
	global: "singleton",
	hourly: "hourly",
	"provider-key": "provider-key-model",
} as const;

// Columns the aggregator sums into the daily totals. Excludes id / createdAt
// / updatedAt / dimension columns.
const AGGREGATE_KEYS = [
	"requestCount",
	"errorCount",
	"cacheCount",
	"streamedCount",
	"nonStreamedCount",
	"completedCount",
	"lengthLimitCount",
	"contentFilterCount",
	"toolCallsCount",
	"canceledCount",
	"unknownFinishCount",
	"clientErrorCount",
	"gatewayErrorCount",
	"upstreamErrorCount",
	"inputTokens",
	"outputTokens",
	"totalTokens",
	"reasoningTokens",
	"cachedTokens",
	"cacheWriteTokens",
	"cost",
	"inputCost",
	"outputCost",
	"requestCost",
	"webSearchCost",
	"dataStorageCost",
	"discountSavings",
	"imageInputCost",
	"imageOutputCost",
	"audioInputCost",
	"audioOutputCost",
	"videoOutputCost",
	"cachedInputCost",
	"cacheWriteInputCost",
] as const;

type AnyTable = Parameters<typeof getTableColumns>[0];

// Build the SET clause for an ADD-style upsert: each metric column becomes
// `col = "table"."col" + excluded.col`, so each hour's aggregated values
// accumulate into the daily totals.
function buildAddUpsertSet(table: AnyTable, extraKeys: string[] = []) {
	const cols = getTableColumns(table) as Record<
		string,
		{ name: string } & object
	>;
	const set: Record<string, ReturnType<typeof sql>> = {};
	for (const key of [...AGGREGATE_KEYS, ...extraKeys]) {
		const col = cols[key];
		set[key] = sql`${col} + excluded.${sql.identifier(col.name)}`;
	}
	return set;
}

// Snap to the nearest bucket boundary at or below `d`. Works in UTC because
// JS timestamps are unix-epoch milliseconds and bucketMs evenly divides a day.
function floorToBucket(d: Date, bucketMs: number): Date {
	return new Date(Math.floor(d.getTime() / bucketMs) * bucketMs);
}

function floorToDay(d: Date): Date {
	return new Date(
		Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0),
	);
}

// Inferred drizzle transaction type so helpers can be called inside a tx.
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Org kind for the request, falling back to "unknown" when the organization
// row is missing. The bare SQL is reused verbatim in GROUP BY because the
// aliased form is not addressable there.
const ORG_KIND_SQL = sql<GlobalStatsOrgKind>`coalesce(${organization.kind}, 'unknown')`;
const ORG_KIND_EXPR = ORG_KIND_SQL.as("orgKind");

export async function aggregateWindowIntoStats(
	database: Tx,
	windowStart: Date,
	windowMs: number,
	hourly = false,
): Promise<void> {
	const modelTable = hourly ? globalHourlyModelStats : globalModelStats;
	const modelTableTimestamp = hourly
		? globalHourlyModelStats.hourTimestamp
		: globalModelStats.dayTimestamp;
	const modelTableSet = buildAddUpsertSet(modelTable, ["providerMarginAmount"]);
	const sourceTable = hourly ? globalHourlySourceStats : globalSourceStats;
	const sourceTableTimestamp = hourly
		? globalHourlySourceStats.hourTimestamp
		: globalSourceStats.dayTimestamp;
	const sourceTableSet = buildAddUpsertSet(sourceTable, []);
	const startTimestamp = formatUTCTimestamp(windowStart);
	const endTimestamp = formatUTCTimestamp(
		new Date(windowStart.getTime() + windowMs),
	);
	const bucketTimestamp = formatUTCTimestamp(
		hourly ? floorToBucket(windowStart, HOUR_MS) : floorToDay(windowStart),
	);

	const window = and(
		sql`${log.createdAt} >= ${startTimestamp}::timestamp`,
		sql`${log.createdAt} < ${endTimestamp}::timestamp`,
	);

	const modelRows = await database
		.select({
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			usedMode: log.usedMode,
			orgKind: ORG_KIND_EXPR,
			...getBaseAggregationFields(),
			providerMarginAmount: providerMarginAmountField(),
		})
		.from(log)
		// LEFT, not INNER: log.organizationId has no foreign key, so an inner
		// join would silently drop requests whose organization row is gone
		// instead of bucketing them under "unknown".
		.leftJoin(organization, eq(log.organizationId, organization.id))
		.where(window)
		.groupBy(log.usedModel, log.usedProvider, log.usedMode, ORG_KIND_SQL);

	const modelValues = modelRows.map(
		({ usedModel, usedProvider, usedMode, orgKind, ...stats }) => ({
			...(hourly
				? { hourTimestamp: sql`${bucketTimestamp}::timestamp` }
				: { dayTimestamp: sql`${bucketTimestamp}::timestamp` }),
			usedModel,
			usedProvider,
			usedMode,
			orgKind,
			...stats,
		}),
	);
	for (const chunk of chunkRows(modelValues)) {
		await database
			.insert(modelTable)
			.values(chunk)
			.onConflictDoUpdate({
				target: [
					modelTableTimestamp,
					modelTable.usedModel,
					modelTable.usedProvider,
					modelTable.usedMode,
					modelTable.orgKind,
				],
				set: {
					...modelTableSet,
					updatedAt: new Date(),
				},
			});
	}

	const sourceRows = await database
		.select({
			source: sql<string>`coalesce(${log.source}, 'unknown')`.as("source"),
			usedMode: log.usedMode,
			orgKind: ORG_KIND_EXPR,
			...getBaseAggregationFields(),
		})
		.from(log)
		.leftJoin(organization, eq(log.organizationId, organization.id))
		.where(window)
		.groupBy(
			sql`coalesce(${log.source}, 'unknown')`,
			log.usedMode,
			ORG_KIND_SQL,
		);

	const sourceValues = sourceRows.map(
		({ source, usedMode, orgKind, ...stats }) => ({
			...(hourly
				? { hourTimestamp: sql`${bucketTimestamp}::timestamp` }
				: { dayTimestamp: sql`${bucketTimestamp}::timestamp` }),
			source,
			usedMode,
			orgKind,
			...stats,
		}),
	);
	for (const chunk of chunkRows(sourceValues)) {
		await database
			.insert(sourceTable)
			.values(chunk)
			.onConflictDoUpdate({
				target: [
					sourceTableTimestamp,
					sourceTable.source,
					sourceTable.usedMode,
					sourceTable.orgKind,
				],
				set: {
					...sourceTableSet,
					updatedAt: new Date(),
				},
			});
	}
}

export async function aggregateProviderKeyWindowIntoStats(
	database: Tx,
	windowStart: Date,
	windowMs: number,
	hourly = false,
): Promise<void> {
	const keyTable = hourly
		? globalHourlyProviderKeyModelStats
		: globalProviderKeyModelStats;
	const keyTableTimestamp = hourly
		? globalHourlyProviderKeyModelStats.hourTimestamp
		: globalProviderKeyModelStats.dayTimestamp;
	const keyTableSet = buildAddUpsertSet(keyTable, []);
	const startTimestamp = formatUTCTimestamp(windowStart);
	const endTimestamp = formatUTCTimestamp(
		new Date(windowStart.getTime() + windowMs),
	);
	const bucketTimestamp = formatUTCTimestamp(
		hourly ? floorToBucket(windowStart, HOUR_MS) : floorToDay(windowStart),
	);
	const window = and(
		sql`${log.createdAt} >= ${startTimestamp}::timestamp`,
		sql`${log.createdAt} < ${endTimestamp}::timestamp`,
	);

	// Per-credential model split. Requests served by env-var credentials carry
	// no providerKeyId and are skipped, exactly like providerKeyHourlyStats.
	const providerKeyRows = await database
		.select({
			providerKeyId: sql<string>`${log.providerKeyId}`.as("providerKeyId"),
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			usedMode: log.usedMode,
			orgKind: ORG_KIND_EXPR,
			...getBaseAggregationFields(),
		})
		.from(log)
		.leftJoin(organization, eq(log.organizationId, organization.id))
		.where(and(window, isNotNull(log.providerKeyId)))
		.groupBy(
			log.providerKeyId,
			log.usedModel,
			log.usedProvider,
			log.usedMode,
			ORG_KIND_SQL,
		);

	const retriedRows = await database
		.select({
			providerKeyId: retriedModerationKeyId.as("providerKeyId"),
			usedModel: log.usedModel,
			usedProvider: log.usedProvider,
			usedMode: log.usedMode,
			orgKind: ORG_KIND_EXPR,
			...getRetriedModerationFields(),
			nonStreamedCount: sql<number>`count(*)::int`.as("nonStreamedCount"),
		})
		.from(log)
		.leftJoin(organization, eq(log.organizationId, organization.id))
		.innerJoin(retriedModerationAttempts, sql`true`)
		.innerJoin(retriedModerationKey, sql`true`)
		.where(and(window, isRetriedModeration))
		.groupBy(
			retriedModerationKeyId,
			log.usedModel,
			log.usedProvider,
			log.usedMode,
			ORG_KIND_SQL,
		);

	const bucket = hourly
		? { hourTimestamp: sql`${bucketTimestamp}::timestamp` }
		: { dayTimestamp: sql`${bucketTimestamp}::timestamp` };
	// Apart, because one insert may name a key only once; the upsert adds them up.
	const chunks = [
		...chunkRows(providerKeyRows.map((row) => ({ ...bucket, ...row }))),
		...chunkRows(retriedRows.map((row) => ({ ...bucket, ...row }))),
	];
	for (const chunk of chunks) {
		await database
			.insert(keyTable)
			.values(chunk)
			.onConflictDoUpdate({
				target: [
					keyTableTimestamp,
					keyTable.providerKeyId,
					keyTable.usedModel,
					keyTable.usedProvider,
					keyTable.usedMode,
					keyTable.orgKind,
				],
				set: {
					...keyTableSet,
					updatedAt: new Date(),
				},
			});
	}
}

async function readState(scope: AggregationScope) {
	return await db.query.globalAggregationState.findFirst({
		where: { id: STATE_ROW_IDS[scope] },
	});
}

async function setLastProcessedHour(
	database: Tx,
	hour: Date,
	scope: AggregationScope,
): Promise<void> {
	await database
		.insert(globalAggregationState)
		.values({ id: STATE_ROW_IDS[scope], lastProcessedHour: hour })
		.onConflictDoUpdate({
			target: globalAggregationState.id,
			set: { lastProcessedHour: hour, updatedAt: new Date() },
		});
}

async function setLastSafetyNetDay(
	database: Tx,
	day: Date,
	scope: AggregationScope,
): Promise<void> {
	await database
		.insert(globalAggregationState)
		.values({ id: STATE_ROW_IDS[scope], lastSafetyNetDay: day })
		.onConflictDoUpdate({
			target: globalAggregationState.id,
			set: { lastSafetyNetDay: day, updatedAt: new Date() },
		});
}

class AggregationStoppedError extends Error {}

// Keep replacement and its checkpoint atomic, including shutdown mid-day.
async function recomputeDayFully(
	tx: Tx,
	day: Date,
	scope: AggregationScope,
): Promise<void> {
	const dayStr = formatUTCTimestamp(day);
	if (scope === "hourly") {
		const end = formatUTCTimestamp(new Date(day.getTime() + DAY_MS));
		for (const table of [
			globalHourlyModelStats,
			globalHourlySourceStats,
			globalHourlyProviderKeyModelStats,
		]) {
			await tx
				.delete(table)
				.where(
					and(
						sql`${table.hourTimestamp} >= ${dayStr}::timestamp`,
						sql`${table.hourTimestamp} < ${end}::timestamp`,
					),
				);
		}
	} else if (scope === "global") {
		await tx
			.delete(globalModelStats)
			.where(sql`${globalModelStats.dayTimestamp} = ${dayStr}::timestamp`);
		await tx
			.delete(globalSourceStats)
			.where(sql`${globalSourceStats.dayTimestamp} = ${dayStr}::timestamp`);
	} else {
		await tx
			.delete(globalProviderKeyModelStats)
			.where(
				sql`${globalProviderKeyModelStats.dayTimestamp} = ${dayStr}::timestamp`,
			);
	}

	for (let h = 0; h < 24; h++) {
		if (isStopRequested()) {
			throw new AggregationStoppedError();
		}
		const hour = new Date(day.getTime() + h * HOUR_MS); // eslint-disable-line no-mixed-operators
		await AGGREGATORS[scope](tx, hour, HOUR_MS);
	}
}

async function runSafetyNetIfNeeded(
	now: Date,
	scope: AggregationScope,
): Promise<void> {
	const todayStart = floorToDay(now);
	const yesterdayStart = new Date(todayStart.getTime() - DAY_MS);
	const needsSafetyNet = (state: Awaited<ReturnType<typeof readState>>) =>
		state?.lastProcessedHour &&
		state.lastProcessedHour >= todayStart &&
		(!state.lastSafetyNetDay || state.lastSafetyNetDay < yesterdayStart);

	// Each scope must finish yesterday before its safety net can replace it.
	if (!needsSafetyNet(await readState(scope))) {
		return;
	}

	await db.transaction(async (tx) => {
		const [state] = await tx
			.select()
			.from(globalAggregationState)
			.where(eq(globalAggregationState.id, STATE_ROW_IDS[scope]))
			.for("update");
		if (!needsSafetyNet(state)) {
			return;
		}

		logger.info(
			`[global-${scope}-safety-net] Recomputing ${formatUTCTimestamp(yesterdayStart)} from logs`,
		);
		await recomputeDayFully(tx, yesterdayStart, scope);
		await setLastSafetyNetDay(tx, yesterdayStart, scope);
	});
}

const AGGREGATORS = {
	global: aggregateWindowIntoStats,
	hourly: async (tx: Tx, start: Date, duration: number) => {
		await aggregateWindowIntoStats(tx, start, duration, true);
		await aggregateProviderKeyWindowIntoStats(tx, start, duration, true);
	},
	"provider-key": aggregateProviderKeyWindowIntoStats,
};

// Seek once per distinct key using (provider_key_id, created_at). Ordering
// only by created_at can scan the entire unattributed prefix of log history.
export const providerKeyBackfillStartQuery = sql`
	WITH RECURSIVE first_log_per_key AS (
		(
			SELECT provider_key_id, created_at
			FROM ${log}
			WHERE provider_key_id IS NOT NULL
			ORDER BY provider_key_id, created_at
			LIMIT 1
		)
		UNION ALL
		SELECT next_key.provider_key_id, next_key.created_at
		FROM first_log_per_key previous_key
		CROSS JOIN LATERAL (
			SELECT provider_key_id, created_at
			FROM ${log}
			WHERE provider_key_id IS NOT NULL
				AND provider_key_id > previous_key.provider_key_id
			ORDER BY provider_key_id, created_at
			LIMIT 1
		) next_key
	)
	SELECT extract(epoch FROM date_trunc('day', min(created_at))) * 1000 AS earliest_day_ms
	FROM first_log_per_key
`;

async function initialProviderKeyBucket(tx: Tx): Promise<Date | undefined> {
	logger.info(
		"[global-provider-key] Locating backfill start using the provider-key index",
	);
	const previousTimeout = await tx.execute<{ statement_timeout: string }>(
		sql`SHOW statement_timeout`,
	);
	await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
	const oldest = await tx.execute<{ earliest_day_ms: string | null }>(
		providerKeyBackfillStartQuery,
	);
	await tx.execute(
		sql`SELECT set_config('statement_timeout', ${previousTimeout.rows[0].statement_timeout}, true)`,
	);
	const earliest = oldest.rows[0].earliest_day_ms;
	if (earliest === null) {
		return;
	}
	const bucket = new Date(Number(earliest));
	logger.info(
		`[global-provider-key] Backfilling from ${formatUTCTimestamp(bucket)}`,
	);
	return bucket;
}

async function processScopeClosedHours(
	now: Date,
	scope: AggregationScope,
): Promise<boolean> {
	const start = Date.now();
	const bucketMs = scope === "hourly" ? HOUR_MS : BUCKET_MS;
	const settlingMs = SETTLING_BUFFER_MINUTES * 60 * 1000;
	const cutoffMs = now.getTime() - bucketMs - settlingMs;
	const latestSafeBucket = floorToBucket(new Date(cutoffMs), bucketMs);

	const state = await readState(scope);
	let nextBucket = state?.lastProcessedHour
		? new Date(state.lastProcessedHour.getTime() + bucketMs)
		: undefined;
	let caughtUp = false;
	let processed = 0;
	while (
		(!nextBucket || nextBucket <= latestSafeBucket) &&
		processed < MAX_BUCKETS_PER_TICK
	) {
		if (isStopRequested()) {
			logger.info(
				`[global-${scope}] Stop requested, processed ${processed} buckets`,
			);
			break;
		}

		const lastProcessed = await db.transaction(async (tx) => {
			await tx
				.insert(globalAggregationState)
				.values({ id: STATE_ROW_IDS[scope] })
				.onConflictDoNothing();
			const [currentState] = await tx
				.select()
				.from(globalAggregationState)
				.where(eq(globalAggregationState.id, STATE_ROW_IDS[scope]))
				.for("update");

			// Hold the cursor lock during discovery and the first bucket too,
			// so replicas cannot issue duplicate startup lookups.
			let bucket: Date | undefined;
			if (currentState.lastProcessedHour) {
				bucket = new Date(currentState.lastProcessedHour.getTime() + bucketMs);
			} else if (scope === "provider-key") {
				bucket = await initialProviderKeyBucket(tx);
			} else {
				const lookbackMs =
					(scope === "hourly" ? 2 : INITIAL_LOOKBACK_DAYS) * DAY_MS;
				bucket = floorToBucket(new Date(now.getTime() - lookbackMs), bucketMs);
				logger.info(
					`[global-global] No watermark, seeding from ${formatUTCTimestamp(bucket)}`,
				);
			}
			if (!bucket || bucket > latestSafeBucket) {
				return;
			}

			// No rollup has the key/model dimensions together. Log retention
			// preserves the metering fields needed to rebuild each existing day.
			if (
				scope === "provider-key" &&
				(!currentState.lastProcessedHour ||
					bucket.getTime() === floorToDay(bucket).getTime())
			) {
				const dayStr = formatUTCTimestamp(floorToDay(bucket));
				await tx
					.delete(globalProviderKeyModelStats)
					.where(
						sql`${globalProviderKeyModelStats.dayTimestamp} = ${dayStr}::timestamp`,
					);
			}
			await AGGREGATORS[scope](tx, bucket, bucketMs);
			await setLastProcessedHour(tx, bucket, scope);
			return bucket;
		});
		if (!lastProcessed) {
			caughtUp = true;
			break;
		}

		processed++;
		nextBucket = new Date(lastProcessed.getTime() + bucketMs);
	}

	if (
		processed >= MAX_BUCKETS_PER_TICK &&
		nextBucket &&
		nextBucket <= latestSafeBucket
	) {
		logger.info(
			`[global-${scope}] Hit per-tick cap (${MAX_BUCKETS_PER_TICK}), more buckets pending — will continue next tick`,
		);
	}

	if (processed > 0 && nextBucket) {
		const lastProcessed = new Date(nextBucket.getTime() - bucketMs);
		logger.info(
			`[global-${scope}] Processed ${processed} closed bucket(s) in ${Date.now() - start}ms (watermark now ${formatUTCTimestamp(lastProcessed)})`,
		);
	} else {
		logger.debug(`[global-${scope}] No new closed buckets to process`);
	}

	if (!isStopRequested()) {
		try {
			await runSafetyNetIfNeeded(now, scope);
		} catch (error) {
			if (error instanceof AggregationStoppedError) {
				return false;
			}
			logger.error(
				`[global-${scope}-safety-net] Failed`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
	return (
		!caughtUp && nextBucket !== undefined && nextBucket <= latestSafeBucket
	);
}

export async function processClosedHours(): Promise<boolean> {
	const now = new Date();
	const hourlyPending = await processScopeClosedHours(now, "hourly");
	const retentionMs = 7 * DAY_MS;
	const retainFrom = formatUTCTimestamp(new Date(now.getTime() - retentionMs));
	for (const table of [
		globalHourlyModelStats,
		globalHourlySourceStats,
		globalHourlyProviderKeyModelStats,
	]) {
		await db
			.delete(table)
			.where(sql`${table.hourTimestamp} < ${retainFrom}::timestamp`);
	}
	const globalPending = await processScopeClosedHours(now, "global");
	if (!isStopRequested()) {
		const providerKeyPending = await processScopeClosedHours(
			now,
			"provider-key",
		);
		return hourlyPending || globalPending || providerKeyPending;
	}
	return hourlyPending || globalPending;
}
