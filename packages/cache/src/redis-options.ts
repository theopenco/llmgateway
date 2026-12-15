import type { RedisOptions } from "ioredis";

// Options shared by the main Redis client and the cache-invalidation fan-out
// clients, which hold the same kind of data in other regions.
export function baseRedisOptions(): RedisOptions {
	return {
		// Logical database index. Deployments leave this at 0; the unit suite
		// gives every vitest worker its own so the files can run in parallel.
		db: Number(process.env.REDIS_DB) || 0,
		// Batch commands issued in the same event-loop tick into one round trip.
		// The gateway hot path issues dozens of independent commands per request
		// (rate-limit peeks, discount lookups, cached queries) on this single
		// connection; without pipelining they serialize RTT-by-RTT. No consumer
		// of these clients uses blocking commands or subscriptions.
		enableAutoPipelining: true,
	};
}
