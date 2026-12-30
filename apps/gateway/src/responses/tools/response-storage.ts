import { storageRedisClient } from "@llmgateway/cache";

export type ListAppendResult = "appended" | "missing" | "full";
export type ListReserveResult = "reserved" | "missing" | "full";

/**
 * An entry to append to a list of JSON objects with unique `id`s. `value` is
 * appended when its `id` is free in the list, otherwise `fallbackValue`
 * (whose `fallbackId` is fresh).
 */
export interface ListEntry {
	id: string;
	value: string;
	fallbackId: string;
	fallbackValue: string;
}

export interface ListGuard {
	/** The list is only appended to (or reserved in) while this key exists. */
	guardKey: string;
	/** Sorted set of reservations: member `<token>:<count>`, score expiry ms. */
	reservationsKey: string;
	maxLength: number;
	ttlSeconds: number;
	nowMs: number;
}

// Shared by the list scripts: drops expired reservations and returns the
// slots the others hold. KEYS[3] is the reservations set; `own` is excluded.
const RESERVED_SLOTS_LUA = `
local function reserved_slots(now, own)
	redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
	local total = 0
	for _, member in ipairs(redis.call('ZRANGE', KEYS[3], 0, -1)) do
		if member ~= own then
			total = total + tonumber(string.match(member, ':(%d+)$'))
		end
	end
	return total
end
`;

// KEYS: list, guard, reservations. ARGV: maxLength, ttlSeconds, nowMs,
// reservation member ('' for none), then per entry: id, value, fallbackId,
// fallbackValue. An append that holds a live reservation was admitted when it
// was reserved, so it is not refused for size; any other append, including
// one whose reservation expired, must fit beside the live reservations. Ids
// already in the list (or earlier in this append) take the fallback, so
// concurrent appends never produce duplicate ids. Returns { result, id... }.
const APPEND_TO_LIST_SCRIPT = `${RESERVED_SLOTS_LUA}
local own = ARGV[4]
if redis.call('EXISTS', KEYS[2]) == 0 then
	if own ~= '' then redis.call('ZREM', KEYS[3], own) end
	return {'missing'}
end
local count = (#ARGV - 4) / 4
local others = reserved_slots(ARGV[3], own)
local reserved = own ~= '' and redis.call('ZSCORE', KEYS[3], own)
if not reserved and redis.call('LLEN', KEYS[1]) + others + count > tonumber(ARGV[1]) then
	return {'full'}
end
if reserved then redis.call('ZREM', KEYS[3], own) end
local taken = {}
for _, raw in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
	local ok, entry = pcall(cjson.decode, raw)
	if ok and type(entry) == 'table' and entry.id then taken[entry.id] = true end
end
local ids = {'appended'}
for i = 5, #ARGV, 4 do
	local id, value = ARGV[i], ARGV[i + 1]
	if taken[id] then id, value = ARGV[i + 2], ARGV[i + 3] end
	taken[id] = true
	redis.call('RPUSH', KEYS[1], value)
	ids[#ids + 1] = id
end
redis.call('EXPIRE', KEYS[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[2])
return ids
`;

// KEYS: list, guard, reservations. ARGV: maxLength, ttlSeconds, nowMs,
// member, count, expiresAtMs.
const RESERVE_LIST_SPACE_SCRIPT = `${RESERVED_SLOTS_LUA}
if redis.call('EXISTS', KEYS[2]) == 0 then return 'missing' end
local others = reserved_slots(ARGV[3], ARGV[4])
if redis.call('LLEN', KEYS[1]) + others + tonumber(ARGV[5]) > tonumber(ARGV[1]) then
	return 'full'
end
redis.call('ZADD', KEYS[3], ARGV[6], ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[2])
return 'reserved'
`;

// KEYS: item. ARGV: value, ttlSeconds. 1 when the key now holds the value.
const SET_UNLESS_DIFFERENT_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current then
	redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
	return 1
end
if current == ARGV[1] then
	redis.call('EXPIRE', KEYS[1], ARGV[2])
	return 1
end
return 0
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
	/**
	 * Writes each entry unless its key already holds a different value, and
	 * refreshes the TTL of a key that holds the same one. True for each entry
	 * whose key now holds its value; an existing value is never replaced.
	 */
	setManyUnlessDifferent: (
		entries: { key: string; value: string }[],
		ttlSeconds: number,
	) => Promise<boolean[]>;
	get: (key: string) => Promise<string | null>;
	/** Binary values, for compressed content. */
	setBuffer: (key: string, value: Buffer, ttlSeconds: number) => Promise<void>;
	/** `setBuffer` that keeps a value the key already holds. */
	setBufferIfAbsent: (
		key: string,
		value: Buffer,
		ttlSeconds: number,
	) => Promise<void>;
	getBuffer: (key: string) => Promise<Buffer | null>;
	getMany: (keys: string[]) => Promise<(string | null)[]>;
	delete: (keys: string[]) => Promise<void>;
	/** Refreshes the TTL of the keys that exist. */
	touch: (keys: string[], ttlSeconds: number) => Promise<void>;
	/**
	 * Appends to a list of JSON objects with unique `id`s in one atomic step,
	 * refreshing the TTL of the list and `guardKey`, and returns the ids the
	 * entries were appended under (see `ListEntry`). Refused when `guardKey` is
	 * absent, or, unless the append holds `reservation` (which it consumes)
	 * and that reservation has not expired, when the list and the live
	 * reservations would grow past `maxLength`.
	 */
	appendToList: (
		key: string,
		entries: ListEntry[],
		options: ListGuard & { reservation?: string },
	) => Promise<{ result: ListAppendResult; ids: string[] }>;
	/**
	 * Reserves `count` slots of a list until `expiresAtMs`, under `member`
	 * (`<token>:<count>`). Refused when `guardKey` is absent or the list and
	 * the live reservations would grow past `maxLength`.
	 */
	reserveListSpace: (
		key: string,
		reservation: { member: string; count: number; expiresAtMs: number },
		options: ListGuard,
	) => Promise<ListReserveResult>;
	/** Drops a reservation; a no-op once it was consumed or expired. */
	releaseListReservation: (
		reservationsKey: string,
		member: string,
	) => Promise<void>;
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

	public async setBuffer(
		key: string,
		value: Buffer,
		ttlSeconds: number,
	): Promise<void> {
		await storageRedisClient.set(key, value, "EX", ttlSeconds);
	}

	public async setBufferIfAbsent(
		key: string,
		value: Buffer,
		ttlSeconds: number,
	): Promise<void> {
		await storageRedisClient.set(key, value, "EX", ttlSeconds, "NX");
	}

	public async getBuffer(key: string): Promise<Buffer | null> {
		return await storageRedisClient.getBuffer(key);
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

	public async setManyUnlessDifferent(
		entries: { key: string; value: string }[],
		ttlSeconds: number,
	): Promise<boolean[]> {
		if (entries.length === 0) {
			return [];
		}
		// One key per script call, so the keys need not share a slot.
		const pipeline = storageRedisClient.pipeline();
		for (const entry of entries) {
			pipeline.eval(
				SET_UNLESS_DIFFERENT_SCRIPT,
				1,
				entry.key,
				entry.value,
				ttlSeconds,
			);
		}
		const results = (await pipeline.exec()) ?? [];
		return entries.map((_, index) => {
			const [error, value] = results[index] ?? [null, 0];
			if (error) {
				throw error;
			}
			return value === 1;
		});
	}

	public async appendToList(
		key: string,
		entries: ListEntry[],
		options: ListGuard & { reservation?: string },
	): Promise<{ result: ListAppendResult; ids: string[] }> {
		const [result, ...ids] = (await storageRedisClient.eval(
			APPEND_TO_LIST_SCRIPT,
			3,
			key,
			options.guardKey,
			options.reservationsKey,
			options.maxLength,
			options.ttlSeconds,
			options.nowMs,
			options.reservation ?? "",
			...entries.flatMap((entry) => [
				entry.id,
				entry.value,
				entry.fallbackId,
				entry.fallbackValue,
			]),
		)) as [ListAppendResult, ...string[]];
		return { result, ids };
	}

	public async reserveListSpace(
		key: string,
		reservation: { member: string; count: number; expiresAtMs: number },
		options: ListGuard,
	): Promise<ListReserveResult> {
		return (await storageRedisClient.eval(
			RESERVE_LIST_SPACE_SCRIPT,
			3,
			key,
			options.guardKey,
			options.reservationsKey,
			options.maxLength,
			options.ttlSeconds,
			options.nowMs,
			reservation.member,
			reservation.count,
			reservation.expiresAtMs,
		)) as ListReserveResult;
	}

	public async releaseListReservation(
		reservationsKey: string,
		member: string,
	): Promise<void> {
		await storageRedisClient.zrem(reservationsKey, member);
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
