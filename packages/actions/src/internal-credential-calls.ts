import { redisClient } from "@llmgateway/cache";
import { db, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * Per-credential counts of the calls the gateway makes for itself (content
 * filter, request classifier, web search). They write no attributed `log` row,
 * so the rollups built from `log` miss them. Counted into a Redis hash on the
 * request path and flushed to `provider_key_internal_hourly_stats` by a worker
 * loop, like the limit hits in `limit-hits.ts`.
 */

export const INTERNAL_CREDENTIAL_CALLS_KEY = "internal_credential_calls";
const FLUSHING_KEY = `${INTERNAL_CREDENTIAL_CALLS_KEY}:flushing`;
/** Refreshed by every call, so only a long worker outage loses counts. */
const TTL_SECONDS = 7 * 24 * 60 * 60;
const FLUSH_CHUNK_SIZE = 500;
const HOUR_MS = 60 * 60 * 1000;

const OUTCOMES = [
	"ok",
	"client_error",
	"gateway_error",
	"upstream_error",
] as const;
export type InternalCredentialCallOutcome = (typeof OUTCOMES)[number];

interface InternalCredentialCall {
	providerKeyId: string;
	/** Upstream model, or what stands in for one (a search engine). */
	model: string;
	outcome: InternalCredentialCallOutcome;
	now?: number;
}

/** Count one call. Fails open: a Redis error is logged, never thrown. */
export async function recordInternalCredentialCall({
	providerKeyId,
	model,
	outcome,
	now = Date.now(),
}: InternalCredentialCall): Promise<void> {
	try {
		const hour = Math.floor(now / HOUR_MS);
		const results = await redisClient
			.pipeline()
			.hincrby(
				INTERNAL_CREDENTIAL_CALLS_KEY,
				// Model last: it is the only part that could hold the separator.
				[hour, providerKeyId, outcome, model].join("|"),
				1,
			)
			.expire(INTERNAL_CREDENTIAL_CALLS_KEY, TTL_SECONDS)
			.exec();
		// A failed command resolves with its error instead of rejecting.
		const failed = results?.find(([error]) => error)?.[0];
		if (failed) {
			throw failed;
		}
	} catch (error) {
		logger.error("Failed to record internal credential call", error as Error);
	}
}

type StatsInsert = typeof tables.providerKeyInternalHourlyStats.$inferInsert;

function parseCounts(hash: Record<string, string>): StatsInsert[] {
	const rows = new Map<string, StatsInsert & { requestCount: number }>();
	for (const [field, value] of Object.entries(hash)) {
		const [hour, providerKeyId, outcomeName, ...modelParts] = field.split("|");
		const model = modelParts.join("|");
		const outcome = OUTCOMES.find((known) => known === outcomeName);
		const hourTimestamp = new Date(Number(hour) * HOUR_MS);
		const count = Number(value);
		if (
			!providerKeyId ||
			!model ||
			!outcome ||
			!Number.isInteger(count) ||
			Number.isNaN(hourTimestamp.getTime())
		) {
			logger.warn("Skipping malformed internal credential call count", {
				field,
			});
			continue;
		}
		const id = `${hour}|${providerKeyId}|${model}`;
		const row = rows.get(id) ?? {
			providerKeyId,
			hourTimestamp,
			model,
			requestCount: 0,
		};
		row.requestCount += count;
		if (outcome === "client_error") {
			row.clientErrorCount = count;
		} else if (outcome === "gateway_error") {
			row.gatewayErrorCount = count;
		} else if (outcome === "upstream_error") {
			row.upstreamErrorCount = count;
		}
		rows.set(id, row);
	}
	return [...rows.values()];
}

async function addCounts(rows: StatsInsert[]) {
	const stats = tables.providerKeyInternalHourlyStats;
	// One transaction, so a failed chunk leaves the whole hash to be retried.
	await db.transaction(async (tx) => {
		for (let i = 0; i < rows.length; i += FLUSH_CHUNK_SIZE) {
			await tx
				.insert(stats)
				.values(rows.slice(i, i + FLUSH_CHUNK_SIZE))
				.onConflictDoUpdate({
					target: [stats.providerKeyId, stats.hourTimestamp, stats.model],
					set: {
						requestCount: sql`${stats.requestCount} + excluded.request_count`,
						clientErrorCount: sql`${stats.clientErrorCount} + excluded.client_error_count`,
						gatewayErrorCount: sql`${stats.gatewayErrorCount} + excluded.gateway_error_count`,
						upstreamErrorCount: sql`${stats.upstreamErrorCount} + excluded.upstream_error_count`,
						updatedAt: new Date(),
					},
				});
		}
	});
}

/**
 * Add the buffered counts to Postgres and return the rows written. The hash is
 * renamed first, so calls counted meanwhile start a new one; a renamed hash
 * left by a failed run is drained first. The caller must hold a lock: two
 * flushers would overwrite each other's renamed hash. A crash between the
 * commit and the delete counts that batch twice.
 */
export async function flushInternalCredentialCalls(): Promise<number> {
	let flushed = 0;
	for (const source of [FLUSHING_KEY, INTERNAL_CREDENTIAL_CALLS_KEY]) {
		if (!(await redisClient.exists(source))) {
			continue;
		}
		if (source !== FLUSHING_KEY) {
			await redisClient.rename(source, FLUSHING_KEY);
		}
		const rows = parseCounts(await redisClient.hgetall(FLUSHING_KEY));
		await addCounts(rows);
		await redisClient.del(FLUSHING_KEY);
		flushed += rows.length;
	}
	return flushed;
}
