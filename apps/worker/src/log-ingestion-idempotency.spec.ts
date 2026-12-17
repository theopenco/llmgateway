import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	claimFromQueue,
	LOG_QUEUE,
	publishToQueue,
	queueConsumerId,
	queueHeartbeatKey,
	queueProcessingKey,
	redisClient,
} from "@llmgateway/cache";
import {
	apiKey,
	db,
	eq,
	log,
	organization,
	project,
	tables,
	user,
} from "@llmgateway/db";

import {
	batchProcessLogs,
	logInsertCircuit,
	processLogQueue,
	processScopedBudgetRetries,
	SCOPED_BUDGET_QUEUE,
	recoverAbandonedLogBatches,
} from "./worker.js";

import type { QueuedLogData } from "@llmgateway/db";

// Bypasses the per-process sweep interval: each call is far past the last.
let sweepClock = Date.now();
function nextSweepTime(): number {
	sweepClock += 60 * 60 * 1000;
	return sweepClock;
}

describe("log ingestion idempotency", () => {
	const suffix = randomUUID();
	const ids = {
		userId: `idem-user-${suffix}`,
		email: `idem-${suffix}@example.com`,
		orgId: `idem-org-${suffix}`,
		projectId: `idem-project-${suffix}`,
		apiKeyId: `idem-key-${suffix}`,
	};

	function queuedLog(overrides: Partial<QueuedLogData> = {}): QueuedLogData {
		return {
			requestId: `idem-request-${randomUUID()}`,
			organizationId: ids.orgId,
			projectId: ids.projectId,
			apiKeyId: ids.apiKeyId,
			cost: 0.01,
			cached: false,
			duration: 100,
			requestedModel: "openai/gpt-4o-mini",
			requestedProvider: "openai",
			usedModel: "gpt-4o-mini",
			usedProvider: "openai",
			responseSize: 0,
			mode: "credits",
			usedMode: "credits",
			...overrides,
		};
	}

	async function clearQueueKeys(): Promise<void> {
		const keys = await redisClient.keys(`${LOG_QUEUE}*`);
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
	}

	// An insert that commits but reports a failure to the client, e.g. a
	// connection dropped after COMMIT.
	function failOnceAfterCommit() {
		const realInsert = db.insert.bind(db);
		return vi.spyOn(db, "insert").mockImplementationOnce(((
			table: typeof log,
		) => ({
			values: (rows: QueuedLogData[]) => ({
				onConflictDoNothing: (config: { target: typeof log.id }) => ({
					returning: async (fields: { id: typeof log.id }) => {
						await realInsert(table)
							.values(rows)
							.onConflictDoNothing(config)
							.returning(fields);
						throw new Error("connection terminated after commit");
					},
				}),
			}),
		})) as never);
	}

	beforeEach(async () => {
		logInsertCircuit.consecutiveFailures = 0;
		logInsertCircuit.nextAttemptAt = 0;
		await clearQueueKeys();
		await db.insert(user).values({
			id: ids.userId,
			email: ids.email,
			name: "Test User",
		});
		await db.insert(organization).values({
			id: ids.orgId,
			name: "Test Org",
			billingEmail: ids.email,
			credits: "100.00",
		});
		await db.insert(project).values({
			id: ids.projectId,
			organizationId: ids.orgId,
			name: "Test Project",
			mode: "credits",
		});
		await db.insert(apiKey).values({
			id: ids.apiKeyId,
			projectId: ids.projectId,
			tokenHash: ids.apiKeyId,
			tokenMasked: ids.apiKeyId,
			description: "Test Key",
			usage: "0.00",
			createdBy: ids.userId,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await clearQueueKeys();
		await db.delete(log).where(eq(log.organizationId, ids.orgId));
		await db.delete(apiKey).where(eq(apiKey.id, ids.apiKeyId));
		await db.delete(project).where(eq(project.id, ids.projectId));
		await db.delete(organization).where(eq(organization.id, ids.orgId));
		await db.delete(user).where(eq(user.id, ids.userId));
		await db
			.delete(tables.lock)
			.where(eq(tables.lock.key, "credit_processing"));
	});

	async function orgCredits(): Promise<string> {
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ids.orgId } },
		});
		return new Decimal(org!.credits).toFixed(2);
	}

	async function logsFor(requestId: string) {
		return await db.query.log.findMany({
			where: { requestId: { eq: requestId } },
		});
	}

	it("retries only the scoped settlement after persisting a mixed batch", async () => {
		const logId = randomUUID();
		const id = randomUUID();
		await db
			.insert(tables.scopedBudget)
			.values({
				id,
				organizationId: ids.orgId,
				name: "support",
				usageLimit: "1",
				reservationId: logId,
				reservedAt: new Date(),
			});
		const ordinary = queuedLog({ id: randomUUID() });
		const scoped = queuedLog({
			id: logId,
			scopedBudget: { ids: [id], amount: "0.01" },
		});
		await publishToQueue(LOG_QUEUE, ordinary);
		await publishToQueue(LOG_QUEUE, scoped);
		const fail = () => {
			throw new Error("Counter unavailable");
		};
		const update = vi
			.spyOn(db, "update")
			.mockImplementationOnce(fail)
			.mockImplementationOnce(fail);
		const insert = vi.spyOn(db, "insert");
		expect(await processLogQueue()).toBe(2);
		expect(update).toHaveBeenCalledTimes(1);
		expect(insert).toHaveBeenCalledTimes(1);
		expect(logInsertCircuit.consecutiveFailures).toBe(0);
		expect(await logsFor(ordinary.requestId)).toHaveLength(1);
		expect(await logsFor(scoped.requestId)).toHaveLength(1);
		expect(await processLogQueue()).toBe(0);
		expect(await redisClient.llen(SCOPED_BUDGET_QUEUE)).toBe(1);
		await processScopedBudgetRetries();
		expect(await redisClient.llen(SCOPED_BUDGET_QUEUE)).toBe(1);
		await processScopedBudgetRetries();
		expect(await redisClient.llen(SCOPED_BUDGET_QUEUE)).toBe(0);
		expect(
			await db.query.scopedBudget.findFirst({ where: { id: { eq: id } } }),
		).toMatchObject({ usage: "0.01", reservationId: null });
		expect(insert).toHaveBeenCalledTimes(1);
	});

	it("recovers a published scoped charge after a lost commit acknowledgement and fences late deliveries", async () => {
		const logId = randomUUID();
		const budgetIds = [randomUUID(), randomUUID()];
		await db.insert(tables.scopedBudget).values(
			budgetIds.map((id, i) => ({
				id,
				organizationId: ids.orgId,
				apiKeyId: i === 0 ? null : ids.apiKeyId,
				name: i === 0 ? "ops" : "gpt-4o-mini",
				usageLimit: "1",
				reservationId: logId,
				reservedAt: new Date(),
			})),
		);
		const message = queuedLog({
			id: logId,
			scopedBudget: { ids: budgetIds, amount: "0.01" },
		});
		await publishToQueue(LOG_QUEUE, message);
		failOnceAfterCommit();
		expect(await processLogQueue()).toBe(1);
		const budgets = () =>
			db.query.scopedBudget.findMany({
				where: { organizationId: { eq: ids.orgId } },
			});
		const settled = await budgets();
		expect(settled).toHaveLength(2);
		for (const row of settled) {
			expect(row).toMatchObject({
				usage: "0.01",
				reservationId: null,
				reservedAt: null,
			});
		}
		const newer = randomUUID();
		await db
			.update(tables.scopedBudget)
			.set({ reservationId: newer, reservedAt: new Date() })
			.where(eq(tables.scopedBudget.organizationId, ids.orgId));
		await publishToQueue(LOG_QUEUE, message);
		expect(await processLogQueue()).toBe(1);
		for (const row of await budgets()) {
			expect(row).toMatchObject({ usage: "0.01", reservationId: newer });
		}
	});

	it("inserts a duplicated message once and debits it once", async () => {
		const message = queuedLog({ id: `idem-log-${randomUUID()}` });
		await publishToQueue(LOG_QUEUE, message);
		await publishToQueue(LOG_QUEUE, message);

		expect(await processLogQueue()).toBe(2);
		// Redelivered in a later batch as well.
		await publishToQueue(LOG_QUEUE, message);
		expect(await processLogQueue()).toBe(1);

		expect(await logsFor(message.requestId)).toHaveLength(1);
		expect(logInsertCircuit.consecutiveFailures).toBe(0);

		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.99");
	});

	it("keeps an id-less message's id across a retry after an ambiguous insert failure", async () => {
		const message = queuedLog();
		await publishToQueue(LOG_QUEUE, message);
		const insertSpy = failOnceAfterCommit();

		expect(await processLogQueue()).toBe(1);

		expect(insertSpy).toHaveBeenCalledTimes(2);
		expect(await logsFor(message.requestId)).toHaveLength(1);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		expect(
			await redisClient.exists(
				queueProcessingKey(LOG_QUEUE, queueConsumerId(0)),
			),
		).toBe(0);

		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.99");
	});

	it("persists assigned ids to the processing list before inserting", async () => {
		const message = queuedLog();
		await publishToQueue(LOG_QUEUE, message);
		const consumerId = queueConsumerId(0);
		let claimedDuringInsert: string[] = [];
		const realInsert = db.insert.bind(db);
		vi.spyOn(db, "insert").mockImplementationOnce(((table: typeof log) => {
			const builder = realInsert(table);
			return {
				values: (rows: QueuedLogData[]) => ({
					onConflictDoNothing: (config: { target: typeof log.id }) => ({
						returning: async (fields: { id: typeof log.id }) => {
							claimedDuringInsert = await redisClient.lrange(
								queueProcessingKey(LOG_QUEUE, consumerId),
								0,
								-1,
							);
							return await builder
								.values(rows)
								.onConflictDoNothing(config)
								.returning(fields);
						},
					}),
				}),
			};
		}) as never);

		expect(await processLogQueue()).toBe(1);

		const [row] = await logsFor(message.requestId);
		expect(claimedDuringInsert).toHaveLength(1);
		expect((JSON.parse(claimedDuringInsert[0]) as QueuedLogData).id).toBe(
			row.id,
		);
	});

	it("recovers a batch claimed by a consumer that was killed mid-insert", async () => {
		const message = queuedLog({ id: `idem-log-${randomUUID()}` });
		await publishToQueue(LOG_QUEUE, message);
		const crashed = "crashed-host:1:0";
		expect(await claimFromQueue(LOG_QUEUE, crashed, 100)).toHaveLength(1);
		// The killed consumer had already committed the row.
		await db.insert(log).values(message);
		expect(await processLogQueue()).toBe(0);

		// Its heartbeat lapses, and the next sweep requeues the batch.
		await redisClient.del(queueHeartbeatKey(LOG_QUEUE, crashed));
		expect(await recoverAbandonedLogBatches(nextSweepTime())).toBe(1);
		expect(await processLogQueue()).toBe(1);

		expect(await logsFor(message.requestId)).toHaveLength(1);
		expect(
			await redisClient.exists(queueProcessingKey(LOG_QUEUE, crashed)),
		).toBe(0);
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.99");
	});

	it("drops unparseable messages instead of redelivering them", async () => {
		const message = queuedLog({ id: `idem-log-${randomUUID()}` });
		await redisClient.lpush(LOG_QUEUE, "{not json");
		await publishToQueue(LOG_QUEUE, message);

		expect(await processLogQueue()).toBe(1);
		expect(await logsFor(message.requestId)).toHaveLength(1);

		await redisClient.lpush(LOG_QUEUE, "{not json");
		expect(await processLogQueue()).toBe(0);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		expect(
			await redisClient.exists(
				queueProcessingKey(LOG_QUEUE, queueConsumerId(0)),
			),
		).toBe(0);
	});

	it("leaves a live consumer's batch alone", async () => {
		await publishToQueue(LOG_QUEUE, queuedLog());
		await claimFromQueue(LOG_QUEUE, "live-host:1:0", 100);

		expect(await recoverAbandonedLogBatches(nextSweepTime())).toBe(0);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
	});

	it("redelivers its own unacknowledged batch on the next claim", async () => {
		const message = queuedLog({ id: `idem-log-${randomUUID()}` });
		await publishToQueue(LOG_QUEUE, message);
		// A previous run of this loop committed the row but died before acking.
		await claimFromQueue(LOG_QUEUE, queueConsumerId(0), 100);
		await db.insert(log).values(message);

		expect(await processLogQueue()).toBe(1);

		expect(await logsFor(message.requestId)).toHaveLength(1);
		expect(
			await redisClient.exists(
				queueProcessingKey(LOG_QUEUE, queueConsumerId(0)),
			),
		).toBe(0);
	});
});
