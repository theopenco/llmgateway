import net from "node:net";

import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	closeCacheInvalidationClients,
	redisClient,
	swrMirrorKey,
	waitForCacheInvalidationFanout,
} from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import {
	invalidateOrganizationsCache,
	organizationCacheTag,
} from "./cache-helpers.js";
import { clearRowCaches } from "./cache-reset.js";
import { RedisCache } from "./redis-cache.js";
import { SCHEMA_CACHE_VERSION } from "./schema-cache-version.js";

// The compose stack's storage Redis stands in for another region's cache Redis.
const extraPort = Number(process.env.STORAGE_REDIS_PORT) || 6479;
const organizationId = "fanout-spec-org";
const table = "fanout_spec_table";
const tagQuery = "fanout-spec-tag-query";
const tableQuery = "fanout-spec-table-query";
const tagEntry = `drizzle:cache:${SCHEMA_CACHE_VERSION}:${tagQuery}`;
const tableEntry = `drizzle:cache:${SCHEMA_CACHE_VERSION}:${tableQuery}`;
const mirror = swrMirrorKey("fanout-spec:mirror");
const keys = [
	tagEntry,
	tableEntry,
	mirror,
	`drizzle:tags:${organizationCacheTag(organizationId)}`,
	`drizzle:table_keys:${table}`,
	`drizzle:tables:${table}`,
	`swr:v2:tables:${table}`,
];

describe("cache invalidation fan-out", () => {
	let extra: Redis;
	let primaryCache: RedisCache;
	let extraCache: RedisCache;

	// What a gateway in another region caches through its own Redis.
	async function seed(client: Redis, cache: RedisCache): Promise<void> {
		await cache.put(tagQuery, [{ credits: "1" }], [], false, {
			tags: [organizationCacheTag(organizationId)],
		});
		await cache.put(tableQuery, [{ id: "row" }], [table], false);
		await client.set(mirror, "{}");
		await client.sadd(`swr:v2:tables:${table}`, mirror);
	}

	beforeEach(async () => {
		extra = new Redis({
			port: extraPort,
			db: Number(process.env.REDIS_DB) || 0,
		});
		primaryCache = new RedisCache(redisClient);
		extraCache = new RedisCache(extra);
		await Promise.all([redisClient.del(...keys), extra.del(...keys)]);
		await seed(redisClient, primaryCache);
		await seed(extra, extraCache);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await closeCacheInvalidationClients();
		await Promise.all([redisClient.del(...keys), extra.del(...keys)]);
		extra.disconnect();
	});

	it("evicts an org tag in every region (worker settlement path)", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", `localhost:${extraPort}`);

		// Goes through the cdb-bound cache, which drizzle() decorates.
		await invalidateOrganizationsCache([organizationId]);
		await waitForCacheInvalidationFanout();

		expect(await redisClient.exists(tagEntry)).toBe(0);
		expect(await extra.exists(tagEntry)).toBe(0);
		expect(await extra.exists(tableEntry)).toBe(1);
	});

	it("evicts table entries and SWR mirrors in every region", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", `localhost:${extraPort}`);

		await primaryCache.onMutate({ tables: [table] });
		await waitForCacheInvalidationFanout();

		for (const client of [redisClient, extra]) {
			expect(await client.exists(tableEntry, mirror)).toBe(0);
			expect(await client.get(`drizzle:tables:${table}`)).not.toBeNull();
		}
	});

	it("leaves other regions alone when the env is unset", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", "");
		await primaryCache.onMutate({
			tags: [organizationCacheTag(organizationId)],
			tables: [table],
		});
		await waitForCacheInvalidationFanout();

		expect(await redisClient.exists(tagEntry, tableEntry, mirror)).toBe(0);
		expect(await extra.exists(tagEntry, tableEntry, mirror)).toBe(3);
	});

	it("still evicts locally when another region is unreachable", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", "127.0.0.1:1");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		await expect(
			primaryCache.onMutate({
				tags: [organizationCacheTag(organizationId)],
				tables: [table],
			}),
		).resolves.toBeUndefined();
		await waitForCacheInvalidationFanout();

		expect(await redisClient.exists(tagEntry, tableEntry, mirror)).toBe(0);
		expect(warn).toHaveBeenCalledWith(
			"Cache invalidation fan-out failed",
			expect.objectContaining({
				host: "127.0.0.1:1",
				operation: "drizzle.onMutate",
			}),
		);
	});

	it("evicts a full settlement batch over a high-latency link", async () => {
		// ~100ms RTT, like a cross-region link: per-tag round trips would
		// outrun the fan-out timeout for a 100-org settlement batch.
		const proxy = net.createServer((socket) => {
			const upstream = net.connect(extraPort, "127.0.0.1");
			const delayed = (to: net.Socket) => (data: Buffer) =>
				setTimeout(() => to.write(data), 50);
			socket.on("data", delayed(upstream));
			upstream.on("data", delayed(socket));
			for (const [a, b] of [
				[socket, upstream],
				[upstream, socket],
			]) {
				a.on("error", () => b.destroy());
				a.on("close", () => b.destroy());
			}
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		const { port } = proxy.address() as net.AddressInfo;
		const orgIds = Array.from({ length: 100 }, (_, i) => `fanout-batch-${i}`);
		const entries = orgIds.map(
			(id) => `drizzle:cache:${SCHEMA_CACHE_VERSION}:fanout-batch-${id}`,
		);
		try {
			for (const id of orgIds) {
				await extraCache.put(`fanout-batch-${id}`, [{}], [], false, {
					tags: [organizationCacheTag(id)],
				});
			}
			vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", `127.0.0.1:${port}`);
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

			await invalidateOrganizationsCache(orgIds);
			await waitForCacheInvalidationFanout();

			expect(warn).not.toHaveBeenCalled();
			expect(await extra.exists(...entries)).toBe(0);
		} finally {
			await closeCacheInvalidationClients();
			await extra.del(...entries);
			proxy.close();
		}
	});

	it("clears cached rows in every region", async () => {
		vi.stubEnv("CACHE_INVALIDATION_REDIS_HOSTS", `localhost:${extraPort}`);

		await clearRowCaches();

		for (const client of [redisClient, extra]) {
			expect(await client.exists(tagEntry, tableEntry, mirror)).toBe(0);
		}
	});
});
