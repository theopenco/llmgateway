import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import { app, healthChecker } from "@/app.js";

import { redisClient } from "@llmgateway/cache";

import {
	getMemoryDrainConfig,
	MemoryDrain,
	memoryPercent,
	readMemory,
} from "./memory-drain.js";

import type { MemoryDrainDependencies, MemoryReading } from "./memory-drain.js";

const config = getMemoryDrainConfig({
	MEMORY_DRAIN_PERCENT: "85",
	SHUTDOWN_GRACE_PERIOD_MS: "120000",
})!;
const at = (heap: number, container = 10): MemoryReading => ({
	heapUsed: heap,
	heapLimit: 100,
	resident: container,
	memoryLimit: 100,
});

/** A process with a made-up memory reading; its clock moves when it waits. */
function processNamed(id: string, over: Partial<MemoryDrainDependencies> = {}) {
	const events: string[] = [];
	const deps = {
		read: () => at(90),
		uptimeMs: () => 3_600_000,
		isReady: () => !events.includes("not ready"),
		running: () => 0,
		stopBeingReady: () => void events.push("not ready"),
		isShuttingDown: () => false,
		shutdown: async () => void events.push("shutdown"),
		wait: async (ms: number) => {
			vi.setSystemTime(Date.now() + ms);
		},
		id,
		...over,
	};
	const drain = new MemoryDrain(config, deps);
	const checks = async (count: number) => {
		for (let i = 0; i < count; i++) {
			await drain.check();
		}
	};
	return { events, checks };
}

const LEFT = ["not ready", "shutdown"];

describe("memory drain", () => {
	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval"] });
		await redisClient.del(
			"memory_drain:gateway:ready",
			"memory_drain:gateway:lease",
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	async function othersReady(count: number) {
		for (let i = 0; i < count; i++) {
			await processNamed(`other-${i}`, { read: () => at(10) }).checks(1);
		}
	}

	it("is off unless a usable share is set", () => {
		expect(getMemoryDrainConfig({})).toBeNull();
		for (const value of ["", "0", "5", "100", "abc"]) {
			expect(getMemoryDrainConfig({ MEMORY_DRAIN_PERCENT: value })).toBeNull();
		}
		expect(config).toMatchObject({ percent: 85, minOthersReady: 2 });
	});

	test.each([
		["the heap", at(90), 90],
		["the container", at(10, 95), 95],
		["no container limit", { ...at(40), memoryLimit: 0 }, 40],
		["no reading", at(NaN), null],
		["an empty heap", at(0), null],
		["no heap limit", { ...at(90), heapLimit: 0 }, null],
		["more than there can be", at(1000), null],
	])("reads %s", (_name, reading, percent) => {
		expect(memoryPercent(reading)).toBe(percent);
	});

	it("reads this process", () => {
		const percent = memoryPercent(readMemory());
		expect(percent).toBeGreaterThan(0);
		expect(percent).toBeLessThan(100);
	});

	it("leaves when it stays nearly full", async () => {
		await othersReady(2);
		const full = processNamed("full");
		await full.checks(3);
		expect(full.events).toEqual([]);
		await full.checks(1);
		expect(full.events).toEqual(LEFT);
	});

	test.each([
		["the heap", [90, 90, 90, 20]],
		["a wrong value", [90, 90, 90, 1000]],
	])("stays when %s reading breaks the row", async (_name, heaps) => {
		await othersReady(2);
		let i = 0;
		const process = processNamed("full", { read: () => at(heaps[i++ % 4]) });
		await process.checks(12);
		expect(process.events).toEqual([]);
	});

	it("stays when it started recently, so that it cannot loop", async () => {
		await othersReady(2);
		const full = processNamed("full", { uptimeMs: () => 60_000 });
		await full.checks(8);
		expect(full.events).toEqual([]);
	});

	it("stays while too few others are ready", async () => {
		await othersReady(1);
		const full = processNamed("full");
		await full.checks(5);
		expect(full.events).toEqual([]);
		await othersReady(2);
		await full.checks(1);
		expect(full.events).toEqual(LEFT);
	});

	it("does not count a process that went silent", async () => {
		await othersReady(2);
		vi.setSystemTime(Date.now() + 60_000);
		const full = processNamed("full");
		await full.checks(5);
		expect(full.events).toEqual([]);
	});

	it("lets one process leave at a time", async () => {
		await othersReady(3);
		const all = ["a", "b", "c"].map((id) => processNamed(id));
		await Promise.all(all.map(async ({ checks }) => await checks(4)));
		expect(all.filter(({ events }) => events.length > 0)).toHaveLength(1);
	});

	it("stays without Redis", async () => {
		await othersReady(2);
		const full = processNamed("full");
		vi.spyOn(redisClient, "set").mockRejectedValue(new Error("down"));
		await full.checks(3);
		await expect(full.checks(1)).rejects.toThrow("down");
		expect(full.events).toEqual([]);
	});

	test.each([
		["until its requests are done", 50_000, 50_000],
		["until load balancers noticed", 0, 30_000],
		["no longer than allowed", Infinity, 120_000],
	])("keeps serving %s", async (_name, busyMs, expected) => {
		await othersReady(2);
		const start = Date.now();
		let end = 0;
		const full = processNamed("full", {
			running: () => (Date.now() - start < busyMs ? 1 : 0),
			shutdown: async () => {
				end = Date.now();
			},
		});
		await full.checks(4);
		expect(end - start).toBeGreaterThanOrEqual(expected);
		expect(end - start).toBeLessThan(expected + 2000);
	});

	it("leaves the rest to a normal stop", async () => {
		await othersReady(2);
		let stopped = false;
		const full = processNamed("full", {
			running: () => {
				stopped = true;
				return 1;
			},
			isShuttingDown: () => stopped,
		});
		await full.checks(4);
		expect(full.events).toEqual(["not ready"]);
	});

	it("fails the readiness probe only", async () => {
		const status = async (path: string) => (await app.request(path)).status;
		expect(await status("/")).toBe(200);
		healthChecker.leave();
		expect(await status("/")).toBe(503);
		expect(await status("/livez")).toBe(200);
		expect(await status("/v1/models")).toBe(200);
	});
});
