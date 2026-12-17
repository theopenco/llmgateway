import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import * as logGuard from "@/lib/log-query-guard.js";
import { modelFitReportSchema } from "@/lib/model-fit.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const organizationId = "fit-org";
const projectId = "fit-project";
const userId = "test-user-id";
const consent = { analyzeRetainedMessages: true };
const zdr = { enabled: true, zeroDataRetention: true };
const hour = 3_600_000;
const userQuota = `model-fit:user:${userId}`;
const orgQuota = `model-fit:org:${organizationId}`;

function log(
	id: string,
	overrides: Partial<typeof tables.log.$inferInsert> = {},
) {
	return {
		id,
		organizationId,
		projectId,
		apiKeyId: "fit-key",
		requestId: `private-request-${id}`,
		createdAt: new Date(Date.now() - 60_000),
		apiOrigin: "chat-completions",
		requestedModel: "gpt-5.4-pro",
		usedModel: "openai/gpt-5.4-pro",
		usedProvider: "openai",
		messages: [{ role: "user", content: "Translate private-text into French" }],
		content: "private-answer",
		rawRequest: { input: "private-debug" },
		promptTokens: "20",
		completionTokens: "10",
		cost: 0.1,
		unifiedFinishReason: "completed",
		mode: "credits",
		usedMode: "credits",
		duration: 10,
		responseSize: 14,
		...overrides,
	} satisfies typeof tables.log.$inferInsert;
}

describe("POST /projects/{id}/model-fit", () => {
	let cookie: string;

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values([
			{
				id: organizationId,
				name: "Fit",
				billingEmail: "fit@example.com",
				plan: "enterprise",
				enterpriseFeatures: ["data_retention"],
				retentionLevel: "retain",
			},
			{
				id: "other-org",
				name: "Other",
				billingEmail: "other@example.com",
				retentionLevel: "retain",
			},
		]);
		await db
			.insert(tables.userOrganization)
			.values({ id: "fit-member", userId, organizationId, role: "owner" });
		await db.insert(tables.project).values([
			{ id: projectId, name: "Fit", organizationId },
			{ id: "sibling", name: "Sibling", organizationId },
			{ id: "other", name: "Other", organizationId: "other-org" },
		]);
		await db.insert(tables.apiKey).values([
			{
				id: "fit-key",
				projectId,
				createdBy: userId,
				description: "Fit",
				...hashApiKeyForStorage("test-token"),
			},
			{
				id: "zdr-key",
				projectId,
				createdBy: userId,
				description: "ZDR",
				providerCompliancePolicy: zdr,
				...hashApiKeyForStorage("test-token-no-retention"),
			},
			{
				id: "sibling-key",
				projectId: "sibling",
				createdBy: userId,
				description: "Sibling",
				...hashApiKeyForStorage("test-token-2"),
			},
		]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		await redisClient.del(userQuota, orgQuota);
		await deleteAll();
	});

	function request(
		body: unknown = consent,
		project = projectId,
		session = cookie,
		signal?: AbortSignal,
	) {
		return app.request(`/projects/${project}/model-fit`, {
			signal,
			method: "POST",
			headers: { Cookie: session, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function report(body: unknown = consent) {
		const response = await request(body);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const text = await response.text();
		expect(text).not.toContain("private-");
		return modelFitReportSchema.parse(JSON.parse(text));
	}

	test("limits sequential runs by user and organization before reading logs", async () => {
		const reads = vi.spyOn(logGuard, "withLogQueryLimits");
		await redisClient.set(userQuota, "4", "EX", 60);
		await redisClient.set(orgQuota, "19", "EX", 60);
		expect((await request()).status).toBe(200);
		expect((await request(consent, "sibling")).status).toBe(429);
		expect(await redisClient.get(orgQuota)).toBe("20");
		await redisClient.del(userQuota);
		expect((await request()).status).toBe(429);
		expect(reads).toHaveBeenCalledTimes(1);
	});

	test("stops before the payload query on disconnect and releases both slots", async () => {
		await db.insert(tables.log).values(log("eligible"));
		const controller = new AbortController();
		const read = logGuard.withLogQueryLimits;
		const reads = vi
			.spyOn(logGuard, "withLogQueryLimits")
			.mockImplementationOnce(async (run) => {
				const result = await read(run);
				controller.abort();
				return result;
			});
		const response = await request(
			consent,
			projectId,
			cookie,
			controller.signal,
		);
		expect(response.status).toBe(408);
		expect(reads).toHaveBeenCalledTimes(1);
		expect(await redisClient.zcard(`log-query-slots:user:${userId}`)).toBe(0);
		expect(
			await redisClient.zcard(`log-query-slots:org:${organizationId}`),
		).toBe(0);
		expect((await report()).totals.requestCount).toBe(1);
	});

	test("requires a session, explicit opt-in on each run and bounded inputs", async () => {
		expect((await request(consent, projectId, "")).status).toBe(401);
		for (const body of [
			{},
			{ analyzeRetainedMessages: false },
			{ analyzeRetainedMessages: "true" },
			{ ...consent, hours: 169 },
			{ ...consent, hours: 0 },
			{ ...consent, limit: 101 },
			{ ...consent, limit: 0.5 },
			{ ...consent, projectId: "sibling" },
		]) {
			expect((await request(body)).status).toBe(400);
		}
		expect(
			(await request({ ...consent, extra: "a".repeat(1024) })).status,
		).toBe(413);
		expect((await report()).totals.requestCount).toBe(0);
		expect((await request({})).status).toBe(400);
	});

	test("scores a retained explicit Responses call through the gateway without replaying it", async () => {
		const { app: gateway } = await vi.importActual<{
			app: Pick<typeof app, "request">;
		}>("../../../gateway/src/app.ts");
		const { startMockServer, stopMockServer } = await vi.importActual<{
			startMockServer: () => Promise<string>;
			stopMockServer: () => void;
		}>("../../../gateway/src/test-utils/mock-openai-server.ts");
		const { waitForLogs, clearCache } = await vi.importActual<{
			waitForLogs: () => Promise<(typeof tables.log.$inferSelect)[]>;
			clearCache: () => Promise<void>;
		}>("../../../gateway/src/test-utils/test-helpers.ts");
		await clearCache();
		const baseUrl = await startMockServer();
		try {
			await db
				.update(tables.project)
				.set({ mode: "api-keys" })
				.where(eq(tables.project.id, projectId));
			await db
				.update(tables.organization)
				.set({ credits: "100.00" })
				.where(eq(tables.organization.id, organizationId));
			await db.insert(tables.providerKey).values({
				id: "fit-provider",
				...encryptProviderKeyForStorage(
					"test-token",
					"fit-provider",
					organizationId,
				),
				provider: "openai",
				organizationId,
				baseUrl,
			});
			const response = await gateway.request("/v1/responses", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token",
					"x-no-fallback": "true",
				},
				body: JSON.stringify({
					model: "openai/gpt-5.5",
					input: "Summarize private-notes",
					store: false,
				}),
			});
			expect(response.status).toBe(200);
			await response.json();
			const [retained] = await waitForLogs();
			expect(retained.apiOrigin).toBe("responses");
			const outbound = vi.fn(() => {
				throw new Error("unexpected egress");
			});
			vi.stubGlobal("fetch", outbound);
			const result = await report();
			expect(outbound).not.toHaveBeenCalled();
			expect(result.totals).toMatchObject({
				requestCount: 1,
				explicitCount: 1,
			});
			expect(result.requests).toMatchObject([
				{
					logId: retained.id,
					selection: "explicit",
					task: "summarization",
					model: "gpt-5.5",
				},
			]);
		} finally {
			stopMockServer();
			await clearCache();
		}
	});

	test("analyzes direct and routed calls locally and aggregates logged costs only", async () => {
		const small = {
			usedProvider: "groq",
			usedModel: "groq/gpt-oss-20b:us",
			requestedModel: "gpt-oss-20b",
		};
		await db.insert(tables.log).values([
			log("direct"),
			log("routed", { requestedModel: "dynamic/private-route", cost: 0.2 }),
			log("hard", {
				...small,
				cost: 0.01,
				messages: [{ role: "user", content: "Prove the theorem by induction" }],
			}),
			log("easy", {
				...small,
				requestedModel: "smart",
				cost: 0.02,
				messages: [
					{ role: "system", content: "Prove a theorem" },
					{ role: "user", content: "Debug private-code" },
					{ role: "assistant", content: "private-answer" },
					{
						role: "user",
						content: [{ type: "text", text: "Summarize private-notes" }],
					},
				],
			}),
		]);
		const outbound = vi.fn(() => {
			throw new Error("unexpected egress");
		});
		vi.stubGlobal("fetch", outbound);
		const result = await report();
		expect(outbound).not.toHaveBeenCalled();
		expect(result.totals).toEqual({
			requestCount: 4,
			explicitCount: 2,
			overpowered: 2,
			appropriate: 1,
			underpowered: 1,
			costUsd: "0.33",
		});
		expect(result.byModelAndTask).toContainEqual({
			model: "gpt-5.4-pro",
			task: "translation",
			requestCount: 2,
			explicitCount: 1,
			overpowered: 2,
			appropriate: 0,
			underpowered: 0,
			costUsd: "0.3",
		});
		expect(result.requests).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					logId: "direct",
					selection: "explicit",
					task: "translation",
					difficulty: "low",
					modelBand: "high",
					fit: "overpowered",
				}),
				expect.objectContaining({
					logId: "routed",
					selection: "routed",
					fit: "overpowered",
				}),
				expect.objectContaining({
					logId: "hard",
					selection: "explicit",
					model: "gpt-oss-20b",
					task: "math",
					difficulty: "high",
					fit: "underpowered",
				}),
				expect.objectContaining({
					logId: "easy",
					selection: "routed",
					task: "summarization",
					fit: "appropriate",
				}),
			]),
		);
		expect(result.criteria.modelBand).toContain("price");
	});

	test("scores plural proofs and race conditions as high even in short prompts", async () => {
		const prompts = [
			["debug", "Debug race conditions", "coding"],
			["races", "Explain race conditions", "coding"],
			["proofs", "Explain these proofs", "math"],
			["summary", "Summarize these proofs", "summarization"],
		] as const;
		await db
			.insert(tables.log)
			.values(
				prompts.map(([id, content]) =>
					log(id, { messages: [{ role: "user", content }] }),
				),
			);

		const result = await report();
		for (const [logId, , task] of prompts) {
			expect(result.requests.find((row) => row.logId === logId)).toMatchObject({
				task,
				difficulty: "high",
				modelBand: "high",
				fit: "appropriate",
			});
		}
		expect(result.totals).toMatchObject({
			requestCount: 4,
			appropriate: 4,
			overpowered: 0,
		});
		for (const [task, count] of Object.entries({
			coding: 2,
			math: 1,
			summarization: 1,
		})) {
			expect(
				result.byModelAndTask.find((group) => group.task === task),
			).toMatchObject({
				model: "gpt-5.4-pro",
				requestCount: count,
				appropriate: count,
				overpowered: 0,
			});
		}
	});

	test("uses the serving model, actual tool use and the precise cost when present", async () => {
		await db.insert(tables.log).values(
			log("tools", {
				requestedModel: "auto",
				unifiedFinishReason: "tool_calls",
				billingCost: "0.000000123456789",
			}),
		);
		const result = await report();
		expect(result.requests).toMatchObject([
			{
				model: "gpt-5.4-pro",
				task: "agentic",
				selection: "routed",
				difficulty: "medium",
				reason: "Tool call",
			},
		]);
		expect(result.totals.costUsd).toBe("0.000000123456789");
	});

	test("counts tool calls without user text and skips other textless requests", async () => {
		const messages = [{ role: "system", content: "Call the lookup tool" }];
		await db
			.insert(tables.log)
			.values([
				log("system-tools", { messages, unifiedFinishReason: "tool_calls" }),
				log("system-text", { messages }),
			]);
		const result = await report();
		expect(result.requests).toMatchObject([
			{
				logId: "system-tools",
				task: "agentic",
				difficulty: "medium",
				reason: "Tool call",
			},
		]);
		expect(result.totals).toMatchObject({ requestCount: 1, costUsd: "0.1" });
	});

	test("requires active project management access, including a project admin's grant", async () => {
		expect((await request(consent, "other")).status).toBe(404);
		await db
			.update(tables.userOrganization)
			.set({ role: "project_admin" })
			.where(eq(tables.userOrganization.id, "fit-member"));
		expect((await request()).status).toBe(404);
		await db
			.insert(tables.userProject)
			.values({ projectId, userOrganizationId: "fit-member" });
		expect((await request()).status).toBe(200);
		expect((await request(consent, "sibling")).status).toBe(404);
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.id, "fit-member"));
		expect((await request()).status).toBe(404);
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, "fit-member"));
		await db
			.update(tables.project)
			.set({ status: "deleted" })
			.where(eq(tables.project.id, projectId));
		expect((await request()).status).toBe(404);
	});

	test("rechecks current retention and ZDR even when historical messages remain", async () => {
		await db.insert(tables.log).values(log("retained"));
		expect((await report()).totals.requestCount).toBe(1);
		await db
			.update(tables.apiKey)
			.set({ providerCompliancePolicy: zdr })
			.where(eq(tables.apiKey.id, "fit-key"));
		expect((await report()).requests).toEqual([]);
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, organizationId));
		expect((await request()).status).toBe(403);
		await db
			.update(tables.organization)
			.set({ retentionLevel: "retain", providerCompliancePolicy: zdr })
			.where(eq(tables.organization.id, organizationId));
		expect((await request()).status).toBe(403);
	});

	test("isolates traffic and skips missing, restricted, oversized and unusable evidence", async () => {
		await db.insert(tables.log).values([
			log("ok", { promptTokens: "3000" }),
			log("sibling", { projectId: "sibling", apiKeyId: "sibling-key" }),
			log("wrong-org", { organizationId: "other-org" }),
			log("wrong-key", { apiKeyId: "sibling-key" }),
			log("zdr", { apiKeyId: "zdr-key" }),
			log("eu", { gatewayRegion: "eu" }),
			log("gone", { dataRetentionCleanedUp: true }),
			log("missing", { messages: null }),
			log("empty", { messages: [{ role: "system", content: "Translate" }] }),
			log("media", {
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image_url",
								image_url: { url: "https://example.com/private-url" },
							},
						],
					},
				],
			}),
			log("large", {
				messages: [
					{ role: "user", content: `Translate ${"a".repeat(32_768)}` },
				],
			}),
			log("unknown", { usedModel: "private-vendor/private-model" }),
			log("alias", {
				usedModel: "private-vendor/gpt-5.4-pro",
				usedProvider: "private-vendor",
			}),
			log("error", { hasError: true }),
			log("retry", { retried: true }),
			log("cache", { cached: true }),
			log("estimate", { estimatedCost: true }),
			log("no-usage", { promptTokens: null }),
			log("no-cost", { cost: null }),
		]);
		const result = await report();
		expect(result.requests).toMatchObject([
			{ logId: "ok", difficulty: "medium" },
		]);
		expect(result.sample).toMatchObject({
			scanned: 17,
			skipped: 16,
			truncated: false,
		});
	});

	test("bounds the newest sample before filtering, never filling it with older traffic", async () => {
		const now = Date.now();
		const twoHours = 2 * hour;
		const expired = 31 * 24 * hour;
		await db
			.insert(tables.log)
			.values([
				log("future", { createdAt: new Date(now + hour) }),
				log("newest", { messages: null }),
				log("second", { createdAt: new Date(now - twoHours) }),
				log("expired", { createdAt: new Date(now - expired) }),
			]);
		const result = await report({ ...consent, limit: 1 });
		expect(result.sample).toMatchObject({
			scanned: 1,
			skipped: 1,
			truncated: true,
		});
		expect(result.requests).toEqual([]);
		expect((await report({ ...consent, hours: 1 })).sample.scanned).toBe(1);
		expect((await report({ ...consent, hours: 168 })).sample.scanned).toBe(2);
	});
});
