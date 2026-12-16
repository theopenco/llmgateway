import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { resetFailOnceCounter } from "./test-utils/mock-openai-server.js";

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

	test("does not restore discarded history when retrying another key", async () => {
		await db.insert(tables.providerKey).values({
			id: "retry-key",
			...encryptProviderKeyForStorage("test-retry", "retry-key", "org-id"),
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
		});
		resetFailOnceCounter();
		const last = { role: "user", content: "TRIGGER_FAIL_ONCE hello" };
		const res = await chat({
			model: "gpt-4o-mini",
			messages: [{ role: "user", content: "old ".repeat(4096) }, last],
			plugins: [{ ...plugin, max_context_tokens: 8192 }],
		});
		expect(res.status).toBe(200);
		expect(res.headers.get(droppedHeader)).toBe("1");
		expect(attempts).toHaveLength(2);
		for (const attempt of attempts) {
			expect(attempt).toMatchObject({ messages: [last], max_tokens: 2048 });
		}
	});

	beforeEach(async () => {
		attempts.length = 0;
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		await db.insert(tables.providerKey).values({
			id: "provider-key-id",
			...encryptProviderKeyForStorage("test-key", "provider-key-id", "org-id"),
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
			attempts.push(JSON.parse(String(init?.body)));
			return await originalFetch(input, init);
		});
	});

	afterEach(() => vi.restoreAllMocks());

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

	test("rejects unfit instructions, latest turns, tools and structured output without provider calls", async () => {
		const large = "x".repeat(4096);
		for (const extra of [
			{ messages: [{ ...instructions, content: large }, latest] },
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
		for (const extra of [
			{ max_tokens: -1 },
			{ max_tokens: 0.5 },
			{ plugins: [plugin, plugin] },
			{ plugins: [{ ...plugin, max_context_tokens: 0 }] },
			{ messages: [latest, results[0]] },
			{ messages: [latest, calls, results[0], latest] },
			{ messages: [latest, calls, results[0], results[0]] },
			{ web_search: true },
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
		]) {
			const res = await chat(extra);
			expect(res.status).toBe(400);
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
