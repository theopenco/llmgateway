import { beforeEach, describe, expect, it, vi } from "vitest";

import { trackHopLogWrite, watchHopLog } from "./hop-log.js";
import { insertLog } from "./logs.js";

import type { LogInsertData } from "@llmgateway/db";

const publishToQueue = vi.fn();

vi.mock(import("@llmgateway/cache"), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		publishToQueue: (...args: unknown[]) => publishToQueue(...args),
	};
});

vi.mock("@llmgateway/instrumentation", () => ({
	recordChatCompletionMetrics: vi.fn(),
}));

function logData(overrides: Partial<LogInsertData>): LogInsertData {
	return {
		requestId: "req-1",
		organizationId: "org-1",
		projectId: "project-1",
		apiKeyId: "api-key-1",
		duration: 100,
		requestedModel: "some-model",
		usedModel: "openai/some-model",
		usedProvider: "openai",
		responseSize: 0,
		mode: "credits",
		usedMode: "credits",
		hasError: false,
		finishReason: "canceled",
		canceled: true,
		cost: 0.00002,
		...overrides,
	} as LogInsertData;
}

describe("hop log watcher", () => {
	beforeEach(() => {
		publishToQueue.mockReset();
	});

	it("sees the final row insertLog publishes under its id", async () => {
		const watcher = watchHopLog("resp_watched");
		try {
			await insertLog(logData({ id: "resp_other" }));
			await insertLog(
				logData({ id: "resp_watched", retried: true, cost: 0.5 }),
			);
			expect(watcher.row).toBeUndefined();

			await insertLog(logData({ id: "resp_watched" }));
			expect(watcher.row).toMatchObject({ id: "resp_watched", cost: 0.00002 });
		} finally {
			watcher.close();
		}
	});

	it("sees nothing when publishing the row fails", async () => {
		publishToQueue.mockRejectedValueOnce(new Error("Redis unavailable"));
		const watcher = watchHopLog("resp_unpublished");
		try {
			await expect(
				insertLog(logData({ id: "resp_unpublished" })),
			).rejects.toThrow();
			expect(watcher.row).toBeUndefined();
		} finally {
			watcher.close();
		}
	});

	it("waits for a write tracked for its id", async () => {
		const watcher = watchHopLog("resp_deferred");
		try {
			let publish: () => void = () => {};
			trackHopLogWrite(
				"resp_deferred",
				new Promise<void>((resolve) => {
					publish = resolve;
				}),
			);
			expect(await watcher.settled(10)).toBe(false);
			publish();
			expect(await watcher.settled(1_000)).toBe(true);
		} finally {
			watcher.close();
		}
	});
});
