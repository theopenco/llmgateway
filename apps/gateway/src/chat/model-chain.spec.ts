import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { resetKeyHealth } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import { clearCache, waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const primary = "openai/gpt-4o-mini";
const backup = "openai/gpt-4o";
const messages = [{ role: "user", content: "Hello" }];

function failure(status = 503, message = "Service unavailable") {
	return Response.json({ error: { message } }, { status });
}

function success(model: string) {
	return Response.json({
		id: "chatcmpl-chain",
		object: "chat.completion",
		model,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: "hello" },
				finish_reason: "stop",
			},
		],
		usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
	});
}

function events(...data: unknown[]) {
	return new Response(
		data.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
			"data: [DONE]\n\n",
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

describe("ordered chat model fallback", () => {
	const harness = createGatewayApiTestHarness();
	let calls: string[];
	let reply: (model: string) => Response | Promise<Response>;

	async function addProvider(provider: string, id = `chain-${provider}`) {
		await db.insert(tables.providerKey).values({
			id,
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...encryptProviderKeyForStorage(`${id}-token`, id, "org-id"),
		});
	}

	beforeEach(async () => {
		resetKeyHealth();
		vi.stubEnv("CLIENT_IP_HEADER", "X-Client-Ip");
		await db.insert(tables.apiKey).values({
			id: "chain-key",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			createdBy: "user-id",
			description: "Chain test",
		});
		await addProvider("openai");
		calls = [];
		reply = () => failure();
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
			const body = JSON.parse(String(init?.body));
			calls.push(body.model);
			if ("models" in body) {
				throw new Error("Upstream received the chain");
			}
			return await reply(body.model);
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetKeyHealth();
	});

	function request(
		body: Record<string, unknown>,
		headers: Record<string, string> = {},
		signal?: AbortSignal,
	) {
		return app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				Authorization: "Bearer test-token",
				"Content-Type": "application/json",
				"X-Client-Ip": "192.0.2.1",
				"X-Forwarded-For": "198.51.100.1",
				...headers,
			},
			body: JSON.stringify({ messages, ...body }),
			signal,
		});
	}

	test("exhausts both eligible providers, then bills and identifies the serving model", async () => {
		await addProvider("novita");
		await addProvider("together-ai");
		await db.insert(tables.apiKeyIamRule).values({
			id: "chain-ip",
			apiKeyId: "chain-key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		reply = (model) => (model === "gpt-4o-mini" ? success(model) : failure());
		const res = await request(
			{ models: ["glm-4.7", primary, backup] },
			{ "x-session-id": "chain-session" },
		);
		const result = await res.json();
		expect(res.status, JSON.stringify(result)).toBe(200);
		expect(result).toMatchObject({
			metadata: { used_model: "gpt-4o-mini", used_provider: "openai" },
			usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
		});
		expect(calls).toHaveLength(3);
		const logs = await waitForLogs(3);
		const served = logs.find((log) => !log.retried);
		expect(served).toMatchObject({
			usedModel: primary,
			sessionId: "chain-session",
			hasError: false,
		});
		expect(Number(served?.totalTokens)).toBe(20);
		const expected = new Decimal("0.15e-6")
			.times(13)
			.plus(new Decimal("0.6e-6").times(7));
		expect(new Decimal(served?.cost ?? 0).equals(expected)).toBe(true);
		const failed = logs.filter((log) => log.retried);
		expect(failed.map((log) => log.usedProvider).sort()).toEqual([
			"novita",
			"together-ai",
		]);
		for (const log of failed) {
			expect(log.retriedByLogId).toBe(served?.id);
			expect(Number(log.cost)).toBe(0);
		}
	});

	test.each([false, true])(
		"stops at a provider cap reached during retry setup (stream: %s)",
		async (stream) => {
			await addProvider("novita");
			await addProvider("together-ai");
			reply = async () => {
				if (calls.length === 1) {
					for (const provider of ["novita", "together-ai"]) {
						await db.insert(tables.rateLimit).values({
							id: `limit-${provider}`,
							organizationId: "org-id",
							provider,
							model: "glm-4.7",
							maxRpm: 0,
							mode: "lax",
						});
					}
					await clearCache();
				}
				return failure();
			};
			const res = await request({ models: ["glm-4.7", primary], stream });
			await res.text();
			expect(calls).toHaveLength(1);
			// Like any request, the attempt log records the planned provider retry.
			const logs = await waitForLogs(1);
			expect(logs[0].retried).toBe(true);
		},
	);

	test.each([false, true])(
		"advances when the remaining provider loses its credential (stream: %s)",
		async (stream) => {
			await addProvider("novita");
			await addProvider("together-ai");
			reply = async (model) => {
				if (calls.length === 1) {
					for (const provider of ["novita", "together-ai"]) {
						await db
							.update(tables.providerKey)
							.set({ allowedModels: ["other-model"] })
							.where(eq(tables.providerKey.id, `chain-${provider}`));
					}
					await clearCache();
					return failure();
				}
				return stream
					? events({
							id: "chatcmpl-chain",
							model,
							choices: [
								{
									index: 0,
									delta: { content: "hello" },
									finish_reason: "stop",
								},
							],
						})
					: success(model);
			};
			const res = await request({ models: ["glm-4.7", primary], stream });
			expect(await res.text()).toContain("hello");
			expect(calls).toHaveLength(2);
			expect(calls[1]).toBe("gpt-4o-mini");
			const logs = await waitForLogs(2);
			const terminal = logs.find((log) => !log.retried);
			expect(terminal?.usedModel).toBe(primary);
			expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(
				terminal?.id,
			);
		},
	);

	test.each([false, true])(
		"retries a reset after JSON headers only before the first byte (partial: %s)",
		async (partial) => {
			reply = (model) => {
				if (calls.length > 1) {
					return success(model);
				}
				let sent = false;
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							if (partial && !sent) {
								sent = true;
								controller.enqueue(new TextEncoder().encode("{"));
								return;
							}
							controller.error(
								Object.assign(new Error("connection reset"), {
									code: "ECONNRESET",
								}),
							);
						},
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			};
			const res = await request({ models: [primary, backup] });
			expect(res.status).toBe(partial ? 502 : 200);
			expect(calls).toEqual(
				partial ? ["gpt-4o-mini"] : ["gpt-4o-mini", "gpt-4o"],
			);
			const logs = await waitForLogs(calls.length);
			expect(logs.filter((log) => !log.retried)).toHaveLength(1);
			if (!partial) {
				expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(
					logs.find((log) => !log.retried)?.id,
				);
			}
		},
	);

	test("keeps an explicit primary first and stops at the first success", async () => {
		reply = success;
		const res = await request({ model: primary, models: [backup] });
		expect(res.status).toBe(200);
		expect(calls).toEqual(["gpt-4o-mini"]);
	});

	test("uses caller order and returns the last upstream failure once", async () => {
		const res = await request({ models: [backup, primary] });
		expect(res.status).toBe(500);
		expect(calls).toEqual(["gpt-4o", "gpt-4o-mini"]);
		const logs = await waitForLogs(2);
		const terminal = logs.find((log) => !log.retried);
		expect(terminal).toMatchObject({ usedModel: primary, hasError: true });
		expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(terminal?.id);
		expect(logs.map((log) => Number(log.cost))).toEqual([0, 0]);
	});

	test("x-no-fallback still disables switching", async () => {
		const res = await request(
			{ models: [primary, backup] },
			{ "x-no-fallback": "true" },
		);
		expect(res.status).toBe(500);
		expect(calls).toHaveLength(1);
	});

	test.each(
		[
			[],
			[" "],
			[primary, primary],
			[primary, 7],
			[primary, backup, "third", "fourth"],
			["@prompt/example", backup],
		].map((models) => ({ models })),
	)("rejects invalid models $models before dispatch", async ({ models }) => {
		const res = await request({ models });
		expect(res.status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	test.each([400, 401, 402, 403, 404, 429])(
		"does not mistake a wrapped %i for a transient failure",
		async (status) => {
			reply = () => failure(status, "Request rejected");
			const res = await request({ models: [primary, backup] });
			expect(res.ok).toBe(false);
			expect(calls).toHaveLength(1);
		},
	);

	test.each([
		"content_filter",
		"insufficient_quota",
		"invalid_api_key",
		"safety_identifier_blocked",
	])("stops on %s even in a 5xx envelope", async (message) => {
		reply = () => failure(500, message);
		await request({ models: [primary, backup] });
		expect(calls).toHaveLength(1);
	});

	test("rejects model-specific IAM denial on the second hop without trying a third", async () => {
		await db.insert(tables.apiKeyIamRule).values({
			id: "chain-iam",
			apiKeyId: "chain-key",
			ruleType: "deny_models",
			ruleValue: { models: ["gpt-4o"] },
			status: "active",
		});
		const res = await request({ models: [primary, backup, "glm-4.7"] });
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(1);
	});

	test("applies key country restrictions to the backup", async () => {
		await addProvider("mistral");
		await db
			.update(tables.apiKey)
			.set({
				providerCompliancePolicy: { enabled: true, allowedCountries: ["US"] },
			})
			.where(eq(tables.apiKey.id, "chain-key"));
		const res = await request({
			models: [primary, "mistral/mistral-large-latest", backup],
		});
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(1);
	});

	test("does not send a backup that the organization can no longer fund", async () => {
		reply = async () => {
			await harness.setOrganizationCredits("0");
			await clearCache();
			return failure();
		};
		const res = await request({ models: [primary, backup] });
		expect(res.status).toBe(402);
		expect(calls).toHaveLength(1);
	});

	test("a timeout before headers is transient", async () => {
		reply = (model) => {
			if (calls.length === 1) {
				throw new DOMException("Upstream timeout", "TimeoutError");
			}
			return success(model);
		};
		const res = await request({ models: [primary, backup] });
		expect(res.status).toBe(200);
		expect(calls).toEqual(["gpt-4o-mini", "gpt-4o"]);
	});

	test("an upstream policy event before a stream delta ends the chain", async () => {
		reply = () =>
			events(
				{ type: "response.created" },
				{
					error: { type: "server_error", message: "Content policy violation" },
				},
			);
		const res = await request({ models: [primary, backup], stream: true });
		expect(await res.text()).toContain("event: error");
		expect(calls).toHaveLength(1);
	});

	test("links a backup content block without sending it or trying a third model", async () => {
		vi.stubEnv("LLM_CONTENT_FILTER_MODE", "enabled");
		vi.stubEnv("LLM_CONTENT_FILTER_METHOD", "keywords");
		vi.stubEnv("LLM_CONTENT_FILTER_MODELS", "gpt-4o");
		vi.stubEnv("LLM_CONTENT_FILTER_KEYWORDS", "hello");
		const res = await request({ models: [primary, backup, "glm-4.7"] });
		expect(await res.json()).toMatchObject({
			choices: [{ finish_reason: "content_filter" }],
		});
		expect(calls).toEqual(["gpt-4o-mini"]);
		const logs = await waitForLogs(2);
		const blocked = logs.find((log) => !log.retried);
		expect(blocked?.finishReason).toBe("llmgateway_content_filter");
		expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(blocked?.id);
	});

	test("rechecks spend before attempting a backup", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		reply = async () => {
			await db
				.update(tables.apiKey)
				.set({ usageLimit: "1", usage: "1" })
				.where(eq(tables.apiKey.id, "chain-key"));
			await clearCache();
			return failure();
		};
		const res = await request({ models: [primary, backup] });
		expect(res.status).toBe(401);
		expect(calls).toEqual(["gpt-4o-mini"]);
		const logs = await waitForLogs(2);
		expect(logs).toHaveLength(2);
		const rejected = logs.find((log) => !log.retried);
		expect(rejected).toMatchObject({
			requestedModel: backup,
			usedProvider: "llmgateway",
			finishReason: "client_error",
			errorDetails: { statusCode: 401 },
			messages: null,
			rawRequest: null,
			usedModel: "",
			totalTokens: null,
		});
		expect(logs.find((log) => log.retried)?.retriedByLogId).toBe(rejected?.id);
		expect(logs.map((log) => Number(log.cost))).toEqual([0, 0]);
	});

	test("a fallback cannot claim a lax cap exemption with a provider prefix", async () => {
		await db.insert(tables.rateLimit).values({
			id: "chain-limit",
			organizationId: "org-id",
			provider: "openai",
			model: "gpt-4o",
			maxRpm: 0,
			mode: "lax",
		});
		const res = await request({ models: [primary, backup, "glm-4.7"] });
		expect(res.status).toBe(503);
		expect(calls).toHaveLength(1);
	});

	test("a signed reasoning replay cannot leave its provider or model", async () => {
		await addProvider("google-ai-studio");
		await addProvider("google-ai-studio", "chain-google-alternate");
		const res = await request(
			{
				models: ["google-ai-studio/gemini-3.1-flash-lite", primary],
				messages: [
					{
						role: "assistant",
						content: "Earlier answer",
						reasoning_details: [
							{
								type: "reasoning.text",
								format: "google-gemini-v1",
								signature: "signed-reasoning",
							},
						],
					},
					...messages,
				],
			},
			{ "x-session-id": "chain-pin" },
		);
		expect(res.status).toBe(500);
		// The alternate key retries on the same provider, as for any request
		// (Gemini bodies carry no model field); the backup model is never tried.
		expect(calls).toEqual([undefined, undefined]);
	});

	test("a disconnect while a provider is failing never starts a backup", async () => {
		const abort = new AbortController();
		reply = () => {
			abort.abort();
			return failure();
		};
		await request({ models: [primary, backup] }, {}, abort.signal);
		expect(calls).toHaveLength(1);
	});

	test.each([
		{
			name: "server error",
			first: () =>
				events({ error: { type: "server_error", message: "unavailable" } }),
		},
		{
			name: "empty HTTP 200",
			first: () =>
				new Response("", { headers: { "Content-Type": "text/event-stream" } }),
		},
		{
			name: "done without data",
			first: () => events(),
		},
		{
			name: "response lifecycle then done",
			first: () =>
				events({ type: "response.created" }, { type: "response.in_progress" }),
		},
		{
			name: "response lifecycle then EOF",
			first: () =>
				new Response(
					'event: response.created\ndata: {"type":"response.created"}\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		},
		{
			name: "keepalive then EOF",
			first: () =>
				new Response(": ping\n\n", {
					headers: { "Content-Type": "text/event-stream" },
				}),
		},
	])(
		"switches streams on $name before output without emitting a failed frame",
		async ({ first }) => {
			reply = (model) =>
				calls.length === 1
					? first()
					: events({
							id: "chatcmpl-test",
							model,
							choices: [
								{
									index: 0,
									delta: { content: "hello" },
									finish_reason: "stop",
								},
							],
							usage: {
								prompt_tokens: 13,
								completion_tokens: 7,
								total_tokens: 20,
							},
						});
			const res = await request({ models: [primary, backup], stream: true });
			const text = await res.text();
			expect(calls).toEqual(["gpt-4o-mini", "gpt-4o"]);
			expect(text.match(/"content":"hello"/g)).toHaveLength(1);
			expect(text).toContain('"used_model":"gpt-4o"');
			expect(text).not.toContain('"used_model":"gpt-4o-mini"');
			expect(text).not.toContain(": ping");
			expect(text).not.toContain("event: error");
			expect(text.match(/\[DONE\]/g)).toHaveLength(1);
		},
	);

	test("never replays a stream after a delta", async () => {
		reply = (model) =>
			events(
				{
					id: "chatcmpl-test",
					model,
					choices: [
						{ index: 0, delta: { content: "partial" }, finish_reason: null },
					],
				},
				{ error: { type: "server_error", message: "unavailable" } },
			);
		const res = await request({ models: [primary, backup], stream: true });
		const text = await res.text();
		expect(text).toContain("partial");
		expect(text).toContain("event: error");
		expect(calls).toHaveLength(1);
	});
});
