import { serve, type ServerType } from "@hono/node-server";
import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { batchProcessLogs } from "worker";

import { app } from "@/app.js";
import { createChatBudget } from "@/lib/chat-budget.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	resetFailOnceCounter,
	resetMockCheckpoints,
	waitForMockCheckpoint,
} from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, sql, tables, type LogInsertData } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	MEMBER_BUDGET_EXCEEDED_ERROR_CODE,
	PROJECT_USAGE_LIMIT_ERROR_CODE,
} from "@llmgateway/shared/batch";

const projectId = "project-id";
const organizationId = "org-id";
const path = "/v1/chat/completions";
const cap = "0.006";

function key(id: string, project: string) {
	return {
		id,
		...hashApiKeyForStorage(`budget-${id}`),
		description: "Budget key",
		projectId: project,
		createdBy: "user-id",
	};
}

function request(
	content: string,
	extra: Record<string, unknown> = {},
	id = "first",
	retry = false,
) {
	return {
		method: "POST",
		headers: {
			Authorization: `Bearer budget-${id}`,
			"Content-Type": "application/json",
			"x-no-cache": "true",
			"x-request-id": "same-caller-id",
			...(!retry && { "x-no-fallback": "true" }),
		},
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			max_tokens: 8192,
			messages: [{ role: "user", content }],
			...extra,
		}),
	};
}

function holds() {
	return db.select().from(tables.chatBudgetHold);
}

async function limit(usageLimit: string) {
	await db
		.update(tables.project)
		.set({ usageLimit })
		.where(eq(tables.project.id, projectId));
}

describe("strict chat budgets", () => {
	const harness = createGatewayApiTestHarness();
	async function provider(id: string) {
		await db.insert(tables.providerKey).values({
			id,
			...encryptProviderKeyForStorage(`fixture-${id}`, id, organizationId),
			provider: "openai",
			organizationId,
			baseUrl: harness.mockServerUrl,
		});
	}
	beforeEach(async () => {
		vi.stubEnv("STRICT_CHAT_BUDGETS", "true");
		resetFailOnceCounter();
		resetMockCheckpoints();
		await db.insert(tables.apiKey).values(key("first", projectId));
		await provider("primary");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	test.each(["project", "member"])(
		"only one concurrent stream fits the %s budget across two keys",
		async (scope) => {
			const member = scope === "member";
			if (member) {
				await db.insert(tables.project).values({
					id: "other",
					name: "Other",
					organizationId,
					mode: "api-keys",
				});
				await db
					.update(tables.userOrganization)
					.set({
						periodUsageLimit: cap,
						periodUsageDurationUnit: "day",
						periodUsageDurationValue: 1,
					})
					.where(eq(tables.userOrganization.organizationId, organizationId));
			} else {
				await limit(cap);
			}
			await db
				.insert(tables.apiKey)
				.values(key("second", member ? "other" : projectId));
			const original = globalThis.fetch;
			let proceed!: () => void;
			const gate = new Promise<void>((resolve) => {
				proceed = resolve;
			});
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url, options) => {
					await gate;
					return await original(url, options);
				});
			const responses = await Promise.all(
				["first", "second"].map((id) =>
					app.request(path, request(id, { stream: true }, id)),
				),
			);
			try {
				expect(responses.map((r) => r.status).sort()).toEqual([
					200,
					member ? 403 : 401,
				]);
				const denied = responses.find((r) => !r.ok)!;
				expect(await denied.json()).toMatchObject({
					error: {
						code: member
							? MEMBER_BUDGET_EXCEEDED_ERROR_CODE
							: PROJECT_USAGE_LIMIT_ERROR_CODE,
					},
				});
				const rows = await holds();
				expect(rows.map((row) => row.scope).sort()).toEqual([
					"lifetime",
					"period",
				]);
				expect(rows.every((row) => row.settledAt === null)).toBe(true);
				expect(new Decimal(rows[0].amount).times(2).gt(cap)).toBe(true);
			} finally {
				proceed();
			}
			const stream = await responses.find((r) => r.ok)!.text();
			expect(stream).toContain("[DONE]");
			expect(upstream).toHaveBeenCalledTimes(1);
			const settled = (await holds()).find(
				(row) => row.scope === (member ? "period" : "lifetime"),
			)!;
			expect(settled.settledAt === null).toBe(member);
			const log = (await waitForLogs(2)).find((row) => !row.hasError)!;
			expect(settled.attemptId).toBe(log.chatBudgetAttemptId);
			expect(log.cost).toBeGreaterThan(0);
			expect(Number(settled.amount)).toBeCloseTo(log.cost!, 10);
		},
	);

	test("counts actuals during billing lag, then counts the key usage exactly once", async () => {
		await limit(cap);
		const original = globalThis.fetch;
		let estimate!: Decimal;
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			async (url, options) => {
				estimate = new Decimal((await holds())[0].amount);
				return await original(url, options);
			},
		);
		const send = () => app.request(path, request("same"));
		const first = await send();
		expect(first.status).toBe(200);
		const { usage } = await first.json();
		const cost = new Decimal(usage.cost);
		expect(cost.gt(0) && cost.lt(estimate)).toBe(true);
		expect(new Decimal((await holds())[0].amount).eq(cost)).toBe(true);
		await limit(estimate.plus(cost.div(2)).toString());
		expect((await send()).status).toBe(401);
		await waitForLogs(2);
		await batchProcessLogs();
		expect(await holds()).toMatchObject([{ scope: "period" }]);
		expect((await send()).status).toBe(401);
		await limit(estimate.plus(cost.times(1.5)).toString());
		expect((await send()).status).toBe(200);
	});

	test("counts unknown hours but drops confirmed prior hours during rollup lag", async () => {
		const period = (hours: number) =>
			db
				.update(tables.project)
				.set({
					periodUsageLimit: cap,
					periodUsageDurationUnit: "hour",
					periodUsageDurationValue: hours,
				})
				.where(eq(tables.project.id, projectId));
		await period(1);
		const old = new Date();
		old.setUTCHours(old.getUTCHours() - 2);
		await db.insert(tables.chatBudgetHold).values({
			attemptId: "lost",
			scope: "period",
			apiKeyId: "first",
			amount: cap,
			createdAt: old,
		});
		const upstream = vi.spyOn(globalThis, "fetch");
		expect((await app.request(path, request("still unknown"))).status).toBe(
			401,
		);
		expect(upstream).not.toHaveBeenCalled();
		await db
			.delete(tables.chatBudgetHold)
			.where(eq(tables.chatBudgetHold.attemptId, "lost"));
		upstream.mockResolvedValueOnce(
			Response.json({
				id: "high-usage",
				model: "gpt-4o-mini",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "ok" },
						finish_reason: "stop",
					},
				],
				usage: {
					prompt_tokens: 50000,
					completion_tokens: 1,
					total_tokens: 50001,
				},
			}),
		);
		expect((await app.request(path, request("previous hour"))).status).toBe(
			200,
		);
		const log = (await waitForLogs(2)).find((row) => !row.hasError)!;
		await db
			.update(tables.log)
			.set({ createdAt: old })
			.where(eq(tables.log.id, log.id));
		const [queued] = await holds();
		expect(new Decimal(queued.amount).gt(cap)).toBe(true);
		expect(Number(queued.amount)).toBeCloseTo(log.cost!, 8);
		expect((await app.request(path, request("unknown hour"))).status).toBe(401);
		await batchProcessLogs();
		const [pending] = await holds();
		expect(pending.settledAt).toEqual(old);
		await period(4);
		expect((await app.request(path, request("wider"))).status).toBe(401);
		await period(1);
		expect((await app.request(path, request("new"))).status).toBe(200);
	});

	test("checks both scopes against existing spend and ignores a different organization", async () => {
		await db.insert(tables.organization).values({
			id: "other-org",
			name: "Other",
			billingEmail: "other@example.com",
		});
		await db
			.insert(tables.project)
			.values({ id: "outside", name: "Other", organizationId: "other-org" });
		await db.insert(tables.apiKey).values([
			{ ...key("unrelated", "outside"), usage: "1" },
			{ ...key("deleted", projectId), status: "deleted", usage: "0.002" },
		]);
		await db
			.update(tables.userOrganization)
			.set({ usageLimit: cap })
			.where(eq(tables.userOrganization.organizationId, organizationId));
		await db
			.update(tables.project)
			.set({
				periodUsageLimit: cap,
				periodUsageDurationUnit: "hour",
				periodUsageDurationValue: 1,
			})
			.where(eq(tables.project.id, projectId));
		const tooLarge = await app.request(path, request("existing usage"));
		expect(tooLarge.status).toBe(403);
		expect(await holds()).toHaveLength(0);
		const fits = await app.request(path, request("fits", { max_tokens: 1024 }));
		expect(fits.status).toBe(200);
		const rows = await holds();
		expect(rows.map((row) => row.scope).sort()).toEqual(["lifetime", "period"]);
		expect(rows[0].attemptId).toBe(rows[1].attemptId);
		expect(rows[0].amount).toBe(rows[1].amount);
	});

	test("refuses oversized, unpriced and unverifiable attempts without dispatching", async () => {
		await limit(cap);
		const upstream = vi.spyOn(globalThis, "fetch");
		const oversized = await app.request(path, request("too much", { n: 2 }));
		expect(oversized.status).toBe(401);
		const unpriced = await app.request(
			path,
			request("search", { tools: [{ type: "web_search" }] }),
		);
		expect(await unpriced.json()).toMatchObject({
			error: { code: "chat_budget_unpriceable" },
		});
		vi.spyOn(db, "transaction").mockRejectedValueOnce(
			new Error("counter offline"),
		);
		const unavailable = await app.request(
			path,
			request("cannot verify", { stream: true }),
		);
		expect(unavailable.status).toBe(503);
		expect(await unavailable.json()).toMatchObject({
			error: { code: "chat_budget_unavailable" },
		});
		expect(upstream).not.toHaveBeenCalled();
		expect(await holds()).toHaveLength(0);
	});

	test.each(["lifetime", "period"])(
		"counts a stream when a %s cap is added mid-flight",
		async (scope) => {
			const period = (amount: string) =>
				db
					.update(tables.project)
					.set({
						periodUsageLimit: amount,
						periodUsageDurationUnit: "day",
						periodUsageDurationValue: 1,
					})
					.where(eq(tables.project.id, projectId));
			await (scope === "lifetime" ? period : limit)("10");
			const original = globalThis.fetch;
			let denied: Response | undefined;
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async (url, options) => {
					await (scope === "lifetime" ? limit : period)(cap);
					denied = await app.request(path, request("new cap"));
					return await original(url, options);
				});
			const first = await app.request(
				path,
				request("first request", { stream: true }),
			);
			expect(await first.text()).toContain("[DONE]");
			expect(denied?.status).toBe(401);
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	test.each([false, true])(
		"does not free a dispatched estimate on timeout (stream=%s)",
		async (stream) => {
			await limit(cap);
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
			const response = await app.request(
				path,
				request("lost outcome", { stream }),
			);
			await response.text();
			const [log] = await waitForLogs(1);
			expect(log.errorDetails?.statusCode).toBe(0);
			expect((await app.request(path, request("next"))).status).toBe(401);
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	test.each([false, true])(
		"reserves again without overwriting a timed out attempt (stream=%s)",
		async (stream) => {
			await limit("1");
			await provider("backup");
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
			const response = await app.request(
				path,
				request("retry timeout", { stream }, "first", true),
			);
			await response.text();
			const logs = await waitForLogs(2);
			expect(upstream).toHaveBeenCalledTimes(2);
			expect(logs.find((row) => row.retried)?.retriedByLogId).toBe(
				logs.find((row) => !row.retried)?.id,
			);
			const rows = await holds();
			expect(rows).toHaveLength(4);
			const timedOut = logs.find((row) => row.retried)!;
			expect(
				rows.filter(
					(row) =>
						row.attemptId === timedOut.chatBudgetAttemptId &&
						row.settledAt === null,
				),
			).toHaveLength(2);
			await batchProcessLogs();
			expect(
				(await holds())
					.filter((row) => row.scope === "lifetime")
					.map((row) => row.attemptId),
			).toEqual([timedOut.chatBudgetAttemptId]);
		},
	);

	test.each([true, false])(
		"publishes despite blocked hold write (billed=%s)",
		async (billed) => {
			await limit(cap);
			const original = globalThis.fetch;
			await db.transaction(async (tx) => {
				vi.spyOn(globalThis, "fetch").mockImplementationOnce(
					async (url, options) => {
						await tx.select().from(tables.chatBudgetHold).for("update");
						return await original(url, options);
					},
				);
				const result = await Promise.race([
					app.request(
						path,
						request(billed ? "locked write" : "TRIGGER_4XX_BODY_DROP"),
					),
					new Promise<null>((resolve) =>
						setTimeout(() => resolve(null), 5000).unref(),
					),
				]);
				expect(result?.status).toBe(billed ? 200 : 400);
				await waitForLogs(1);
				expect((await holds())[0].settledAt).toBeNull();
			});
		},
		10000,
	);

	test("times out blocked admission before dispatch", async () => {
		await limit(cap);
		const upstream = vi.spyOn(globalThis, "fetch");
		await db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext('chat-member'), hashtext('org-id:user-id'))`,
			);
			const result = await Promise.race([
				app.request(path, request("lock")),
				new Promise<null>((resolve) =>
					setTimeout(() => resolve(null), 5000).unref(),
				),
			]);
			expect(result?.status).toBe(503);
		});
		expect(upstream).not.toHaveBeenCalled();
		expect(await holds()).toHaveLength(0);
	}, 10000);

	test("releases before dispatch but preserves an ambiguous dispatch through disposal and a restart", async () => {
		await limit(cap);
		const principal = await db.query.apiKey.findFirst({
			where: { id: "first" },
		});
		const attempt = {
			model: "gpt-4o-mini",
			mapping: {
				providerId: "openai" as const,
				externalId: "gpt-4o-mini",
				streaming: true,
				inputPrice: "0",
				outputPrice: cap,
			},
			body: { model: "gpt-4o-mini", messages: [], max_tokens: 1 },
			choices: 1,
		};
		const budget = () => createChatBudget(principal!, organizationId, vi.fn())!;
		await expect(
			budget().reserve({ ...attempt, mapping: undefined }),
		).rejects.toMatchObject({ code: "chat_budget_unpriceable" });
		{
			await using before = budget();
			await before.reserve(attempt);
		}
		expect(await holds()).toHaveLength(0);
		{
			await using after = budget();
			await after.reserve(attempt);
			after.markDispatched();
		}
		await db
			.update(tables.chatBudgetHold)
			.set({ createdAt: new Date(0) })
			.where(eq(tables.chatBudgetHold.apiKeyId, "first"));
		await batchProcessLogs();
		await expect(budget().reserve(attempt)).rejects.toMatchObject({
			status: 401,
		});
		expect(await holds()).toMatchObject([
			{ settledAt: null, amount: cap },
			{ settledAt: null, amount: cap },
		]);
	});

	test.each([false, true])(
		"links a retry rejected by a lowered budget (stream=%s)",
		async (stream) => {
			await limit(cap);
			await provider("backup");
			const original = globalThis.fetch;
			const upstream = vi
				.spyOn(globalThis, "fetch")
				.mockImplementationOnce(async (url, options) => {
					await limit("0.000001");
					return await original(url, options);
				});
			const response = await app.request(
				path,
				request("TRIGGER_FAIL_ONCE", { stream }, "first", true),
			);
			expect(response.status).toBe(stream ? 200 : 401);
			expect(await response.text()).toContain(PROJECT_USAGE_LIMIT_ERROR_CODE);
			const logs = await waitForLogs(2);
			const rejected = logs.find((row) => !row.retried)!;
			expect(rejected.cost).toBe(0);
			expect(logs.find((row) => row.retried)?.retriedByLogId).toBe(rejected.id);
			expect(upstream).toHaveBeenCalledTimes(1);
			expect(await holds()).toHaveLength(0);
		},
	);

	test.each([false, true])(
		"releases terminal failures and settles only the successful retry (stream=%s)",
		async (stream) => {
			await limit(cap);
			await provider("backup");
			const original = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementationOnce(
				async (url, options) => {
					vi.spyOn(db, "transaction").mockRejectedValueOnce(
						new Error("transient write failure"),
					);
					return await original(url, options);
				},
			);
			const failure = await app.request(path, request("TRIGGER_4XX_BODY_DROP"));
			expect(failure.status).toBe(400);
			expect(await holds()).toHaveLength(0);
			const success = await app.request(
				path,
				request("TRIGGER_FAIL_ONCE", { stream }, "first", true),
			);
			expect(success.status).toBe(200);
			if (stream) {
				expect(await success.text()).toContain("[DONE]");
			}
			const logs = await waitForLogs(3);
			expect(logs.filter((row) => row.retried)).toHaveLength(1);
			const rows = await holds();
			expect(rows).toHaveLength(2);
			expect(rows[0].attemptId).toBe(
				logs.find((row) => !row.hasError)?.chatBudgetAttemptId,
			);
			expect(Number(rows[0].amount)).toBeCloseTo(
				logs.find((row) => !row.hasError)!.cost!,
				10,
			);
		},
	);

	test.each([true, false])(
		"client disconnect keeps only the billed cost (bill=%s)",
		async (bill) => {
			vi.stubEnv("BILL_CANCELLED_REQUESTS", String(bill));
			await limit(cap);
			let server!: ServerType;
			const url = await new Promise<string>((resolve) => {
				server = serve({ fetch: app.fetch, port: 0 }, (info) =>
					resolve(`http://localhost:${info.port}${path}`),
				);
			});
			const controller = new AbortController();
			try {
				const started = waitForMockCheckpoint("TRIGGER_BODY_HANG");
				const pending = fetch(url, {
					...request("TRIGGER_BODY_HANG"),
					signal: controller.signal,
				});
				await started;
				expect((await holds())[0].settledAt).toBeNull();
				controller.abort();
				await expect(pending).rejects.toThrow();
				const [log] = await waitForLogs(1);
				expect(log.canceled).toBe(true);
				const rows = await holds();
				expect(rows).toHaveLength(bill ? 2 : 0);
				if (bill) {
					expect(log.cost).toBeGreaterThan(0);
					expect(Number(rows[0].amount)).toBeCloseTo(log.cost!, 10);
				}
			} finally {
				controller.abort();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
		15000,
	);

	test("billing retires a paid retry by attempt ID after a failed settlement", async () => {
		await limit("1");
		const principal = await db.query.apiKey.findFirst({
			where: { id: "first" },
		});
		await using budget = createChatBudget(principal!, organizationId, vi.fn())!;
		const attempt = {
			model: "gpt-4o-mini",
			mapping: {
				providerId: "openai" as const,
				externalId: "gpt-4o-mini",
				streaming: true,
				inputPrice: "0",
				outputPrice: cap,
			},
			body: { model: "gpt-4o-mini", messages: [], max_tokens: 1 },
			choices: 1,
		};
		await budget.reserve(attempt);
		budget.markDispatched();
		const [initial] = await holds();
		const log: LogInsertData = {
			id: "paid-retry",
			requestId: "retry-request",
			organizationId,
			projectId,
			apiKeyId: "first",
			requestedModel: attempt.model,
			usedModel: attempt.model,
			usedProvider: "openai",
			mode: "api-keys",
			usedMode: "api-keys",
			duration: 100,
			responseSize: 1,
			streamed: false,
			cost: 0.002,
			retried: true,
			retriedByLogId: "final",
		};
		vi.spyOn(db, "transaction").mockRejectedValueOnce(
			new Error("settlement failed"),
		);
		await budget.settle(log);
		expect(log.chatBudgetAttemptId).toBe(initial.attemptId);
		expect((await holds())[0].amount).toBe(initial.amount);
		await db.insert(tables.log).values(log);
		await budget.reserve(attempt);
		expect(await holds()).toHaveLength(4);
		await batchProcessLogs();
		const rows = await holds();
		expect(
			rows.filter((row) => row.attemptId === initial.attemptId),
		).toMatchObject([
			{ scope: "period", amount: "0.002", settledAt: expect.any(Date) },
		]);
		expect(
			rows.filter((row) => row.attemptId !== initial.attemptId),
		).toHaveLength(2);
	});

	test("default mode and uncapped members do not reserve", async () => {
		expect((await app.request(path, request("uncapped"))).status).toBe(200);
		vi.stubEnv("STRICT_CHAT_BUDGETS", undefined);
		await limit("0.0000001");
		expect((await app.request(path, request("default"))).status).toBe(200);
		expect(await holds()).toHaveLength(0);
	});
});

describe("chat budget release recovery", () => {
	createGatewayApiTestHarness();
	afterEach(() => vi.unstubAllEnvs());

	test("billing retries locked releases without logs and preserves unknown attempts", async () => {
		vi.stubEnv("STRICT_CHAT_BUDGETS", "true");
		await limit("1");
		const [principal] = await db
			.insert(tables.apiKey)
			.values(key("first", projectId))
			.returning();
		const attempt = {
			model: "gpt-4o-mini",
			mapping: {
				providerId: "openai" as const,
				externalId: "gpt-4o-mini",
				streaming: true,
				inputPrice: "0",
				outputPrice: cap,
			},
			body: { model: "gpt-4o-mini", messages: [], max_tokens: 1 },
			choices: 1,
		};
		const budget = () => createChatBudget(principal, organizationId, vi.fn())!;
		const log: LogInsertData = {
			requestId: "failed-request",
			organizationId,
			projectId,
			apiKeyId: principal.id,
			requestedModel: attempt.model,
			usedModel: attempt.model,
			usedProvider: "openai",
			mode: "api-keys",
			usedMode: "api-keys",
			duration: 100,
			responseSize: 0,
			streamed: false,
			cost: 0,
			hasError: true,
		};
		await using unknown = budget();
		await unknown.reserve(attempt);
		unknown.markDispatched();
		await unknown.settle(log);
		const expected = await holds();
		expect(expected).toHaveLength(2);
		await db.transaction(async (tx) => {
			{
				await using before = budget();
				await before.reserve(attempt);
				await using rejected = budget();
				await rejected.reserve(attempt);
				rejected.markDispatched();
				rejected.markRejected(400);
				await tx.select().from(tables.chatBudgetHold).for("update");
				await rejected.settle({ ...log });
			}
			await batchProcessLogs();
			expect(await holds()).toHaveLength(6);
		});
		await batchProcessLogs();
		expect(await holds()).toEqual(expected);
	}, 10000);
});
