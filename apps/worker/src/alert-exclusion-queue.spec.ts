import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LOG_QUEUE, publishToQueue, redisClient } from "@llmgateway/cache";
import {
	and,
	db,
	eq,
	inArray,
	modelProviderMappingHistory,
	sql,
	tables,
} from "@llmgateway/db";
import { withErrorAlertExclusion } from "@llmgateway/shared";

import {
	calculateCurrentMinuteHistory,
	calculateMinutelyHistory,
	resetMinuteWriteCache,
} from "./services/stats-calculator.js";
import { processLogQueue } from "./worker.js";

import type { QueuedLogData } from "@llmgateway/db";

const modelId = "aeq-model";
const providerId = "aeq-provider";
const mappingId = "aeq-mapping";
const muted = "aeq-muted-then-counted";
const counted = "aeq-counted-then-muted";

describe("alert exclusions of queued logs", () => {
	const logIds: string[] = [];

	async function cleanup() {
		await redisClient.del(LOG_QUEUE);
		if (logIds.length > 0) {
			await db.delete(tables.log).where(inArray(tables.log.id, logIds));
			logIds.length = 0;
		}
		await db
			.delete(modelProviderMappingHistory)
			.where(eq(modelProviderMappingHistory.modelId, modelId));
		await db.delete(tables.model).where(eq(tables.model.id, modelId));
		await db.delete(tables.provider).where(eq(tables.provider.id, providerId));
		await db
			.delete(tables.providerKey)
			.where(inArray(tables.providerKey.id, [muted, counted]));
		resetMinuteWriteCache();
	}

	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Queue", description: "Test" });
		await db
			.insert(tables.model)
			.values({ id: modelId, name: "Queue", family: "test" });
		await db
			.insert(tables.modelProviderMapping)
			.values({ id: mappingId, modelId, providerId, externalId: modelId });
	});

	afterEach(cleanup);

	it("decides rows stored after a change by when they were queued", async () => {
		const now = Date.now();
		const ago = (seconds: number) => {
			const ms = seconds * 1000;
			return new Date(now - ms);
		};
		const off = { excludeFromErrorAlerts: false, errorAlertExclusions: null };
		const key = (id: string) => ({
			id,
			provider: providerId,
			managed: true,
			tokenCiphertext: "test",
			tokenMasked: "test",
			tokenHash: id,
		});
		// Both settings changed 100 seconds ago, while the queue was backed up.
		await db.insert(tables.providerKey).values([
			{
				...key(muted),
				...withErrorAlertExclusion(
					withErrorAlertExclusion(off, true, ago(1000)),
					false,
					ago(100),
				),
			},
			{ ...key(counted), ...withErrorAlertExclusion(off, true, ago(100)) },
		]);
		const publish = async (
			providerKeyId: string,
			enqueuedAt: number | undefined,
		) => {
			const id = randomUUID();
			logIds.push(id);
			const row: QueuedLogData = {
				id,
				requestId: id,
				organizationId: "aeq-org",
				projectId: "aeq-project",
				apiKeyId: "aeq-api-key",
				providerKeyId,
				duration: 100,
				requestedModel: modelId,
				usedModel: `${providerId}/${modelId}`,
				usedProvider: providerId,
				responseSize: 0,
				hasError: true,
				unifiedFinishReason: "upstream_error",
				mode: "credits",
				usedMode: "credits",
				enqueuedAt,
			};
			await publishToQueue(LOG_QUEUE, row);
			return id;
		};
		// Before the change: the first key was excluded, the second was not.
		const delayed = await publish(muted, ago(130).getTime());
		await publish(muted, ago(120).getTime());
		await publish(counted, ago(120).getTime());
		// After it, the other way round.
		await publish(muted, ago(50).getTime());
		await publish(counted, ago(50).getTime());
		// Messages without a queue time fall back to when they are stored.
		await publish(counted, undefined);

		expect(await processLogQueue()).toBe(6);

		const row = await db.query.log.findFirst({ where: { id: delayed } });
		expect(row?.queuedAt).toEqual(ago(130));
		// The stored time, which metrics and billing use, is still the insert.
		expect(row?.createdAt.getTime()).toBeGreaterThan(now - 30_000);

		// Two passes, in case the minute turned meanwhile.
		await calculateMinutelyHistory();
		await calculateCurrentMinuteHistory();
		const [sums] = await db
			.select({
				logs: sql`sum(${modelProviderMappingHistory.logsCount})`.mapWith(
					Number,
				),
				errors:
					sql`sum(${modelProviderMappingHistory.upstreamErrorsCount})`.mapWith(
						Number,
					),
				excluded:
					sql`sum(${modelProviderMappingHistory.alertExcludedLogsCount})`.mapWith(
						Number,
					),
				excludedErrors:
					sql`sum(${modelProviderMappingHistory.alertExcludedUpstreamErrorsCount})`.mapWith(
						Number,
					),
			})
			.from(modelProviderMappingHistory)
			.where(
				and(
					eq(modelProviderMappingHistory.modelProviderMappingId, mappingId),
					eq(modelProviderMappingHistory.usedMode, "credits"),
				),
			);
		// Two of the first key, and two of the second. By insert time it would
		// be none of the first and all three of the second.
		expect(sums).toEqual({
			logs: 6,
			errors: 6,
			excluded: 4,
			excludedErrors: 4,
		});
	});
});
