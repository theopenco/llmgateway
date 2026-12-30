import { redisClient } from "@/auth/config.js";
import { errorForLog } from "@/utils/error-for-log.js";

import { logger } from "@llmgateway/logger";

// Increment and expiry must land together. A plain INCR followed by a separate
// EXPIRE can leave the counter with no TTL if the connection drops between the
// two — and every later call skips EXPIRE because the count is no longer 1, so
// the window never resets and the identifier stays blocked forever once it
// passes `max`. The TTL check also repairs any such key left behind by an
// earlier failure, since a counter with no expiry can only be that.
const CONSUME_RATE_LIMIT = `
local count = redis.call('incr', KEYS[1])
if count == 1 or redis.call('ttl', KEYS[1]) < 0 then
	redis.call('expire', KEYS[1], ARGV[1])
end
return {count, redis.call('ttl', KEYS[1])}
`;

const RELEASE_RATE_LIMIT = `
if tonumber(redis.call('get', KEYS[1]) or '0') > 0 then
	redis.call('decr', KEYS[1])
end
return 1
`;

export type RateLimitState = "allowed" | "limited" | "unavailable";

export interface RateLimitWindow {
	state: RateLimitState;
	remaining: number;
	/** Seconds until the window resets. */
	reset: number;
}

/** Consumes one slot of a fixed Redis window and reports what is left of it. */
export async function consumeRateLimitWindow(
	key: string,
	max: number,
	windowSeconds: number,
): Promise<RateLimitWindow> {
	try {
		const [count, ttl] = (await redisClient.eval(
			CONSUME_RATE_LIMIT,
			1,
			key,
			String(windowSeconds),
		)) as [number, number];
		return {
			state: count <= max ? "allowed" : "limited",
			remaining: Math.max(0, max - count),
			reset: Math.max(1, ttl),
		};
	} catch (error) {
		// A Redis error carries the command, whose key can hold an address.
		logger.error("Public rate limit check failed", errorForLog(error));
		return { state: "unavailable", remaining: max, reset: windowSeconds };
	}
}

/**
 * Consumes one slot of a fixed Redis window and tells a Redis failure apart
 * from a decision, for callers that must refuse rather than fail open.
 */
export async function tryConsumeRateLimit(
	key: string,
	max: number,
	windowSeconds: number,
): Promise<RateLimitState> {
	return (await consumeRateLimitWindow(key, max, windowSeconds)).state;
}

/**
 * Consumes one slot of a fixed Redis window, returning false once `max` is
 * exceeded. Fails open: a Redis outage must not take the public endpoints
 * down with it.
 *
 * Key the window on `getClientIpFromContext` (`@llmgateway/shared/client-ip`)
 * for per-IP limits — never on a hand-rolled header lookup.
 */
export async function consumeRateLimit(
	key: string,
	max: number,
	windowSeconds: number,
): Promise<boolean> {
	return (await tryConsumeRateLimit(key, max, windowSeconds)) !== "limited";
}

/** Gives back a slot taken for work that then failed. */
export async function releaseRateLimit(key: string): Promise<void> {
	try {
		await redisClient.eval(RELEASE_RATE_LIMIT, 1, key);
	} catch (error) {
		logger.error("Public rate limit release failed", errorForLog(error));
	}
}
