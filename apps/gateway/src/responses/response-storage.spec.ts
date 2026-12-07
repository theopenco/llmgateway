import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { storageRedisClient } from "@llmgateway/cache";

import { getResponsesStorage } from "./tools/response-storage.js";

// Runs against the real storage Redis: list appends rely on its atomicity.
describe("Redis responses storage lists", () => {
	const prefix = `responses:test:${randomUUID()}`;
	const list = `${prefix}:list`;
	const guard = `${prefix}:guard`;
	const options = { guardKey: guard, maxLength: 60, ttlSeconds: 60 };

	afterAll(async () => {
		await storageRedisClient.del(list, guard);
	});

	it("refuses an append while the guard key is absent", async () => {
		const storage = getResponsesStorage();
		expect(await storage.appendToList(list, ["x"], options)).toBe("missing");
		expect(await storage.getList(list)).toEqual([]);
	});

	it("keeps every concurrent append and never overshoots the cap", async () => {
		const storage = getResponsesStorage();
		await storage.set(guard, "1", 60);
		const results = await Promise.all(
			Array.from(
				{ length: 50 },
				async (_, i) =>
					await storage.appendToList(list, [`a${i}`, `b${i}`], options),
			),
		);
		expect(results.filter((result) => result === "appended")).toHaveLength(30);
		expect(results.filter((result) => result === "full")).toHaveLength(20);

		const entries = await storage.getList(list);
		expect(entries).toHaveLength(60);
		// Each append lands as one contiguous run.
		for (let i = 0; i < entries.length; i += 2) {
			expect(entries[i + 1]).toBe(entries[i]!.replace("a", "b"));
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
