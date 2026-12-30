import { hostname } from "node:os";

import { redisClient } from "./redis.js";

// At-least-once consumption for LPUSH/LPOP queues. A consumer atomically moves
// a batch into its own processing list and deletes it (ack) only once the batch
// is persisted or requeued. A heartbeat key marks the consumer alive; when it
// expires (crash, SIGKILL), recoverAbandonedClaims() pushes the processing list
// back onto the queue. Redelivered items must be safe to process twice.

/** How long a consumer stays alive without refreshing its heartbeat. */
export const QUEUE_HEARTBEAT_TTL_MS = 30_000;

/**
 * What this release's consumers put in their heartbeat; earlier ones put "1".
 * "2": log consumers record error-alert exclusions. Raise it when a feature must
 * wait until every consumer handles something new.
 */
export const QUEUE_CONSUMER_VERSION = "2";

const STAGED_TTL_MS = 60 * 60 * 1000;

export function queueProcessingKey(queue: string, consumerId: string): string {
	return `${queue}:processing:${consumerId}`;
}

export function queueHeartbeatKey(queue: string, consumerId: string): string {
	return `${queue}:heartbeat:${consumerId}`;
}

export function queueConsumersKey(queue: string): string {
	return `${queue}:consumers`;
}

/**
 * UTF-8 bytes after which a claim takes no further item, and that a list of
 * items is sent in.
 */
export const QUEUE_CHUNK_BYTES = 64 * 1024 * 1024;

/** Splits items in order. An item above `maxBytes` gets a chunk of its own. */
export function chunkByBytes<T>(
	items: T[],
	byteLength: (item: T) => number,
	maxBytes = QUEUE_CHUNK_BYTES,
): T[][] {
	const chunks: T[][] = [];
	let chunkBytes = 0;
	for (const item of items) {
		const bytes = byteLength(item);
		if (chunks.length === 0 || chunkBytes + bytes > maxBytes) {
			chunks.push([]);
			chunkBytes = 0;
		}
		chunks[chunks.length - 1].push(item);
		chunkBytes += bytes;
	}
	return chunks;
}

/** Unique per process and loop, so each drain loop owns one processing list. */
export function queueConsumerId(loopIndex: number): string {
	return `${hostname()}:${process.pid}:${loopIndex}`;
}

// KEYS: queue, processing, heartbeat, consumers.
// ARGV: count, ttlMs, consumerId, maxBytes, version.
// Redelivers an unacknowledged batch before taking new items. What exceeds
// maxBytes in it goes back to the queue.
const CLAIM_SCRIPT = `
redis.call('SADD', KEYS[4], ARGV[3])
redis.call('SET', KEYS[3], ARGV[5], 'PX', ARGV[2])
local maxBytes = tonumber(ARGV[4])
local items, bytes = {}, 0
local pending = redis.call('LLEN', KEYS[2])
if pending > 0 then
	while #items < pending and bytes < maxBytes do
		items[#items + 1] = redis.call('LINDEX', KEYS[2], #items)
		bytes = bytes + #items[#items]
	end
	for _ = #items + 1, pending do
		redis.call('LMOVE', KEYS[2], KEYS[1], 'RIGHT', 'LEFT')
	end
	return items
end
while #items < tonumber(ARGV[1]) and bytes < maxBytes do
	local item = redis.call('LMOVE', KEYS[1], KEYS[2], 'LEFT', 'RIGHT')
	if not item then break end
	items[#items + 1] = item
	bytes = bytes + #item
end
return items
`;

// KEYS: processing, staged.
// Swaps in the staged batch; skipped if the list was recovered.
const REPLACE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
	redis.call('DEL', KEYS[2])
	return 0
end
redis.call('RENAME', KEYS[2], KEYS[1])
redis.call('PERSIST', KEYS[1])
return 1
`;

// KEYS: processing, queue.
// Moves the batch back onto the queue and so acks it, in one step. The items
// stay in Redis, so their size does not matter.
const REQUEUE_SCRIPT = `
while redis.call('LMOVE', KEYS[1], KEYS[2], 'RIGHT', 'LEFT') do end
`;

// KEYS: processing, queue. ARGV: indexes of the items to requeue...
const REQUEUE_LAST_SCRIPT = `
for i = 1, #ARGV do
	local item = redis.call('LINDEX', KEYS[1], ARGV[i])
	if item then redis.call('RPUSH', KEYS[2], item) end
end
redis.call('DEL', KEYS[1])
`;

// KEYS: heartbeat, processing, queue, consumers. ARGV: consumerId.
// Returns -1 while the consumer is alive, else the number of items recovered.
const RECOVER_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return -1 end
local count = 0
while redis.call('LMOVE', KEYS[2], KEYS[3], 'RIGHT', 'LEFT') do
	count = count + 1
end
redis.call('SREM', KEYS[4], ARGV[1])
return count
`;

/**
 * Claims items into the consumer's processing list, up to `count` or until they
 * reach `maxBytes`, and refreshes its heartbeat. Returns the previous batch
 * instead while it is unacknowledged.
 */
export async function claimFromQueue(
	queue: string,
	consumerId: string,
	count: number,
	heartbeatTtlMs = QUEUE_HEARTBEAT_TTL_MS,
	maxBytes = QUEUE_CHUNK_BYTES,
): Promise<string[]> {
	const result = (await redisClient.eval(
		CLAIM_SCRIPT,
		4,
		queue,
		queueProcessingKey(queue, consumerId),
		queueHeartbeatKey(queue, consumerId),
		queueConsumersKey(queue),
		count,
		heartbeatTtlMs,
		consumerId,
		maxBytes,
		QUEUE_CONSUMER_VERSION,
	)) as string[];
	return result;
}

/**
 * Replaces the claimed batch, e.g. after assigning ids, so a redelivery
 * carries the same ids. Returns false if the batch was already recovered.
 */
export async function replaceClaimed(
	queue: string,
	consumerId: string,
	items: [string, ...string[]],
	maxBytes = QUEUE_CHUNK_BYTES,
): Promise<boolean> {
	const processing = queueProcessingKey(queue, consumerId);
	const staged = `${processing}:staged`;
	await redisClient.del(staged);
	for (const chunk of chunkByBytes<string>(
		items,
		(item) => Buffer.byteLength(item),
		maxBytes,
	)) {
		// Goes away by itself if the consumer stops before the swap.
		await redisClient
			.multi()
			.rpush(staged, ...chunk)
			.pexpire(staged, STAGED_TTL_MS)
			.exec();
	}
	const replaced = await redisClient.eval(
		REPLACE_SCRIPT,
		2,
		processing,
		staged,
	);
	return replaced === 1;
}

/** Acknowledges the claimed batch once it is persisted. */
export async function ackClaimed(
	queue: string,
	consumerId: string,
): Promise<void> {
	await redisClient.del(queueProcessingKey(queue, consumerId));
}

/** Moves the claimed batch back onto the queue. */
export async function requeueClaimed(
	queue: string,
	consumerId: string,
): Promise<void> {
	await redisClient.eval(
		REQUEUE_SCRIPT,
		2,
		queueProcessingKey(queue, consumerId),
		queue,
	);
}

/**
 * Puts the items at the given indexes of the claimed batch behind everything
 * queued and acknowledges the others.
 */
export async function requeueClaimedLast(
	queue: string,
	consumerId: string,
	indexes: number[],
): Promise<void> {
	await redisClient.eval(
		REQUEUE_LAST_SCRIPT,
		2,
		queueProcessingKey(queue, consumerId),
		queue,
		...indexes,
	);
}

/** Keeps the consumer alive while a batch takes longer than the TTL. */
export async function refreshConsumerHeartbeat(
	queue: string,
	consumerId: string,
	heartbeatTtlMs = QUEUE_HEARTBEAT_TTL_MS,
): Promise<void> {
	await redisClient.set(
		queueHeartbeatKey(queue, consumerId),
		QUEUE_CONSUMER_VERSION,
		"PX",
		heartbeatTtlMs,
	);
}

/** Heartbeat versions of the queue's live consumers on this Redis. */
export async function getLiveConsumerVersions(
	queue: string,
): Promise<string[]> {
	const consumerIds = await redisClient.smembers(queueConsumersKey(queue));
	if (consumerIds.length === 0) {
		return [];
	}
	const heartbeats = await redisClient.mget(
		consumerIds.map((id) => queueHeartbeatKey(queue, id)),
	);
	return heartbeats.filter((version) => version !== null);
}

/**
 * Moves the processing lists of consumers whose heartbeat expired back onto
 * the queue. Returns the number of recovered items.
 */
export async function recoverAbandonedClaims(queue: string): Promise<number> {
	const consumersKey = queueConsumersKey(queue);
	const consumerIds = await redisClient.smembers(consumersKey);
	let recovered = 0;
	for (const consumerId of consumerIds) {
		const moved = Number(
			await redisClient.eval(
				RECOVER_SCRIPT,
				4,
				queueHeartbeatKey(queue, consumerId),
				queueProcessingKey(queue, consumerId),
				queue,
				consumersKey,
				consumerId,
			),
		);
		if (moved > 0) {
			recovered += moved;
		}
	}
	return recovered;
}
