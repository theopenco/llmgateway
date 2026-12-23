import { afterEach, describe, expect, test, vi } from "vitest";

import {
	drainBackgroundTasks,
	runInBackground,
} from "@/lib/background-tasks.js";

import { logger } from "@llmgateway/logger";

const later = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => {
	vi.restoreAllMocks();
});

describe("background tasks", () => {
	test("shutdown waits for a pending task within the cap", async () => {
		let done = false;
		runInBackground("slow mail", async () => {
			await later(200);
			done = true;
		});
		const start = Date.now();
		await drainBackgroundTasks(2000);
		expect(done).toBe(true);
		expect(Date.now() - start).toBeLessThan(1000);
	});

	test("a task still running at the cap is logged as cut", async () => {
		const error = vi.spyOn(logger, "error");
		let release = () => {};
		runInBackground("stuck mail", async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		const start = Date.now();
		await drainBackgroundTasks(100);
		expect(Date.now() - start).toBeLessThan(1000);
		expect(error).toHaveBeenCalledWith(
			"Background task cut at shutdown",
			expect.any(Error),
			{ task: "stuck mail", count: 1 },
		);
		release();
		await drainBackgroundTasks(1000);
	});

	test("a failed task is logged, not thrown", async () => {
		const error = vi.spyOn(logger, "error");
		runInBackground("broken mail", async () => {
			throw new Error("mail provider down");
		});
		await drainBackgroundTasks(1000);
		expect(error).toHaveBeenCalledWith(
			"Background task failed: broken mail",
			expect.any(Error),
		);
	});

	test("with nothing pending, shutdown does not wait or log", async () => {
		const info = vi.spyOn(logger, "info");
		await drainBackgroundTasks(1000);
		expect(info).not.toHaveBeenCalled();
	});
});
