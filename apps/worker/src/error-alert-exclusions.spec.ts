import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	claimFromQueue,
	LOG_QUEUE,
	publishToQueue,
	queueHeartbeatKey,
	queueProcessingKey,
	recoverAbandonedClaims,
	redisClient,
} from "@llmgateway/cache";
import {
	db,
	eq,
	errorAlertExcludedLog,
	inArray,
	modelProviderMappingHistory,
	tables,
} from "@llmgateway/db";
import {
	MODEL_ERROR_RATE_ALERTS_SETTING_ID,
	withErrorAlertExclusion,
} from "@llmgateway/shared";

import {
	cleanupAlertExcludedLogs,
	resetAlertExclusionCaches,
} from "./services/error-alert-exclusions.js";
import {
	checkModelErrorRateAlerts,
	cooldownKey,
	queryAdminAlertCounts,
	queryMappingErrorCounts,
} from "./services/model-error-rate-alerts.js";
import {
	calculateCurrentMinuteHistory,
	calculateMinutelyHistory,
	resetMinuteWriteCache,
} from "./services/stats-calculator.js";
import { logInsertCircuit, processLogQueue } from "./worker.js";

import type * as Shutdown from "./shutdown.js";
import type { QueuedLogData } from "@llmgateway/db";

// Retries follow each other at once.
vi.mock("./shutdown.js", async (importOriginal) => ({
	...(await importOriginal<typeof Shutdown>()),
	interruptibleSleep: async () => {},
}));

const modelId = "eae-model";
const providerId = "eae-provider";
const muted = "eae-muted-then-counted";
const counted = "eae-counted-then-muted";
const plain = "eae-plain";

describe("error alert exclusions through the log queue", () => {
	const logIds: string[] = [];
	const now = () => Date.now();
	const ago = (seconds: number) => {
		const ms = seconds * 1000;
		return new Date(now() - ms);
	};

	async function cleanup() {
		vi.restoreAllMocks();
		await redisClient.del(LOG_QUEUE);
		await db.delete(errorAlertExcludedLog);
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
			.where(inArray(tables.providerKey.id, [muted, counted, plain]));
		resetMinuteWriteCache();
		resetAlertExclusionCaches();
	}

	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.provider)
			.values({ id: providerId, name: "Queue", description: "Test" });
		await db
			.insert(tables.model)
			.values({ id: modelId, name: "Queue", family: "test" });
		await db.insert(tables.modelProviderMapping).values([
			{ id: "eae-root", modelId, providerId, externalId: modelId },
			{
				id: "eae-eu",
				modelId,
				providerId,
				externalId: modelId,
				region: "eu",
			},
		]);
		const off = { excludeFromErrorAlerts: false, errorAlertExclusions: null };
		const key = (id: string) => ({
			id,
			provider: providerId,
			managed: true,
			tokenCiphertext: "test",
			tokenMasked: "test",
			tokenHash: id,
		});
		// Both settings changed 100 seconds ago.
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
			key(plain),
		]);
	});

	afterEach(cleanup);

	async function publish(
		providerKeyId: string,
		enqueuedAt: number | undefined,
		fields: Partial<QueuedLogData> = {},
	) {
		const id = randomUUID();
		logIds.push(id);
		await publishToQueue(LOG_QUEUE, {
			id,
			requestId: id,
			organizationId: "eae-org",
			projectId: "eae-project",
			apiKeyId: "eae-api-key",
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
			...fields,
		} satisfies QueuedLogData);
		return id;
	}

	/** Both minutes the test can span. */
	async function rollUp() {
		await calculateMinutelyHistory();
		await calculateCurrentMinuteHistory();
	}
	const pick = (rows: Awaited<ReturnType<typeof queryMappingErrorCounts>>) =>
		rows.find((row) => row.mappingId === "eae-root");
	const alertCounts = async () => pick(await queryAdminAlertCounts(5));
	const allCounts = async () => pick(await queryMappingErrorCounts(5));
	const recorded = async () =>
		(await db.select().from(errorAlertExcludedLog)).map(({ logId }) => logId);

	it("decides rows stored after a change by when they were queued", async () => {
		// Before the change: the first key was excluded, the second was not.
		const early = await publish(muted, ago(130).getTime());
		const regional = await publish(muted, ago(120).getTime(), {
			usedModel: `${providerId}/${modelId}:eu`,
		});
		await publish(counted, ago(120).getTime());
		// After it, the other way round.
		await publish(muted, ago(50).getTime());
		const late = await publish(counted, ago(50).getTime());
		// A message without a queue time falls back to now.
		const untimed = await publish(counted, undefined, {
			unifiedFinishReason: "client_error",
		});
		await publish(plain, ago(120).getTime(), {
			hasError: false,
			unifiedFinishReason: "completed",
		});

		expect(await processLogQueue()).toBe(7);

		expect((await recorded()).sort()).toEqual(
			[early, regional, late, untimed].sort(),
		);
		await rollUp();
		// Dashboards, routing, carriers and customers keep every request.
		expect(await allCounts()).toMatchObject({
			logsCount: 7,
			upstreamErrorsCount: 5,
			clientErrorsCount: 1,
		});
		expect(await alertCounts()).toMatchObject({
			logsCount: 3,
			upstreamErrorsCount: 2,
			clientErrorsCount: 0,
		});
	});

	it("keeps the decision when the setting changes and history is replayed", async () => {
		await publish(muted, ago(120).getTime());
		await publish(muted, ago(50).getTime());
		await processLogQueue();
		await rollUp();
		expect(await alertCounts()).toMatchObject({ upstreamErrorsCount: 1 });

		await db
			.update(tables.providerKey)
			.set({ excludeFromErrorAlerts: false, errorAlertExclusions: null })
			.where(eq(tables.providerKey.id, muted));
		resetMinuteWriteCache();
		resetAlertExclusionCaches();
		await rollUp();
		expect(await alertCounts()).toMatchObject({ upstreamErrorsCount: 1 });
	});

	it("does not depend on which rollup writer comes last", async () => {
		await publish(plain, ago(50).getTime());
		await publish(counted, ago(50).getTime());
		await processLogQueue();
		await rollUp();
		const before = await db
			.select()
			.from(modelProviderMappingHistory)
			.where(eq(modelProviderMappingHistory.modelId, modelId));

		// Another pod took this snapshot, a request arrived and was rolled up
		// here, and the other pod writes its older snapshot last.
		await publish(counted, ago(1).getTime());
		await processLogQueue();
		await rollUp();
		for (const row of before) {
			await db
				.update(modelProviderMappingHistory)
				.set(row)
				.where(eq(modelProviderMappingHistory.id, row.id));
		}
		expect(await recorded()).toHaveLength(2);
		// The older snapshot is what dashboards show until the next rollup.
		expect(await allCounts()).toMatchObject({ upstreamErrorsCount: 2 });
		expect(await alertCounts()).toMatchObject({
			logsCount: 1,
			upstreamErrorsCount: 1,
		});
	});

	it("counts an attempt that recovered on the same mapping on neither side", async () => {
		const final = await publish(counted, ago(50).getTime(), {
			hasError: false,
			unifiedFinishReason: "completed",
		});
		await publish(counted, ago(50).getTime(), {
			retried: true,
			retriedByLogId: final,
		});
		await publish(counted, ago(50).getTime(), {
			retried: true,
			retriedByLogId: "elsewhere",
		});
		await publish(plain, ago(50).getTime());
		await processLogQueue();
		await rollUp();
		expect(await allCounts()).toMatchObject({
			logsCount: 3,
			upstreamErrorsCount: 2,
			retriedUpstreamErrorsCount: 1,
		});
		expect(await alertCounts()).toMatchObject({
			logsCount: 1,
			upstreamErrorsCount: 1,
			retriedUpstreamErrorsCount: 0,
		});
	});

	it("records a batch redelivered after its consumer died once", async () => {
		const id = await publish(muted, ago(120).getTime());
		await claimFromQueue(LOG_QUEUE, "eae-dead", 10);
		await redisClient.del(queueHeartbeatKey(LOG_QUEUE, "eae-dead"));
		await db.insert(errorAlertExcludedLog).values({
			logId: id,
			usedModel: `${providerId}/${modelId}`,
			createdAt: ago(24 * 60 * 60),
		});
		await recoverAbandonedClaims(LOG_QUEUE);
		expect(
			await redisClient.exists(queueProcessingKey(LOG_QUEUE, "eae-dead")),
		).toBe(0);
		await processLogQueue();
		await rollUp();
		expect(await recorded()).toEqual([id]);
		expect(await alertCounts()).toMatchObject({ logsCount: 0 });
	});

	it("reads closed minutes once and re-reads them for a wider window", async () => {
		await publish(muted, ago(120).getTime());
		await publish(plain, ago(120).getTime());
		await processLogQueue();
		await rollUp();
		const later = new Date(now() + 1_200_000);
		const counts = async (windowMinutes: number) =>
			pick(await queryAdminAlertCounts(windowMinutes, later))?.logsCount;
		expect(await counts(60)).toBe(1);
		// Closed long before `later`: answered from what was read.
		await db.delete(tables.log).where(eq(tables.log.id, logIds[1]));
		expect(await counts(60)).toBe(1);
		expect(await counts(90)).toBe(0);
	});

	it("deletes rows no window reaches in bounded batches", async () => {
		await db.insert(errorAlertExcludedLog).values([
			...["a", "b", "c"].map((logId) => ({
				logId,
				usedModel: "x/y",
				createdAt: ago(49 * 3600),
			})),
			{ logId: "kept", usedModel: "x/y", createdAt: ago(47 * 3600) },
		]);
		await cleanupAlertExcludedLogs(1, 2);
		expect(await recorded()).toHaveLength(2);
		await cleanupAlertExcludedLogs(1, 5);
		expect(await recorded()).toEqual(["kept"]);
	});

	it("keeps the batch queued when exclusions cannot be recorded", async () => {
		const id = await publish(muted, ago(120).getTime());
		const read = vi
			.spyOn(db.query.providerKey, "findMany")
			.mockRejectedValue(new Error("exclusions unavailable"));
		expect(await processLogQueue()).toBe(0);
		// Not stored unmarked, and not lost.
		expect(await db.query.log.findFirst({ where: { id } })).toBeUndefined();
		read.mockRestore();
		logInsertCircuit.consecutiveFailures = 0;
		logInsertCircuit.nextAttemptAt = 0;
		expect(await processLogQueue()).toBe(1);
		expect(await recorded()).toEqual([id]);
	});

	describe("around a threshold", () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		const rule = {
			id: "eae",
			label: "eae",
			enabled: true,
			windowMinutes: 5,
			minRequests: 20,
			errorRatePercent: 20,
			includeRetriedErrors: true,
			cooldownMinutes: 1,
		};

		beforeEach(async () => {
			await redisClient.del(cooldownKey(rule.id, "eae-root"));
			vi.stubGlobal("fetch", fetchMock);
			vi.stubEnv("MODEL_ERROR_RATE_DISCORD_URL", "https://discord.test/hook");
			await db.insert(tables.systemSetting).values({
				id: MODEL_ERROR_RATE_ALERTS_SETTING_ID,
				enabled: true,
				value: JSON.stringify({ enabled: true, rules: [rule] }),
			});
		});

		afterEach(async () => {
			fetchMock.mockClear();
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			await redisClient.del(cooldownKey(rule.id, "eae-root"));
			await db
				.delete(tables.systemSetting)
				.where(eq(tables.systemSetting.id, MODEL_ERROR_RATE_ALERTS_SETTING_ID));
		});

		async function add(key: string, successes: number, errors: number) {
			for (let index = 0; index < successes + errors; index++) {
				await publish(
					key,
					ago(50).getTime(),
					index < successes
						? { hasError: false, unifiedFinishReason: "completed" }
						: {},
				);
			}
			expect(await processLogQueue()).toBe(successes + errors);
		}
		async function alerted() {
			await checkModelErrorRateAlerts();
			const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
			return calls.map(
				([, init]) =>
					JSON.parse(String(init.body)).embeds[0].fields[0].value.split(
						" requests",
					)[0],
			);
		}

		it("raises no alert when excluded successes are not rolled up yet", async () => {
			// 3 of 20, 15%.
			await add(plain, 17, 3);
			await add(counted, 1, 0);
			await rollUp();
			// Subtracted from the older rollup, these would make it 3 of 10.
			await add(counted, 10, 0);
			expect(await alertCounts()).toMatchObject({
				logsCount: 20,
				upstreamErrorsCount: 3,
			});
			expect(await alerted()).toEqual([]);
		});

		it("still alerts when excluded errors are not rolled up yet", async () => {
			// 4 of 20: exactly the rate and the request minimum.
			await add(plain, 16, 4);
			await add(counted, 1, 0);
			await rollUp();
			await add(counted, 0, 10);
			expect(await alerted()).toEqual(["**20.0%** · 4/20"]);
		});

		it("stays exact while the rollup is ahead, behind, gone and backfilled", async () => {
			await add(plain, 17, 3);
			await add(counted, 0, 30);
			await rollUp();
			const exact = { logsCount: 20, upstreamErrorsCount: 3 };
			expect(await alertCounts()).toMatchObject(exact);
			const rows = await db
				.select()
				.from(modelProviderMappingHistory)
				.where(eq(modelProviderMappingHistory.modelId, modelId));
			const history = eq(modelProviderMappingHistory.modelId, modelId);
			await db
				.update(modelProviderMappingHistory)
				.set({ logsCount: 1, upstreamErrorsCount: 0 })
				.where(history);
			expect(await alertCounts()).toMatchObject(exact);
			// A process that has read the minutes sees them backfilled much later.
			const later = new Date(now() + 1_200_000);
			const laterCounts = async () =>
				pick(await queryAdminAlertCounts(60, later));
			expect(await laterCounts()).toMatchObject(exact);
			await db.delete(modelProviderMappingHistory).where(history);
			expect(await laterCounts()).toBeUndefined();
			await db.insert(modelProviderMappingHistory).values(rows);
			expect(await laterCounts()).toMatchObject(exact);
			expect(await alerted()).toEqual([]);
		});

		it("needs the minimum of requests that are not excluded", async () => {
			await add(plain, 0, 19);
			await add(counted, 0, 5);
			await rollUp();
			expect(await alerted()).toEqual([]);
			await add(plain, 0, 1);
			expect(await alerted()).toEqual(["**100.0%** · 20/20"]);
		});
	});
});
