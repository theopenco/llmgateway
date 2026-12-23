import { afterEach, describe, expect, test, vi } from "vitest";

import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";

// Gateway-run web search sends each model call through an internal
// /v1/chat/completions hop. Every hop must carry the caller's IP, or a key
// restricted to an IP range fails the first search round.
describe("gateway-run web search hop", () => {
	const harness = createGatewayApiTestHarness();
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	function mockUpstream() {
		const modelCalls: Array<Record<string, any>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url =
				input instanceof Request ? input.url : new URL(String(input)).href;
			if (url.includes("perplexity.ai/search")) {
				return Response.json({
					results: [
						{ url: "https://news.test/race", title: "Race", snippet: "won" },
					],
				});
			}
			const body = JSON.parse(String(init?.body ?? "{}"));
			modelCalls.push(body);
			const searched = body.messages?.some(
				(m: { role: string }) => m.role === "tool",
			);
			return Response.json({
				id: "chatcmpl-hop",
				object: "chat.completion",
				created: 1,
				model: "gemma-4-31b-it",
				choices: [
					{
						index: 0,
						message: searched
							? { role: "assistant", content: "Answer" }
							: {
									role: "assistant",
									content: "",
									tool_calls: [
										{
											id: "call_1",
											type: "function",
											function: {
												name: "web_search",
												arguments: '{"query":"race winner"}',
											},
										},
									],
								},
						finish_reason: searched ? "stop" : "tool_calls",
					},
				],
				usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
			});
		});
		return modelCalls;
	}

	test.each([
		{ ip: "192.0.2.1", status: 200 },
		{ ip: "198.51.100.1", status: 403 },
	])("keeps IP rules on every round from $ip", async ({ ip, status }) => {
		vi.stubEnv("CLIENT_IP_HEADER", undefined);
		vi.stubEnv("LLM_DEEPINFRA_API_KEY", "deepinfra-test");
		vi.stubEnv("PERPLEXITY_SEARCH_API_KEY", "perplexity-test");
		await harness.setProjectMode("credits");
		await db.insert(tables.apiKey).values({
			id: "web-search-hop-key",
			description: "web search hop test key",
			...hashApiKeyForStorage("web-search-hop-token"),
			projectId: "project-id",
			createdBy: "user-id",
		});
		await db.insert(tables.apiKeyIamRule).values({
			id: "web-search-hop-allow",
			apiKeyId: "web-search-hop-key",
			ruleType: "allow_ip_cidrs",
			ruleValue: { ipCidrs: ["192.0.2.0/24"] },
			status: "active",
		});
		const modelCalls = mockUpstream();

		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer web-search-hop-token",
				"x-forwarded-for": ip,
			},
			body: JSON.stringify({
				model: "deepinfra/gemma-4-31b-it",
				messages: [{ role: "user", content: "Who won the race?" }],
				tools: [{ type: "web_search" }],
			}),
		});

		expect(response.status).toBe(status);
		if (status !== 200) {
			expect(modelCalls).toHaveLength(0);
			return;
		}
		const json = await response.json();
		expect(json.choices[0].message.content).toBe("Answer");
		expect(json.choices[0].message.annotations).toEqual([
			expect.objectContaining({
				url_citation: expect.objectContaining({
					url: "https://news.test/race",
				}),
			}),
		]);
		// Both rounds passed the IP rule and reached the model.
		expect(modelCalls).toHaveLength(2);
		expect(modelCalls[0].tools).toEqual([
			expect.objectContaining({
				function: expect.objectContaining({ name: "web_search" }),
			}),
		]);
	});

	test("logs one content filter line for all rounds of a stream", async () => {
		vi.stubEnv("LLM_DEEPINFRA_API_KEY", "deepinfra-test");
		vi.stubEnv("PERPLEXITY_SEARCH_API_KEY", "perplexity-test");
		vi.stubEnv("LLM_OPENAI_API_KEY", "openai-test");
		await harness.setProjectMode("credits");
		await harness.setContentFilterSettings({
			providerIds: ["deepinfra"],
			enforce: true,
		});
		await db.insert(tables.apiKey).values({
			id: "web-search-hop-key",
			description: "web search hop test key",
			...hashApiKeyForStorage("web-search-hop-token"),
			projectId: "project-id",
			createdBy: "user-id",
		});
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		let rounds = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url =
				input instanceof Request ? input.url : new URL(String(input)).href;
			if (url.includes("/moderations")) {
				return Response.json(
					{ error: { message: "Bad gateway" } },
					{ status: 502 },
				);
			}
			if (url.includes("perplexity.ai/search")) {
				return Response.json({
					results: [
						{ url: "https://news.test/race", title: "Race", snippet: "won" },
					],
				});
			}
			const searched = rounds++ > 0;
			const chunk = (delta: unknown, finishReason: string | null) =>
				`data: ${JSON.stringify({
					id: "chatcmpl-hop",
					object: "chat.completion.chunk",
					created: 1,
					model: "gemma-4-31b-it",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;
			const call = {
				index: 0,
				id: "call_1",
				type: "function",
				function: { name: "web_search", arguments: '{"query":"race"}' },
			};
			const chunks = searched
				? [
						chunk({ role: "assistant", content: "Answer" }, null),
						chunk({}, "stop"),
					]
				: [
						chunk({ role: "assistant", tool_calls: [call] }, null),
						chunk({}, "tool_calls"),
					];
			return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		});

		const response = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer web-search-hop-token",
			},
			body: JSON.stringify({
				model: "deepinfra/gemma-4-31b-it",
				messages: [{ role: "user", content: "Who won the race?" }],
				tools: [{ type: "web_search" }],
				stream: true,
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Answer");
		expect(rounds).toBe(2);

		const lines = error.mock.calls.filter(
			([event]) => event === "gateway_content_filter_error",
		);
		expect(lines).toHaveLength(1);
		expect(lines[0]![1]).toMatchObject({ outcome: { openai: "failed" } });
	});
});
