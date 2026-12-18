import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { createOutputGuardrail } from "@/chat/tools/output-guardrail.js";
import { waitForPendingWork } from "@/lib/pending-work.js";
import { setResponsesStorageForTesting } from "@/responses/tools/response-storage.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	sdkToken,
	seedGatewaySdkSession,
} from "@/test-utils/gateway-sdk-session.js";
import { inferencePaths } from "@/test-utils/gateway-security-paths.js";
import { MemoryResponsesStorage } from "@/test-utils/memory-responses-storage.js";
import { mockOpenAIServer } from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { storageRedisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

vi.mock("@llmgateway/shared/url-safety-node", async (original) => ({
	...(await original<Record<string, unknown>>()),
	fetchSafeUserUrl: vi.fn(),
}));

const hook = vi.mocked(fetchSafeUserUrl);
const webhookUrl = "https://policy.example.com/verdict";
const model = "openai/gpt-4o-mini";
const marker = "orchid@example.com";
const headers = {
	Authorization: "Bearer test-token",
	"Content-Type": "application/json",
	"x-debug": "true",
	"x-forwarded-for": "192.0.2.5",
};
const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
const bodyLimit = 4 * 1024 * 1024;

function request(
	stream = false,
	options: Record<string, unknown> = {},
	signal?: AbortSignal,
	token?: string,
) {
	return app.request("/v1/chat/completions", {
		method: "POST",
		signal,
		headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
		body: JSON.stringify({
			model,
			stream,
			messages: [
				{ role: "system", content: "private instructions" },
				{ role: "user", content: "say hello" },
			],
			...options,
		}),
	});
}

function completion(content: string, extra = {}) {
	return Response.json({
		id: "chatcmpl-test",
		object: "chat.completion",
		model,
		usage,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content, ...extra },
				finish_reason: "stop",
			},
		],
	});
}

function chunks(...parts: string[]) {
	const events = [
		...parts.map((content) => ({
			choices: [{ index: 0, delta: { content }, finish_reason: null }],
		})),
		{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
	];
	return new Response(
		events
			.map(
				(event) =>
					`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", model, ...event })}\n\n`,
			)
			.join("") + "data: [DONE]\n\n",
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

describe("enterprise output screening", () => {
	const harness = createGatewayApiTestHarness();
	beforeEach(async () => {
		await harness.setOrganizationPlan("enterprise");
		await db.insert(tables.apiKey).values({
			id: "key-id",
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
			...hashApiKeyForStorage("test-token"),
		});
		await db.insert(tables.providerKey).values({
			id: "provider-id",
			provider: "openai",
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...encryptProviderKeyForStorage(
				"test-provider-token",
				"provider-id",
				"org-id",
			),
		});
	});
	afterEach(async () => {
		await waitForPendingWork(5000);
		setResponsesStorageForTesting(undefined);
		hook.mockReset();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	async function enable(url?: string) {
		await db.insert(tables.guardrailConfig).values({
			organizationId: "org-id",
			outputScreening: { enabled: true, webhookUrl: url },
		});
	}
	async function blockTerm(term: string) {
		await db.insert(tables.guardrailRule).values({
			organizationId: "org-id",
			type: "blocked_terms",
			name: "Restricted output",
			config: {
				type: "blocked_terms",
				terms: [term],
				caseSensitive: false,
				matchType: "contains",
			},
			action: "block",
		});
	}
	async function events() {
		await waitForPendingWork(5000);
		return await db.query.guardrailViolation.findMany();
	}
	test.each(["request", "web search"])(
		"keeps %s rejections payload-free with retention and debug",
		async (kind) => {
			await enable(webhookUrl);
			if (kind === "request") {
				await blockTerm("say hello");
			}
			const upstream = vi.spyOn(mockOpenAIServer, "fetch");
			const res = await request(false, {
				web_search: kind === "web search",
				tools: [
					{
						type: "function",
						function: { name: "private_tool", description: marker },
					},
				],
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("content_policy_violation");
			expect(upstream).not.toHaveBeenCalled();
			const [log] = await waitForLogs();
			expect(log).toMatchObject({
				messages: null,
				tools: null,
				rawRequest: null,
				rawResponse: null,
			});
			expect(JSON.stringify(log)).not.toMatch(
				/private instructions|say hello|private_tool|orchid/,
			);
		},
	);
	test.each([true, false])(
		"bills complete events before stream overflow (reported %s)",
		async (reported) => {
			await enable(webhookUrl);
			const event = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: marker } }], usage: reported ? usage : undefined })}\n\n`;
			const prefix = ":".padEnd(bodyLimit - event.length - 3) + "\n\n" + event;
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
				() =>
					new Response(prefix + "data: [DONE]\n\n", {
						headers: { "Content-Type": "text/event-stream" },
					}),
			);
			const raw = await (await request(true)).text();
			expect(raw).toContain("content_policy_violation");
			expect(raw).not.toContain(marker);
			expect(hook).not.toHaveBeenCalled();
			const logs = await waitForLogs();
			expect(logs).toHaveLength(1);
			expect(Number(logs[0].completionTokens)).toBe(
				reported ? 20 : Math.ceil(marker.length / 4),
			);
		},
	);
	test.each([
		[",", true],
		[',"more":', false],
	] as const)(
		"keeps billing fields when JSON ends at %s",
		async (cut, reported) => {
			await enable(webhookUrl);
			const partial = JSON.stringify({
				usage: reported ? usage : undefined,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: marker },
						finish_reason: "stop",
					},
				],
			}).slice(0, -1);
			const prefix = partial.padEnd(bodyLimit - cut.length) + cut;
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
				() =>
					new Response(prefix + (cut === "," ? '"more":1}' : "1}"), {
						headers: { "Content-Type": "application/json" },
					}),
			);
			const raw = await (await request()).text();
			expect(raw).toContain("content_policy_violation");
			expect(raw).not.toContain(marker);
			expect(hook).not.toHaveBeenCalled();
			const [log] = await waitForLogs();
			expect(Number(log.completionTokens)).toBe(
				reported ? 20 : Math.ceil(marker.length / 4),
			);
		},
	);
	test.each([true, false])(
		"blocks oversized provider bodies and bills once (usage available %s)",
		async (reported) => {
			await enable(webhookUrl);
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
				Response.json({
					usage: reported ? usage : undefined,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: marker },
							finish_reason: "stop",
						},
					],
					auxiliary: "x".repeat(4 * 1024 * 1024),
				}),
			);
			const res = await request();
			expect(res.status).toBe(400);
			const body = await res.text();
			expect(body).toContain("content_policy_violation");
			expect(body).not.toContain(marker);
			expect(hook).not.toHaveBeenCalled();
			const logs = await waitForLogs();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				errorCategory: "guardrail",
				hasError: true,
				canceled: false,
			});
			expect(Number(logs[0].cost)).toBeGreaterThan(0);
			expect(Number(logs[0].completionTokens)).toBe(
				reported ? 20 : Math.ceil(marker.length / 4),
			);
			expect(await events()).toMatchObject([
				{ actionTaken: "blocked", logId: logs[0].id },
			]);
		},
	);
	test.each([false, true])(
		"sanitizes final provider errors without a policy veto (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
				Response.json(
					{ error: { message: marker, type: marker } },
					{ status: 503 },
				),
			);
			const res = await request(stream);
			expect(res.status).toBe(stream ? 200 : 500);
			const raw = await res.text();
			expect(raw).toContain("upstream_error");
			expect(raw).not.toMatch(/orchid|content_policy_violation/);
			if (stream) {
				expect(raw.match(/\[DONE\]/g)).toHaveLength(1);
			}
			expect(hook).not.toHaveBeenCalled();
			const logs = await waitForLogs();
			expect(logs.at(-1)).toMatchObject({
				hasError: true,
				finishReason: "upstream_error",
				errorDetails: { statusCode: 503 },
			});
			expect(JSON.stringify(logs)).not.toContain(marker);
			expect(await events()).toHaveLength(0);
		},
	);
	test.each([false, true])(
		"keeps provider content filters distinct from policy vetoes (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
				Response.json(
					{
						error: {
							code: "content_filter",
							message: `ResponsibleAIPolicyViolation ${marker}`,
						},
					},
					{ status: 400 },
				),
			);
			const res = await request(stream);
			expect(res.status).toBe(200);
			const raw = await res.text();
			expect(raw).toContain('"finish_reason":"content_filter"');
			expect(raw).not.toMatch(/orchid|content_policy_violation/);
			expect(hook).not.toHaveBeenCalled();
			expect(await events()).toHaveLength(0);
		},
	);
	test("preserves a provider filter in the first SSE event", async () => {
		await enable(webhookUrl);
		const error = {
			code: "content_filter",
			message: `ResponsibleAIPolicyViolation ${marker}`,
		};
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
			() =>
				new Response(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				}),
		);
		const res = await request(true);
		const raw = await res.text();
		expect(raw).toContain('"finish_reason":"content_filter"');
		expect(raw).not.toMatch(/orchid|content_policy_violation|upstream_error/);
		expect(raw.match(/\[DONE\]/g)).toHaveLength(1);
		expect(hook).not.toHaveBeenCalled();
		expect(await events()).toHaveLength(0);
	});
	test.each([false, true])(
		"reports empty completions as upstream failures (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
				stream
					? new Response(
							'data: {"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n',
							{ headers: { "Content-Type": "text/event-stream" } },
						)
					: Response.json({
							choices: [
								{
									index: 0,
									message: { role: "assistant", content: null },
									finish_reason: "error",
								},
							],
						}),
			);
			const res = await request(stream);
			expect(res.status).toBe(stream ? 200 : 502);
			const raw = await res.text();
			expect(raw).toContain("upstream_error");
			expect(raw).not.toContain("content_policy_violation");
			expect(hook).not.toHaveBeenCalled();
			expect(await events()).toHaveLength(0);
		},
	);
	test("does not audit a client disconnect while buffering a stream", async () => {
		await enable(webhookUrl);
		const client = new AbortController();
		const upstream = vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"choices":[{"index":0,"delta":{"content":"withheld"}}]}\n\n',
								),
							);
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
		const res = await request(true, {}, client.signal);
		await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
		client.abort();
		const raw = await res.text();
		expect(raw).toContain("canceled");
		expect(raw).not.toMatch(/withheld|content_policy_violation/);
		expect(hook).not.toHaveBeenCalled();
		const [log] = await waitForLogs();
		expect(log).toMatchObject({
			canceled: true,
			unifiedFinishReason: "canceled",
		});
		expect(await events()).toHaveLength(0);
	});
	test.each([
		[false, false],
		[true, false],
		[true, true],
	])(
		"preserves stalled provider body timeouts (stream %s, preamble %s)",
		async (stream, preamble) => {
			await enable(webhookUrl);
			vi.stubEnv(stream ? "AI_STREAMING_TIMEOUT_MS" : "AI_TIMEOUT_MS", "500");
			const cancel = vi.fn();
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(
				() =>
					new Response(
						new ReadableStream({
							start(controller) {
								const data = {
									choices: [{ index: 0, delta: { content: marker } }],
								};
								controller.enqueue(
									new TextEncoder().encode(
										preamble
											? ": waiting\n\n"
											: stream
												? `data: ${JSON.stringify(data)}\n\n`
												: JSON.stringify(data),
									),
								);
							},
							cancel,
						}),
						{
							headers: {
								"Content-Type": stream
									? "text/event-stream"
									: "application/json",
							},
						},
					),
			);
			const res = await request(stream);
			expect(res.status).toBe(stream ? 200 : 504);
			const raw = await res.text();
			expect(raw).toContain('"type":"upstream_timeout"');
			expect(raw).toContain('"code":"timeout"');
			expect(raw).not.toMatch(/orchid|content_policy_violation/);
			await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
			const [log] = await waitForLogs();
			expect(log).toMatchObject({
				hasError: true,
				finishReason: "upstream_error",
				canceled: false,
			});
			expect(Number(log.cost)).toBe(0);
			expect(await events()).toHaveLength(0);
		},
		15000,
	);
	test.each([false, true])(
		"keeps usage on client cancellation during the verdict (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			const client = new AbortController();
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
				stream ? chunks("withheld") : completion("withheld"),
			);
			hook.mockImplementationOnce(() => {
				client.abort();
				return new Promise(() => {});
			});
			const res = await request(stream, {}, client.signal);
			expect(res.status).toBe(stream ? 200 : 400);
			const raw = await res.text();
			expect(raw).not.toMatch(/withheld|content_policy_violation/);
			expect(raw).toContain("canceled");
			expect(hook).toHaveBeenCalledOnce();
			const logs = await waitForLogs();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				hasError: false,
				canceled: true,
				unifiedFinishReason: "canceled",
			});
			expect(Number(logs[0].completionTokens)).toBe(20);
			expect(Number(logs[0].cost)).toBeGreaterThan(0);
			expect(await events()).toHaveLength(0);
		},
	);
	test("keeps the provider reply untouched by default", async () => {
		await db
			.insert(tables.guardrailConfig)
			.values({ organizationId: "org-id" });
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
			completion(marker),
		);
		expect((await (await request()).json()).choices[0].message.content).toBe(
			marker,
		);
	});
	test("ignores a dormant webhook without the entitlement", async () => {
		await harness.setOrganizationPlan("pro");
		await enable(webhookUrl);
		const res = await request();
		expect(res.status).toBe(200);
		expect(hook).not.toHaveBeenCalled();
	});
	test("allows safe text, redacts all choices and never retains raw copies", async () => {
		await enable();
		const provider = vi.spyOn(mockOpenAIServer, "fetch");
		provider.mockImplementationOnce(() =>
			Response.json({
				id: marker,
				model,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "clean", reasoning: marker },
						finish_reason: "stop",
						logprobs: { text: marker },
					},
					{
						index: 1,
						message: {
							role: "assistant",
							content: `Mail ${marker}`,
							annotations: [{ text: marker }],
						},
						finish_reason: "stop",
					},
				],
				usage: { ...usage, auxiliary: marker },
				debug: marker,
			}),
		);
		const res = await request(false, { n: 2 });
		expect(res.status).toBe(200);
		const reply = await res.json();
		expect(reply.choices[0].message.content).toBe("clean");
		expect(reply.choices[1].message.content).toBe("Mail [EMAIL_REDACTED]");
		expect(JSON.stringify(reply)).not.toContain(marker);
		expect(reply.usage).toMatchObject({
			...usage,
			cost_details: {
				total_cost: reply.usage.cost,
				input_cost: expect.any(Number),
				output_cost: expect.any(Number),
			},
		});
		const [log] = await waitForLogs();
		expect(log.hasError).toBe(false);
		expect(Number(log.completionTokens)).toBe(20);
		expect(Number(log.cost)).toBeGreaterThan(0);
		expect(JSON.stringify(log)).not.toContain(marker);
		await waitForPendingWork(5000);
		const event = await db.query.guardrailViolation.findFirst();
		expect(event).toMatchObject({
			actionTaken: "redacted",
			matchedContent: null,
			matchedPattern: null,
			logId: log.id,
		});
	});
	test.each([false, true])(
		"blocks a term split across events, keeps usage (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			await blockTerm("violet-flag");
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
				stream
					? chunks("prefix violet-", "flag suffix")
					: completion("prefix violet-flag suffix"),
			);
			const res = await request(stream);
			expect(res.status).toBe(stream ? 200 : 400);
			const raw = await res.text();
			expect(raw).toContain("content_policy_violation");
			expect(raw).not.toMatch(/prefix|violet|suffix/);
			if (stream) {
				expect(raw.match(/\[DONE\]/g)).toHaveLength(1);
			}
			expect(hook).not.toHaveBeenCalled();
			const [log] = await waitForLogs();
			expect(log).toMatchObject({
				hasError: true,
				errorCategory: "guardrail",
				unifiedFinishReason: "client_error",
				errorDetails: { statusCode: 400 },
			});
			expect(Number(log.completionTokens)).toBe(20);
			expect(Number(log.cost)).toBeGreaterThan(0);
			expect(JSON.stringify(log)).not.toContain("violet");
		},
	);
	test.each([false, true])(
		"records a webhook veto once without losing provider usage (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			const provider = vi
				.spyOn(mockOpenAIServer, "fetch")
				.mockImplementation(() =>
					stream
						? chunks("Mail orchid@", "example.com")
						: completion(`Mail ${marker}`),
				);
			hook.mockResolvedValueOnce(Response.json({ verdict: "block" }));
			const response = await request(stream);
			const body = await response.text();
			expect(body).toContain("content_policy_violation");
			expect(body).not.toMatch(/Mail|orchid|example\.com/);
			expect(provider).toHaveBeenCalledOnce();
			expect(hook).toHaveBeenCalledOnce();
			expect(JSON.parse(String(hook.mock.calls[0][1]?.body))).toEqual({
				stage: "output",
				choices: ["Mail [EMAIL_REDACTED]"],
			});
			const logs = await waitForLogs();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				hasError: true,
				errorCategory: "guardrail",
				unifiedFinishReason: "client_error",
				errorDetails: { statusCode: 400 },
			});
			expect(Number(logs[0].completionTokens)).toBe(20);
			expect(Number(logs[0].cost)).toBeGreaterThan(0);
			expect(JSON.stringify(logs)).not.toContain(marker);
			await waitForPendingWork(5000);
			expect(
				await db.query.guardrailViolation.findMany({
					where: { actionTaken: { eq: "blocked" } },
				}),
			).toMatchObject([{ logId: logs[0].id, category: "output:webhook" }]);
		},
	);
	test("screens the joined SSE before any delivery and sends only redacted choices to the webhook", async () => {
		await enable(webhookUrl);
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
			chunks("Mail orchid@", "example.com"),
		);
		let release!: (response: Response) => void;
		const verdict = new Promise<Response>((resolve) => {
			release = resolve;
		});
		hook.mockReturnValueOnce(verdict);
		const res = await request(true);
		let received = false;
		const reader = res.body!.getReader();
		const first = reader.read().then((result) => {
			received = true;
			return result;
		});
		await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce(), {
			timeout: 3000,
		});
		expect(received).toBe(false);
		const [, init] = hook.mock.calls[0];
		expect(init?.headers).toEqual({
			"Content-Type": "application/json",
			Accept: "application/json",
		});
		expect(JSON.parse(String(init?.body))).toEqual({
			stage: "output",
			choices: ["Mail [EMAIL_REDACTED]"],
		});
		expect(init?.redirect).toBe("error");
		release(Response.json({ verdict: "allow" }));
		const decoder = new TextDecoder();
		let raw = "";
		let chunk = await first;
		while (!chunk.done) {
			raw += decoder.decode(chunk.value, { stream: true });
			chunk = await reader.read();
		}
		raw += decoder.decode();
		reader.releaseLock();
		expect(raw).toContain("[EMAIL_REDACTED]");
		expect(raw).not.toMatch(/orchid|example\.com/);
		expect(raw).toContain('"completion_tokens":20');
		expect(raw).toContain('"upstream_inference_cost":');
		expect(raw.match(/\[DONE\]/g)).toHaveLength(1);
		expect((await waitForLogs())[0].hasError).toBe(false);
	});
	test("stops tools rather than leaking arguments", async () => {
		await enable(webhookUrl);
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
			completion("ok", {
				tool_calls: [
					{
						id: "call-1",
						type: "function",
						function: {
							name: "send",
							arguments: JSON.stringify({ email: marker }),
						},
					},
				],
			}),
		);
		const res = await request();
		expect(res.status).toBe(400);
		expect(await res.text()).not.toContain(marker);
		expect(hook).not.toHaveBeenCalled();
		expect((await waitForLogs())[0].toolResults).toBeNull();
	});
	test.each([false, true])(
		"fails closed above the text cap (stream %s)",
		async (stream) => {
			await enable(webhookUrl);
			const content = "secret-prefix" + "x".repeat(65536);
			vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
				stream ? chunks(content) : completion(content),
			);
			const raw = await (await request(stream)).text();
			expect(raw).toContain("content_policy_violation");
			expect(raw).not.toContain("secret-prefix");
			expect(hook).not.toHaveBeenCalled();
		},
	);
	test("accepts exactly 16,384 data frames plus one terminator", async () => {
		const guard = () =>
			createOutputGuardrail(
				{ enabled: true, screen: async (text) => ({ text, violations: [] }) },
				{
					organizationId: "org-id",
					projectId: "project-id",
					apiKeyId: "key-id",
					logId: "log-id",
					model,
					signal: new AbortController().signal,
					metadata: () => ({}),
				},
			);
		const data = JSON.stringify({
			choices: [{ index: 0, delta: { content: "a" } }],
		});
		for (const [count, tail, expected] of [
			[16384, [], "allowed"],
			[16385, [], "blocked"],
			[1, ["[DONE]"], "blocked"],
			[1, [data], "blocked"],
		] as const) {
			const collector = guard();
			for (let i = 0; i < count; i++) {
				collector.collect({ data });
			}
			collector.collect({ data: "[DONE]" });
			for (const extra of tail) {
				collector.collect({ data: extra });
			}
			expect(
				await collector.screenStream({
					canceled: false,
					failure: null,
					unsupported: false,
				}),
			).toBe(expected);
		}
	});
	test("ignores blank regex terms but enforces nonblank patterns", async () => {
		await enable();
		await db.insert(tables.guardrailRule).values({
			organizationId: "org-id",
			type: "blocked_terms",
			name: "Regex terms",
			config: {
				type: "blocked_terms",
				terms: ["", "  ", "secret-\\d+"],
				caseSensitive: false,
				matchType: "regex",
			},
			action: "block",
		});
		vi.spyOn(mockOpenAIServer, "fetch")
			.mockImplementationOnce(() => completion("clean"))
			.mockImplementationOnce(() => completion("secret-123"));
		expect((await request()).status).toBe(200);
		expect((await request()).status).toBe(400);
	});
	test("reads project screening and rule changes without clearing caches", async () => {
		await db.insert(tables.guardrailConfig).values({
			organizationId: "org-id",
			projectId: "project-id",
			inheritOrganization: false,
		});
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
			completion(marker),
		);
		expect(await (await request()).text()).toContain(marker);
		await db
			.update(tables.guardrailConfig)
			.set({ outputScreening: { enabled: true } })
			.where(eq(tables.guardrailConfig.projectId, "project-id"));
		expect(await (await request()).text()).toContain("[EMAIL_REDACTED]");
		await db.insert(tables.guardrailRule).values({
			organizationId: "org-id",
			projectId: "project-id",
			type: "blocked_terms",
			name: "Invalid regex",
			config: {
				type: "blocked_terms",
				terms: ["", "["],
				caseSensitive: false,
				matchType: "regex",
			},
			action: "block",
		});
		expect(await (await request()).text()).toContain(
			"content_policy_violation",
		);
	});
	test("rejects a veto and checks again instead of serving a cached allow", async () => {
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		const reads = vi.spyOn(storageRedisClient, "get");
		const first = await request();
		expect(first.status).toBe(200);
		const raw = await first.text();
		expect(raw).toContain("Hello!");
		const key = reads.mock.calls.find(([name]) =>
			String(name).startsWith("project-id:"),
		)?.[0];
		if (!key) {
			throw new Error("Missing response cache lookup");
		}
		// Cache writes are disabled under NODE_ENV=test. Prime the actual lookup key.
		await storageRedisClient.set(key, raw, "EX", 60);
		try {
			const replay = await request();
			expect(replay.headers.get("x-llmgateway-cache")).toBe("HIT");
			await enable(webhookUrl);
			hook.mockResolvedValueOnce(Response.json({ verdict: "block" }));
			const guarded = await request();
			expect(guarded.status).toBe(400);
			expect(guarded.headers.get("x-llmgateway-cache")).toBeNull();
			expect(await guarded.text()).not.toContain("Hello!");
			expect(hook).toHaveBeenCalledOnce();
		} finally {
			await storageRedisClient.del(key);
		}
	});
	test("refuses an unsafe stored endpoint before dispatch", async () => {
		await enable("https://127.0.0.1/verdict");
		expect((await request()).status).toBe(400);
		expect(hook).not.toHaveBeenCalled();
	});
	test("does not export text or call the provider for an incompatible retention setting", async () => {
		await enable(webhookUrl);
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		const upstream = vi.spyOn(mockOpenAIServer, "fetch");
		expect((await request()).status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
		expect(hook).not.toHaveBeenCalled();
	});
	test("applies local rules without retention", async () => {
		await enable();
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
			completion(marker),
		);
		const res = await request();
		expect((await res.json()).choices[0].message.content).toBe(
			"[EMAIL_REDACTED]",
		);
		expect((await waitForLogs())[0].content).toBeNull();
	});
	test.each(["invalid", "large", "http", "error"])(
		"fails closed on %s verdict without echoing details",
		async (kind) => {
			await enable(webhookUrl);
			if (kind === "error") {
				hook.mockRejectedValueOnce(new Error(marker));
			} else {
				const body = JSON.stringify(
					kind === "invalid"
						? { verdict: "allow", unsafe: marker }
						: { verdict: "allow" },
				);
				hook.mockResolvedValueOnce(
					new Response(kind === "large" ? body.padEnd(1025) : body, {
						status: kind === "http" ? 503 : 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
			}
			const res = await request();
			expect(res.status).toBe(400);
			expect(await res.text()).not.toMatch(/Hello|orchid|policy\.example/);
		},
	);
	test("bounds verdict headers and cancels a stalled HTTP body", async () => {
		await enable(webhookUrl);
		const forward = mockOpenAIServer.fetch.bind(mockOpenAIServer);
		const cancel = vi.fn();
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation((req, ...rest) => {
			if (new URL(req.url).pathname !== "/verdict") {
				return forward(req, ...rest);
			}
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("{"));
					},
					cancel,
				}),
				{ headers: { "Content-Type": "application/json" } },
			);
		});
		hook
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockImplementationOnce(async (_, init) => {
				const response = await fetch(`${harness.mockServerUrl}/verdict`, init);
				global.gc?.();
				return response;
			});
		const stream = await (await request(true)).text();
		expect(stream).toContain("content_policy_violation");
		expect(stream).not.toContain("Hello!");
		expect((await waitForLogs())[0]).toMatchObject({
			hasError: true,
			errorCategory: "guardrail",
		});
		expect(hook.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect((await request()).status).toBe(400);
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
	}, 15_000);
	test.each(["expired developer key", "expired session", "active session"])(
		"rechecks the credential before export: %s",
		async (kind) => {
			await enable(webhookUrl);
			const session = kind !== "expired developer key";
			if (session) {
				vi.stubEnv("LLM_OPENAI_API_KEY", "test-token");
				vi.stubEnv("LLM_OPENAI_BASE_URL", harness.mockServerUrl);
				await seedGatewaySdkSession();
				await db
					.update(tables.wallet)
					.set({ mode: "live" })
					.where(eq(tables.wallet.id, "sdk-wallet"));
			}
			const provider = vi
				.spyOn(mockOpenAIServer, "fetch")
				.mockImplementationOnce(async () => {
					const expiresAt = new Date(Date.now() - 1000);
					if (kind === "active session") {
						return completion("allowed");
					}
					if (session) {
						await db
							.update(tables.endUserSession)
							.set({ expiresAt })
							.where(eq(tables.endUserSession.id, "sdk-session"));
					} else {
						await db
							.update(tables.apiKey)
							.set({ expiresAt })
							.where(eq(tables.apiKey.id, "key-id"));
					}
					return completion("withheld");
				});
			hook.mockResolvedValueOnce(Response.json({ verdict: "allow" }));
			const result = await request(
				false,
				{},
				undefined,
				session ? sdkToken : undefined,
			);
			const raw = await result.text();
			expect(raw).toContain(
				kind === "active session" ? "allowed" : "content_policy_violation",
			);
			expect(provider).toHaveBeenCalledOnce();
			if (kind === "active session") {
				expect(hook).toHaveBeenCalledOnce();
				return;
			}
			expect(hook).not.toHaveBeenCalled();
		},
	);
	test("rechecks effective retention immediately before sending to a webhook", async () => {
		await enable(webhookUrl);
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(async () => {
			await db
				.update(tables.apiKey)
				.set({
					providerCompliancePolicy: { enabled: true, zeroDataRetention: true },
				})
				.where(eq(tables.apiKey.id, "key-id"));
			return completion("withheld");
		});
		expect((await request()).status).toBe(400);
		expect(hook).not.toHaveBeenCalled();
	});
	test("supports a whole-reply redaction verdict", async () => {
		await enable(webhookUrl);
		hook.mockResolvedValueOnce(Response.json({ verdict: "redact" }));
		const body = await (await request(true)).text();
		expect(body).toContain("[REDACTED]");
		expect(body).not.toContain("Hello!");
	});
	test.each(
		inferencePaths.filter(
			({ path }) =>
				path.includes("/ai/language-model") || path === "/v1/responses/compact",
		),
	)("withholds blocked text on $path", async ({ path, body }) => {
		await enable();
		await blockTerm("violet-flag");
		const provider = vi
			.spyOn(mockOpenAIServer, "fetch")
			.mockImplementation(() => completion("violet-flag"));
		const res = await app.request(path, {
			method: "POST",
			headers: { ...headers, "ai-language-model-id": model },
			body: JSON.stringify({ ...body, model }),
		});
		expect(provider).toHaveBeenCalled();
		expect(res.status).toBe(400);
		expect(await res.text()).not.toContain("violet-flag");
	});
	test("stores only screened Responses output and never stores a vetoed completion", async () => {
		await enable(webhookUrl);
		const storage = new MemoryResponsesStorage();
		setResponsesStorageForTesting(storage);
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementation(() =>
			completion(marker, { reasoning: marker }),
		);
		hook
			.mockResolvedValueOnce(Response.json({ verdict: "block" }))
			.mockResolvedValueOnce(Response.json({ verdict: "allow" }));
		const respond = () =>
			app.request("/v1/responses", {
				method: "POST",
				headers,
				body: JSON.stringify({ model, input: "say hello", store: true }),
			});
		expect((await respond()).status).toBe(400);
		expect(storage.writes).toBe(0);
		const allowed = await respond();
		expect(allowed.status).toBe(200);
		const result = await allowed.json();
		expect(JSON.stringify(result)).not.toContain(marker);
		const stored = await app.request(`/v1/responses/${result.id}`, { headers });
		expect(stored.status).toBe(200);
		const body = await stored.text();
		expect(body).toContain("[EMAIL_REDACTED]");
		expect(body).not.toContain(marker);
	});
	test("applies the project override to the Messages adapter", async () => {
		await enable(webhookUrl);
		await db.insert(tables.guardrailConfig).values({
			organizationId: "org-id",
			projectId: "project-id",
			inheritOrganization: false,
			outputScreening: { enabled: true },
		});
		vi.spyOn(mockOpenAIServer, "fetch").mockImplementationOnce(() =>
			completion(marker),
		);
		const res = await app.request("/v1/messages", {
			method: "POST",
			headers,
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: "hello" }],
				max_tokens: 128,
			}),
		});
		expect(res.status).toBe(200);
		const raw = await res.text();
		expect(raw).toContain("[EMAIL_REDACTED]");
		expect(raw).not.toContain(marker);
		expect(hook).not.toHaveBeenCalled();
	});
});
