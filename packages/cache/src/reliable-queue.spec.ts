import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishToQueue, QUEUE_ITEM_MAX_BYTES, redisClient } from "./redis.js";
import {
	ackClaimed,
	claimFromQueue,
	queueConsumersKey,
	queueHeartbeatKey,
	queueProcessingKey,
	recoverAbandonedClaims,
	replaceClaimed,
	requeueClaimed,
	requeueClaimedLast,
} from "./reliable-queue.js";

describe("reliable queue", () => {
	let queue: string;

	beforeEach(() => {
		queue = `reliable-queue-test-${randomUUID()}`;
	});

	afterEach(async () => {
		const keys = await redisClient.keys(`${queue}*`);
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
	});

	it("moves a claimed batch into the consumer's processing list until it is acked", async () => {
		await redisClient.lpush(queue, "a", "b", "c");

		const claimed = await claimFromQueue(queue, "c1", 2);

		expect(claimed).toEqual(["c", "b"]);
		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["a"]);
		expect(
			await redisClient.lrange(queueProcessingKey(queue, "c1"), 0, -1),
		).toEqual(["c", "b"]);
		expect(await redisClient.exists(queueHeartbeatKey(queue, "c1"))).toBe(1);
		expect(await redisClient.smembers(queueConsumersKey(queue))).toEqual([
			"c1",
		]);

		await ackClaimed(queue, "c1");

		expect(await redisClient.exists(queueProcessingKey(queue, "c1"))).toBe(0);
		expect(await claimFromQueue(queue, "c1", 2)).toEqual(["a"]);
	});

	it("returns an empty batch when the queue is empty", async () => {
		expect(await claimFromQueue(queue, "c1", 10)).toEqual([]);
		expect(await redisClient.exists(queueProcessingKey(queue, "c1"))).toBe(0);
	});

	it("redelivers an unacknowledged batch before taking new items", async () => {
		await redisClient.lpush(queue, "a", "b");
		expect(await claimFromQueue(queue, "c1", 1)).toEqual(["b"]);

		expect(await claimFromQueue(queue, "c1", 1)).toEqual(["b"]);
		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["a"]);
	});

	it("replaces a claimed batch in place", async () => {
		await redisClient.lpush(queue, "a", "b");
		await claimFromQueue(queue, "c1", 2);

		expect(await replaceClaimed(queue, "c1", ["b2", "a2"])).toBe(true);
		expect(await claimFromQueue(queue, "c1", 2)).toEqual(["b2", "a2"]);
		// The batch may shrink, e.g. when unparseable items are dropped.
		expect(await replaceClaimed(queue, "c1", ["b3"])).toBe(true);
		expect(await claimFromQueue(queue, "c1", 2)).toEqual(["b3"]);
		// A batch already recovered by the sweeper is left alone.
		await ackClaimed(queue, "c1");
		expect(await replaceClaimed(queue, "c1", ["x"])).toBe(false);
		expect(await redisClient.exists(queueProcessingKey(queue, "c1"))).toBe(0);
	});

	it("claims items until they reach the byte limit", async () => {
		// Two bytes per character.
		await redisClient.lpush(queue, "é", "éé", "éé", "ééé");
		const claim = async (maxBytes: number) =>
			await claimFromQueue(queue, "c1", 10, undefined, maxBytes);

		expect(await claim(10)).toEqual(["ééé", "éé"]);
		// What exceeds a lower limit in an unacknowledged batch goes back.
		expect(await claim(6)).toEqual(["ééé"]);
		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["éé", "éé", "é"]);
		await ackClaimed(queue, "c1");
		// An item above the limit is claimed on its own.
		expect(await claim(1)).toEqual(["éé"]);
	});

	it("replaces a claimed batch in parts and swaps it in at once", async () => {
		await redisClient.lpush(queue, "a", "b", "c");
		await claimFromQueue(queue, "c1", 3);
		const processing = queueProcessingKey(queue, "c1");
		// Left by a consumer that stopped between two parts.
		await redisClient.rpush(`${processing}:staged`, "stale");
		const seen: string[][] = [];
		const multi = redisClient.multi.bind(redisClient);
		const spy = vi.spyOn(redisClient, "multi").mockImplementation((() => {
			void redisClient
				.lrange(processing, 0, -1)
				.then((items) => seen.push(items));
			return multi();
		}) as typeof redisClient.multi);

		expect(await replaceClaimed(queue, "c1", ["c2", "b2", "a2"], 4)).toBe(true);
		spy.mockRestore();

		// Until the swap a stop redelivers the batch as it was.
		expect(seen).toEqual([
			["c", "b", "a"],
			["c", "b", "a"],
		]);
		expect(await redisClient.lrange(processing, 0, -1)).toEqual([
			"c2",
			"b2",
			"a2",
		]);
		expect(await redisClient.ttl(processing)).toBe(-1);
		expect(await redisClient.exists(`${processing}:staged`)).toBe(0);
	});

	it("requeues without sending the items again", async () => {
		await redisClient.lpush(queue, "aaaaaaaa", "bbbbbbbb", "cccccccc");
		await claimFromQueue(queue, "c1", 2);
		const evalSpy = vi.spyOn(redisClient, "eval");

		await requeueClaimed(queue, "c1");
		await claimFromQueue(queue, "c1", 2);
		await requeueClaimedLast(queue, "c1", [0, 1]);

		expect(JSON.stringify(evalSpy.mock.calls)).not.toMatch(/aaaa|bbbb|cccc/);
		evalSpy.mockRestore();
		expect((await redisClient.lrange(queue, 0, -1)).sort()).toEqual([
			"aaaaaaaa",
			"bbbbbbbb",
			"cccccccc",
		]);
		// A batch that was recovered meanwhile is not queued twice.
		await requeueClaimed(queue, "c1");
		await requeueClaimedLast(queue, "c1", [0, 1]);
		expect(await redisClient.llen(queue)).toBe(3);
	});

	it("publishes the smaller message instead of one above the item limit", async () => {
		const large = {
			id: "a",
			content: "é".repeat(QUEUE_ITEM_MAX_BYTES / 2),
		};
		await publishToQueue(queue, large, () => ({ id: "a" }));

		expect(await redisClient.lrange(queue, 0, -1)).toEqual(['{"id":"a"}']);
		await expect(publishToQueue(queue, large)).rejects.toThrow("item limit");
	});

	it("requeues the batch and acks it in one step", async () => {
		await redisClient.lpush(queue, "a");
		await claimFromQueue(queue, "c1", 1);

		await requeueClaimed(queue, "c1");

		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["a"]);
		expect(await redisClient.exists(queueProcessingKey(queue, "c1"))).toBe(0);
	});

	it("requeues items behind the others", async () => {
		await redisClient.lpush(queue, "a", "b", "c");
		await claimFromQueue(queue, "c1", 2);

		await requeueClaimedLast(queue, "c1", [1]);

		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["a", "b"]);
		expect(await redisClient.exists(queueProcessingKey(queue, "c1"))).toBe(0);
	});

	it("recovers the batch of a consumer whose heartbeat expired", async () => {
		await redisClient.lpush(queue, "a", "b", "c");
		await claimFromQueue(queue, "crashed", 2);
		await claimFromQueue(queue, "alive", 1);
		// Simulates a SIGKILL: the heartbeat lapses with the batch unacked.
		await redisClient.del(queueHeartbeatKey(queue, "crashed"));

		expect(await recoverAbandonedClaims(queue)).toBe(2);

		expect((await redisClient.lrange(queue, 0, -1)).sort()).toEqual(["b", "c"]);
		expect(await redisClient.exists(queueProcessingKey(queue, "crashed"))).toBe(
			0,
		);
		expect(await redisClient.smembers(queueConsumersKey(queue))).toEqual([
			"alive",
		]);
		// A live consumer keeps its batch.
		expect(
			await redisClient.lrange(queueProcessingKey(queue, "alive"), 0, -1),
		).toEqual(["a"]);
		expect(await recoverAbandonedClaims(queue)).toBe(0);
	});

	it("recovers once the heartbeat TTL passes", async () => {
		await redisClient.lpush(queue, "a");
		await claimFromQueue(queue, "c1", 1, 50);

		await new Promise((resolve) => {
			setTimeout(resolve, 100);
		});

		expect(await recoverAbandonedClaims(queue)).toBe(1);
		expect(await redisClient.lrange(queue, 0, -1)).toEqual(["a"]);
	});

	it("handles batches larger than one Lua chunk", async () => {
		const items = Array.from({ length: 2500 }, (_, i) => `item-${i}`);
		await redisClient.rpush(queue, ...items);

		expect(await claimFromQueue(queue, "c1", 2500)).toHaveLength(2500);
		await redisClient.del(queueHeartbeatKey(queue, "c1"));
		expect(await recoverAbandonedClaims(queue)).toBe(2500);
		expect(await redisClient.llen(queue)).toBe(2500);
	});
});
