import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	LOG_QUEUE,
	queueConsumerId,
	queueConsumersKey,
	redisClient,
} from "@llmgateway/cache";

import { syncProvidersAndModels } from "./services/sync-models.js";
import {
	getActiveLoopCount,
	getWorkerRole,
	startWorker,
	stopWorker,
} from "./worker.js";

vi.mock(import("./services/sync-models.js"), async (importOriginal) => ({
	...(await importOriginal()),
	syncProvidersAndModels: vi.fn(async () => {}),
}));

// stopWorker closes the shared connections; keep them open for other tests.
vi.mock(import("@llmgateway/db"), async (importOriginal) => ({
	...(await importOriginal()),
	closeDatabase: vi.fn(async () => {}),
}));
vi.mock(import("@llmgateway/cache"), async (importOriginal) => ({
	...(await importOriginal()),
	closeRedisClient: vi.fn(async () => {}),
	closeStorageRedisClient: vi.fn(async () => {}),
}));

const LOG_QUEUE_CONCURRENCY = Math.max(
	1,
	Number(process.env.LOG_QUEUE_CONCURRENCY) || 4,
);

describe("getWorkerRole", () => {
	it("defaults to all", () => {
		expect(getWorkerRole(undefined)).toBe("all");
		expect(getWorkerRole("")).toBe("all");
		expect(getWorkerRole("all")).toBe("all");
	});

	it("accepts log-queue", () => {
		expect(getWorkerRole("log-queue")).toBe("log-queue");
		expect(getWorkerRole(" log-queue ")).toBe("log-queue");
	});

	it("rejects unknown roles", () => {
		expect(() => getWorkerRole("logs")).toThrow(/Invalid WORKER_ROLE/);
	});
});

describe("startWorker with WORKER_ROLE=log-queue", () => {
	const forgetConsumers = async () =>
		await redisClient.del(queueConsumersKey(LOG_QUEUE));

	// Another spec in this Redis database may have left consumers.
	beforeEach(forgetConsumers);
	afterEach(async () => {
		await stopWorker();
		vi.unstubAllEnvs();
		await forgetConsumers();
	});

	it("starts only the log queue loops", async () => {
		vi.stubEnv("WORKER_ROLE", "log-queue");

		await startWorker();

		expect(getActiveLoopCount()).toBe(LOG_QUEUE_CONCURRENCY);
		expect(syncProvidersAndModels).not.toHaveBeenCalled();
		const expected = Array.from({ length: LOG_QUEUE_CONCURRENCY }, (_, i) =>
			queueConsumerId(i),
		).sort();
		await vi.waitFor(async () => {
			expect(
				(await redisClient.smembers(queueConsumersKey(LOG_QUEUE))).sort(),
			).toEqual(expected);
		});
	});

	it("fails startup on an unknown role", async () => {
		vi.stubEnv("WORKER_ROLE", "everything");

		await expect(startWorker()).rejects.toThrow(/Invalid WORKER_ROLE/);
		expect(getActiveLoopCount()).toBe(0);
	});
});
