import { logger } from "@llmgateway/logger";

import { redisClient } from "./redis.js";

// Logs whose error-alert exclusion is still to be decided and recorded, by log
// id. Written before the log is stored by whoever cannot record it right there;
// the worker drains it. Only the admin error-rate alerts depend on it.
export const PENDING_ALERT_LOGS_KEY =
	"error_alert_pending_logs_" + process.env.NODE_ENV;

const MAX_PENDING = 200_000;
// Twice the widest alert window.
const TTL_SECONDS = 2 * 24 * 60 * 60;
const TIMEOUT_MS = 1_000;

export interface PendingAlertLog {
	logId: string;
	usedModel: string;
	providerKeyId: string;
	/** When the request was queued or finished, epoch ms. */
	queuedAt: number;
}

/** Rejects once `ms` passed; the work itself may go on. */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Timed out after ${ms}ms`)),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function add(logs: PendingAlertLog[]): Promise<void> {
	if ((await redisClient.hlen(PENDING_ALERT_LOGS_KEY)) >= MAX_PENDING) {
		throw new Error("Too many logs wait for their error-alert exclusion");
	}
	await redisClient
		.multi()
		.hset(
			PENDING_ALERT_LOGS_KEY,
			Object.fromEntries(logs.map((log) => [log.logId, JSON.stringify(log)])),
		)
		.expire(PENDING_ALERT_LOGS_KEY, TTL_SECONDS)
		.exec();
}

/**
 * Leaves the exclusion of these logs to the worker. Never throws and never waits
 * long: storing and billing a log goes first. A log lost here counts in the
 * error-rate alerts.
 */
export async function deferAlertExclusion(
	logs: PendingAlertLog[],
): Promise<void> {
	if (logs.length === 0) {
		return;
	}
	try {
		await withTimeout(add(logs), TIMEOUT_MS);
	} catch (error) {
		logger.error("Could not note logs for their error-alert exclusion", {
			logs: logs.length,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Pending logs in batches; one added meanwhile may be left for the next read. */
export async function* readPendingAlertLogs(): AsyncGenerator<
	PendingAlertLog[]
> {
	let cursor = "0";
	do {
		const [next, fields] = await redisClient.hscan(
			PENDING_ALERT_LOGS_KEY,
			cursor,
			"COUNT",
			1000,
		);
		cursor = next;
		const values = fields.filter((_, index) => index % 2 === 1);
		if (values.length > 0) {
			yield values.map((value) => JSON.parse(value) as PendingAlertLog);
		}
	} while (cursor !== "0");
}

export async function removePendingAlertLogs(
	logs: PendingAlertLog[],
): Promise<void> {
	await redisClient.hdel(
		PENDING_ALERT_LOGS_KEY,
		...logs.map(({ logId }) => logId),
	);
}
