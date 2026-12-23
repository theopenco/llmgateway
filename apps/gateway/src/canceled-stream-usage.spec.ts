import { createServer } from "node:http";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

import type { Server } from "node:http";

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

describe("usage of a canceled stream", () => {
	createGatewayApiTestHarness();
	let upstream: Server;
	let upstreamUrl = "";
	// Events of the next upstream reply; a number is a pause in ms.
	let events: unknown[] = [];
	let sent = () => {};

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			req.resume();
			res.writeHead(200, { "content-type": "text/event-stream" });
			void (async () => {
				for (const event of events) {
					if (typeof event === "number") {
						await wait(event);
					} else {
						res.write(`data: ${JSON.stringify(event)}\n\n`);
					}
				}
				await wait(150);
				sent();
			})();
		});
		await new Promise<void>((resolve) => {
			upstream.listen(0, "127.0.0.1", resolve);
		});
		const address = upstream.address();
		if (!address || typeof address === "string") {
			throw new Error("expected a TCP address");
		}
		upstreamUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(() => {
		upstream.closeAllConnections();
		upstream.close();
	});

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id-canceled",
			...hashApiKeyForStorage("real-token-canceled"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		for (const provider of ["anthropic", "openai", "google-ai-studio"]) {
			const id = `canceled-${provider}`;
			await db.insert(tables.providerKey).values({
				id,
				...encryptProviderKeyForStorage("test-key", id, "org-id"),
				provider,
				organizationId: "org-id",
				baseUrl: upstreamUrl,
			});
		}
	});

	// Sends the events, leaves while the stream is still open, returns the log.
	async function cancelAfter(
		upstreamEvents: unknown[],
		body: Record<string, unknown>,
		readLate = false,
	) {
		events = upstreamEvents;
		const allSent = new Promise<void>((resolve) => {
			sent = resolve;
		});
		const abort = new AbortController();
		const res = await app.request("/v1/chat/completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-canceled",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({
				stream: true,
				messages: [{ role: "user", content: "hello" }],
				...body,
			}),
			signal: abort.signal,
		});
		const read = () => res.text().catch(() => "");
		const text = readLate ? null : read();
		await allSent;
		abort.abort();
		await (text ?? read());
		const logs = await waitForLogs(1);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			finishReason: "canceled",
			canceled: true,
			hasError: false,
		});
		return logs[0];
	}

	describe("Anthropic", () => {
		const claude = { model: "anthropic/claude-opus-4-8" };
		const start = {
			type: "message_start",
			message: {
				id: "msg_1",
				usage: {
					input_tokens: 5,
					cache_read_input_tokens: 100_000,
					cache_creation_input_tokens: 2000,
					cache_creation: {
						ephemeral_5m_input_tokens: 500,
						ephemeral_1h_input_tokens: 1500,
					},
					output_tokens: 1,
				},
			},
		};
		const block = (type: string, extra: Record<string, unknown> = {}) => ({
			type: "content_block_start",
			index: 0,
			content_block: { type, ...extra },
		});
		const delta = (value: Record<string, unknown>) => ({
			type: "content_block_delta",
			index: 0,
			delta: value,
		});
		const longText = "word".repeat(1000);
		const text = delta({ type: "text_delta", text: longText });
		const finalUsage = {
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 40 },
		};

		test.each<[string, unknown[], number]>([
			["an opened text block", [block("text", { text: "" })], 1],
			["delivered text", [block("text", { text: "" }), text], 1000],
			[
				"delivered thinking",
				[
					block("thinking", { thinking: "" }),
					delta({ type: "thinking_delta", thinking: longText }),
				],
				1000,
			],
			[
				"a delivered tool call",
				[
					block("tool_use", { id: "toolu_1", name: "save", input: {} }),
					delta({ type: "input_json_delta", partial_json: longText }),
				],
				1001,
			],
			["the final usage", [block("text", { text: "" }), text, finalUsage], 40],
		])("bills %s and the cached prompt", async (_name, upstream, output) => {
			const log = await cancelAfter([start, ...upstream], claude);
			expect(log).toMatchObject({
				promptTokens: "102005",
				completionTokens: String(output),
				totalTokens: String(102_005 + output),
				cachedTokens: "100000",
				cacheWriteTokens: "2000",
			});
			expect(log.cachedInputCost).toBeCloseTo(0.05, 10);
			expect(log.cacheWriteInputCost).toBeCloseTo(0.018125, 10);
			const outputCost = output * 2.5e-5;
			expect(log.cost).toBeCloseTo(0.06815 + outputCost, 10);
		});

		test("bills received final usage while the client reads slowly", async () => {
			const log = await cancelAfter(
				[start, block("text", { text: "" }), text, 100, text, 100, finalUsage],
				claude,
				true,
			);
			expect(log.completionTokens).toBe("40");
		});
	});

	describe("a count sent along with the output", () => {
		// 4,000 characters, estimated at 1,000 tokens.
		const longText = "x".repeat(4000);
		const gemini = (part: Record<string, unknown>, usage?: unknown) => ({
			candidates: [{ content: { role: "model", parts: [part] } }],
			...(usage ? { usageMetadata: usage } : {}),
		});
		const geminiUsage = (output: number, toolUse?: number) => ({
			promptTokenCount: 5000,
			cachedContentTokenCount: 4000,
			candidatesTokenCount: output,
			...(toolUse ? { toolUsePromptTokenCount: toolUse } : {}),
			totalTokenCount: 5000 + output + (toolUse ?? 0),
		});

		test.each<[string, unknown[], number, number]>([
			[
				"covers the text of its own event",
				[gemini({ text: longText }, geminiUsage(700))],
				700,
				5700,
			],
			[
				"is raised by the estimate of later text only",
				[
					gemini({ text: longText }, geminiUsage(700)),
					gemini({ text: longText }),
				],
				1700,
				6700,
			],
			[
				"keeps separate tool-use tokens in the total",
				[
					gemini({ text: longText }, geminiUsage(700, 100)),
					gemini({ text: longText }),
				],
				1700,
				6800,
			],
			[
				"is raised by a later tool call",
				[
					gemini({ text: longText }, geminiUsage(700)),
					gemini({ functionCall: { name: "save", args: { a: longText } } }),
				],
				// The name and {"a":"…"}.
				1703,
				6703,
			],
			[
				"is no count when it is zero",
				[gemini({ text: longText }, geminiUsage(0, 100))],
				1000,
				6100,
			],
			[
				"stays when a zero follows",
				[
					gemini({ text: longText }, geminiUsage(700)),
					gemini({ text: longText }, geminiUsage(0)),
				],
				1700,
				6700,
			],
		])("%s", async (_name, upstream, output, total) => {
			const log = await cancelAfter(upstream, {
				model: "google-ai-studio/gemini-3.6-flash",
			});
			expect(log).toMatchObject({
				promptTokens: "5000",
				completionTokens: String(output),
				totalTokens: String(total),
				cachedTokens: "4000",
			});
		});

		const chunk = (
			delta: Record<string, unknown>,
			output?: number,
			index = 0,
		) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "grok",
			choices: [{ index, delta, finish_reason: null }],
			...(output === undefined
				? {}
				: {
						usage: {
							prompt_tokens: 1000,
							completion_tokens: output,
							total_tokens: 1000 + output,
						},
					}),
		});

		test.each<[string, unknown[], Record<string, unknown>, number]>([
			[
				"every chunk",
				[chunk({ content: longText }, 700), chunk({ content: longText }, 1400)],
				{},
				1400,
			],
			[
				"a chunk before more text and reasoning",
				[
					chunk({ content: longText }, 700),
					chunk({ reasoning_content: longText }),
					chunk({ content: longText }),
				],
				{},
				2700,
			],
			[
				"a chunk before a refusal",
				[chunk({ content: longText }, 700), chunk({ refusal: longText })],
				{},
				1700,
			],
			[
				"a chunk of one choice before more text of both",
				[
					chunk({ content: longText }, 700),
					chunk({ content: longText }),
					chunk({ content: longText }, undefined, 1),
				],
				{ n: 2 },
				2700,
			],
			[
				"the last chunk of one choice before more text of the other",
				[
					{
						...chunk({ content: longText }, 700),
						choices: [
							{ index: 0, delta: { content: longText }, finish_reason: "stop" },
						],
					},
					chunk({ content: longText }, undefined, 1),
				],
				{ n: 2 },
				1700,
			],
			[
				"a chunk, up to max_tokens",
				[chunk({ content: longText }, 700), chunk({ content: longText })],
				{ max_tokens: 900 },
				900,
			],
			[
				"a chunk above max_tokens",
				[chunk({ content: longText }, 700), chunk({ content: longText })],
				{ max_tokens: 600 },
				700,
			],
		])("bills a count in %s", async (_name, upstream, body, output) => {
			const log = await cancelAfter(upstream, {
				model: "openai/gpt-4o",
				...body,
			});
			expect(log).toMatchObject({
				promptTokens: "1000",
				completionTokens: String(output),
				totalTokens: String(1000 + output),
			});
			// $2.50 and $10 per million tokens.
			const outputCost = output * 1e-5;
			expect(log.cost).toBeCloseTo(0.0025 + outputCost, 10);
		});
	});

	test.each([
		["the model's output limit", {}, 30_000],
		["the requested max_tokens", { max_tokens: 100 }, 200],
	])("applies %s to each choice", async (_name, limit, output) => {
		const choice = (index: number) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o",
			choices: [
				{ index, delta: { content: "x".repeat(60_000) }, finish_reason: null },
			],
		});
		const log = await cancelAfter([choice(0), choice(1)], {
			model: "openai/gpt-4o",
			n: 2,
			...limit,
		});
		expect(log.completionTokens).toBe(String(output));
	});
});
