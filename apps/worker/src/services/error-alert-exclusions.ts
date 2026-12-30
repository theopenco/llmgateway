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
import { isErrorAlertExcluded } from "@llmgateway/shared";

import {
	excludeAirsideInference,
	excludeGatewayContentFilterBlocks,
	excludeRecoveredSameProviderRegionRetry,
} from "./log-filters.js";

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

let periodsRead: {
	at: number;
	byKey: Map<string, ErrorAlertExclusion[]>;
} | null = null;

/** Exclusion periods by credential; most installs have none. */
async function readPeriods() {
	const now = Date.now();
	if (!periodsRead || now - periodsRead.at >= PERIODS_TTL_MS) {
		// Any status: a key turned off since still has requests in the queue.
		const keys = await db.query.providerKey.findMany({
			where: {
				managed: { eq: true },
				errorAlertExclusions: { isNotNull: true },
			},
			columns: { id: true, errorAlertExclusions: true },
		});
		periodsRead = {
			at: now,
			byKey: new Map(
				keys.map((key) => [key.id, key.errorAlertExclusions ?? []]),
			),
		};
	}
	return periodsRead.byKey;
}

/**
 * Records which of these logs the admin error-rate alerts leave out. Commit it
 * before the logs are stored, and do not store them when it fails: then every
 * snapshot that shows a log also shows whether it is left out.
 */
export async function recordAlertExcludedLogs(
	rows: LogInsertData[],
	queuedAt: Map<LogInsertData, number> = new Map(),
): Promise<void> {
	const byKey = await readPeriods();
	if (byKey.size === 0) {
		return;
	}
	const excluded = rows.flatMap((row) => {
		const periods = row.providerKeyId ? byKey.get(row.providerKeyId) : null;
		return row.id &&
			periods &&
			isErrorAlertExcluded(periods, queuedAt.get(row) ?? Date.now())
			? [{ logId: row.id, usedModel: row.usedModel }]
			: [];
	});
	if (excluded.length > 0) {
		await db
			.insert(errorAlertExcludedLog)
			.values(excluded)
			// A redelivered batch may be stored much later than it was recorded.
			.onConflictDoUpdate({
				target: errorAlertExcludedLog.logId,
				set: { createdAt: sql`now()` },
			});
	}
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
		const deleted = await db
			.delete(errorAlertExcludedLog)
			.where(
				inArray(
					errorAlertExcludedLog.logId,
					db
						.select({ logId: errorAlertExcludedLog.logId })
						.from(errorAlertExcludedLog)
						.where(lt(errorAlertExcludedLog.createdAt, cutoff))
						.orderBy(asc(errorAlertExcludedLog.createdAt))
						.limit(batchSize),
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

// Rows of a minute can still be committed for a moment after it closed.
const SETTLE_MS = 5 * MINUTE_MS;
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
	affected = new Map();
	affectedReadAt = null;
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

/**
 * Counts since `windowStart`, a minute boundary, without excluded logs, keyed by
 * `provider/model`. Only for mappings that served an excluded log; every other
 * mapping's history already is its answer. Read from `log` rather than
 * subtracted from the history: the history lags by seconds and can be replayed
 * or backfilled later, so a difference of the two would mix two points in time.
 */
export async function queryCountsWithoutExcluded(
	windowStart: Date,
	now = new Date(),
): Promise<Map<string, AlertCounts>> {
	await refreshAffected(now.getTime());
	if (affected.size === 0) {
		return new Map();
	}
	const start = windowStart.getTime();
	// The region-less root and each region the catalogue has, like the history.
	const regions = await db
		.select({
			mapping: sql<string>`concat(${modelProviderMapping.providerId}, '/', ${modelProviderMapping.modelId})`,
			region: modelProviderMapping.region,
		})
		.from(modelProviderMapping)
		.where(
			inArray(
				modelProviderMapping.modelId,
				[...affected.keys()].map((mapping) => mapping.split("/")[1]),
			),
		);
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
		const usedModels = regions.flatMap(({ mapping, region }) =>
			(readFrom.get(mapping) ?? Infinity) < next
				? [region ? `${mapping}:${region}` : mapping]
				: [],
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
	const settled = end - SETTLE_MS;
	const result = new Map<string, AlertCounts>();
	for (const [mapping, state] of affected) {
		state.from = Math.min(state.from, start);
		state.settledUntil = settled - (settled % MINUTE_MS);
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
