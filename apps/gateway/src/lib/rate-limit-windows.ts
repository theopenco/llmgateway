import { redisClient } from "@llmgateway/cache";

import type { RateLimitMode, RateLimitSource } from "@llmgateway/db";

const READ_REQUEST_WINDOW = [
	"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])",
	"local count = redis.call('ZCARD', KEYS[1])",
	"local limit = tonumber(ARGV[2])",
	"if limit <= 0 or count < limit then return {count} end",
	"local rank = count - limit",
	"local entry = redis.call('ZRANGE', KEYS[1], rank, rank, 'WITHSCORES')",
	"return {count, entry[2]}",
].join("\n");

const MINUTE_SECONDS = 60;
const DAY_SECONDS = 60 * 60 * 24;

/**
 * Request windows count one slot per request when it is admitted. Token windows
 * count prompt + completion tokens once the request is logged, so they are
 * post-paid: a request is rejected only once a window is already at its cap.
 */
export const providerRateLimitWindows = {
	rpm: {
		headerSuffix: "RPM",
		label: "requests per minute",
		redisSuffix: "rpm",
		seconds: MINUTE_SECONDS,
		unit: "requests",
	},
	rpd: {
		headerSuffix: "RPD",
		label: "requests per day",
		redisSuffix: "rpd",
		seconds: DAY_SECONDS,
		unit: "requests",
	},
	tpm: {
		headerSuffix: "TPM",
		label: "tokens per minute",
		redisSuffix: "tpm",
		seconds: MINUTE_SECONDS,
		unit: "tokens",
	},
	tpd: {
		headerSuffix: "TPD",
		label: "tokens per day",
		redisSuffix: "tpd",
		seconds: DAY_SECONDS,
		unit: "tokens",
	},
} as const;

export type ProviderRateLimitWindow = keyof typeof providerRateLimitWindows;

export const PROVIDER_RATE_LIMIT_WINDOWS = Object.keys(
	providerRateLimitWindows,
) as ProviderRateLimitWindow[];

export const TOKEN_WINDOWS = PROVIDER_RATE_LIMIT_WINDOWS.filter(
	(window) => providerRateLimitWindows[window].unit === "tokens",
);

// Token windows are sliding windows over this many time buckets, so a
// per-minute window has 1s resolution and a per-day window 24min resolution.
const TOKEN_BUCKETS_PER_WINDOW = 60;

export interface ProviderRateLimitWindowState {
	currentCount: number;
	limit: number;
	remaining: number;
	rateLimited: boolean;
	retryAfter?: number;
	source: RateLimitSource;
	mode: RateLimitMode;
}

/** Request context that may let a soft or lax cap through. */
export interface ProviderRateLimitExemption {
	sessionPinned?: boolean;
	explicitProvider?: boolean;
}

/**
 * Whether a capped window still admits the request: soft lets a session
 * already pinned to the provider through, lax also an explicitly requested
 * provider. Strict admits nothing.
 */
export function isRateLimitExempt(
	mode: RateLimitMode,
	exemption: ProviderRateLimitExemption,
): boolean {
	return (
		(mode === "soft" || mode === "lax") &&
		(exemption.sessionPinned === true ||
			(mode === "lax" && exemption.explicitProvider === true))
	);
}

function getWindowDurationMs(window: ProviderRateLimitWindow): number {
	return providerRateLimitWindows[window].seconds * 1000;
}

function tokenBucketMs(window: ProviderRateLimitWindow): number {
	return getWindowDurationMs(window) / TOKEN_BUCKETS_PER_WINDOW;
}

/**
 * Read a request window: a sorted set with one member per admitted request.
 */
export async function readRequestWindow(
	key: string,
	window: ProviderRateLimitWindow,
	limit: number,
	now: number,
	source: RateLimitSource,
	mode: RateLimitMode,
): Promise<ProviderRateLimitWindowState> {
	const windowSeconds = providerRateLimitWindows[window].seconds;
	const windowDurationMs = windowSeconds * 1000;
	const windowStart = now - windowDurationMs;

	const result = await redisClient.eval(
		READ_REQUEST_WINDOW,
		1,
		key,
		windowStart,
		limit,
	);
	if (!Array.isArray(result) || typeof result[0] !== "number") {
		throw new Error("Invalid request window result");
	}
	const currentCount = result[0];
	if (currentCount >= limit) {
		const expires = Number(result[1]);
		const retryAfter = Number.isFinite(expires)
			? Math.max(1, Math.ceil((expires + windowDurationMs - now) / 1000))
			: windowSeconds;

		return {
			currentCount,
			limit,
			remaining: 0,
			rateLimited: true,
			retryAfter,
			source,
			mode,
		};
	}

	return {
		currentCount,
		limit,
		remaining: Math.max(0, limit - currentCount),
		rateLimited: false,
		source,
		mode,
	};
}

/**
 * Read a token window: a hash of bucket start (ms) to tokens used in that
 * bucket. Buckets that left the window are pruned on read.
 */
export async function readTokenWindow(
	key: string,
	window: ProviderRateLimitWindow,
	limit: number,
	now: number,
	source: RateLimitSource,
	mode: RateLimitMode,
): Promise<ProviderRateLimitWindowState> {
	const durationMs = getWindowDurationMs(window);
	const bucketMs = tokenBucketMs(window);
	const windowStart = now - durationMs;

	const buckets = await redisClient.hgetall(key);
	const live: Array<{ start: number; tokens: number }> = [];
	const stale: string[] = [];
	let currentCount = 0;
	for (const [field, value] of Object.entries(buckets)) {
		const start = Number(field);
		const tokens = Number(value);
		if (!Number.isFinite(start) || start + bucketMs <= windowStart) {
			stale.push(field);
			continue;
		}
		if (Number.isFinite(tokens) && tokens > 0) {
			live.push({ start, tokens });
			currentCount += tokens;
		}
	}
	if (stale.length > 0) {
		await redisClient.hdel(key, ...stale);
	}

	if (currentCount >= limit) {
		// Free capacity once enough of the oldest buckets slide out of the window.
		live.sort((a, b) => a.start - b.start);
		let remainingCount = currentCount;
		let freedAt = now + durationMs;
		for (const bucket of live) {
			remainingCount -= bucket.tokens;
			if (remainingCount < limit) {
				freedAt = bucket.start + bucketMs + durationMs;
				break;
			}
		}

		return {
			currentCount,
			limit,
			remaining: 0,
			rateLimited: true,
			retryAfter: Math.max(1, Math.ceil((freedAt - now) / 1000)),
			source,
			mode,
		};
	}

	return {
		currentCount,
		limit,
		remaining: Math.max(0, limit - currentCount),
		rateLimited: false,
		source,
		mode,
	};
}

export async function addWindowEntry(
	key: string,
	window: ProviderRateLimitWindow,
	now: number,
	member: string,
): Promise<void> {
	await Promise.all([
		redisClient.zadd(key, now, member),
		redisClient.expire(key, providerRateLimitWindows[window].seconds * 2),
	]);
}

export async function addTokenWindowEntry(
	key: string,
	window: ProviderRateLimitWindow,
	now: number,
	tokens: number,
): Promise<void> {
	const bucketMs = tokenBucketMs(window);
	const bucketStart = Math.floor(now / bucketMs) * bucketMs;
	await Promise.all([
		redisClient.hincrby(key, String(bucketStart), Math.ceil(tokens)),
		redisClient.expire(key, providerRateLimitWindows[window].seconds * 2),
	]);
}

const ADMIT_SORTED_SET_ENTRY = [
	"redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])",
	"local count = redis.call('ZCARD', KEYS[1])",
	"if count >= tonumber(ARGV[2]) then",
	"\tlocal oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')",
	"\treturn {0, count, oldest[2]}",
	"end",
	"redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])",
	"redis.call('EXPIRE', KEYS[1], ARGV[5])",
	"return {1, count}",
].join("\n");

export interface SortedSetAdmission {
	allowed: boolean;
	/** Members left after trimming, before this entry was added. */
	currentCount: number;
	/** Score of the oldest remaining member; set only when rejected. */
	oldestScore?: number;
}

/**
 * Atomically trim a sorted set, count it and, when under `limit`, add
 * `member`. Concurrent callers cannot all pass the same count.
 */
export async function admitSortedSetEntry(
	key: string,
	options: {
		trimBefore: number;
		limit: number;
		score: number;
		member: string;
		ttlSeconds: number;
	},
): Promise<SortedSetAdmission> {
	if (!Number.isFinite(options.ttlSeconds)) {
		throw new Error("Sorted set admission TTL must be finite");
	}
	// EXPIRE accepts only integers; a fractional TTL would add the member and
	// then fail the script.
	const ttlSeconds = Math.max(1, Math.ceil(options.ttlSeconds));
	const result = await redisClient.eval(
		ADMIT_SORTED_SET_ENTRY,
		1,
		key,
		options.trimBefore,
		options.limit,
		options.score,
		options.member,
		ttlSeconds,
	);
	if (
		!Array.isArray(result) ||
		(result[0] !== 0 && result[0] !== 1) ||
		typeof result[1] !== "number"
	) {
		throw new Error("Invalid sorted set admission result");
	}
	const oldestScore = result[2] === undefined ? Number.NaN : Number(result[2]);
	return {
		allowed: result[0] === 1,
		currentCount: result[1],
		...(Number.isFinite(oldestScore) && { oldestScore }),
	};
}

/**
 * Sliding-window request limiter: admits and records one request unless
 * `limit` requests already fall inside the last `windowSeconds`.
 */
export async function checkAndAddSlidingWindow(
	key: string,
	windowSeconds: number,
	limit: number,
	now: number,
	member: string,
): Promise<{ allowed: boolean; currentCount: number; retryAfter?: number }> {
	const windowMs = windowSeconds * 1000;
	const admission = await admitSortedSetEntry(key, {
		trimBefore: now - windowMs,
		limit,
		score: now,
		member,
		ttlSeconds: windowSeconds * 2,
	});
	if (admission.allowed) {
		return { allowed: true, currentCount: admission.currentCount };
	}
	const retryAfter =
		admission.oldestScore === undefined
			? windowSeconds
			: Math.max(1, Math.ceil((admission.oldestScore + windowMs - now) / 1000));
	return { allowed: false, currentCount: admission.currentCount, retryAfter };
}
