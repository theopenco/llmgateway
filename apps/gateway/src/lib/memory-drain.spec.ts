import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import { app, healthChecker } from "@/app.js";

import { redisClient } from "@llmgateway/cache";

import {
	getMemoryDrainConfig,
	MemoryDrain,
	memoryPercent,
	readMemory,
	startMemoryDrain,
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
		realtimeGraceMs: 0,
		exit: () => void events.push("exit"),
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
const READY = "memory_drain:gateway:ready";
const LEASE = "memory_drain:gateway:lease";

describe("memory drain", () => {
	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		await redisClient.del(READY, LEASE);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	async function othersReady(count: number) {
		for (let i = 0; i < count; i++) {
			await processNamed(`other-${i}`, { read: () => at(10) }).checks(1);
		}
	}

	it("is off unless a usable share is set", () => {
		expect(getMemoryDrainConfig({})).toBeNull();
		for (const value of ["", "0", "5", "95", "100", "abc", "85%"]) {
			expect(getMemoryDrainConfig({ MEMORY_DRAIN_PERCENT: value })).toBeNull();
		}
		expect(config).toMatchObject({ percent: 85, minOthersReady: 2 });
	});

	it("takes 0 as a number and ignores what is none", () => {
		const read = (value: string) =>
			getMemoryDrainConfig({
				MEMORY_DRAIN_PERCENT: "85",
				MEMORY_DRAIN_MIN_OTHERS_READY: value,
				MEMORY_DRAIN_MIN_UPTIME_MS: value,
				MEMORY_DRAIN_GROUP: "",
			});
		expect(read("0")).toMatchObject({ minOthersReady: 0, minUptimeMs: 0 });
		for (const value of ["", "two", "-1"]) {
			expect(read(value)).toMatchObject({
				minOthersReady: 2,
				minUptimeMs: 1_800_000,
				group: "gateway",
			});
		}
	});

	test.each([
		["the heap", at(90), 90],
		["the container", at(10, 95), 95],
		["a limit that does not hold it", at(40, 400), 40],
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
		vi.spyOn(redisClient, "multi").mockImplementation(() => {
			throw new Error("down");
		});
		await full.checks(3);
		await expect(full.checks(1)).rejects.toThrow("down");
		expect(full.events).toEqual([]);
	});

	test.each([
		["until its requests are done", 90_000, 90_000],
		["until load balancers noticed", 0, 60_000],
		["no longer than allowed", Infinity, 120_000],
	])("keeps serving %s", async (_name, busyMs, expected) => {
		await othersReady(2);
		const start = Date.now();
		let end = 0;
		let grace = 0;
		const full = processNamed("full", {
			running: () => (Date.now() - start < busyMs ? 1 : 0),
			shutdown: async (graceMs) => {
				end = Date.now();
				grace = graceMs;
			},
		});
		await full.checks(4);
		// One time limit for both parts, not one each.
		expect(end - start + grace).toBe(120_000);
		expect(end - start).toBeGreaterThanOrEqual(expected);
		expect(end - start).toBeLessThan(expected + 2000);
	});

	it("ends a shutdown that is stuck", async () => {
		await othersReady(2);
		const start = Date.now();
		const full = processNamed("full", {
			shutdown: async () => await new Promise<void>(() => {}),
			realtimeGraceMs: 300_000,
		});
		await full.checks(4);
		expect(full.events).toEqual(["not ready", "exit"]);
		// A minute not ready, the realtime sessions, then two minutes.
		expect(Date.now() - start).toBe(480_000);
	});

	it("leaves although Redis went silent", async () => {
		await othersReady(2);
		const full = processNamed("full", {
			stopBeingReady: () => {
				const silent = redisClient.pipeline();
				vi.spyOn(silent, "exec").mockReturnValue(new Promise(() => {}));
				vi.spyOn(redisClient, "pipeline").mockReturnValue(silent);
			},
		});
		await full.checks(4);
		expect(full.events).toEqual(["shutdown"]);
	});

	it("holds the lease until it ends and for a while after", async () => {
		await othersReady(2);
		const full = processNamed("full");
		await full.checks(4);
		expect(await redisClient.zscore(READY, "full")).toBeNull();
		expect(await redisClient.pttl(LEASE)).toBeGreaterThan(4 * 60_000);

		// Leaves once, even if Redis loses the lease meanwhile.
		await redisClient.del(LEASE);
		await othersReady(2);
		await full.checks(8);
		expect(full.events).toEqual(LEFT);
		vi.advanceTimersByTime(15_000);
		await vi.waitFor(async () => {
			expect(await redisClient.get(LEASE)).toBe("full");
		});
	});

	it("keeps no lease when it may not leave", async () => {
		const full = processNamed("full");
		await full.checks(4);
		expect(await redisClient.exists(LEASE)).toBe(0);
	});

	it("reports a command that Redis refused", async () => {
		await redisClient.set(READY, "not a set");
		await expect(processNamed("full").checks(1)).rejects.toThrow("WRONGTYPE");
	});

	describe("started", () => {
		const start = () =>
			startMemoryDrain({
				isReady: () => true,
				running: () => 0,
				stopBeingReady: () => {},
				isShuttingDown: () => false,
				shutdown: async () => {},
				realtimeGraceMs: 0,
			});

		it("does nothing while off", async () => {
			vi.stubEnv("MEMORY_DRAIN_PERCENT", "");
			const before = vi.getTimerCount();
			start()();
			expect(vi.getTimerCount()).toBe(before);
			expect(await redisClient.exists(READY)).toBe(0);
		});

		it("reports ready until it is stopped", async () => {
			vi.stubEnv("MEMORY_DRAIN_PERCENT", "90");
			const stop = start();
			vi.advanceTimersByTime(15_000);
			await vi.waitFor(async () => {
				expect(await redisClient.zcard(READY)).toBe(1);
			});
			stop();
			await vi.waitFor(async () => {
				expect(await redisClient.zcard(READY)).toBe(0);
			});
			vi.advanceTimersByTime(60_000);
			await redisClient.ping();
			expect(await redisClient.zcard(READY)).toBe(0);
		});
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
