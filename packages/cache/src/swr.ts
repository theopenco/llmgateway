import { logger } from "@llmgateway/logger";

import {
	DbCircuitOpenError,
	dbCircuitAllowsRequest,
	recordDbFailure,
	recordDbSuccess,
} from "./db-circuit-breaker.js";
import { fanOutCacheInvalidation } from "./invalidation-fanout.js";
import { redisClient } from "./redis.js";

import type { Redis } from "ioredis";

export const SWR_PREFIX = "swr:v2:";
export const SWR_TABLE_INDEX_PREFIX = "swr:v2:tables:";
export const SWR_THROTTLE_PREFIX = "swr:v2:throttle:";
export const SWR_DEFAULT_TTL_SECONDS = 14400;
export const SWR_BATCH_SIZE = 500;

// The SWR mirror is only a fallback served when the underlying fetcher (a
// Postgres query) throws. The happy path never reads it, so it does NOT need to
// be rewritten on every successful request — doing so adds a Redis pipeline
// (SET + SADD/EXPIRE per table) to every hot-path query and, at hundreds of
// req/s with ~15-30 cached queries each, becomes a dominant source of Redis
// load. We instead refresh a given key's mirror at most once per throttle
// window, collapsing the per-request pipeline to a single conditional SET.
//
// The throttle marker lives in Redis on purpose: the thing it gates — the
// mirror — also lives in Redis and can disappear out from under us (eviction,
// TTL, FLUSHDB, failover). A purely in-memory marker would desync from that and
// suppress re-priming for a full window even though the mirror is gone,
// silently removing the disaster fallback. A Redis-side marker is cleared by
// the same events that drop the mirror; the short local skip below bounds the
// re-priming delay to SWR_MIRROR_LOCAL_SKIP_MS.
export const SWR_MIRROR_WRITE_THROTTLE_SECONDS = 30;

// On top of the Redis marker, each process skips the SET NX for a key it
// checked within the last SWR_MIRROR_LOCAL_SKIP_MS. Without this every cached
// query costs one Redis write per request (~35 per chat completion). The
// bound: when Redis loses a mirror (eviction, flush, failover, or an
// invalidation from another process) this process re-primes it up to
// SWR_MIRROR_LOCAL_SKIP_MS later. Request results never depend on it.
export const SWR_MIRROR_LOCAL_SKIP_MS = 5_000;
// Insertion order is claim order, so expired entries sit at the front.
const localMirrorClaims = new Map<string, number>();

function rememberLocalMirrorClaim(throttleKey: string, now: number): void {
	for (const [claimKey, claimedAt] of localMirrorClaims) {
		if (now - claimedAt < SWR_MIRROR_LOCAL_SKIP_MS) {
			break;
		}
		localMirrorClaims.delete(claimKey);
	}
	localMirrorClaims.delete(throttleKey);
	localMirrorClaims.set(throttleKey, now);
}

/** Forget the per-process throttle state; the next fetch re-checks Redis. */
export function resetSwrLocalMirrorClaims(): void {
	localMirrorClaims.clear();
}

// Returns true if this caller won the throttle slot and should (re)write the
// mirror. Uses SET NX so exactly one caller per window per key wins. Fails open
// (returns true) on Redis error so an unavailable Redis never suppresses a
// write the caller would otherwise make.
async function claimMirrorWrite(key: string): Promise<boolean> {
	const throttleKey = swrThrottleKey(key);
	const now = Date.now();
	const lastClaim = localMirrorClaims.get(throttleKey);
	if (lastClaim !== undefined && now - lastClaim < SWR_MIRROR_LOCAL_SKIP_MS) {
		return false;
	}
	rememberLocalMirrorClaim(throttleKey, now);
	try {
		const result = await redisClient.set(
			throttleKey,
			"1",
			"EX",
			SWR_MIRROR_WRITE_THROTTLE_SECONDS,
			"NX",
		);
		return result === "OK";
	} catch (error) {
		logger.error(
			"Error claiming SWR mirror write throttle",
			error instanceof Error ? error : new Error(String(error)),
			{ key },
		);
		return true;
	}
}

const SWR_NONE_SENTINEL = "__swrNone" as const;

interface SwrNoneSentinel {
	[SWR_NONE_SENTINEL]: true;
}

function isNoneSentinel(value: unknown): value is SwrNoneSentinel {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as Record<string, unknown>)[SWR_NONE_SENTINEL] === true
	);
}

// Mirrors hold database rows, whose timestamp columns are Date objects. Plain
// JSON turns them into ISO strings, so a row served as the stale fallback
// would break every caller that does `row.expiresAt.getTime()`. Dates are
// written as a tagged object and revived on read, so the fallback has the same
// shape as the fetcher's result.
const SWR_DATE_TAG = "__swrDate" as const;

// Part of the mirror and throttle keys. Bump it whenever the serialized mirror
// format changes, so a build never reads a mirror written in another format
// (e.g. one with dates stored as plain strings).
export const SWR_MIRROR_FORMAT = "f2";

export function serializeSwrValue(value: unknown): string {
	return JSON.stringify(value, function (this: unknown, key, replaced) {
		// `replaced` has already been through Date#toJSON; read the original.
		const original = (this as Record<string, unknown>)[key];
		if (original instanceof Date) {
			const time = original.getTime();
			return { [SWR_DATE_TAG]: Number.isNaN(time) ? null : time };
		}
		return replaced as unknown;
	});
}

export function deserializeSwrValue(serialized: string): unknown {
	return JSON.parse(serialized, (_key, value: unknown) => {
		if (
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			SWR_DATE_TAG in value &&
			Object.keys(value).length === 1
		) {
			const time = (value as Record<string, unknown>)[SWR_DATE_TAG];
			return new Date(typeof time === "number" ? time : Number.NaN);
		}
		return value;
	});
}

// Mirrors hold serialized database rows, so an entry written before a schema
// change can be missing (or have renamed) columns the reader expects — served
// during a Postgres outage, that reads as a row with fields silently gone.
// `@llmgateway/db` stamps its column-layout fingerprint here at import, and it
// namespaces the mirror and throttle keys rather than just tagging the payload:
// during a rolling deploy each build then keeps its own usable fallback instead
// of overwriting — or throttling away — the other's. The table index stays
// unversioned, so a mutation still evicts every layout's mirror. Kept as a
// setter rather than an import because `@llmgateway/db` depends on this
// package, not the reverse.
let schemaVersion = "unversioned";

export function setSwrSchemaVersion(version: string): void {
	schemaVersion = version;
}

export function getSwrStaleTtlSeconds(): number {
	const raw = process.env.SWR_STALE_TTL_SECONDS;
	if (!raw) {
		return SWR_DEFAULT_TTL_SECONDS;
	}
	const parsed = parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return SWR_DEFAULT_TTL_SECONDS;
	}
	return parsed;
}

export function swrMirrorKey(key: string): string {
	return `${SWR_PREFIX}${SWR_MIRROR_FORMAT}:${schemaVersion}:${key}`;
}

export function swrThrottleKey(key: string): string {
	return `${SWR_THROTTLE_PREFIX}${SWR_MIRROR_FORMAT}:${schemaVersion}:${key}`;
}

function tableIndexKey(table: string): string {
	return SWR_TABLE_INDEX_PREFIX + table;
}

async function writeMirror<T>(
	key: string,
	tables: string[],
	value: T,
): Promise<boolean> {
	try {
		const ttl = getSwrStaleTtlSeconds();
		const cacheKey = swrMirrorKey(key);
		const payload =
			value === undefined ? ({ [SWR_NONE_SENTINEL]: true } as const) : value;

		const pipeline = redisClient.pipeline();
		pipeline.set(cacheKey, serializeSwrValue(payload), "EX", ttl);
		for (const table of tables) {
			const indexKey = tableIndexKey(table);
			pipeline.sadd(indexKey, cacheKey);
			pipeline.expire(indexKey, ttl + 60);
		}
		await pipeline.exec();
		return true;
	} catch (error) {
		logger.error(
			"Error writing SWR mirror",
			error instanceof Error ? error : new Error(String(error)),
			{ key },
		);
		return false;
	}
}

// Release the throttle slot so the next request retries the write. Used when a
// claimed write fails, so a transient Redis write error does not suppress the
// mirror (and weaken the stale fallback) for the whole throttle window.
async function releaseMirrorThrottle(key: string): Promise<void> {
	localMirrorClaims.delete(swrThrottleKey(key));
	try {
		await redisClient.del(swrThrottleKey(key));
	} catch {
		// Best-effort: the throttle key's own TTL bounds how long it can wrongly
		// suppress writes, so a failed release is non-fatal.
	}
}

async function readMirror<T>(
	key: string,
): Promise<{ hit: true; value: T } | { hit: false }> {
	const cached = await redisClient.get(swrMirrorKey(key));
	if (cached === null) {
		return { hit: false };
	}
	const parsed = deserializeSwrValue(cached);
	if (isNoneSentinel(parsed)) {
		return { hit: true, value: undefined as T };
	}
	return { hit: true, value: parsed as T };
}

// Coalesce concurrent fetches for the same key: identical lookups issued while
// one is already in flight (parallel routing candidates, simultaneous requests
// on the same org/project) share its result instead of each paying their own
// query round trips.
const inFlightFetches = new Map<string, Promise<unknown>>();

export async function swrWrap<T>(
	key: string,
	tables: string[],
	fetcher: () => Promise<T>,
): Promise<T> {
	const existing = inFlightFetches.get(key);
	if (existing) {
		return await (existing as Promise<T>);
	}
	const fetchPromise = swrFetch(key, tables, fetcher);
	inFlightFetches.set(key, fetchPromise);
	try {
		return await fetchPromise;
	} finally {
		inFlightFetches.delete(key);
	}
}

async function swrFetch<T>(
	key: string,
	tables: string[],
	fetcher: () => Promise<T>,
): Promise<T> {
	let value: T;
	try {
		// While Postgres is unavailable, skip straight to the stale mirror
		// instead of queueing on the pool's connection timeout per request.
		if (!dbCircuitAllowsRequest()) {
			throw new DbCircuitOpenError();
		}
		try {
			value = await fetcher();
		} catch (error) {
			recordDbFailure(error);
			throw error;
		}
		recordDbSuccess();
	} catch (error) {
		try {
			const result = await readMirror<T>(key);
			if (result.hit) {
				logger.warn(
					"serving SWR stale fallback",
					error instanceof DbCircuitOpenError
						? { key, circuitOpen: true }
						: { key },
				);
				return result.value;
			}
		} catch (redisError) {
			logger.error(
				"Error reading SWR mirror for fallback",
				redisError instanceof Error
					? redisError
					: new Error(String(redisError)),
				{ key },
			);
		}
		throw error;
	}

	// Mirror bookkeeping is pure disaster-fallback maintenance — the caller's
	// result never depends on it, so it must not add Redis round trips to the
	// request's critical path. Every step below catches its own errors, so
	// this floating chain cannot produce an unhandled rejection.
	const bookkeeping = (async () => {
		if (await claimMirrorWrite(key)) {
			const wrote = await writeMirror(key, tables, value);
			if (!wrote) {
				await releaseMirrorThrottle(key);
			}
		}
	})();
	pendingMirrorWrites.add(bookkeeping);
	void bookkeeping.finally(() => pendingMirrorWrites.delete(bookkeeping));
	return value;
}

const pendingMirrorWrites = new Set<Promise<void>>();

// Await all in-flight mirror bookkeeping. Mirror writes are detached from the
// request path, so tests (and graceful shutdown) need a way to wait for them.
export async function waitForSwrMirrorWrites(): Promise<void> {
	while (pendingMirrorWrites.size > 0) {
		await Promise.allSettled(Array.from(pendingMirrorWrites));
	}
}

/**
 * Evict the SWR mirrors indexed under `tables` from one Redis. Throws on Redis
 * errors; callers go through `invalidateSwrByTables` or, when batching it
 * with other evictions, `fanOutCacheInvalidation`.
 */
export async function evictSwrMirrors(
	client: Redis,
	tables: string[],
): Promise<void> {
	if (tables.length === 0) {
		return;
	}
	const allKeysToDelete = new Set<string>();
	// Issued together so auto-pipelining sends them in one round trip, which
	// matters for a cross-region fan-out host.
	const memberSets = await Promise.all(
		tables.map(async (table) => await client.smembers(tableIndexKey(table))),
	);
	for (const member of memberSets.flat()) {
		allKeysToDelete.add(member);
	}

	if (allKeysToDelete.size > 0) {
		// Also drop the write-throttle markers for the invalidated keys so the
		// next fetch repopulates the mirror immediately instead of waiting out
		// the throttle window.
		const keysArray = Array.from(allKeysToDelete);
		// Derived from the member rather than rebuilt from this process's schema
		// version, so mirrors another build wrote lose their throttle marker too.
		const throttleKeys = keysArray.map(
			(cacheKey) => SWR_THROTTLE_PREFIX + cacheKey.slice(SWR_PREFIX.length),
		);
		const allUnlinkKeys = [...keysArray, ...throttleKeys];
		for (let i = 0; i < allUnlinkKeys.length; i += SWR_BATCH_SIZE) {
			const batch = allUnlinkKeys.slice(i, i + SWR_BATCH_SIZE);
			if (batch.length > 0) {
				await client.unlink(...batch);
			}
		}
	}

	await client.del(...tables.map(tableIndexKey));
}

export async function invalidateSwrByTables(tables: string[]): Promise<void> {
	if (tables.length === 0) {
		return;
	}
	try {
		await fanOutCacheInvalidation(
			"swr.invalidateByTables",
			redisClient,
			async (client) => await evictSwrMirrors(client, tables),
		);
	} catch (error) {
		logger.error(
			"Error invalidating SWR mirrors by tables",
			error instanceof Error ? error : new Error(String(error)),
			{ tables },
		);
	} finally {
		// Re-prime the invalidated mirrors from this process on the next fetch.
		resetSwrLocalMirrorClaims();
	}
}
