import { storageRedisClient } from "@llmgateway/cache";

export type ListAppendResult = "appended" | "missing" | "full";

// KEYS: list, guard. ARGV: maxLength, ttlSeconds, ...values.
const APPEND_TO_LIST_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 0 then return 'missing' end
if redis.call('LLEN', KEYS[1]) + #ARGV - 2 > tonumber(ARGV[1]) then return 'full' end
for i = 3, #ARGV do redis.call('RPUSH', KEYS[1], ARGV[i]) end
redis.call('EXPIRE', KEYS[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[2])
return 'appended'
`;

/**
 * Backend-neutral storage for Responses API state. Keys are flat strings,
 * values are opaque JSON strings, and every write carries a TTL, so the
 * interface can be implemented by Redis today and an object store (GCS/S3
 * with a bucket lifecycle rule for the TTL) later without touching the
 * response-state domain logic built on top.
 */
export interface ResponsesStorage {
	set: (key: string, value: string, ttlSeconds: number) => Promise<void>;
	/** Writes only when the key is absent; true when this call wrote it. */
	setIfAbsent: (
		key: string,
		value: string,
		ttlSeconds: number,
	) => Promise<boolean>;
	/** Writes only when the key exists; true when this call wrote it. */
	setIfPresent: (
		key: string,
		value: string,
		ttlSeconds: number,
	) => Promise<boolean>;
	setMany: (
		entries: { key: string; value: string }[],
		ttlSeconds: number,
	) => Promise<void>;
	get: (key: string) => Promise<string | null>;
	getMany: (keys: string[]) => Promise<(string | null)[]>;
	delete: (keys: string[]) => Promise<void>;
	/** Refreshes the TTL of the keys that exist. */
	touch: (keys: string[], ttlSeconds: number) => Promise<void>;
	/**
	 * Appends to a list in one atomic step, refreshing the TTL of the list and
	 * `guardKey`. Refused when `guardKey` is absent or the list would grow past
	 * `maxLength`, so concurrent appends never lose or overshoot entries.
	 */
	appendToList: (
		key: string,
		values: string[],
		options: { guardKey: string; maxLength: number; ttlSeconds: number },
	) => Promise<ListAppendResult>;
	getList: (key: string) => Promise<string[]>;
	/** Removes one occurrence of `value`; true when one was removed. */
	removeFromList: (key: string, value: string) => Promise<boolean>;
}

class RedisResponsesStorage implements ResponsesStorage {
	public async set(
		key: string,
		value: string,
		ttlSeconds: number,
	): Promise<void> {
		await storageRedisClient.set(key, value, "EX", ttlSeconds);
	}

	public async setMany(
		entries: { key: string; value: string }[],
		ttlSeconds: number,
	): Promise<void> {
		if (entries.length === 0) {
			return;
		}
		const pipeline = storageRedisClient.pipeline();
		for (const entry of entries) {
			pipeline.set(entry.key, entry.value, "EX", ttlSeconds);
		}
		await pipeline.exec();
	}

	public async get(key: string): Promise<string | null> {
		return await storageRedisClient.get(key);
	}

	public async getMany(keys: string[]): Promise<(string | null)[]> {
		if (keys.length === 0) {
			return [];
		}
		return await storageRedisClient.mget(...keys);
	}

	public async setIfAbsent(
		key: string,
		value: string,
		ttlSeconds: number,
	): Promise<boolean> {
		return (
			(await storageRedisClient.set(key, value, "EX", ttlSeconds, "NX")) ===
			"OK"
		);
	}

	public async setIfPresent(
		key: string,
		value: string,
		ttlSeconds: number,
	): Promise<boolean> {
		return (
			(await storageRedisClient.set(key, value, "EX", ttlSeconds, "XX")) ===
			"OK"
		);
	}

	public async delete(keys: string[]): Promise<void> {
		if (keys.length > 0) {
			await storageRedisClient.del(...keys);
		}
	}

	public async touch(keys: string[], ttlSeconds: number): Promise<void> {
		if (keys.length === 0) {
			return;
		}
		const pipeline = storageRedisClient.pipeline();
		for (const key of keys) {
			pipeline.expire(key, ttlSeconds);
		}
		await pipeline.exec();
	}

	public async appendToList(
		key: string,
		values: string[],
		options: { guardKey: string; maxLength: number; ttlSeconds: number },
	): Promise<ListAppendResult> {
		return (await storageRedisClient.eval(
			APPEND_TO_LIST_SCRIPT,
			2,
			key,
			options.guardKey,
			options.maxLength,
			options.ttlSeconds,
			...values,
		)) as ListAppendResult;
	}

	public async getList(key: string): Promise<string[]> {
		return await storageRedisClient.lrange(key, 0, -1);
	}

	public async removeFromList(key: string, value: string): Promise<boolean> {
		return (await storageRedisClient.lrem(key, 1, value)) > 0;
	}
}

let redisStorage: RedisResponsesStorage | undefined;
let storageOverride: ResponsesStorage | undefined;

export function setResponsesStorageForTesting(
	storage: ResponsesStorage | undefined,
): void {
	storageOverride = storage;
}

export function getResponsesStorage(): ResponsesStorage {
	if (storageOverride) {
		return storageOverride;
	}
	const driver = process.env.RESPONSES_STORAGE_DRIVER ?? "redis";
	if (driver === "redis") {
		redisStorage ??= new RedisResponsesStorage();
		return redisStorage;
	}
	throw new Error(`Unknown RESPONSES_STORAGE_DRIVER: ${driver}`);
}

// Fail fast on a misconfigured driver at import time (gateway startup)
// instead of on the first stateful Responses API request.
getResponsesStorage();
