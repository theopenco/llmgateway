import { hostname } from "node:os";

import { redisClient } from "./redis.js";

// At-least-once consumption for LPUSH/LPOP queues. A consumer atomically moves
// a batch into its own processing list and deletes it (ack) only once the batch
// is persisted or requeued. A heartbeat key marks the consumer alive; when it
// expires (crash, SIGKILL), recoverAbandonedClaims() pushes the processing list
// back onto the queue. Redelivered items must be safe to process twice.

/** How long a consumer stays alive without refreshing its heartbeat. */
export const QUEUE_HEARTBEAT_TTL_MS = 30_000;

// RPUSH/LPUSH arguments per call, below Lua's unpack() stack limit.
const LUA_CHUNK = 1000;

export function queueProcessingKey(queue: string, consumerId: string): string {
	return `${queue}:processing:${consumerId}`;
}

export function queueHeartbeatKey(queue: string, consumerId: string): string {
	return `${queue}:heartbeat:${consumerId}`;
}

export function queueConsumersKey(queue: string): string {
	return `${queue}:consumers`;
}

/** Unique per process and loop, so each drain loop owns one processing list. */
export function queueConsumerId(loopIndex: number): string {
	return `${hostname()}:${process.pid}:${loopIndex}`;
}

// KEYS: queue, processing, heartbeat, consumers. ARGV: count, ttlMs, consumerId.
// Redelivers an unacknowledged batch before taking new items.
const CLAIM_SCRIPT = `
redis.call('SADD', KEYS[4], ARGV[3])
redis.call('SET', KEYS[3], '1', 'PX', ARGV[2])
local pending = redis.call('LRANGE', KEYS[2], 0, -1)
if #pending > 0 then return pending end
local items = redis.call('LPOP', KEYS[1], ARGV[1])
if not items then return {} end
for i = 1, #items, ${LUA_CHUNK} do
	redis.call('RPUSH', KEYS[2], unpack(items, i, math.min(i + ${LUA_CHUNK - 1}, #items)))
end
return items
`;

// KEYS: processing. ARGV: items...
// Rewrites the claimed batch in place; skipped if the list was recovered.
const REPLACE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('DEL', KEYS[1])
for i = 1, #ARGV, ${LUA_CHUNK} do
	redis.call('RPUSH', KEYS[1], unpack(ARGV, i, math.min(i + ${LUA_CHUNK - 1}, #ARGV)))
end
return 1
`;

// KEYS: processing, queue. ARGV: items...
// Pushes the batch back onto the queue and acks it in one step; skipped if the
// list was already recovered.
const requeueScript = (command: "LPUSH" | "RPUSH") => `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
for i = 1, #ARGV, ${LUA_CHUNK} do
	redis.call('${command}', KEYS[2], unpack(ARGV, i, math.min(i + ${LUA_CHUNK - 1}, #ARGV)))
end
redis.call('DEL', KEYS[1])
return #ARGV
`;

// KEYS: heartbeat, processing, queue, consumers. ARGV: consumerId.
// Returns -1 while the consumer is alive, else the number of items recovered.
const RECOVER_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return -1 end
local items = redis.call('LRANGE', KEYS[2], 0, -1)
for i = 1, #items, ${LUA_CHUNK} do
	redis.call('LPUSH', KEYS[3], unpack(items, i, math.min(i + ${LUA_CHUNK - 1}, #items)))
end
redis.call('DEL', KEYS[2])
redis.call('SREM', KEYS[4], ARGV[1])
return #items
`;

/**
 * Claims up to `count` items into the consumer's processing list and refreshes
 * its heartbeat. Returns the previous batch instead while it is unacknowledged.
 */
export async function claimFromQueue(
	queue: string,
	consumerId: string,
	count: number,
	heartbeatTtlMs = QUEUE_HEARTBEAT_TTL_MS,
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
	items: string[],
): Promise<boolean> {
	const replaced = await redisClient.eval(
		REPLACE_SCRIPT,
		1,
		queueProcessingKey(queue, consumerId),
		...items,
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

async function requeue(
	command: "LPUSH" | "RPUSH",
	queue: string,
	consumerId: string,
	items: string[],
): Promise<void> {
	if (items.length === 0) {
		await ackClaimed(queue, consumerId);
		return;
	}
	await redisClient.eval(
		requeueScript(command),
		2,
		queueProcessingKey(queue, consumerId),
		queue,
		...items,
	);
}

/** Pushes `items` back onto the queue and acknowledges the claimed batch. */
export async function requeueClaimed(
	queue: string,
	consumerId: string,
	items: string[],
): Promise<void> {
	await requeue("LPUSH", queue, consumerId, items);
}

/** {@link requeueClaimed}, but claimed again only after everything queued. */
export async function requeueClaimedLast(
	queue: string,
	consumerId: string,
	items: string[],
): Promise<void> {
	await requeue("RPUSH", queue, consumerId, items);
}

/** Keeps the consumer alive while a batch takes longer than the TTL. */
export async function refreshConsumerHeartbeat(
	queue: string,
	consumerId: string,
	heartbeatTtlMs = QUEUE_HEARTBEAT_TTL_MS,
): Promise<void> {
	await redisClient.set(
		queueHeartbeatKey(queue, consumerId),
		"1",
		"PX",
		heartbeatTtlMs,
	);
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
