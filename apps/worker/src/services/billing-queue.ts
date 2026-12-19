import { BILLING_QUEUE, storageRedisClient } from "@llmgateway/cache";
import { and, db, eq, gte, isNull, log, lt, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * `processed_at` of a row handed to the billing queue: set at insert so the
 * `processed_at IS NULL` scan skips it, and distinct from a real settlement
 * time so `requeueUnsettledLogs` can find rows the queue lost.
 */
export const BILLING_QUEUED_AT = new Date(0);

/** Settlement rows older than this are pruned. */
export const LOG_SETTLEMENT_RETENTION_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
export const LOG_SETTLEMENT_RETENTION_MS =
	LOG_SETTLEMENT_RETENTION_DAYS * DAY_MS;
// A day of margin, so no queued row's settlement can have been pruned.
const QUEUED_LOG_MAX_AGE_MS = LOG_SETTLEMENT_RETENTION_MS - DAY_MS;

/**
 * Queued rows created before this are never settled from the queue: their
 * settlement row may be pruned, so a long-stuck redelivery could bill twice.
 */
export function oldestSettleableQueuedLog(now = new Date()): Date {
	return new Date(now.getTime() - QUEUED_LOG_MAX_AGE_MS);
}

/**
 * Whether the log queue consumer hands billable rows to the Redis billing
 * queue instead of leaving them for the `processed_at IS NULL` scan.
 */
export function isBillingQueueEnabled(): boolean {
	return process.env.BILLING_QUEUE_ENABLED === "true";
}

/**
 * Pushes persisted log ids onto the billing queue. If Redis refuses them, the
 * rows go back to the `processed_at IS NULL` scan, so a storage Redis outage
 * delays nothing. Throws only when both fail; the caller then retries the
 * whole log batch, and settlement skips ids it already billed.
 */
export async function enqueueForBilling(ids: string[]): Promise<void> {
	if (ids.length === 0) {
		return;
	}
	try {
		await storageRedisClient.rpush(BILLING_QUEUE, ...ids);
	} catch (error) {
		logger.error(
			"Failed to enqueue logs for billing; settling them from the log table",
			error instanceof Error ? error : new Error(String(error)),
		);
		await returnQueuedLogsToScan(ids);
	}
}

/**
 * Hands rows still waiting on the billing queue back to the
 * `processed_at IS NULL` scan. A real timestamp or a settlement row means the
 * log was already billed, and rows past the queue's age limit may have lost
 * their settlement row, so all of those are left alone.
 */
export async function returnQueuedLogsToScan(ids: string[]): Promise<void> {
	if (ids.length === 0) {
		return;
	}
	await db
		.update(log)
		.set({ processedAt: null })
		.where(
			and(
				sql`${log.id} = ANY(${sql.param(ids)}::text[])`,
				eq(log.processedAt, BILLING_QUEUED_AT),
				gte(log.createdAt, oldestSettleableQueuedLog()),
				sql`NOT EXISTS (SELECT 1 FROM ${tables.logSettlement} WHERE ${tables.logSettlement.logId} = ${log.id})`,
			),
		);
}

/** Deletes settlement rows past retention, in batches. Returns rows deleted. */
export async function pruneLogSettlements(
	now = new Date(),
	batchSize = 10_000,
	maxBatches = 100,
): Promise<number> {
	const cutoff = new Date(now.getTime() - LOG_SETTLEMENT_RETENTION_MS);
	let deleted = 0;
	for (let batch = 0; batch < maxBatches; batch++) {
		const rows = await db
			.delete(tables.logSettlement)
			.where(
				sql`${tables.logSettlement.logId} IN (SELECT ${tables.logSettlement.logId} FROM ${tables.logSettlement} WHERE ${tables.logSettlement.settledAt} < ${cutoff} LIMIT ${batchSize})`,
			)
			.returning({ logId: tables.logSettlement.logId });
		deleted += rows.length;
		if (rows.length < batchSize) {
			break;
		}
	}
	return deleted;
}

const REQUEUE_WINDOW_MS = 5 * 60 * 1000;
const REQUEUE_PUSH_CHUNK = 1000;

export interface RequeueUnsettledLogsOptions {
	from: Date;
	to: Date;
	apply: boolean;
	now?: Date;
}

/**
 * Finds rows handed to the billing queue that were never settled, such as
 * after the storage Redis lost data, and re-enqueues them when `apply` is set.
 * Settlement skips ids it already billed, so overlapping runs are safe. The
 * window must lie inside settlement retention: older settlement rows are
 * pruned, and their logs would be billed twice.
 */
export async function requeueUnsettledLogs({
	from,
	to,
	apply,
	now = new Date(),
}: RequeueUnsettledLogsOptions): Promise<{ found: number; requeued: number }> {
	const earliest = oldestSettleableQueuedLog(now);
	if (from < earliest) {
		throw new Error(
			`from must be after ${earliest.toISOString()}: settlement rows older than ${LOG_SETTLEMENT_RETENTION_DAYS} days are pruned`,
		);
	}
	// Future windows hold no rows; don't scan them.
	const until = to > now ? now : to;
	if (until <= from) {
		throw new Error("to must be after from, and from must be in the past");
	}

	let found = 0;
	let requeued = 0;
	for (
		let start = from.getTime();
		start < until.getTime();
		start += REQUEUE_WINDOW_MS
	) {
		const end = new Date(Math.min(start + REQUEUE_WINDOW_MS, until.getTime()));
		const rows = await db
			.select({ id: log.id })
			.from(log)
			.leftJoin(tables.logSettlement, eq(tables.logSettlement.logId, log.id))
			.where(
				and(
					gte(log.createdAt, new Date(start)),
					lt(log.createdAt, end),
					eq(log.processedAt, BILLING_QUEUED_AT),
					isNull(tables.logSettlement.logId),
				),
			);
		const ids = rows.map((row) => row.id);
		found += ids.length;
		if (apply) {
			// Chunked: a dense window can hold more ids than one call can spread.
			for (let i = 0; i < ids.length; i += REQUEUE_PUSH_CHUNK) {
				await storageRedisClient.rpush(
					BILLING_QUEUE,
					...ids.slice(i, i + REQUEUE_PUSH_CHUNK),
				);
			}
			requeued += ids.length;
		}
	}
	return { found, requeued };
}
