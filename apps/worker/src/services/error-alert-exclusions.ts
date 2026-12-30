import {
	deferAlertExclusion,
	readPendingAlertLogs,
	removePendingAlertLogs,
	withTimeout,
} from "@llmgateway/cache";
import {
	and,
	asc,
	db,
	eq,
	errorAlertExcludedLog,
	gte,
	inArray,
	log,
	lt,
	modelProviderMapping,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { isErrorAlertExcluded } from "@llmgateway/shared";

import {
	excludeAirsideInference,
	excludeGatewayContentFilterBlocks,
	excludeRecoveredSameProviderRegionRetry,
} from "./log-filters.js";
import { getRowDataErrorCode } from "./log-rows.js";

import type { PendingAlertLog } from "@llmgateway/cache";
import type { LogInsertData } from "@llmgateway/db";
import type { ErrorAlertExclusion } from "@llmgateway/shared";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
// The widest alert window.
const MAX_WINDOW_MS = 24 * HOUR_MS;
// A log is recorded this long before it is stored at most.
const RECORD_LEAD_MS = 10 * MINUTE_MS;
// Must stay well below ERROR_ALERT_EXCLUSION_LEAD_MS, see there.
const PERIODS_TTL_MS = 2_000;

// How long a log batch waits at most for its exclusions to be recorded, and how
// long later batches do not try again after a failure.
const RECORD_TIMEOUT_MS = 2_000;
const RECORD_BACKOFF_MS = 30_000;

type Periods = Map<string, ErrorAlertExclusion[]>;
let periodsRead: { at: number; byKey: Periods } | null = null;
let recordAgainAt = 0;

/** Runs bookkeeping that must not hold up its caller or keep a connection. */
async function bounded<T>(
	work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
	return await withTimeout(
		db.transaction(async (tx) => {
			await tx.execute(
				sql`select set_config('statement_timeout', ${String(RECORD_TIMEOUT_MS)}, true)`,
			);
			return await work(tx);
		}),
		RECORD_TIMEOUT_MS,
	);
}

/** Exclusion periods by credential; most installs have none. */
async function readPeriods(): Promise<Periods> {
	const now = Date.now();
	if (!periodsRead || now - periodsRead.at >= PERIODS_TTL_MS) {
		// Any status: a key turned off since still has requests in the queue.
		const keys = await bounded(
			async (tx) =>
				await tx.query.providerKey.findMany({
					where: {
						managed: { eq: true },
						errorAlertExclusions: { isNotNull: true },
					},
					columns: { id: true, errorAlertExclusions: true },
				}),
		);
		periodsRead = {
			at: now,
			byKey: new Map(
				keys.map((key) => [key.id, key.errorAlertExclusions ?? []]),
			),
		};
	}
	return periodsRead.byKey;
}

function onlyExcluded(logs: PendingAlertLog[], periods: Periods) {
	return logs.filter(({ providerKeyId, queuedAt }) =>
		isErrorAlertExcluded(periods.get(providerKeyId) ?? [], queuedAt),
	);
}

async function insertExcluded(logs: PendingAlertLog[]): Promise<void> {
	// One statement cannot update a row twice, and a log can be queued twice.
	const byId = new Map(logs.map((entry) => [entry.logId, entry]));
	if (byId.size === 0) {
		return;
	}
	await bounded(
		async (tx) =>
			await tx
				.insert(errorAlertExcludedLog)
				.values(
					[...byId.values()].map(({ logId, usedModel }) => ({
						logId,
						usedModel,
					})),
				)
				// A redelivered batch may be stored much later than it was recorded.
				.onConflictDoUpdate({
					target: errorAlertExcludedLog.logId,
					set: { createdAt: sql`now()` },
				}),
	);
}

/**
 * Records which of these logs the admin error-rate alerts leave out, before they
 * are stored. Never throws and never waits long: what cannot be recorded now is
 * left to `drainPendingAlertLogs`, and the alerts wait for that, not the logs.
 */
export async function recordAlertExcludedLogs(
	rows: LogInsertData[],
	queuedAt: Map<LogInsertData, number>,
): Promise<void> {
	const now = Date.now();
	let open = rows.flatMap((row): PendingAlertLog[] =>
		row.id && row.providerKeyId
			? [
					{
						logId: row.id,
						usedModel: row.usedModel,
						providerKeyId: row.providerKeyId,
						queuedAt: queuedAt.get(row) ?? now,
					},
				]
			: [],
	);
	if (open.length === 0) {
		return;
	}
	if (now >= recordAgainAt) {
		try {
			open = onlyExcluded(open, await readPeriods());
			await insertExcluded(open);
			return;
		} catch (error) {
			recordAgainAt = Date.now() + RECORD_BACKOFF_MS;
			logger.error(
				"Could not record error-alert exclusions; the logs are stored and the alerts wait",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
	await deferAlertExclusion(open);
}

/** Decides and records the logs that were left for later. */
export async function drainPendingAlertLogs(): Promise<void> {
	for await (const logs of readPendingAlertLogs()) {
		const excluded = onlyExcluded(logs, await readPeriods());
		try {
			await insertExcluded(excluded);
		} catch (error) {
			if (!getRowDataErrorCode(error)) {
				throw error;
			}
			// Postgres refuses a value: it refuses the log as well.
			for (const entry of excluded) {
				await insertExcluded([entry]).catch((rowError: unknown) => {
					if (!getRowDataErrorCode(rowError)) {
						throw rowError;
					}
				});
			}
		}
		await removePendingAlertLogs(logs);
	}
}

async function hasPendingExcluded(): Promise<boolean> {
	for await (const logs of readPendingAlertLogs()) {
		if (onlyExcluded(logs, await readPeriods()).length > 0) {
			return true;
		}
	}
	return false;
}

const RETENTION_MS = 2 * MAX_WINDOW_MS;
const CLEANUP_BATCH_SIZE = 5_000;
const CLEANUP_MAX_BATCHES = 40;

/** Deletes rows no window reaches, a bounded number per call. */
export async function cleanupAlertExcludedLogs(
	batchSize = CLEANUP_BATCH_SIZE,
	maxBatches = CLEANUP_MAX_BATCHES,
): Promise<void> {
	const cutoff = new Date(Date.now() - RETENTION_MS);
	for (let batch = 0; batch < maxBatches; batch++) {
		const deleted = await db.delete(errorAlertExcludedLog).where(
			and(
				// Again on the row itself: a redelivery may renew it meanwhile.
				lt(errorAlertExcludedLog.createdAt, cutoff),
				inArray(
					errorAlertExcludedLog.logId,
					db
						.select({ logId: errorAlertExcludedLog.logId })
						.from(errorAlertExcludedLog)
						.where(lt(errorAlertExcludedLog.createdAt, cutoff))
						.orderBy(asc(errorAlertExcludedLog.createdAt))
						.limit(batchSize),
				),
			),
		);
		if ((deleted.rowCount ?? 0) < batchSize) {
			return;
		}
	}
}

const COUNT_FIELDS = [
	"logsCount",
	"cachedCount",
	"clientErrorsCount",
	"gatewayErrorsCount",
	"upstreamErrorsCount",
	"retriedGatewayErrorsCount",
	"retriedUpstreamErrorsCount",
] as const;
type AlertCounts = Record<(typeof COUNT_FIELDS)[number], number>;

/**
 * Counts per minute and used model of the logs the mapping history counts,
 * minus the excluded ones. One statement reads both, so they always match.
 */
async function readMinutes(usedModels: string[], from: Date, to: Date | null) {
	const minute = sql`date_trunc('minute', ${log.createdAt})`;
	const count = (condition: ReturnType<typeof sql>) =>
		sql`count(*) filter (where ${condition})`.mapWith(Number);
	const gatewayError = sql`${log.unifiedFinishReason} = 'gateway_error'`;
	const upstreamError = sql`${log.unifiedFinishReason} = 'upstream_error'`;
	const retried = sql`${log.retried} = true`;
	return await db
		.select({
			minute: sql`extract(epoch from ${minute}) * 1000`.mapWith(Number),
			usedModel: log.usedModel,
			logsCount: sql`count(*)`.mapWith(Number),
			cachedCount: count(sql`${log.cached} = true`),
			clientErrorsCount: count(
				sql`${log.unifiedFinishReason} = 'client_error'`,
			),
			gatewayErrorsCount: count(gatewayError),
			upstreamErrorsCount: count(upstreamError),
			retriedGatewayErrorsCount: count(sql`${retried} and ${gatewayError}`),
			retriedUpstreamErrorsCount: count(sql`${retried} and ${upstreamError}`),
		})
		.from(log)
		.where(
			and(
				inArray(log.usedModel, usedModels),
				gte(log.createdAt, from),
				to ? lt(log.createdAt, to) : undefined,
				eq(log.usedMode, "credits"),
				excludeRecoveredSameProviderRegionRetry(),
				excludeAirsideInference(),
				excludeGatewayContentFilterBlocks(),
				sql`not exists (select 1 from ${errorAlertExcludedLog} where ${errorAlertExcludedLog.logId} = ${log.id})`,
			),
		)
		.groupBy(minute, log.usedModel);
}

// Rows of a minute can still be committed after it closed.
const SETTLE_MS = 15 * MINUTE_MS;

/**
 * The time before which no log can appear any more. A log is dated by the start
 * of its transaction, so an open one that wrote something holds this back.
 */
async function readSettledUntil(now: number): Promise<number> {
	const { rows } = await db.execute<{ started: string | null }>(
		sql`select (extract(epoch from min(xact_start)) * 1000)::text as started from pg_stat_activity where datname = current_database() and backend_xid is not null`,
	);
	const started = rows[0]?.started;
	const settled = Math.min(
		now - SETTLE_MS,
		started ? Number(started) : Infinity,
	);
	return Math.floor(settled / MINUTE_MS) * MINUTE_MS;
}

// Longest stretch of `log` one statement reads.
const READ_CHUNK_MS = HOUR_MS;

interface AffectedMapping {
	lastExcludedAt: number;
	/** Minutes from here on are read... */
	from: number;
	/** ...and those before here are final. */
	settledUntil: number;
	minutes: Map<number, AlertCounts>;
}

// Per process, keyed by `provider/model`. Closed minutes are read once, so a
// check reads the last minutes only, whatever the window.
let affected = new Map<string, AffectedMapping>();
let affectedReadAt: number | null = null;

/** Forget what was read (tests). */
export function resetAlertExclusionCaches() {
	periodsRead = null;
	recordAgainAt = 0;
	affected = new Map();
	affectedReadAt = null;
	regionalModels = null;
}

/** Finds the mappings an excluded log was served by within the widest window. */
async function refreshAffected(now: number) {
	const oldest = now - MAX_WINDOW_MS - RECORD_LEAD_MS;
	const since = Math.max(
		oldest,
		affectedReadAt === null ? oldest : affectedReadAt - RECORD_LEAD_MS,
	);
	const rows = await db
		.select({
			usedModel: errorAlertExcludedLog.usedModel,
			lastExcludedAt: sql`max(${errorAlertExcludedLog.createdAt})`.mapWith(
				errorAlertExcludedLog.createdAt,
			),
		})
		.from(errorAlertExcludedLog)
		.where(gte(errorAlertExcludedLog.createdAt, new Date(since)))
		.groupBy(errorAlertExcludedLog.usedModel);
	for (const row of rows) {
		const mapping = row.usedModel.split(":")[0];
		const known = affected.get(mapping);
		const lastExcludedAt = row.lastExcludedAt.getTime();
		affected.set(mapping, {
			...(known ?? { from: Infinity, settledUntil: 0, minutes: new Map() }),
			lastExcludedAt: Math.max(known?.lastExcludedAt ?? 0, lastExcludedAt),
		});
	}
	for (const [mapping, { lastExcludedAt }] of affected) {
		if (lastExcludedAt < oldest) {
			affected.delete(mapping);
		}
	}
	affectedReadAt = now;
}

// Every regional `used_model` in `log`. The catalogue alone is not enough: it can
// drop a region whose requests still count. Steps from one name to the next in
// the used_model index, so it reads one entry per name, not per log.
const REGIONAL_MODELS_TTL_MS = 10 * MINUTE_MS;
let regionalModels: { at: number; names: string[] } | null = null;

async function readRegionalModels(): Promise<string[]> {
	if (
		!regionalModels ||
		Date.now() - regionalModels.at >= REGIONAL_MODELS_TTL_MS
	) {
		const { rows } = await db.execute<{ used_model: string }>(sql`
			with recursive names as (
				(select used_model from ${log} order by used_model limit 1)
				union all
				select (
					select next.used_model from ${log} as next
					where next.used_model > names.used_model
					order by next.used_model limit 1
				)
				from names where names.used_model is not null
			)
			select used_model from names where used_model like '%:%'
		`);
		regionalModels = {
			at: Date.now(),
			names: rows.map((row) => row.used_model),
		};
	}
	return regionalModels.names;
}

const READ_ATTEMPTS = 3;

/**
 * Counts since `windowStart`, a minute boundary, without excluded logs, keyed by
 * `provider/model`. Only for mappings that served an excluded log; every other
 * mapping's history already is its answer. Read from `log` rather than
 * subtracted from the history: the history lags by seconds and can be replayed
 * or backfilled later, so a difference of the two would mix two points in time.
 *
 * Throws while an excluded log may be stored that is not recorded as such yet.
 */
export async function queryCountsWithoutExcluded(
	windowStart: Date,
	now = new Date(),
): Promise<Map<string, AlertCounts>> {
	if ((await readPeriods()).size === 0) {
		return new Map();
	}
	for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
		await drainPendingAlertLogs();
		const counts = await readCounts(windowStart, now);
		// A log is noted before it is stored. If none is open now, none was
		// missing when the counts were read. One noted in between was stored just
		// now, so it is in no minute that counts as final.
		if (!(await hasPendingExcluded())) {
			return counts;
		}
	}
	throw new Error("Excluded logs are still to be recorded");
}

async function readCounts(
	windowStart: Date,
	now: Date,
): Promise<Map<string, AlertCounts>> {
	await refreshAffected(now.getTime());
	if (affected.size === 0) {
		return new Map();
	}
	const start = windowStart.getTime();
	const settledUntil = await readSettledUntil(now.getTime());
	const catalogue = await db
		.select({
			usedModel: sql<string>`concat(${modelProviderMapping.providerId}, '/', ${modelProviderMapping.modelId}, ':' || ${modelProviderMapping.region})`,
		})
		.from(modelProviderMapping)
		.where(
			inArray(
				modelProviderMapping.modelId,
				[...affected.keys()].map((mapping) => mapping.split("/")[1]),
			),
		);
	const candidates = new Set([
		...affected.keys(),
		...catalogue.map(({ usedModel }) => usedModel),
		...(await readRegionalModels()),
	]);
	const end = now.getTime();
	const oldest = Math.floor((end - MAX_WINDOW_MS) / MINUTE_MS) * MINUTE_MS;
	const readFrom = new Map<string, number>();
	for (const [mapping, state] of affected) {
		const from = state.from <= start ? state.settledUntil : start;
		readFrom.set(mapping, Math.max(from, oldest));
		if (from === start) {
			// Nothing counts as read should this read fail half-way.
			state.from = Infinity;
		}
		for (const minute of state.minutes.keys()) {
			if (minute >= from || minute < oldest) {
				state.minutes.delete(minute);
			}
		}
	}
	for (
		let chunk = Math.min(...readFrom.values());
		chunk <= end;
		chunk += READ_CHUNK_MS
	) {
		const next = chunk + READ_CHUNK_MS;
		const usedModels = [...candidates].filter(
			(name) => (readFrom.get(name.split(":")[0]) ?? Infinity) < next,
		);
		if (usedModels.length === 0) {
			continue;
		}
		const rows = await readMinutes(
			usedModels,
			new Date(chunk),
			next > end ? null : new Date(next),
		);
		for (const { minute, usedModel, ...counts } of rows) {
			const mapping = usedModel.split(":")[0];
			if (minute < readFrom.get(mapping)!) {
				continue;
			}
			const { minutes } = affected.get(mapping)!;
			const sum = minutes.get(minute);
			if (!sum) {
				minutes.set(minute, counts);
				continue;
			}
			for (const field of COUNT_FIELDS) {
				sum[field] += counts[field];
			}
		}
	}
	const result = new Map<string, AlertCounts>();
	for (const [mapping, state] of affected) {
		state.from = Math.min(state.from, start);
		state.settledUntil = settledUntil;
		const total = Object.fromEntries(
			COUNT_FIELDS.map((field) => [field, 0]),
		) as AlertCounts;
		for (const [minute, counts] of state.minutes) {
			if (minute >= start) {
				for (const field of COUNT_FIELDS) {
					total[field] += counts[field];
				}
			}
		}
		result.set(mapping, total);
	}
	return result;
}
