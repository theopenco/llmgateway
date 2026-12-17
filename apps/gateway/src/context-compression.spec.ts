import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import * as actions from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { compressionWindow } from "./chat/tools/context-compression.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

const plugin = { id: "context-compression" };
const instructions = { role: "system", content: "Answer concisely." };
const latest = { role: "user", content: "Check the forecast." };
const weather = {
	type: "function",
	function: { name: "weather", parameters: { type: "object" } },
};
const calls = {
	role: "assistant",
	tool_calls: ["first", "second"].map((id) => ({
		id,
		type: "function",
		function: { name: "weather", arguments: "{}" },
	})),
};
const results = ["second", "first"].map((tool_call_id) => ({
	role: "tool",
	tool_call_id,
	content: "Sunny",
}));
const droppedHeader = "x-llmgateway-context-dropped-messages";

function chat(body: Record<string, unknown>) {
	return app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer test-token",
		},
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			messages: [instructions, latest],
			plugins: [plugin],
			...body,
		}),
	});
}

describe("chat context-compression plugin", () => {
	const harness = createGatewayApiTestHarness();
	const attempts: Array<{ messages: unknown[]; max_tokens?: number }> = [];
	const authorizations: Array<string | null> = [];
	let failFirstCredential = false;

	async function addProvider(provider: "openai" | "anthropic" | "alibaba") {
		await db.insert(tables.providerKey).values({
			id: "retry-key",
			...actions.encryptProviderKeyForStorage(
				"test-retry",
				"retry-key",
				"org-id",
			),
			provider,
			options:
				provider === "alibaba" ? { alibaba_region: "singapore" } : undefined,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
	}

	test("does not restore discarded history when retrying another key", async () => {
		await addProvider("openai");
		failFirstCredential = true;
		const res = await chat({
			model: "gpt-4o-mini",
			messages: [{ role: "user", content: "old ".repeat(4096) }, latest],
			plugins: [{ ...plugin, max_context_tokens: 8192 }],
		});
		expect(res.status).toBe(200);
		expect(res.headers.get(droppedHeader)).toBe("1");
		expect(attempts).toHaveLength(2);
		expect(authorizations.every((value) => value?.startsWith("Bearer "))).toBe(
			true,
		);
		expect(new Set(authorizations).size).toBe(2);
		for (const attempt of attempts) {
			expect(attempt).toMatchObject({ messages: [latest], max_tokens: 2048 });
		}
	});

	beforeEach(async () => {
		attempts.length = 0;
		authorizations.length = 0;
		failFirstCredential = false;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...actions.encryptProviderKeyForStorage(
				"test-key",
				"provider-key-id",
				"org-id",
			),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(`${harness.mockServerUrl}/`)) {
				throw new Error("Unexpected outbound request");
			}
			const attempt: (typeof attempts)[number] & { model: string } = JSON.parse(
				String(init?.body),
			);
			attempts.push(attempt);
			const authorization = new Headers(init?.headers).get("authorization");
			authorizations.push(authorization);
			if (failFirstCredential && authorization === authorizations[0]) {
				return Response.json(
					{
						error: { type: "server_error", message: "Temporary server error" },
					},
					{ status: 500 },
				);
			}
			if (attempt.model === "qwen-plus") {
				return Response.json({
					id: "chatcmpl-cache",
					model: "qwen-plus",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Hi" },
							finish_reason: "stop",
						},
					],
					usage: {
						prompt_tokens: 1200,
						completion_tokens: 1,
						total_tokens: 1201,
						prompt_tokens_details: { cached_tokens: 1000 },
					},
				});
			}
			return await originalFetch(input, init);
		});
	});

	afterEach(() => vi.restoreAllMocks());

	test.each([false, true])(
		"fits complete Anthropic turns after framing (thinking=%s)",
		async (thinking) => {
			await addProvider("anthropic");
			const messages = Array.from({ length: 61 }, (_, i) => ({
				role: i % 2 ? "assistant" : "user",
				content: String(i).padStart(100, "x"),
			}));
			const res = await chat({
				model: "anthropic/claude-sonnet-4-6",
				messages,
				plugins: [{ ...plugin, max_context_tokens: 8192 }],
				max_tokens: 1024,
				reasoning_effort: thinking ? "high" : undefined,
			});
			expect(res.status).toBe(200);
			expect(attempts).toHaveLength(1);
			const attempt = attempts[0];
			const dropped = Number(res.headers.get(droppedHeader));
			expect(dropped).toBeGreaterThan(0);
			expect(dropped % 2).toBe(0);
			expect(attempt.messages.length).toBeGreaterThan(1);
			expect(attempt.messages).toMatchObject(
				messages
					.slice(dropped)
					.map(({ role, content }) => ({
						role,
						content: [{ type: "text", text: content }],
					})),
			);
			expect(attempt.max_tokens).toBe(thinking ? 5000 : 1024);
			const used =
				Buffer.byteLength(JSON.stringify(attempt)) + 512 + attempt.max_tokens!;
			expect(used).toBeLessThanOrEqual(8192);
			expect(
				used +
					Buffer.byteLength(JSON.stringify(attempt.messages.slice(0, 2))) -
					1,
			).toBeGreaterThan(8192);
		},
	);

	test("rejects when the raised thinking floor leaves no room for the latest turn", async () => {
		await addProvider("anthropic");
		const res = await chat({
			model: "anthropic/claude-sonnet-4-6",
			messages: [{ ...latest, content: "x".repeat(3000) }],
			plugins: [{ ...plugin, max_context_tokens: 8192 }],
			max_tokens: 1024,
			reasoning_effort: "high",
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error.message).toContain(
			"prepared request and effective output limit",
		);
		expect(attempts).toHaveLength(0);
	});

	test("does not send an oversized prepared retry", async () => {
		await addProvider("openai");
		failFirstCredential = true;
		const prepare = actions.prepareRequestBody;
		let oversized = false;
		vi.spyOn(actions, "prepareRequestBody").mockImplementation(
			async (...args) => {
				const body = await prepare(...args);
				if (!attempts.length || body instanceof FormData) {
					return body;
				}
				oversized = true;
				return { ...body, model: "x".repeat(8192) };
			},
		);
		const res = await chat({
			model: "gpt-4o-mini",
			plugins: [{ ...plugin, max_context_tokens: 8192 }],
		});
		expect(oversized).toBe(true);
		expect(res.status).toBe(500);
		expect(attempts).toHaveLength(1);
	});

	test.each([false, true])(
		"prices cached reads using only forwarded markers (dropped=%s)",
		async (dropped) => {
			await addProvider("alibaba");
			await db
				.update(tables.project)
				.set({ providerCacheControlMode: "passthrough" })
				.where(eq(tables.project.id, "project-id"));
			const marked = {
				role: "user",
				content: [
					{
						type: "text",
						text: "x".repeat(dropped ? 8192 : 4096),
						cache_control: { type: "ephemeral" },
					},
				],
			};
			const res = await chat({
				model: "alibaba/qwen-plus",
				messages: [marked, latest],
				plugins: [{ ...plugin, max_context_tokens: 8192 }],
			});
			expect(res.status).toBe(200);
			expect(res.headers.get(droppedHeader)).toBe(dropped ? "1" : "0");
			expect(attempts[0].messages).toMatchObject(
				dropped ? [latest] : [marked, latest],
			);
			expect(
				(await res.json()).usage.cost_details.cached_input_cost,
			).toBeCloseTo(dropped ? 0.00008 : 0.00004, 10);
		},
	);

	test("bypasses the project response cache on repeated requests", async () => {
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		for (let i = 0; i < 2; i++) {
			const res = await chat({});
			expect(res.status).toBe(200);
			expect(res.headers.get("x-llmgateway-cache")).not.toBe("HIT");
			expect(res.headers.get(droppedHeader)).toBe("0");
		}
		expect(attempts).toHaveLength(2);
	});

	test("uses the deployment window, preserves recent turns and leaves reported usage alone", async () => {
		const old = { role: "user", content: "old ".repeat(33_000) };
		const developer = { role: "developer", content: "Use Celsius." };
		const recent = [
			{ role: "user", content: "Where?" },
			{ role: "assistant", content: "Paris." },
			latest,
		];
		const res = await chat({
			messages: [instructions, old, calls, ...results, developer, ...recent],
			tools: [weather],
			plugins: [
				{ ...plugin, max_context_tokens: 1_000_000 },
				{ id: "response-healing" },
			],
		});
		expect(res.status).toBe(200);
		expect(res.headers.get(droppedHeader)).toBe("4");
		expect(attempts).toHaveLength(1);
		expect(attempts[0]).toMatchObject({ max_tokens: 4096, tools: [weather] });
		expect(attempts[0].messages).toMatchObject([
			instructions,
			{ content: developer.content },
			...recent,
		]);
		expect(attempts[0]).not.toHaveProperty("plugins");
		expect((await res.json()).usage).toMatchObject({
			prompt_tokens: 10,
			completion_tokens: 20,
		});
	});

	test("reserves output, counts UTF-8 text and keeps a parallel tool turn intact when streaming", async () => {
		const old = {
			role: "user",
			content: [{ type: "text", text: "雪".repeat(1600) }],
		};
		const messages = [instructions, old, latest, calls, ...results];
		const body = {
			messages,
			tools: [weather],
			plugins: [{ ...plugin, max_context_tokens: 8192 }],
		};
		const full = await chat({ ...body, max_tokens: 256 });
		expect(full.status).toBe(200);
		expect(full.headers.get(droppedHeader)).toBe("0");
		expect(attempts[0].messages).toHaveLength(messages.length);
		const res = await chat({ ...body, max_tokens: 4096, stream: true });
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("[DONE]");
		expect(res.headers.get(droppedHeader)).toBe("1");
		expect(attempts[1].messages).toMatchObject([
			instructions,
			latest,
			calls,
			...results,
		]);
	});

	test("does not truncate or add output limits by default", async () => {
		const messages = [{ role: "user", content: "old ".repeat(33_000) }, latest];
		const res = await chat({ messages, plugins: undefined });
		expect(res.status).toBe(200);
		expect(res.headers.get(droppedHeader)).toBeNull();
		expect(attempts[0].messages).toMatchObject(messages);
		expect(attempts[0].max_tokens).toBeUndefined();
	});

	test("cannot use a client limit in place of a known deployment window", () => {
		expect(compressionWindow(undefined, 8192)).toBe(0);
	});

	test("rejects unfit instructions, latest turns, tools and structured output without provider calls", async () => {
		const large = "x".repeat(4096);
		for (const extra of [
			{ messages: [{ ...instructions, content: large }, latest] },
			{
				messages: [
					{ ...instructions, content: large.slice(0, 2048) },
					{ role: "developer", content: large.slice(0, 2048) },
					latest,
				],
			},
			{ messages: [{ ...latest, content: large }] },
			{
				messages: [
					latest,
					calls,
					results[0],
					{ ...results[1], content: large },
				],
				tools: [weather],
			},
			{
				tools: [
					{ ...weather, function: { ...weather.function, description: large } },
				],
			},
			{
				response_format: {
					type: "json_schema",
					json_schema: {
						name: "report",
						schema: { type: "object", description: large },
					},
				},
			},
		]) {
			const res = await chat({
				...extra,
				plugins: [{ ...plugin, max_context_tokens: 4096 }],
				max_tokens: 256,
			});
			expect(res.status).toBe(400);
			expect((await res.json()).error.message).toContain("context-compression");
		}
		expect(attempts).toHaveLength(0);
	});

	test("fails closed on unsupported inputs, invalid limits and broken tool groups", async () => {
		const invalidTools =
			"Every assistant tool call needs exactly one adjacent result";
		const nested = Array.from({ length: 128 }).reduce<object>(
			(items) => ({ items }),
			{},
		);
		for (const [extra, expected] of [
			[{ max_tokens: -1 }, "max_tokens must be a positive integer"],
			[{ max_tokens: 0.5 }, "max_tokens must be a positive integer"],
			[{ max_completion_tokens: 42 }, "Use max_tokens"],
			[{ max_output_tokens: 42 }, "Use max_tokens"],
			[
				{
					tools: [
						{
							...weather,
							function: { ...weather.function, parameters: nested },
						},
					],
				},
				"deeper than 128 levels",
			],
			[{ plugins: [plugin, plugin] }, "Specify the plugin only once"],
			[
				{ plugins: [{ ...plugin, max_context_tokens: 0 }] },
				"Invalid request parameters",
			],
			[{ messages: [latest, results[0]] }, invalidTools],
			[{ messages: [latest, calls, results[0], latest] }, invalidTools],
			[{ messages: [latest, calls, results[0], results[0]] }, invalidTools],
			[{ web_search: true }, "Web search is not supported"],
			[
				{
					messages: [
						{
							role: "user",
							content: [
								{
									type: "image_url",
									image_url: { url: "https://example.com/image.jpg" },
								},
							],
						},
					],
				},
				"Only text messages",
			],
		] as const) {
			const res = await chat(extra);
			expect(res.status).toBe(400);
			expect((await res.json()).error.message).toContain(expected);
		}
		expect(attempts).toHaveLength(0);
	});

	test("cannot route around an organization model block", async () => {
		await db
			.update(tables.organization)
			.set({
				plan: "enterprise",
				providerCompliancePolicy: {
					enabled: true,
					blockedModels: ["gpt-4o-mini"],
				},
			})
			.where(eq(tables.organization.id, "org-id"));
		const res = await chat({
			messages: [{ role: "user", content: "old ".repeat(33_000) }, latest],
		});
		expect(res.status).toBe(403);
		expect((await res.json()).error.message).toContain(
			"provider compliance policy",
		);
		expect(attempts).toHaveLength(0);
	});
});
