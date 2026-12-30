import { randomBytes, randomUUID } from "node:crypto";
import { Socket } from "node:net";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	claimFromQueue,
	LOG_QUEUE,
	publishToQueue,
	QUEUE_CHUNK_BYTES,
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
	sql,
} from "@llmgateway/db";
import { LOG_RETENTION_DAYS } from "@llmgateway/shared/log-retention";

import { logProcessEvent } from "./services/log-process-event.js";
import {
	batchProcessLogs,
	LOG_QUEUE_BATCH_SIZE,
	LOG_REFUSED_MAX_ROWS,
	logInsertCircuit,
	logRefusedQueue,
	processLogQueue,
	recoverAbandonedLogBatches,
} from "./worker.js";

import type * as LogProcessEvents from "./services/log-process-event.js";
import type * as Shutdown from "./shutdown.js";
import type { QueuedLogData } from "@llmgateway/db";

// Retries follow each other at once.
vi.mock("./shutdown.js", async (importOriginal) => ({
	...(await importOriginal<typeof Shutdown>()),
	interruptibleSleep: async () => {},
}));

vi.mock("./services/log-process-event.js", async (importOriginal) => {
	const original = await importOriginal<typeof LogProcessEvents>();
	return { ...original, logProcessEvent: vi.fn(original.logProcessEvent) };
});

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

	// Beyond the range of its column, which the worker does not adjust.
	const refusedValues: Partial<QueuedLogData> = { duration: 1e12 };

	async function logIds(row: QueuedLogData): Promise<{ id: string }[]> {
		return await db
			.select({ id: log.id })
			.from(log)
			.where(eq(log.requestId, row.requestId));
	}

	async function refusedIds(): Promise<string[]> {
		const rows = await redisClient.lrange(logRefusedQueue(), 0, -1);
		return rows.map((row) => (JSON.parse(row) as { id: string }).id);
	}

	it("stores and bills the other rows of a batch once and sets a refused row aside", async () => {
		const rows = [
			queuedLog({ id: `idem-log-${randomUUID()}` }),
			queuedLog({ id: `idem-log-${randomUUID()}`, ...refusedValues }),
			queuedLog({ id: `idem-log-${randomUUID()}` }),
		];
		for (const row of rows) {
			await publishToQueue(LOG_QUEUE, row);
		}

		expect(await processLogQueue()).toBe(3);

		expect(await logsFor(rows[0].requestId)).toHaveLength(1);
		expect(await logsFor(rows[1].requestId)).toHaveLength(0);
		expect(await logsFor(rows[2].requestId)).toHaveLength(1);
		expect(await refusedIds()).toEqual([rows[1].id]);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		expect(logInsertCircuit.consecutiveFailures).toBe(0);

		// A redelivery changes nothing.
		await publishToQueue(LOG_QUEUE, rows[0]);
		await processLogQueue();
		await batchProcessLogs();
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.98");
	});

	const otherOrgId = `idem-org-other-${suffix}`;

	it.each<[string, Partial<QueuedLogData>[]]>([
		["every row of a batch", [{}, {}]],
		["rows of different organizations", [{}, { organizationId: otherOrgId }]],
	])("keeps trying when one error hits %s", async (name, overrides) => {
		const healthy = queuedLog({ id: `idem-log-${randomUUID()}` });
		const rows = overrides.map((values) =>
			queuedLog({
				id: `idem-log-${randomUUID()}`,
				...refusedValues,
				...values,
			}),
		);
		const all = name.startsWith("every") ? rows : [...rows, healthy];
		for (const row of all) {
			await publishToQueue(LOG_QUEUE, row);
		}

		await processLogQueue();

		expect(await refusedIds()).toEqual([]);
		const queued = await redisClient.lrange(LOG_QUEUE, 0, -1);
		expect(
			queued.map((item) => (JSON.parse(item) as QueuedLogData).id).sort(),
		).toEqual(rows.map((row) => row.id).sort());
		expect(await logsFor(healthy.requestId)).toHaveLength(
			all.length - rows.length,
		);
	});

	it("keeps rows that violate a constraint and bills them once it is gone", async () => {
		const rows = ["openai", "anthropic", "openai"].map((usedProvider) =>
			queuedLog({ id: `idem-log-${randomUUID()}`, usedProvider }),
		);
		for (const row of rows) {
			await publishToQueue(LOG_QUEUE, row);
		}
		await db.execute(
			sql`ALTER TABLE log ADD CONSTRAINT log_spec_check CHECK (used_provider <> 'openai') NOT VALID`,
		);
		try {
			await processLogQueue();
		} finally {
			await db.execute(sql`ALTER TABLE log DROP CONSTRAINT log_spec_check`);
		}
		expect(await logsFor(rows[1].requestId)).toHaveLength(1);
		expect(await refusedIds()).toEqual([]);

		expect(await processLogQueue()).toBe(2);
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.97");
	});

	it("sets a row aside that cannot be serialized, after the retries", async () => {
		const rows = [0, 1].map(() =>
			queuedLog({ id: `idem-log-${randomUUID()}` }),
		);
		await publishToQueue(LOG_QUEUE, rows[0]);
		const nested = "[".repeat(100_000) + "]".repeat(100_000);
		await redisClient.lpush(
			LOG_QUEUE,
			JSON.stringify(rows[1]).replace(/}$/, `,"routingMetadata":${nested}}`),
		);

		expect(await processLogQueue()).toBe(2);

		expect(await logsFor(rows[0].requestId)).toHaveLength(1);
		expect(await refusedIds()).toEqual([rows[1].id]);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
	});

	it("keeps set-aside rows without payloads, for a limited time and number", async () => {
		const row = queuedLog({
			id: `idem-log-${randomUUID()}`,
			...refusedValues,
			messages: [{ role: "user", content: "a private prompt" }],
			content: "a private answer",
		});
		await redisClient.lpush(
			logRefusedQueue(),
			...Array.from({ length: LOG_REFUSED_MAX_ROWS }, () => "{}"),
		);
		await publishToQueue(LOG_QUEUE, row);
		await publishToQueue(LOG_QUEUE, queuedLog());

		await processLogQueue();

		const [stored] = await redisClient.lrange(logRefusedQueue(), 0, 0);
		expect(stored).not.toContain("private");
		expect(JSON.parse(stored)).toMatchObject({ id: row.id, cost: 0.01 });
		expect(await redisClient.llen(logRefusedQueue())).toBe(
			LOG_REFUSED_MAX_ROWS,
		);
		const ttl = await redisClient.ttl(logRefusedQueue());
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThan(LOG_RETENTION_DAYS * 24 * 60 * 60);
	});

	it("stores the rest of a full batch with few statements", async () => {
		const rows = Array.from({ length: LOG_QUEUE_BATCH_SIZE }, (_, index) =>
			queuedLog({
				id: `idem-log-${randomUUID()}`,
				...(index === 1 ? refusedValues : {}),
			}),
		);
		await redisClient.lpush(
			LOG_QUEUE,
			...rows.map((row) => JSON.stringify(row)),
		);
		const insertSpy = vi.spyOn(db, "insert");

		expect(await processLogQueue()).toBe(rows.length);

		// One for the batch and two for each time it is halved.
		const halvings = Math.ceil(Math.log2(rows.length));
		expect(insertSpy.mock.calls.length).toBeLessThan(2 * (halvings + 1));
		const stored = await db
			.select({ id: log.id })
			.from(log)
			.where(eq(log.organizationId, ids.orgId));
		expect(stored).toHaveLength(rows.length - 1);
		expect(await refusedIds()).toEqual([rows[1].id]);
		expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
	});

	it("retries the whole batch when the connection is lost, also between single rows", async () => {
		const rows = [
			queuedLog({ id: `idem-log-${randomUUID()}` }),
			queuedLog({ id: `idem-log-${randomUUID()}`, ...refusedValues }),
			queuedLog({ id: `idem-log-${randomUUID()}` }),
		];
		for (const row of rows) {
			await publishToQueue(LOG_QUEUE, row);
		}
		const realInsert = db.insert.bind(db);
		let calls = 0;
		const insertSpy = vi.spyOn(db, "insert").mockImplementation(((
			table: typeof log,
		) => {
			calls++;
			// The first insert, then one in the middle of the second attempt.
			if (calls === 1 || calls === 5) {
				throw new Error("Failed query", {
					cause: Object.assign(new Error("connect ECONNREFUSED"), {
						code: "ECONNREFUSED",
					}),
				});
			}
			return realInsert(table);
		}) as never);

		expect(await processLogQueue()).toBe(3);

		expect(insertSpy).toHaveBeenCalledTimes(10);
		expect(await logsFor(rows[0].requestId)).toHaveLength(1);
		expect(await logsFor(rows[2].requestId)).toHaveLength(1);
		expect(await refusedIds()).toEqual([rows[1].id]);
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.98");
	});

	it("stores rows of several organizations whose token counts are not numbers", async () => {
		await db.insert(organization).values({
			id: otherOrgId,
			name: "Other Org",
			billingEmail: ids.email,
			credits: "0",
		});
		const rows = [ids.orgId, otherOrgId].map((organizationId) =>
			queuedLog({
				id: `idem-log-${randomUUID()}`,
				organizationId,
				promptTokens: "abc",
				completionTokens: "7",
			}),
		);
		await publishToQueue(LOG_QUEUE, rows[0]);
		await publishToQueue(LOG_QUEUE, rows[1]);

		try {
			expect(await processLogQueue()).toBe(2);
			for (const row of rows) {
				expect(await logsFor(row.requestId)).toMatchObject([
					{ promptTokens: null, completionTokens: "7" },
				]);
			}
			expect(await redisClient.llen(LOG_QUEUE)).toBe(0);
		} finally {
			await db.delete(log).where(eq(log.organizationId, otherOrgId));
			await db.delete(organization).where(eq(organization.id, otherOrgId));
		}
	});

	// Each is over half of what one claim and one statement take.
	function largeRow(overrides: Partial<QueuedLogData> = {}): QueuedLogData {
		return queuedLog({
			id: `idem-log-${randomUUID()}`,
			content: "é".repeat(QUEUE_CHUNK_BYTES * 0.3),
			...overrides,
		});
	}

	async function queuedIds(): Promise<string[]> {
		const items = await redisClient.lrange(LOG_QUEUE, 0, -1);
		return items.map((item) => (JSON.parse(item) as { id: string }).id);
	}

	it("claims and inserts a batch in parts limited by bytes", async () => {
		const rows = [largeRow(), largeRow(), largeRow()];
		for (const row of rows) {
			await publishToQueue(LOG_QUEUE, row);
		}
		// What reaches Postgres, encoded as it is sent.
		const writeSpy = vi.spyOn(Socket.prototype, "write");
		const statementBytes = () =>
			writeSpy.mock.calls
				.map(([data]) => data)
				.filter((data) => Buffer.isBuffer(data))
				.map((data) => data.length);

		expect(await processLogQueue()).toBe(2);
		expect(await processLogQueue()).toBe(1);

		const large = statementBytes().filter((bytes) => bytes > 1_000_000);
		expect(large).toHaveLength(3);
		expect(Math.max(...large)).toBeLessThan(QUEUE_CHUNK_BYTES);
		writeSpy.mockRestore();
		for (const row of rows) {
			expect(await logIds(row)).toHaveLength(1);
		}
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.97");
	});

	it("loses and doubles nothing when a part fails or the worker stops after one", async () => {
		const rows = [largeRow(), largeRow()];
		for (const row of rows) {
			await publishToQueue(LOG_QUEUE, row);
		}
		const realInsert = db.insert.bind(db);
		let calls = 0;
		const spy = vi.spyOn(db, "insert").mockImplementation(((
			table: typeof log,
		) => {
			calls++;
			// The second part of every attempt.
			if (calls % 2 === 0) {
				throw Object.assign(new Error("terminated"), { code: "57P01" });
			}
			return realInsert(table);
		}) as never);

		expect(await processLogQueue()).toBe(0);
		spy.mockRestore();
		const stored = [...(await logIds(rows[0])), ...(await logIds(rows[1]))];
		expect(stored).toHaveLength(1);
		expect((await queuedIds()).sort()).toEqual(rows.map(({ id }) => id).sort());

		// A stop at the same point: the batch is still claimed and recovered.
		const crashed = "crashed-host:1:0";
		expect(await claimFromQueue(LOG_QUEUE, crashed, 100)).toHaveLength(2);
		await redisClient.del(queueHeartbeatKey(LOG_QUEUE, crashed));
		expect(await recoverAbandonedLogBatches(nextSweepTime())).toBe(2);
		logInsertCircuit.nextAttemptAt = 0;

		expect(await processLogQueue()).toBe(2);
		for (const row of rows) {
			expect(await logIds(row)).toHaveLength(1);
		}
		await batchProcessLogs();
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.98");
	});

	it("bills a row that is too large to store, without its payload", async () => {
		const healthy = queuedLog({ id: `idem-log-${randomUUID()}` });
		const row = queuedLog({ id: `idem-log-${randomUUID()}`, cost: 0.02 });
		await publishToQueue(LOG_QUEUE, healthy);
		// Postgres needs over 1 GB to build this jsonb value.
		await redisClient.lpush(
			LOG_QUEUE,
			JSON.stringify(row).replace(
				/}$/,
				`,"content":"a","rawRequest":[${"1,".repeat(17_000_000)}1]}`,
			),
		);

		expect(await processLogQueue()).toBe(2);

		expect(await logsFor(healthy.requestId)).toHaveLength(1);
		expect(await logsFor(row.requestId)).toMatchObject([
			{ cost: 0.02, content: null, rawRequest: null },
		]);
		expect(await refusedIds()).toEqual([]);
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.97");
	});

	it.each<[string, Partial<QueuedLogData>, Partial<QueuedLogData>]>([
		[
			"NUL characters",
			{ requestedModel: "a\0b", rawRequest: { "k\0": ["\0c"] } },
			{ requestedModel: "ab", rawRequest: { k: ["c"] } },
		],
		[
			"lone surrogates",
			{ rawResponse: { content: "\ud83d" } },
			{ rawResponse: { content: "\ufffd" } },
		],
		[
			"numbers outside the column's range",
			{ temperature: 1e300, topP: 1e-300, maxTokens: 1e12 },
			{ temperature: null, topP: 0, maxTokens: 2_147_483_647 },
		],
		[
			"numbers within the column's range",
			{ temperature: 0.7, topP: 0, maxTokens: 99.5 },
			{ temperature: 0.7, topP: 0, maxTokens: 100 },
		],
	])(
		"stores and bills a finished request with %s",
		async (_, values, stored) => {
			const row = queuedLog({ id: `idem-log-${randomUUID()}`, ...values });
			await publishToQueue(LOG_QUEUE, row);

			expect(await processLogQueue()).toBe(1);

			expect(await logsFor(row.requestId)).toMatchObject([stored]);
			expect(await refusedIds()).toEqual([]);
			await batchProcessLogs();
			expect(await orgCredits()).toBe("99.99");
		},
	);

	it("bills rows with long model names and errors without loading them in full", async () => {
		const name = (index: number) => `${index}/${"m".repeat(4_000_000)}`;
		const rows = Array.from({ length: 8 }, (_, index) =>
			queuedLog({
				id: `idem-log-${randomUUID()}`,
				requestedModel: name(index),
				usedModel: name(index),
				usedModelMapping: name(index),
				usedProvider: "custom",
				finishReason: "upstream_error",
				errorDetails: {
					statusCode: 500,
					statusText: "Error",
					responseText: `"${"e".repeat(4_000_000)}`,
				},
			}),
		);
		const healthy = queuedLog({
			id: `idem-log-${randomUUID()}`,
			errorDetails: { statusCode: 429, statusText: "", responseText: "busy" },
		});
		for (const row of [...rows, healthy]) {
			await publishToQueue(LOG_QUEUE, row);
		}
		while ((await processLogQueue()) > 0) {
			// The queue is claimed in parts.
		}
		// Stored before NUL characters were left out.
		await db.execute(
			sql`update ${log} set error_details = replace(error_details::text, '"Error"', '"E\\u0000"')::json where id = ${rows[0].id}`,
		);

		vi.mocked(logProcessEvent).mockClear();
		await batchProcessLogs();

		expect(await orgCredits()).toBe("99.91");
		const events = new Map(
			vi
				.mocked(logProcessEvent)
				.mock.calls.map(([event]) => [event.logId, event]),
		);
		expect(events.size).toBe(9);
		for (const [index, row] of rows.entries()) {
			const event = events.get(row.id!)!;
			expect(event.requestedModel).toBe(name(index).slice(0, 512));
			expect(event.usedModelMapping).toBe(name(index).slice(0, 512));
			expect(event.errorDetails).toMatchObject({ statusCode: 500 });
			expect(event.errorDetails?.responseText).toHaveLength(10_000);
		}
		expect(events.get(healthy.id!)?.errorDetails).toEqual(healthy.errorDetails);

		const stored = await db
			.select({
				requested: sql<number>`length(${log.requestedModel})`,
				mapping: sql<number>`length(${log.usedModelMapping})`,
				used: sql<number>`length(${log.usedModel})`,
			})
			.from(log)
			.where(eq(log.usedProvider, "custom"));
		const length = name(0).length;
		expect(stored).toEqual(
			rows.map(() => ({ requested: length, mapping: length, used: 512 })),
		);
	});

	it("shortens long ids and model names to what an index holds", async () => {
		const long = randomBytes(6_000).toString("base64");
		const row = queuedLog({
			id: `idem-log-${randomUUID()}`,
			requestId: long,
			sessionId: long,
			usedModel: long,
		});
		await publishToQueue(LOG_QUEUE, row);

		expect(await processLogQueue()).toBe(1);

		const [stored] = await db
			.select()
			.from(log)
			.where(eq(log.organizationId, ids.orgId));
		const short = stored.requestId;
		expect(short).toHaveLength(512);
		expect(short.startsWith(long.slice(0, 400))).toBe(true);
		expect(stored).toMatchObject({
			id: row.id,
			sessionId: short,
			usedModel: short,
		});
		await batchProcessLogs();
		expect(await orgCredits()).toBe("99.99");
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
