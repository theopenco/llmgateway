import { Redis } from "ioredis";

import { logger } from "@llmgateway/logger";

import { baseRedisOptions } from "./redis-options.js";

// Deployments in other regions keep their own cache Redis but read the same
// Postgres. Every invalidation of cached rows is applied to the primary Redis
// and, through this module, to each Redis listed in
// CACHE_INVALIDATION_REDIS_HOSTS (`host:port,host:port`). Unset means no extra
// clients and today's behaviour.
//
// Extra hosts are best-effort: they run detached from the caller, bounded by a
// timeout, and a failure is logged and counted but never thrown. A missed
// eviction only leaves a remote entry stale until its TTL.
export const CACHE_INVALIDATION_FANOUT_TIMEOUT_MS = 3_000;

interface FanoutTarget {
	host: string;
	port: number;
	address: string;
	client: Redis;
}

let targets: FanoutTarget[] | undefined;
let failureCount = 0;
const pending = new Set<Promise<void>>();

export function parseCacheInvalidationHosts(
	raw: string | undefined,
): { host: string; port: number }[] {
	if (!raw) {
		return [];
	}
	const parsed: { host: string; port: number }[] = [];
	for (const entry of raw.split(",")) {
		const value = entry.trim();
		if (!value) {
			continue;
		}
		const match = /^(.+):(\d{1,5})$/.exec(value);
		const port = match ? Number(match[2]) : 0;
		if (!match || port < 1 || port > 65535) {
			logger.error("Ignoring invalid CACHE_INVALIDATION_REDIS_HOSTS entry", {
				entry: value,
			});
			continue;
		}
		parsed.push({ host: match[1], port });
	}
	return parsed;
}

function getTargets(): FanoutTarget[] {
	if (targets) {
		return targets;
	}
	targets = parseCacheInvalidationHosts(
		process.env.CACHE_INVALIDATION_REDIS_HOSTS,
	).map(({ host, port }) => {
		const address = `${host}:${port}`;
		return { host, port, address, client: createClient(host, port, address) };
	});
	return targets;
}

function createClient(host: string, port: number, address: string): Redis {
	const client = new Redis({
		host,
		port,
		...baseRedisOptions(),
		password: process.env.CACHE_INVALIDATION_REDIS_PASSWORD,
		// Connect on first invalidation, and fail queued commands fast
		// instead of retrying them through a long outage.
		lazyConnect: true,
		maxRetriesPerRequest: 1,
		connectTimeout: CACHE_INVALIDATION_FANOUT_TIMEOUT_MS,
		commandTimeout: CACHE_INVALIDATION_FANOUT_TIMEOUT_MS,
	});
	client.on("error", (err) =>
		logger.warn("Cache invalidation Redis client error", {
			host: address,
			error: err instanceof Error ? err.message : String(err),
		}),
	);
	return client;
}

// commandTimeout rejects a command but leaves it queued until a reply or a
// closed connection, so a host that accepts connections but stops replying
// would grow the queue on every invalidation. Swap in a fresh client and close
// the stalled one, which fails its queued commands. Overlapping attempts can
// time out on the same client; only the first replaces it, so a later timeout
// never disconnects the healthy replacement.
function replaceStalledClient(target: FanoutTarget, stalled: Redis): void {
	if (target.client !== stalled) {
		return;
	}
	target.client = createClient(target.host, target.port, target.address);
	stalled.disconnect();
}

/** Number of extra-host invalidations that failed or timed out in this process. */
export function getCacheInvalidationFanoutFailures(): number {
	return failureCount;
}

async function invalidateTarget(
	target: FanoutTarget,
	operation: string,
	invalidate: (client: Redis) => Promise<void>,
	timeoutMs: number,
): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Error(`timed out after ${timeoutMs}ms`);
	const timeout = new Promise<Error>((resolve) => {
		timer = setTimeout(() => resolve(timedOut), timeoutMs);
	});
	// Settles to the error (or null) so a rejection after the timeout won the
	// race is not unhandled; the timeout itself is what gets logged then.
	const client = target.client;
	const run = invalidate(client).then(
		() => null,
		(error: unknown) =>
			error instanceof Error ? error : new Error(String(error)),
	);
	const error = await Promise.race([run, timeout]);
	clearTimeout(timer);
	if (error === timedOut) {
		replaceStalledClient(target, client);
	}
	if (error) {
		failureCount += 1;
		logger.warn("Cache invalidation fan-out failed", {
			host: target.address,
			operation,
			error: error.message,
			failures: failureCount,
		});
	}
}

/**
 * Run `invalidate` against `primary` and, detached, against every extra Redis
 * from CACHE_INVALIDATION_REDIS_HOSTS. Resolves or rejects with the primary
 * only; extra hosts never fail or delay the caller. Await
 * `waitForCacheInvalidationFanout` where the process may exit right after.
 */
export async function fanOutCacheInvalidation(
	operation: string,
	primary: Redis,
	invalidate: (client: Redis) => Promise<void>,
	options: { timeoutMs?: number } = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? CACHE_INVALIDATION_FANOUT_TIMEOUT_MS;
	for (const target of getTargets()) {
		const task = invalidateTarget(target, operation, invalidate, timeoutMs);
		pending.add(task);
		void task.finally(() => pending.delete(task));
	}
	await invalidate(primary);
}

/** Await in-flight extra-host invalidations (tests and graceful shutdown). */
export async function waitForCacheInvalidationFanout(): Promise<void> {
	while (pending.size > 0) {
		await Promise.allSettled(Array.from(pending));
	}
}

/**
 * Drain in-flight invalidations and disconnect the extra clients. The next
 * invalidation re-reads the env and creates them again.
 */
export async function closeCacheInvalidationClients(): Promise<void> {
	await waitForCacheInvalidationFanout();
	const current = targets ?? [];
	targets = undefined;
	for (const { client } of current) {
		client.disconnect();
	}
}
