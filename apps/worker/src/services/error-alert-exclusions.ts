import {
	and,
	db,
	eq,
	errorAlertExcludedLog,
	gte,
	log,
	lt,
	modelProviderMapping,
	modelProviderMappingHistory,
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
// A log is recorded this long before it is stored at most.
const RECORD_LEAD_MS = 10 * MINUTE_MS;
// Must stay well below ERROR_ALERT_EXCLUSION_LEAD_MS, see there.
const PERIODS_TTL_MS = 2_000;
// The widest alert window is a day.
const RETENTION_MS = 2 * 24 * 60 * MINUTE_MS;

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
 * Records which of these logs the admin error-rate alerts leave out. Runs before
 * the logs are stored, so an alert never counts one it cannot leave out.
 */
export async function recordAlertExcludedLogs(
	rows: LogInsertData[],
	queuedAt: Map<LogInsertData, number>,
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
			? [{ logId: row.id }]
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

export async function cleanupAlertExcludedLogs(): Promise<void> {
	await db
		.delete(errorAlertExcludedLog)
		.where(
			lt(errorAlertExcludedLog.createdAt, new Date(Date.now() - RETENTION_MS)),
		);
}

export interface AlertExcludedCounts {
	modelId: string;
	providerId: string;
	logsCount: number;
	clientErrorsCount: number;
	gatewayErrorsCount: number;
	upstreamErrorsCount: number;
	retriedGatewayErrorsCount: number;
	retriedUpstreamErrorsCount: number;
}

/**
 * Per minute, what excluded logs contribute to the mapping history: the same
 * rows the rollup counts, and only where it wrote the mapping's minute.
 */
async function readExcludedMinutes(from: Date) {
	const model = sql`split_part(${log.usedModel}, '/', 2)`;
	const minute = sql`date_trunc('minute', ${log.createdAt})`;
	const modelId = sql<string>`split_part(${model}, ':', 1)`;
	const region = sql<string | null>`nullif(split_part(${model}, ':', 2), '')`;
	const count = (condition: ReturnType<typeof sql>) =>
		sql<number>`(count(*) filter (where ${condition}))::int`;
	const reason = (value: string) =>
		sql`${log.unifiedFinishReason} = ${sql.raw(`'${value}'`)}`;
	const retried = sql`${log.retried} = true`;
	const excluded = db
		.select({
			minute: minute.as("minute"),
			modelId: modelId.as("excluded_model_id"),
			providerId: sql<string>`${log.usedProvider}`.as("excluded_provider_id"),
			region: region.as("excluded_region"),
			logsCount: sql<number>`count(*)::int`.as("excluded_logs"),
			clientErrorsCount: count(reason("client_error")).as("excluded_client"),
			gatewayErrorsCount: count(reason("gateway_error")).as("excluded_gateway"),
			upstreamErrorsCount: count(reason("upstream_error")).as(
				"excluded_upstream",
			),
			retriedGatewayErrorsCount: count(
				sql`${retried} and ${reason("gateway_error")}`,
			).as("excluded_retried_gateway"),
			retriedUpstreamErrorsCount: count(
				sql`${retried} and ${reason("upstream_error")}`,
			).as("excluded_retried_upstream"),
		})
		.from(errorAlertExcludedLog)
		.innerJoin(log, eq(log.id, errorAlertExcludedLog.logId))
		.where(
			and(
				gte(
					errorAlertExcludedLog.createdAt,
					new Date(from.getTime() - RECORD_LEAD_MS),
				),
				gte(log.createdAt, from),
				eq(log.usedMode, "credits"),
				excludeRecoveredSameProviderRegionRetry(),
				excludeAirsideInference(),
				excludeGatewayContentFilterBlocks(),
			),
		)
		.groupBy(minute, modelId, log.usedProvider, region)
		.as("excluded");
	return await db
		.select({
			minute: sql`extract(epoch from ${excluded.minute}) * 1000`.mapWith(
				Number,
			),
			modelId: excluded.modelId,
			providerId: excluded.providerId,
			logsCount: excluded.logsCount,
			clientErrorsCount: excluded.clientErrorsCount,
			gatewayErrorsCount: excluded.gatewayErrorsCount,
			upstreamErrorsCount: excluded.upstreamErrorsCount,
			retriedGatewayErrorsCount: excluded.retriedGatewayErrorsCount,
			retriedUpstreamErrorsCount: excluded.retriedUpstreamErrorsCount,
		})
		.from(excluded)
		.innerJoin(
			modelProviderMapping,
			and(
				eq(modelProviderMapping.modelId, excluded.modelId),
				eq(modelProviderMapping.providerId, excluded.providerId),
				sql`${modelProviderMapping.region} is not distinct from ${excluded.region}`,
			),
		)
		.innerJoin(
			modelProviderMappingHistory,
			and(
				eq(
					modelProviderMappingHistory.modelProviderMappingId,
					modelProviderMapping.id,
				),
				eq(modelProviderMappingHistory.minuteTimestamp, excluded.minute),
				eq(modelProviderMappingHistory.usedMode, "credits"),
			),
		);
}

// Rows of a minute can still be committed for a moment after it closed.
const SETTLE_MS = 5 * MINUTE_MS;

// Closed minutes do not change, so each is read once per process. A check then
// reads the last minutes only, whatever the window.
let minutesRead: {
	from: number;
	settledUntil: number;
	rows: Awaited<ReturnType<typeof readExcludedMinutes>>;
} | null = null;

/** Forget what was read (tests). */
export function resetAlertExclusionCaches() {
	periodsRead = null;
	minutesRead = null;
}

/** Excluded counts since `windowStart`, a minute boundary, per provider and model. */
export async function queryAlertExcludedCounts(
	windowStart: Date,
	now = new Date(),
): Promise<AlertExcludedCounts[]> {
	const start = windowStart.getTime();
	const known = minutesRead && minutesRead.from <= start ? minutesRead : null;
	const oldest = now.getTime() - RETENTION_MS;
	const readFrom = known ? Math.max(known.settledUntil, oldest) : start;
	const fresh = await readExcludedMinutes(new Date(readFrom));
	const rows = [
		...(known?.rows.filter(
			({ minute }) => minute < readFrom && minute >= oldest,
		) ?? []),
		...fresh,
	];
	const settled = now.getTime() - SETTLE_MS;
	minutesRead = {
		from: Math.max(known?.from ?? start, oldest),
		settledUntil: settled - (settled % MINUTE_MS),
		rows,
	};
	const totals = new Map<string, AlertExcludedCounts>();
	for (const { minute, ...row } of rows) {
		if (minute < start) {
			continue;
		}
		const key = `${row.modelId}|${row.providerId}`;
		const total = totals.get(key);
		if (!total) {
			totals.set(key, row);
			continue;
		}
		total.logsCount += row.logsCount;
		total.clientErrorsCount += row.clientErrorsCount;
		total.gatewayErrorsCount += row.gatewayErrorsCount;
		total.upstreamErrorsCount += row.upstreamErrorsCount;
		total.retriedGatewayErrorsCount += row.retriedGatewayErrorsCount;
		total.retriedUpstreamErrorsCount += row.retriedUpstreamErrorsCount;
	}
	return [...totals.values()];
}
