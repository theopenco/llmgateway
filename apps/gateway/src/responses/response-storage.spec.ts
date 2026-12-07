import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { storageRedisClient } from "@llmgateway/cache";

import {
	getResponsesStorage,
	type ListEntry,
} from "./tools/response-storage.js";

function entry(id: string, fallbackId = `${id}_alt`): ListEntry {
	return {
		id,
		value: JSON.stringify({ id, ref: `ref_${id}` }),
		fallbackId,
		fallbackValue: JSON.stringify({ id: fallbackId, ref: `ref_${id}` }),
	};
}

function idsOf(entries: string[]): string[] {
	return entries.map((raw) => (JSON.parse(raw) as { id: string }).id);
}

// Runs against the real storage Redis: list appends rely on its atomicity.
describe("Redis responses storage lists", () => {
	const prefix = `responses:test:${randomUUID()}`;
	const list = `${prefix}:list`;
	const guard = `${prefix}:guard`;
	const reservations = `${prefix}:reserved`;
	const options = () => ({
		guardKey: guard,
		reservationsKey: reservations,
		maxLength: 60,
		ttlSeconds: 60,
		nowMs: Date.now(),
	});

	afterAll(async () => {
		await storageRedisClient.del(list, guard, reservations);
	});

	it("refuses an append while the guard key is absent", async () => {
		const storage = getResponsesStorage();
		expect(
			(await storage.appendToList(list, [entry("x")], options())).result,
		).toBe("missing");
		expect(await storage.getList(list)).toEqual([]);
	});

	it("keeps every concurrent append and never overshoots the cap", async () => {
		const storage = getResponsesStorage();
		await storage.set(guard, "1", 60);
		const results = await Promise.all(
			Array.from(
				{ length: 50 },
				async (_, i) =>
					await storage.appendToList(
						list,
						[entry(`a${i}`), entry(`b${i}`)],
						options(),
					),
			),
		);
		expect(results.filter((r) => r.result === "appended")).toHaveLength(30);
		expect(results.filter((r) => r.result === "full")).toHaveLength(20);

		const ids = idsOf(await storage.getList(list));
		expect(ids).toHaveLength(60);
		// Each append lands as one contiguous run.
		for (let i = 0; i < ids.length; i += 2) {
			expect(ids[i + 1]).toBe(ids[i]!.replace("a", "b"));
		}
		expect(await storageRedisClient.ttl(list)).toBeGreaterThan(0);
	});

	it("removes one occurrence of a value", async () => {
		const storage = getResponsesStorage();
		const [first] = await storage.getList(list);
		expect(await storage.removeFromList(list, first!)).toBe(true);
		expect(await storage.removeFromList(list, first!)).toBe(false);
		expect(await storage.getList(list)).toHaveLength(59);
	});
});

describe("Redis responses storage list ids and reservations", () => {
	const prefix = `responses:test:${randomUUID()}`;
	const list = `${prefix}:list`;
	const guard = `${prefix}:guard`;
	const reservations = `${prefix}:reserved`;
	const options = (maxLength = 10) => ({
		guardKey: guard,
		reservationsKey: reservations,
		maxLength,
		ttlSeconds: 60,
		nowMs: Date.now(),
	});

	afterAll(async () => {
		await storageRedisClient.del(list, guard, reservations);
	});

	it("never appends one id twice, even from concurrent appends", async () => {
		const storage = getResponsesStorage();
		await storage.set(guard, "1", 60);
		const results = await Promise.all(
			Array.from(
				{ length: 5 },
				async (_, i) =>
					await storage.appendToList(
						list,
						[entry("msg_1", `msg_alt${i}`)],
						options(),
					),
			),
		);
		const ids = idsOf(await storage.getList(list));
		expect(new Set(ids).size).toBe(5);
		expect(ids.filter((id) => id === "msg_1")).toHaveLength(1);
		// Each append reports the id it landed under.
		expect(results.flatMap((r) => r.ids).sort()).toEqual([...ids].sort());
		// Repeats within one append are deduped too.
		const same = await storage.appendToList(
			list,
			[entry("msg_2", "msg_2a"), entry("msg_2", "msg_2b")],
			options(),
		);
		expect(same.ids).toEqual(["msg_2", "msg_2b"]);
	});

	it("holds reserved room for the turn that reserved it", async () => {
		const storage = getResponsesStorage();
		// 7 of 10 used: a turn reserves 2, so only 1 slot is left for others.
		const reserved = await storage.reserveListSpace(
			list,
			{ member: "turn:2", count: 2, expiresAtMs: Date.now() + 60_000 },
			options(),
		);
		expect(reserved).toBe("reserved");
		expect(
			await storage.reserveListSpace(
				list,
				{ member: "other:2", count: 2, expiresAtMs: Date.now() + 60_000 },
				options(),
			),
		).toBe("full");
		expect(
			(await storage.appendToList(list, [entry("x1"), entry("x2")], options()))
				.result,
		).toBe("full");
		expect(
			(await storage.appendToList(list, [entry("x3")], options())).result,
		).toBe("appended");

		// The reserved turn appends even past its reservation: it already ran.
		const turn = await storage.appendToList(
			list,
			[entry("t1"), entry("t2"), entry("t3")],
			{ ...options(), reservation: "turn:2" },
		);
		expect(turn.result).toBe("appended");
		expect(await storageRedisClient.zcard(reservations)).toBe(0);
	});

	it("ignores expired and released reservations", async () => {
		const storage = getResponsesStorage();
		await storageRedisClient.del(list);
		await storage.reserveListSpace(
			list,
			{ member: "stale:9", count: 9, expiresAtMs: Date.now() - 1 },
			options(),
		);
		await storage.reserveListSpace(
			list,
			{ member: "live:9", count: 9, expiresAtMs: Date.now() + 60_000 },
			options(),
		);
		expect(
			(await storage.appendToList(list, [entry("y1"), entry("y2")], options()))
				.result,
		).toBe("full");
		await storage.releaseListReservation(reservations, "live:9");
		expect(
			(await storage.appendToList(list, [entry("y1"), entry("y2")], options()))
				.result,
		).toBe("appended");
	});

	it("only exempts an append whose reservation is still live", async () => {
		const storage = getResponsesStorage();
		await storageRedisClient.del(list);
		await storage.reserveListSpace(
			list,
			{ member: "late:1", count: 1, expiresAtMs: Date.now() - 1 },
			options(1),
		);
		expect(
			(await storage.appendToList(list, [entry("z1")], options(1))).result,
		).toBe("appended");
		// Its reservation expired, so the turn must fit like any other append.
		expect(
			(
				await storage.appendToList(list, [entry("z2")], {
					...options(1),
					reservation: "late:1",
				})
			).result,
		).toBe("full");
		expect(await storage.getList(list)).toHaveLength(1);
	});
});

describe("Redis responses storage setManyUnlessDifferent", () => {
	const key = `responses:test:${randomUUID()}:item`;

	afterAll(async () => {
		await storageRedisClient.del(key);
	});

	it("writes an absent key, keeps an equal one, and never replaces another value", async () => {
		const storage = getResponsesStorage();
		expect(
			await storage.setManyUnlessDifferent([{ key, value: "a" }], 60),
		).toEqual([true]);
		expect(
			await storage.setManyUnlessDifferent([{ key, value: "a" }], 60),
		).toEqual([true]);
		expect(
			await storage.setManyUnlessDifferent([{ key, value: "b" }], 60),
		).toEqual([false]);
		expect(await storage.get(key)).toBe("a");
		expect(await storageRedisClient.ttl(key)).toBeGreaterThan(0);
	});
});
