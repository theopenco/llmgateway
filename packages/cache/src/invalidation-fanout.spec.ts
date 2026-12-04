import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import {
	closeCacheInvalidationClients,
	fanOutCacheInvalidation,
	getCacheInvalidationFanoutFailures,
	parseCacheInvalidationHosts,
	waitForCacheInvalidationFanout,
} from "./invalidation-fanout.js";
import { redisClient } from "./redis.js";

// The compose stack's storage Redis stands in for another region's Redis.
const extraPort = Number(process.env.STORAGE_REDIS_PORT) || 6479;
const extraHost = `localhost:${extraPort}`;
const key = "fanout-spec:key";

describe("parseCacheInvalidationHosts", () => {
	it("parses a comma-separated host:port list", () => {
		expect(
			parseCacheInvalidationHosts(" redis-a:6379, 10.0.0.2:6380 ,"),
		).toEqual([
			{ host: "redis-a", port: 6379 },
			{ host: "10.0.0.2", port: 6380 },
		]);
	});

	it("returns nothing when unset", () => {
		expect(parseCacheInvalidationHosts(undefined)).toEqual([]);
		expect(parseCacheInvalidationHosts("")).toEqual([]);
	});

	it("logs and skips invalid entries", () => {
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		expect(
			parseCacheInvalidationHosts("no-port,host:0,host:99999,ok:1"),
		).toEqual([{ host: "ok", port: 1 }]);
		expect(error).toHaveBeenCalledTimes(3);
		error.mockRestore();
	});
});

describe("fanOutCacheInvalidation", () => {
	let extra: Redis;

	beforeEach(async () => {
		extra = new Redis({
			port: extraPort,
			db: Number(process.env.REDIS_DB) || 0,
		});
		await Promise.all([redisClient.set(key, "1"), extra.set(key, "1")]);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await closeCacheInvalidationClients();
		await Promise.all([redisClient.del(key), extra.del(key)]);
		extra.disconnect();
	});

	const evict = async (client: Redis): Promise<void> => {
		await client.del(key);
	};

	it("only touches the primary when the env is unset", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", "");
		const clients: Redis[] = [];
		await fanOutCacheInvalidation("spec", redisClient, async (client) => {
			clients.push(client);
			await evict(client);
		});
		await waitForCacheInvalidationFanout();

		expect(clients).toEqual([redisClient]);
		expect(await redisClient.exists(key)).toBe(0);
		expect(await extra.exists(key)).toBe(1);
	});

	it("applies the same invalidation to every extra host", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", extraHost);
		await fanOutCacheInvalidation("spec", redisClient, evict);
		await waitForCacheInvalidationFanout();

		expect(await redisClient.exists(key)).toBe(0);
		expect(await extra.exists(key)).toBe(0);
	});

	it("logs and counts an unreachable extra host without throwing", async () => {
		// Port 1 refuses connections.
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", "127.0.0.1:1");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const before = getCacheInvalidationFanoutFailures();

		await expect(
			fanOutCacheInvalidation("spec", redisClient, evict),
		).resolves.toBeUndefined();
		await waitForCacheInvalidationFanout();

		expect(await redisClient.exists(key)).toBe(0);
		expect(getCacheInvalidationFanoutFailures()).toBe(before + 1);
		expect(warn).toHaveBeenCalledWith(
			"Cache invalidation fan-out failed",
			expect.objectContaining({ host: "127.0.0.1:1", operation: "spec" }),
		);
	});

	it("bounds a hanging extra host by the timeout", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", extraHost);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const extraClients: Redis[] = [];
		const started = Date.now();
		await fanOutCacheInvalidation(
			"spec",
			redisClient,
			async (client) => {
				if (client !== redisClient) {
					extraClients.push(client);
					await new Promise(() => {});
				}
				await evict(client);
			},
			{ timeoutMs: 50 },
		);
		expect(await redisClient.exists(key)).toBe(0);
		await waitForCacheInvalidationFanout();

		expect(Date.now() - started).toBeLessThan(1_000);
		// The stalled client is replaced, so its queue cannot keep growing.
		await fanOutCacheInvalidation("spec", redisClient, async (client) => {
			if (client !== redisClient) {
				extraClients.push(client);
			}
			await evict(client);
		});
		await waitForCacheInvalidationFanout();
		expect(extraClients).toHaveLength(2);
		expect(extraClients[1]).not.toBe(extraClients[0]);
		expect(extraClients[0].status).toBe("end");
		expect(warn).toHaveBeenCalledWith(
			"Cache invalidation fan-out failed",
			expect.objectContaining({
				host: extraHost,
				error: "timed out after 50ms",
			}),
		);
	});

	it("replaces a client once when overlapping attempts time out", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", extraHost);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const extraClients: Redis[] = [];
		const hang = async (client: Redis): Promise<void> => {
			if (client !== redisClient) {
				extraClients.push(client);
				await new Promise(() => {});
			}
			await evict(client);
		};
		const record = async (client: Redis): Promise<void> => {
			if (client !== redisClient) {
				extraClients.push(client);
			}
			await evict(client);
		};
		// Two attempts on the same client; the first times out and replaces it
		// while the second is still running.
		await Promise.all([
			fanOutCacheInvalidation("spec", redisClient, hang, { timeoutMs: 50 }),
			fanOutCacheInvalidation("spec", redisClient, hang, { timeoutMs: 300 }),
		]);
		await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
		await fanOutCacheInvalidation("spec", redisClient, record);
		// The second attempt times out after the replacement is in use.
		await waitForCacheInvalidationFanout();
		await extra.set(key, "1");
		await fanOutCacheInvalidation("spec", redisClient, record);
		await waitForCacheInvalidationFanout();

		expect(warn).toHaveBeenCalledTimes(2);
		expect(extraClients).toHaveLength(4);
		const [stalled, overlapping, replacement, next] = extraClients;
		expect(overlapping).toBe(stalled);
		expect(stalled.status).toBe("end");
		expect(replacement).not.toBe(stalled);
		expect(next).toBe(replacement);
		expect(replacement.status).toBe("ready");
		expect(await extra.exists(key)).toBe(0);
	});

	it("propagates a primary failure", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", extraHost);
		await expect(
			fanOutCacheInvalidation("spec", redisClient, async (client) => {
				if (client === redisClient) {
					throw new Error("primary down");
				}
				await evict(client);
			}),
		).rejects.toThrow("primary down");
		await waitForCacheInvalidationFanout();
		expect(await extra.exists(key)).toBe(0);
	});
});
