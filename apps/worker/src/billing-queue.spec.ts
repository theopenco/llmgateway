import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	BILLING_QUEUE,
	LOG_QUEUE,
	publishToQueue,
	queueConsumerId,
	queueProcessingKey,
	redisClient,
	storageRedisClient,
} from "@llmgateway/cache";
import {
	apiKey,
	db,
	eq,
	inArray,
	isNull,
	log,
	organization,
	project,
	tables,
	user,
} from "@llmgateway/db";

import {
	BILLING_QUEUED_AT,
	LOG_SETTLEMENT_RETENTION_MS,
	pruneLogSettlements,
	requeueUnsettledLogs,
} from "./services/billing-queue.js";
import {
	batchProcessLogs,
	logInsertCircuit,
	processBillingQueue,
	processLogQueue,
} from "./worker.js";

import type { LogInsertData } from "@llmgateway/db";

const DAY_MS = 24 * 60 * 60 * 1000;
const PAST_RETENTION_MS = LOG_SETTLEMENT_RETENTION_MS + DAY_MS;
const YEAR_MS = 365 * DAY_MS;

describe("billing queue", () => {
	const suffix = randomUUID();
	const ids = {
		user: `bq-user-${suffix}`,
		org: `bq-org-${suffix}`,
		project: `bq-project-${suffix}`,
		apiKey: `bq-key-${suffix}`,
	};
	let logIds: string[] = [];

	const baseLog = (): LogInsertData => ({
		requestId: `bq-request-${randomUUID()}`,
		organizationId: ids.org,
		projectId: ids.project,
		apiKeyId: ids.apiKey,
		duration: 100,
		requestedModel: "gpt-4o-mini",
		usedModel: "openai/gpt-4o-mini",
		usedProvider: "openai",
		responseSize: 10,
		mode: "credits",
		usedMode: "credits",
	});

	async function clearQueues() {
		await redisClient.del(LOG_QUEUE);
		await storageRedisClient.del(
			BILLING_QUEUE,
			queueProcessingKey(BILLING_QUEUE, queueConsumerId(0)),
		);
	}

	async function credits(): Promise<Decimal> {
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ids.org } },
		});
		return new Decimal(org?.credits ?? 0);
	}

	async function queuedLog(overrides: Partial<LogInsertData>) {
		const id = randomUUID();
		logIds.push(id);
		await publishToQueue(LOG_QUEUE, { ...baseLog(), id, ...overrides });
		return id;
	}

	beforeEach(async () => {
		logIds = [];
		logInsertCircuit.consecutiveFailures = 0;
		logInsertCircuit.nextAttemptAt = 0;
		await clearQueues();
		// The scan takes the oldest unprocessed rows; stray ones from other
		// files in this worker's database could crowd this file's rows out.
		await db.delete(log).where(isNull(log.processedAt));
		await db
			.delete(tables.lock)
			.where(eq(tables.lock.key, "credit_processing"));
		await db.insert(user).values({
			id: ids.user,
			email: `${ids.user}@example.com`,
			name: "Billing Queue",
		});
		await db.insert(organization).values({
			id: ids.org,
			name: "Billing Queue Org",
			billingEmail: `${ids.user}@example.com`,
			credits: "100.00",
		});
		await db.insert(project).values({
			id: ids.project,
			organizationId: ids.org,
			name: "Billing Queue Project",
			mode: "credits",
		});
		await db.insert(apiKey).values({
			id: ids.apiKey,
			projectId: ids.project,
			tokenHash: ids.apiKey,
			tokenMasked: ids.apiKey,
			description: "Billing Queue Key",
			usage: "0.00",
			createdBy: ids.user,
		});
		vi.stubEnv("BILLING_QUEUE_ENABLED", "true");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await clearQueues();
		if (logIds.length > 0) {
			await db
				.delete(tables.logSettlement)
				.where(inArray(tables.logSettlement.logId, logIds));
		}
		await db.delete(log).where(eq(log.organizationId, ids.org));
		await db.delete(apiKey).where(eq(apiKey.id, ids.apiKey));
		await db.delete(project).where(eq(project.id, ids.project));
		await db.delete(organization).where(eq(organization.id, ids.org));
		await db.delete(user).where(eq(user.id, ids.user));
	});

	it("queues billable rows and leaves free and realtime rows to their paths", async () => {
		const billed = await queuedLog({ cost: 0.01 });
		const free = await queuedLog({ cost: 0 });
		const realtime = await queuedLog({
			cost: 0.01,
			realtimeSessionId: "session-id",
		});

		expect(await processLogQueue()).toBe(3);

		expect(await storageRedisClient.lrange(BILLING_QUEUE, 0, -1)).toEqual([
			billed,
		]);
		const rows = await db.query.log.findMany({
			where: { id: { in: logIds } },
		});
		const processedAt = Object.fromEntries(
			rows.map((row) => [row.id, row.processedAt?.getTime() ?? null]),
		);
		expect(processedAt[billed]).toBe(BILLING_QUEUED_AT.getTime());
		expect(processedAt[free]).toBeGreaterThan(0);
		expect(processedAt[realtime]).toBeNull();
	});

	it("leaves rows on the scan while the flag is off", async () => {
		vi.stubEnv("BILLING_QUEUE_ENABLED", "false");
		const billed = await queuedLog({ cost: 0.01 });

		expect(await processLogQueue()).toBe(1);

		expect(await storageRedisClient.llen(BILLING_QUEUE)).toBe(0);
		const row = await db.query.log.findFirst({ where: { id: billed } });
		expect(row?.processedAt).toBeNull();
	});

	it("settles queued rows once, however often they are delivered", async () => {
		const billed = await queuedLog({ cost: 0.01 });
		await processLogQueue();
		const before = await credits();

		expect(await processBillingQueue(0)).toBe(1);
		expect(await storageRedisClient.llen(BILLING_QUEUE)).toBe(0);
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(0.01, 6);

		// A redelivery or a doubly queued id bills nothing.
		await storageRedisClient.rpush(BILLING_QUEUE, billed, billed);
		expect(await processBillingQueue(0)).toBe(2);
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(0.01, 6);

		const settlement = await db.query.logSettlement.findFirst({
			where: { logId: billed },
		});
		expect(settlement).toBeTruthy();
		const row = await db.query.log.findFirst({ where: { id: billed } });
		expect(row?.processedAt?.getTime()).toBe(BILLING_QUEUED_AT.getTime());
	});

	it("keeps an unsettled batch claimed until settlement can run", async () => {
		await queuedLog({ cost: 0.01 });
		await processLogQueue();
		await db.insert(tables.lock).values({ key: "credit_processing" });

		expect(await processBillingQueue(0)).toBe(0);
		expect(
			await storageRedisClient.llen(
				queueProcessingKey(BILLING_QUEUE, queueConsumerId(0)),
			),
		).toBe(1);

		await db
			.delete(tables.lock)
			.where(eq(tables.lock.key, "credit_processing"));
		expect(await processBillingQueue(0)).toBe(1);
		expect(
			await storageRedisClient.exists(
				queueProcessingKey(BILLING_QUEUE, queueConsumerId(0)),
			),
		).toBe(0);
	});

	it("does not bill a row on the scan that the queue already settled", async () => {
		const billed = await queuedLog({ cost: 0.01 });
		await processLogQueue();
		await processBillingQueue(0);
		const before = await credits();
		await db.update(log).set({ processedAt: null }).where(eq(log.id, billed));

		await batchProcessLogs();

		expect((await credits()).toNumber()).toBe(before.toNumber());
		const row = await db.query.log.findFirst({ where: { id: billed } });
		expect(row?.processedAt).not.toBeNull();
	});

	it("returns rows to the scan when the billing queue refuses them", async () => {
		const billed = await queuedLog({ cost: 0.01 });
		const rpush = vi
			.spyOn(storageRedisClient, "rpush")
			.mockRejectedValueOnce(new Error("OOM"));
		try {
			expect(await processLogQueue()).toBe(1);
		} finally {
			rpush.mockRestore();
		}

		const row = await db.query.log.findFirst({ where: { id: billed } });
		expect(row?.processedAt).toBeNull();
		const before = await credits();
		await batchProcessLogs();
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(0.01, 6);
	});

	it("re-enqueues queued rows that were never settled", async () => {
		const lost = await queuedLog({ cost: 0.01 });
		const settled = await queuedLog({ cost: 0.02 });
		await processLogQueue();
		await processBillingQueue(0);
		// Simulate the storage Redis losing an entry.
		await db
			.delete(tables.logSettlement)
			.where(eq(tables.logSettlement.logId, lost));
		await clearQueues();
		const window = {
			from: new Date(Date.now() - 60_000),
			to: new Date(Date.now() + 60_000),
		};

		expect(await requeueUnsettledLogs({ ...window, apply: false })).toEqual({
			found: 1,
			requeued: 0,
		});
		expect(await requeueUnsettledLogs({ ...window, apply: true })).toEqual({
			found: 1,
			requeued: 1,
		});
		expect(await storageRedisClient.lrange(BILLING_QUEUE, 0, -1)).toEqual([
			lost,
		]);
		const settledRow = await db.query.logSettlement.findFirst({
			where: { logId: settled },
		});
		expect(settledRow).toBeTruthy();

		await expect(
			requeueUnsettledLogs({
				from: new Date(Date.now() - LOG_SETTLEMENT_RETENTION_MS),
				to: new Date(),
				apply: false,
			}),
		).rejects.toThrow(/settlement rows older/);
	});

	it("returns a queued row to the scan when a flag-off worker redelivers it", async () => {
		// A flag-on attempt persisted the row, then died before the push.
		const id = randomUUID();
		logIds.push(id);
		const message = { ...baseLog(), id, cost: 0.01 };
		await db.insert(log).values({ ...message, processedAt: BILLING_QUEUED_AT });
		await publishToQueue(LOG_QUEUE, message);
		vi.stubEnv("BILLING_QUEUE_ENABLED", "false");

		expect(await processLogQueue()).toBe(1);

		const row = await db.query.log.findFirst({ where: { id } });
		expect(row?.processedAt).toBeNull();
		const before = await credits();
		await batchProcessLogs();
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(0.01, 6);
	});

	it("does not bill a queued id the scan already billed", async () => {
		const id = randomUUID();
		logIds.push(id);
		await db
			.insert(log)
			.values({ ...baseLog(), id, cost: 0.01, processedAt: new Date() });
		const before = await credits();
		await storageRedisClient.rpush(BILLING_QUEUE, id);

		expect(await processBillingQueue(0)).toBe(1);

		expect((await credits()).toNumber()).toBe(before.toNumber());
		expect(await storageRedisClient.llen(BILLING_QUEUE)).toBe(0);
	});

	it("does not settle queued rows older than settlement retention", async () => {
		const id = randomUUID();
		logIds.push(id);
		await db.insert(log).values({
			...baseLog(),
			id,
			cost: 0.01,
			processedAt: BILLING_QUEUED_AT,
			createdAt: new Date(Date.now() - PAST_RETENTION_MS),
		});
		const before = await credits();
		await storageRedisClient.rpush(BILLING_QUEUE, id);

		expect(await processBillingQueue(0)).toBe(1);

		expect((await credits()).toNumber()).toBe(before.toNumber());
	});

	it("keeps a billed row's processed_at when a redelivery cannot be queued", async () => {
		const id = randomUUID();
		logIds.push(id);
		const processedAt = new Date();
		await db.insert(log).values({ ...baseLog(), id, cost: 0.01, processedAt });
		await publishToQueue(LOG_QUEUE, { ...baseLog(), id, cost: 0.01 });
		const rpush = vi
			.spyOn(storageRedisClient, "rpush")
			.mockRejectedValueOnce(new Error("OOM"));
		try {
			expect(await processLogQueue()).toBe(1);
		} finally {
			rpush.mockRestore();
		}

		const row = await db.query.log.findFirst({ where: { id } });
		expect(row?.processedAt?.getTime()).toBe(processedAt.getTime());
	});

	it("does not scan future windows when re-enqueueing", async () => {
		await queuedLog({ cost: 0.01 });
		await processLogQueue();
		await clearQueues();

		expect(
			await requeueUnsettledLogs({
				from: new Date(Date.now() - 60_000),
				to: new Date(Date.now() + YEAR_MS),
				apply: false,
			}),
		).toEqual({ found: 1, requeued: 0 });
	});

	it("prunes settlement rows past retention", async () => {
		const now = new Date();
		const old = `bq-old-${suffix}`;
		const recent = `bq-recent-${suffix}`;
		logIds.push(old, recent);
		await db.insert(tables.logSettlement).values([
			{
				logId: old,
				settledAt: new Date(now.getTime() - PAST_RETENTION_MS),
			},
			{ logId: recent, settledAt: now },
		]);

		expect(await pruneLogSettlements(now)).toBeGreaterThanOrEqual(1);

		const remaining = await db.query.logSettlement.findMany({
			where: { logId: { in: [old, recent] } },
		});
		expect(remaining.map((row) => row.logId)).toEqual([recent]);
	});
});
