import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOG_QUEUE, publishToQueue, redisClient } from "@llmgateway/cache";
import { db, inArray, log } from "@llmgateway/db";
import { logPersistLag } from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";

import { logInsertCircuit, processLogQueue } from "./worker.js";

import type { LogInsertData, QueuedLogData } from "@llmgateway/db";

describe("processLogQueue", () => {
	let logIds: string[] = [];

	beforeEach(async () => {
		logIds = [];
		logInsertCircuit.consecutiveFailures = 0;
		logInsertCircuit.nextAttemptAt = 0;
		await redisClient.del(LOG_QUEUE);
	});

	afterEach(async () => {
		await redisClient.del(LOG_QUEUE);
		if (logIds.length > 0) {
			await db.delete(log).where(inArray(log.id, logIds));
		}
	});

	it("rounds fractional token limits up when inserting a batch of logs", async () => {
		const baseLog: LogInsertData = {
			requestId: "request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
			duration: 100,
			requestedModel: "gpt-4o-mini",
			usedModel: "gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 0,
			mode: "credits",
			usedMode: "credits",
		};
		const fractionalId = randomUUID();
		const validId = randomUUID();
		const unsetId = randomUUID();
		logIds.push(fractionalId, validId, unsetId);
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: fractionalId,
			maxTokens: 128.5,
			reasoningMaxTokens: 64.25,
			hasError: true,
			finishReason: "client_error",
		});
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: validId,
			maxTokens: 1024,
			reasoningMaxTokens: 512,
			promptTokens: "12.5",
		});
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: unsetId,
			maxTokens: null,
		});

		expect(await processLogQueue()).toBe(3);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		expect(logInsertCircuit.consecutiveFailures).toBe(0);
		const rows = await db.query.log.findMany({
			where: { id: { in: logIds } },
		});
		expect(rows).toHaveLength(3);
		expect(rows.find((row) => row.id === fractionalId)).toMatchObject({
			maxTokens: 129,
			reasoningMaxTokens: 65,
			hasError: true,
			finishReason: "client_error",
		});
		expect(rows.find((row) => row.id === validId)).toMatchObject({
			maxTokens: 1024,
			reasoningMaxTokens: 512,
			promptTokens: "12.5",
		});
		expect(rows.find((row) => row.id === unsetId)).toMatchObject({
			maxTokens: null,
			reasoningMaxTokens: null,
		});
	});

	it("inserts non-billable logs already processed and still emits their log-process line", async () => {
		const baseLog: LogInsertData = {
			requestId: "request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
			duration: 0,
			requestedModel: "unknown",
			usedModel: "unknown",
			usedProvider: "llmgateway",
			responseSize: 0,
			mode: "credits",
			usedMode: "credits",
		};
		const rejectedId = randomUUID();
		const billedId = randomUUID();
		const storageId = randomUUID();
		const realtimeId = randomUUID();
		logIds.push(rejectedId, billedId, storageId, realtimeId);
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: rejectedId,
			cost: 0,
			hasError: true,
			unifiedFinishReason: "client_error",
		});
		// A redelivered duplicate persists once and must log once.
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: rejectedId,
			cost: 0,
			hasError: true,
			unifiedFinishReason: "client_error",
		});
		await publishToQueue(LOG_QUEUE, { ...baseLog, id: billedId, cost: 0.01 });
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: storageId,
			cost: 0,
			dataStorageCost: "0.0001",
		});
		await publishToQueue(LOG_QUEUE, {
			...baseLog,
			id: realtimeId,
			cost: 0,
			realtimeSessionId: "session-id",
		});
		const info = vi.spyOn(logger, "info");
		try {
			expect(await processLogQueue()).toBe(5);
			const events = info.mock.calls.filter(
				([message]) => message === "processing log",
			);
			expect(events).toHaveLength(1);
			expect(events[0][1]).toMatchObject({
				kind: "log-process",
				status: "error",
				error: true,
				logId: rejectedId,
				usedProvider: "llmgateway",
				unifiedFinishReason: "client_error",
			});
		} finally {
			info.mockRestore();
		}
		const rows = await db.query.log.findMany({
			where: { id: { in: logIds } },
		});
		const processed = Object.fromEntries(
			rows.map((row) => [row.id, row.processedAt !== null]),
		);
		expect(processed).toEqual({
			[rejectedId]: true,
			[billedId]: false,
			[storageId]: false,
			[realtimeId]: false,
		});
	});

	it("records queue-to-commit lag without inserting enqueuedAt", async () => {
		const id = randomUUID();
		logIds.push(id);
		const queued: QueuedLogData = {
			id,
			requestId: "request-id",
			organizationId: "org-id",
			projectId: "project-id",
			apiKeyId: "api-key-id",
			duration: 100,
			requestedModel: "gpt-4o-mini",
			usedModel: "gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 0,
			mode: "credits",
			usedMode: "credits",
			enqueuedAt: Date.now() - 5000,
		};
		await publishToQueue(LOG_QUEUE, queued);
		const before = await logPersistLag.get();
		const countBefore =
			before.values.find(
				(v) => v.metricName === "log_persist_lag_seconds_count",
			)?.value ?? 0;
		const sumBefore =
			before.values.find((v) => v.metricName === "log_persist_lag_seconds_sum")
				?.value ?? 0;

		expect(await processLogQueue()).toBe(1);

		const after = await logPersistLag.get();
		const count = after.values.find(
			(v) => v.metricName === "log_persist_lag_seconds_count",
		)?.value;
		const sum = after.values.find(
			(v) => v.metricName === "log_persist_lag_seconds_sum",
		)?.value;
		expect(count).toBe(countBefore + 1);
		expect((sum ?? 0) - sumBefore).toBeGreaterThanOrEqual(5);
		const row = await db.query.log.findFirst({ where: { id } });
		expect(row?.requestId).toBe("request-id");
	});
});
