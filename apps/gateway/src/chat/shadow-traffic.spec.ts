import { setTimeout as delay } from "node:timers/promises";

import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { batchProcessLogs } from "worker";

import { app } from "@/app.js";
import * as cachedQueries from "@/lib/cached-queries.js";
import {
	drainPendingWork,
	pendingWorkCount,
	waitForPendingWork,
} from "@/lib/pending-work.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables, withDefaultSystemRules } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { currentChatShadow } from "./tools/shadow-traffic.js";

const target = "openai/gpt-4o-mini";
const shadow = {
	enabled: true,
	model: target,
	sample_rate: 1,
	max_cost_usd: 0.03,
};
const messages = [{ role: "user", content: "Which direction is north?" }];
const token = "shadow-traffic-token";

function chat(body: Record<string, unknown> = {}, signal?: AbortSignal) {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
			"x-client-ip": "192.0.2.2",
			"x-forwarded-for": "198.51.100.1",
			"x-no-cache": "true",
			"x-no-fallback": "true",
			"x-session-id": "caller-session",
			"x-request-id": "caller-request",
			"x-llmgateway-tag": "primary-only",
			"user-agent": "codex_cli_rs/0.50.0",
		},
		body: JSON.stringify({
			model: "openai/gpt-4o",
			messages,
			max_tokens: 16,
			shadow,
			...body,
		}),
		signal,
	});
}

function completion(copy: boolean) {
	return Response.json({
		id: "chatcmpl-test",
		object: "chat.completion",
		created: 1,
		model: copy ? "gpt-4o-mini" : "gpt-4o",
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: copy ? "silent copy" : "primary answer",
				},
				finish_reason: "stop",
			},
		],
		usage: copy
			? { prompt_tokens: 21, completion_tokens: 3, total_tokens: 24 }
			: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
	});
}

function streamBody() {
	return `data: ${JSON.stringify({ id: "chatcmpl-test", model: "gpt-4o", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "primary answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}\n\ndata: [DONE]\n\n`;
}

async function credits() {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: "org-id" } },
		columns: { credits: true },
	});
	return new Decimal(org?.credits ?? 0);
}

describe("opt-in chat shadows", () => {
	const harness = createGatewayApiTestHarness();
	const upstream: Record<string, unknown>[] = [];
	let respond:
		| ((copy: boolean, init?: RequestInit) => Response | Promise<Response>)
		| undefined;

	test("the secondary takes its own organization request slot", async () => {
		vi.stubEnv("GATEWAY_RATE_LIMITS_ENABLED", "true");
		vi.stubEnv("GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM", "1");
		vi.stubEnv("GATEWAY_RATE_LIMIT_WINDOW_SECONDS", "60");
		const response = await chat();
		expect(response.status).toBe(200);
		expect(response.headers.get("RateLimit-Remaining")).toBe("0");
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
		const logs = await waitForLogs(2);
		expect(
			logs.find((row) => row.requestId.startsWith("shadow_"))?.errorDetails
				?.statusCode,
		).toBe(429);
	});

	beforeEach(async () => {
		vi.stubEnv("LLM_OPENAI_API_KEY", "openai-test");
		vi.stubEnv("LLM_HETZNER_API_KEY", "hetzner-test");
		vi.stubEnv("CHAT_SHADOW_DAILY_BUDGET_USD", "0.03");
		vi.stubEnv("CLIENT_IP_HEADER", "x-client-ip");
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "shadow-key",
			description: "Shadow test",
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			createdBy: "user-id",
		});
		await db.insert(tables.apiKeyIamRule).values({
			id: "allowed-ip",
			apiKeyId: "shadow-key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		upstream.length = 0;
		respond = undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			upstream.push(body);
			const copy = body.model === "gpt-4o-mini";
			if (respond) {
				return await respond(copy, init);
			}
			return body.stream
				? new Response(streamBody(), {
						headers: { "content-type": "text/event-stream" },
					})
				: completion(copy);
		});
	});

	afterEach(async () => {
		const pending = await waitForPendingWork(5000);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		expect(pending).toBe(0);
	});

	test("preserves the configured IP, correlates by log id and bills both measured usages separately", async () => {
		const response = await chat({
			user: "primary-user",
			prompt_cache_key: "primary-cache-key",
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("x-request-id")).toBe("caller-request");
		const json = await response.json();
		expect(json.choices[0].message.content).toBe("primary answer");
		expect(json.usage.total_tokens).toBe(9);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(2);
		expect(upstream[1]).toMatchObject({ model: "gpt-4o-mini", messages });
		expect(upstream[1].max_tokens ?? upstream[1].max_completion_tokens).toBe(
			16,
		);
		for (const field of ["user", "tools", "shadow", "web_search_options"]) {
			expect(upstream[1]).not.toHaveProperty(field);
		}
		expect(upstream[1].prompt_cache_key).not.toBe(upstream[0].prompt_cache_key);
		const logs = await waitForLogs(2);
		expect(logs).toHaveLength(2);
		const primary = logs.find((row) => row.id === json.metadata.log_id);
		expect(primary?.sessionId).toBe("caller-session");
		expect(primary?.cost).toBeCloseTo(json.usage.cost, 10);
		const copy = logs.find((row) => row.id === `shadow_${primary?.id}`);
		expect(copy).toMatchObject({
			requestId: `shadow_${primary?.id}`,
			projectId: "project-id",
			apiKeyId: "shadow-key",
			sessionId: null,
			customHeaders: null,
			usedModel: target,
			usedMode: "credits",
			content: "silent copy",
			streamed: false,
			cached: false,
			estimatedCost: false,
		});
		expect(Number(copy?.totalTokens)).toBe(24);
		expect(copy?.cost).toBeCloseTo(0.00000495, 10);
		const key = `chat-shadow:project-id:${new Date().toISOString().slice(0, 10)}`;
		const billed = new Decimal("0.00000495").plus(copy?.dataStorageCost ?? 0);
		expect(await redisClient.hget(key, "used")).toBe(
			billed.times(1e9).ceil().toFixed(),
		);
		const before = await credits();
		await batchProcessLogs();
		await batchProcessLogs();
		const total = billed
			.plus(json.usage.cost)
			.plus(primary?.dataStorageCost ?? 0);
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(
			total.toNumber(),
			10,
		);
	});

	test.each([
		["absent", undefined],
		["disabled", { ...shadow, enabled: false }],
		["not sampled", { ...shadow, sample_rate: 0 }],
		["invalid rate", { ...shadow, sample_rate: 2 }],
		["per-call budget", { ...shadow, max_cost_usd: 0.000001 }],
		["unpriced", { ...shadow, model: "unlisted/model" }],
		["ambiguous suffix", { ...shadow, model: `${target}/another` }],
		["primary", { ...shadow, model: "openai/gpt-4o" }],
		["route", { ...shadow, model: "dynamic/my-route" }],
		["recursive", { ...shadow, shadow }],
		["multiple", [shadow, shadow]],
	] as const)(
		"returns the primary without a copy: %s",
		async (_name, options) => {
			expect((await chat({ shadow: options })).status).toBe(200);
			expect(await waitForPendingWork(5000)).toBe(0);
			expect(upstream).toHaveLength(1);
		},
	);

	test.each([undefined, "0", "0.01", "NaN"])(
		"requires a funded operator cap (%s)",
		async (budget) => {
			vi.stubEnv("CHAT_SHADOW_DAILY_BUDGET_USD", budget);
			expect((await chat()).status).toBe(200);
			expect(await waitForPendingWork(5000)).toBe(0);
			expect(upstream).toHaveLength(1);
		},
	);

	test("does not wait for a blocked copy, but shutdown does; concurrent calls cannot spend its reservation", async () => {
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		respond = async (copy) => {
			if (copy) {
				await hold;
			}
			return completion(copy);
		};
		try {
			const response = await chat();
			expect((await response.json()).choices[0].message.content).toBe(
				"primary answer",
			);
			await vi.waitFor(() => expect(upstream).toHaveLength(2));
			// Shutdown tracks both the reservation and the in-process handler.
			const held = pendingWorkCount();
			expect(held).toBeGreaterThan(0);
			expect((await chat()).status).toBe(200);
			await vi.waitFor(() => expect(pendingWorkCount()).toBe(held));
			expect(upstream).toHaveLength(3);
			const delayed = vi.fn();
			const drain = drainPendingWork(0, delayed);
			await vi.waitFor(() => expect(delayed).toHaveBeenCalledWith(held));
			release();
			await drain;
			expect(pendingWorkCount()).toBe(0);
		} finally {
			release();
		}
		expect((await chat()).status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(5);
	});

	test("drains a stalled discount lookup without reserving or dispatching after the deadline", async () => {
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = cachedQueries.findEffectiveDiscount;
		const stalled = vi.fn();
		vi.spyOn(cachedQueries, "findEffectiveDiscount").mockImplementation(
			async (...args) => {
				const result = await original(...args);
				if (args[2] === "gpt-4o-mini") {
					stalled();
					await hold;
				}
				return result;
			},
		);
		try {
			const response = await chat({ shadow: { ...shadow, timeout_ms: 1000 } });
			expect(response.status).toBe(200);
			expect((await response.json()).choices[0].message.content).toBe(
				"primary answer",
			);
			await vi.waitFor(() => expect(stalled).toHaveBeenCalledOnce());
			expect(pendingWorkCount()).toBeGreaterThan(0);
			expect(await waitForPendingWork(3000)).toBe(0);
		} finally {
			release();
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		const key = `chat-shadow:project-id:${new Date().toISOString().slice(0, 10)}`;
		expect(await redisClient.exists(key)).toBe(0);
		expect(upstream).toHaveLength(1);
	});

	test("releases the hold without dispatch or debit when shadow routing outlasts the deadline", async () => {
		vi.stubEnv("BILL_CANCELLED_REQUESTS", "true");
		const original = cachedQueries.findApiKeyByToken;
		const lookup = vi.spyOn(cachedQueries, "findApiKeyByToken");
		lookup.mockImplementation(async (...args) => {
			if (currentChatShadow()) {
				lookup.mockRestore();
				await delay(1100);
			}
			return await original(...args);
		});
		respond = (copy, init) => {
			init?.signal?.throwIfAborted();
			return completion(copy);
		};
		const response = await chat({ shadow: { ...shadow, timeout_ms: 1000 } });
		expect(response.status).toBe(200);
		const json = await response.json();
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
		const logs = await waitForLogs(2);
		const primary = logs.find((row) => row.id === json.metadata.log_id);
		const copy = logs.find(
			(row) => row.id === `shadow_${json.metadata.log_id}`,
		);
		expect(copy).toMatchObject({
			canceled: false,
			cost: 0,
			errorDetails: { statusCode: 408, cause: "shadow_deadline_exceeded" },
		});
		expect(Number(copy?.dataStorageCost)).toBe(0);
		const key = `chat-shadow:project-id:${new Date().toISOString().slice(0, 10)}`;
		expect(await redisClient.hgetall(key)).toEqual({ used: "0" });
		const before = await credits();
		await batchProcessLogs();
		const billed = new Decimal(json.usage.cost).plus(
			primary?.dataStorageCost ?? 0,
		);
		expect(before.minus(await credits()).toNumber()).toBeCloseTo(
			billed.toNumber(),
			10,
		);
	});

	test("silently aborts a slow secondary with its own deadline and no retry", async () => {
		vi.stubEnv("BILL_CANCELLED_REQUESTS", "true");
		let aborted = false;
		respond = async (copy, init) => {
			if (!copy) {
				return completion(false);
			}
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						reject(new DOMException("Shadow deadline reached", "AbortError"));
					},
					{ once: true },
				);
			});
		};
		const response = await chat({ shadow: { ...shadow, timeout_ms: 1000 } });
		expect(response.status).toBe(200);
		expect(aborted).toBe(false);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(aborted).toBe(true);
		expect(upstream).toHaveLength(2);
		const logs = await waitForLogs(2);
		const copy = logs.find((row) => row.id.startsWith("shadow_"));
		expect(copy?.canceled).toBe(true);
		expect(copy?.cost).toBeGreaterThan(0);
	});

	test("keeps the primary on a provider error and never retries a shadow", async () => {
		respond = (copy) =>
			copy
				? Response.json({ error: { message: "unavailable" } }, { status: 503 })
				: completion(false);
		const response = await chat();
		expect(response.status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(2);
		const logs = await waitForLogs(2);
		expect(logs.find((row) => row.id.startsWith("shadow_"))?.hasError).toBe(
			true,
		);
	});

	test.each(["gpt-4o", "gpt-4o-mini"])(
		"independently denies %s through key IAM",
		async (denied) => {
			await db.insert(tables.apiKeyIamRule).values({
				id: "blocked-model",
				apiKeyId: "shadow-key",
				ruleType: "deny_models",
				ruleValue: { models: [denied] },
				status: "active",
			});
			const response = await chat();
			const primaryDenied = denied === "gpt-4o";
			expect(response.status).toBe(primaryDenied ? 403 : 200);
			expect(await waitForPendingWork(5000)).toBe(0);
			expect(upstream).toHaveLength(primaryDenied ? 0 : 1);
			if (!primaryDenied) {
				const logs = await waitForLogs(2);
				expect(
					logs.find((row) => row.requestId.startsWith("shadow_"))?.hasError,
				).toBe(true);
			}
		},
	);

	test("does not send a region-ineligible copy outside the EU", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		expect((await chat({ model: "hetzner/glm-5.3" })).status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
	});

	test("excludes ZDR requests and stores no prompt or completion", async () => {
		await db
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
			})
			.where(eq(tables.apiKey.id, "shadow-key"));
		expect((await chat({ model: "hetzner/glm-5.3" })).status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0].messages).toBeNull();
		expect(logs[0].rawRequest).toBeNull();
		expect(logs[0].upstreamRequest).toBeNull();
		expect(logs[0].content).toBeNull();
	});

	test("sends only the redacted primary and never mirrors the original prompt", async () => {
		await harness.setOrganizationPlan("enterprise");
		await db.insert(tables.guardrailConfig).values({
			organizationId: "org-id",
			systemRules: withDefaultSystemRules({
				pii_detection: { enabled: true, action: "redact" },
			}),
		});
		const email = "reader@example.com";
		const response = await chat({
			messages: [{ role: "user", content: `Write to ${email}` }],
		});
		expect(response.status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(JSON.stringify(upstream)).not.toContain(email);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].messages).toEqual([
			{ role: "user", content: expect.stringMatching(/^Write to .+/) },
		]);
		expect(await waitForLogs(1)).toHaveLength(1);
	});

	test("never replays tools or shares a coding-agent session", async () => {
		await harness.setOrganizationPlan("enterprise");
		await db
			.update(tables.project)
			.set({
				sharedSessions: {
					enabled: true,
					scope: "member",
					injectContext: true,
					retentionDays: 30,
				},
			})
			.where(eq(tables.project.id, "project-id"));
		const response = await chat({
			tools: [
				{
					type: "function",
					function: {
						name: "send_payment",
						parameters: { type: "object", properties: {} },
					},
				},
			],
		});
		expect(response.status).toBe(200);
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
	});

	test("returns only primary SSE and makes one non-streamed copy", async () => {
		const response = await chat({ stream: true });
		const text = await response.text();
		expect(text).toContain("primary answer");
		expect(text).toContain("[DONE]");
		expect(text).not.toContain("silent copy");
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(2);
		expect(upstream[1].stream).not.toBe(true);
	});

	test("does not start a copy for a disconnected primary stream", async () => {
		const controller = new AbortController();
		respond = () => {
			controller.abort();
			return new Response(streamBody(), {
				headers: { "content-type": "text/event-stream" },
			});
		};
		const response = await chat({ stream: true }, controller.signal);
		await response.text();
		expect(await waitForPendingWork(5000)).toBe(0);
		expect(upstream).toHaveLength(1);
	});
});

test("documents the opt-in on the existing chat route", async () => {
	const response = await app.request("/openapi.json");
	expect(response.status).toBe(200);
	const spec = await response.json();
	const schema =
		spec.paths["/v1/chat/completions"].post.requestBody.content[
			"application/json"
		].schema;
	expect(schema.properties.shadow).toBeDefined();
});
