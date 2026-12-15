import { Cache, type MutationOption } from "drizzle-orm/cache/core";

import {
	evictSwrMirrors,
	fanOutCacheInvalidation,
	resetSwrLocalMirrorClaims,
} from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

import { SCHEMA_CACHE_VERSION } from "./schema-cache-version.js";

import type { ChainableCommander, Redis } from "ioredis";

interface CacheConfig {
	ex?: number;
	px?: number;
	exat?: number;
	pxat?: number;
	keepTtl?: boolean;
	hexOptions?: "NX" | "nx" | "XX" | "xx" | "GT" | "gt" | "LT" | "lt";
	tags?: string[]; // Tags for cache invalidation
}

export class RedisCache extends Cache {
	private readonly redisClient: Redis;
	// Cached rows are positional, so a column layout change silently shifts
	// their values when newer code maps them (see SCHEMA_CACHE_VERSION). The
	// layout fingerprint in the key makes entries from another layout
	// unreachable instead of wrong — no manual version bump needed.
	private readonly keyPrefix: string;
	// The index and timestamp keys stay unversioned on purpose: during a rolling
	// deploy both layouts are live, and a mutation from either must evict the
	// other's entries too.
	private readonly tablePrefix = "drizzle:tables:";
	private readonly tagPrefix = "drizzle:tags:";
	private readonly tableKeysPrefix = "drizzle:table_keys:";
	private readonly defaultTtl = 60; // 1 minute in seconds
	private readonly batchSize = 500; // Max keys to process in one batch

	// `schemaVersion` is only ever passed by tests that need to act as a second
	// build with a different column layout.
	public constructor(
		redisClient: Redis,
		schemaVersion: string = SCHEMA_CACHE_VERSION,
	) {
		super();
		this.redisClient = redisClient;
		this.keyPrefix = `drizzle:cache:${schemaVersion}:`;
	}

	public strategy(): "all" {
		return "all";
	}

	public async get(
		key: string,
		tables: string[],
		isTag: boolean,
		isAutoInvalidate?: boolean,
	): Promise<any[] | undefined> {
		try {
			const cacheKey = this.keyPrefix + key;
			const checkTables = isAutoInvalidate === true && tables.length > 0;
			// One round trip for the entry and its tables' last-modified stamps:
			// this runs for every cached query on the gateway hot path.
			const [cached, ...timestamps] = checkTables
				? await this.redisClient.mget(
						cacheKey,
						...tables.map((table) => this.tablePrefix + table),
					)
				: [await this.redisClient.get(cacheKey)];

			if (!cached) {
				return undefined;
			}

			const parsed = JSON.parse(cached);

			// If auto-invalidate is enabled, check if any associated tables have been modified
			if (checkTables && parsed.timestamp < maxTimestamp(timestamps)) {
				await this.redisClient.del(cacheKey);
				return undefined;
			}

			logger.trace(`Cache hit for key: ${key}`, { tables });
			return parsed.data;
		} catch (error) {
			logger.error(
				"Error getting from cache",
				error instanceof Error ? error : new Error(String(error)),
			);
			return undefined;
		}
	}

	public async put(
		hashedQuery: string,
		response: any,
		tables: string[],
		isTag: boolean,
		config?: CacheConfig,
	): Promise<void> {
		try {
			const cacheKey = this.keyPrefix + hashedQuery;
			const ttl = config?.ex ?? this.defaultTtl;

			const cacheData = {
				data: response,
				timestamp: Date.now(),
				tables,
			};

			// Use pipeline to set cache data and update indices atomically
			const pipeline = this.redisClient.pipeline();

			// Set the cache entry
			pipeline.setex(cacheKey, ttl, JSON.stringify(cacheData));

			// Add cache key to table index sets
			for (const table of tables) {
				const tableKeysSet = this.tableKeysPrefix + table;
				pipeline.sadd(tableKeysSet, cacheKey);
				// Set expiry on the table index set (slightly longer than cache entries)
				pipeline.expire(tableKeysSet, ttl + 60);
			}

			// Handle tag indexing - either from config.tags or legacy isTag parameter
			if (config?.tags && config.tags.length > 0) {
				// Modern approach: use tags from config
				for (const tag of config.tags) {
					const tagKeysSet = this.tagPrefix + tag;
					pipeline.sadd(tagKeysSet, cacheKey);
					pipeline.expire(tagKeysSet, ttl + 60);
				}
			} else if (isTag) {
				// Legacy approach: treat the hashedQuery as a tag
				const tagKeysSet = this.tagPrefix + hashedQuery;
				pipeline.sadd(tagKeysSet, cacheKey);
				pipeline.expire(tagKeysSet, ttl + 60);
			}

			await pipeline.exec();
			logger.trace(`Cached query result for key: ${hashedQuery}`, {
				tables,
				tags: config?.tags,
				isTag,
				ttl,
			});
		} catch (error) {
			logger.error(
				"Error putting to cache",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	public async onMutate(params: MutationOption): Promise<void> {
		const tables = this.normalizeTables(params.tables);
		const tags = this.normalizeTags(params.tags);
		if (tables.length === 0 && tags.length === 0) {
			return;
		}
		try {
			await fanOutCacheInvalidation(
				"drizzle.onMutate",
				this.redisClient,
				async (client) => await this.evictFrom(client, tables, tags),
			);
			logger.trace("Cache invalidated on mutation", { tables, tags });
		} catch (error) {
			logger.error(
				"Error invalidating cache on mutation",
				error instanceof Error ? error : new Error(String(error)),
				{ tables, tags },
			);
		} finally {
			if (tables.length > 0) {
				// Re-prime the invalidated SWR mirrors from this process on the next fetch.
				resetSwrLocalMirrorClaims();
			}
		}
	}

	private normalizeTables(tables?: any): string[] {
		if (!tables) {
			return [];
		}

		if (typeof tables === "string") {
			return [tables];
		}
		if (Array.isArray(tables)) {
			return tables.map((table) =>
				typeof table === "string"
					? table
					: (table?.getSQL?.() ?? String(table)),
			);
		}

		return [
			typeof tables === "string"
				? tables
				: (tables?.getSQL?.() ?? String(tables)),
		];
	}

	private normalizeTags(tags?: string | string[]): string[] {
		if (!tags) {
			return [];
		}
		return Array.isArray(tags) ? tags : [tags];
	}

	private async updateLastModified(
		client: Redis,
		tables: string[],
	): Promise<void> {
		const timestamp = Date.now().toString();
		const pipeline = client.pipeline();
		for (const table of tables) {
			pipeline.set(this.tablePrefix + table, timestamp);
		}
		await execPipeline(pipeline);
	}

	private async invalidateByTags(client: Redis, tags: string[]): Promise<void> {
		const allKeysToDelete = new Set<string>();

		// Collect keys from tag sets. Issued together so auto-pipelining sends
		// them in one round trip: a cross-region host would otherwise pay one
		// RTT per tag and a large settlement batch would outrun the fan-out
		// timeout.
		const tagKeySets = await Promise.all(
			tags.map(async (tag) => await client.smembers(this.tagPrefix + tag)),
		);
		for (const key of tagKeySets.flat()) {
			allKeysToDelete.add(key);
		}

		if (allKeysToDelete.size > 0) {
			await this.deleteKeysInBatches(client, Array.from(allKeysToDelete));

			// Clean up tag sets
			const pipeline = client.pipeline();
			for (const tag of tags) {
				pipeline.del(this.tagPrefix + tag);
			}
			await execPipeline(pipeline);
		}
	}

	private async invalidateByTables(
		client: Redis,
		tables: string[],
	): Promise<void> {
		const allKeysToDelete = new Set<string>();

		// Collect keys from table index sets, in one round trip (see above).
		const tableKeySets = await Promise.all(
			tables.map(
				async (table) => await client.smembers(this.tableKeysPrefix + table),
			),
		);
		for (const key of tableKeySets.flat()) {
			allKeysToDelete.add(key);
		}

		if (allKeysToDelete.size > 0) {
			const keysArray = Array.from(allKeysToDelete);
			await this.deleteKeysInBatches(client, keysArray);

			// Remove the invalidated keys from the table index sets
			const pipeline = client.pipeline();
			for (const table of tables) {
				const tableKeysSet = this.tableKeysPrefix + table;
				for (const key of keysArray) {
					pipeline.srem(tableKeysSet, key);
				}
			}
			await execPipeline(pipeline);

			logger.trace(`Invalidated ${keysArray.length} cache entries`, {
				tables,
			});
		}
	}

	private async deleteKeysInBatches(
		client: Redis,
		keys: string[],
	): Promise<void> {
		for (let i = 0; i < keys.length; i += this.batchSize) {
			const batch = keys.slice(i, i + this.batchSize);
			if (batch.length > 0) {
				await client.unlink(...batch);
			}
		}
	}

	// Applies one mutation's evictions to `client`. Every step runs even when an
	// earlier one fails, so a partial Redis failure still evicts what it can;
	// the first error is rethrown afterwards. Not named `invalidate`: drizzle()
	// overwrites that property on the cache instance it is given.
	private async evictFrom(
		client: Redis,
		tables: string[],
		tags: string[],
	): Promise<void> {
		const errors: unknown[] = [];
		const step = async (run: () => Promise<void>): Promise<void> => {
			try {
				await run();
			} catch (error) {
				errors.push(error);
			}
		};

		if (tables.length > 0) {
			// Bump the tables' last-modified stamps so auto-invalidating reads miss.
			await step(async () => await this.updateLastModified(client, tables));
		}
		if (tags.length > 0) {
			await step(async () => await this.invalidateByTags(client, tags));
		}
		if (tables.length > 0) {
			await step(async () => await this.invalidateByTables(client, tables));
			// SWR fallback mirrors of these tables.
			await step(async () => await evictSwrMirrors(client, tables));
		}

		if (errors.length > 0) {
			throw errors[0];
		}
	}
}

function maxTimestamp(timestamps: (string | null)[]): number {
	let max = 0;
	for (const timestamp of timestamps) {
		if (timestamp) {
			max = Math.max(max, parseInt(timestamp, 10));
		}
	}
	return max;
}
// ioredis resolves a pipeline even when single commands fail; surface those.
async function execPipeline(pipeline: ChainableCommander): Promise<void> {
	const results = await pipeline.exec();
	const failed = results?.find(([error]) => error !== null);
	if (failed?.[0]) {
		throw failed[0];
	}
}
