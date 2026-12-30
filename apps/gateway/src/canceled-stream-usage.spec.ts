import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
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
	// Ends the reply after its events instead of leaving it open.
	let endStream = false;
	let closed = () => {};

	beforeAll(async () => {
		upstream = createServer((req, res) => {
			req.resume();
			res.on("close", () => closed());
			res.writeHead(200, { "content-type": "text/event-stream" });
			void (async () => {
				for (const event of events) {
					if (typeof event === "number") {
						await wait(event);
					} else {
						res.write(`data: ${JSON.stringify(event)}\n\n`);
					}
				}
				if (endStream) {
					res.end("data: [DONE]\n\n");
					return;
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
		endStream = false;
		await db.insert(tables.apiKey).values({
			id: "token-id-canceled",
			...hashApiKeyForStorage("real-token-canceled"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		for (const provider of ["anthropic", "openai", "google-ai-studio", "xai"]) {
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

	const post = (
		body: Record<string, unknown>,
		signal?: AbortSignal,
		path = "/v1/chat/completions",
	) =>
		app.request(path, {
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
			signal,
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
		const upstreamClosed = new Promise<void>((resolve) => {
			closed = resolve;
		});
		const abort = new AbortController();
		const res = await post(body, abort.signal);
		expect(res.status).toBe(200);
		const read = () => res.text().catch(() => "");
		const text = readLate ? null : read();
		await allSent;
		abort.abort();
		const rest = text ?? read();
		// The provider never ends the stream itself.
		await rest;
		await upstreamClosed;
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

		test.each([
			["the thinking is counted", { thinking_tokens: 30 }, "30", false],
			["the thinking is not counted", undefined, "1000", true],
		])(
			"marks the final usage as estimated unless %s",
			async (_name, details, reasoningTokens, estimatedCost) => {
				const usage = { output_tokens: 1040, output_tokens_details: details };
				const log = await cancelAfter(
					[
						start,
						block("thinking", { thinking: "" }),
						delta({ type: "thinking_delta", thinking: longText }),
						{ ...finalUsage, usage },
					],
					claude,
				);
				expect(log).toMatchObject({
					completionTokens: "1040",
					reasoningTokens,
					estimatedCost,
				});
			},
		);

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

	describe("a count that does not cover the delivered output", () => {
		// 4,000 characters, estimated at 1,000 tokens.
		const longText = "x".repeat(4000);
		const gemini = (parts: unknown[], usage?: Record<string, unknown>) => ({
			candidates: [{ content: { role: "model", parts } }],
			...(usage ? { usageMetadata: { promptTokenCount: 1000, ...usage } } : {}),
		});
		const text = { text: longText };
		const thought = { text: longText, thought: true };
		const call = { functionCall: { name: "save", args: { a: longText } } };

		test.each<[string, unknown[], number]>([
			[
				"later text whose usage has no output count",
				[
					gemini([text], { candidatesTokenCount: 700, totalTokenCount: 1700 }),
					gemini([text], { totalTokenCount: 1000 }),
				],
				1700,
			],
			[
				"text after hidden reasoning",
				[
					gemini([], { thoughtsTokenCount: 600, totalTokenCount: 1600 }),
					gemini([text]),
				],
				1600,
			],
			[
				"text after more hidden reasoning",
				[
					gemini([], { thoughtsTokenCount: 5000, totalTokenCount: 6000 }),
					gemini([text]),
				],
				6000,
			],
			[
				"text next to a count of reasoning",
				[gemini([text], { thoughtsTokenCount: 600, totalTokenCount: 1600 })],
				1600,
			],
			[
				"text and a tool call without an output count",
				[gemini([text, call], { totalTokenCount: 1000 })],
				2003,
			],
			[
				"visible reasoning and text without an output count",
				[gemini([thought, text], { totalTokenCount: 1000 })],
				2000,
			],
			[
				"a final count",
				[
					gemini([thought, text], { totalTokenCount: 1000 }),
					{
						candidates: [{ finishReason: "STOP" }],
						usageMetadata: {
							promptTokenCount: 1000,
							candidatesTokenCount: 800,
							thoughtsTokenCount: 650,
							totalTokenCount: 2450,
						},
					},
				],
				1450,
			],
		])("Gemini: bills %s", async (_name, upstream, output) => {
			const log = await cancelAfter(upstream, {
				model: "google-ai-studio/gemini-3.6-flash",
			});
			expect(log).toMatchObject({
				promptTokens: "1000",
				completionTokens: String(output),
				totalTokens: String(1000 + output),
			});
			expect(log.inputCost).toBeCloseTo(0.0015, 10);
			expect(log.outputCost).toBeCloseTo(output * 7.5e-6, 10);
		});

		const chunk = (
			delta: Record<string, unknown>,
			usage?: { output: number; reasoning: number },
		) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "grok",
			choices: [{ index: 0, delta, finish_reason: null }],
			...(usage
				? {
						usage: {
							prompt_tokens: 1000,
							completion_tokens: usage.output,
							total_tokens: 1000 + usage.output + usage.reasoning,
							completion_tokens_details: { reasoning_tokens: usage.reasoning },
						},
					}
				: {}),
		});
		const role = { role: "assistant", content: "" };

		test.each<[string, unknown[], number]>([
			[
				"text after hidden reasoning",
				[
					chunk(role, { output: 0, reasoning: 600 }),
					chunk({ content: longText }),
				],
				1600,
			],
			[
				"text after more hidden reasoning",
				[
					chunk(role, { output: 0, reasoning: 5000 }),
					chunk({ content: longText }),
				],
				6000,
			],
			[
				"hidden reasoning before a zero",
				[
					chunk(role, { output: 0, reasoning: 500 }),
					chunk(role, { output: 0, reasoning: 0 }),
				],
				500,
			],
			[
				"text next to a count of reasoning",
				[chunk({ content: longText }, { output: 0, reasoning: 600 })],
				1600,
			],
			[
				"a final count",
				[
					chunk(role, { output: 0, reasoning: 600 }),
					chunk({ content: longText }),
					chunk({}, { output: 900, reasoning: 600 }),
				],
				1500,
			],
		])("xAI: bills %s", async (_name, upstream, output) => {
			const log = await cancelAfter(upstream, { model: "xai/grok-4-6" });
			expect(log).toMatchObject({
				promptTokens: "1000",
				completionTokens: String(output),
				totalTokens: String(1000 + output),
			});
			expect(log.inputCost).toBeCloseTo(0.002, 10);
			expect(log.outputCost).toBeCloseTo(output * 6e-6, 10);
		});

		const image = {
			inlineData: {
				mimeType: "image/png",
				data: Buffer.alloc(1_000_000).toString("base64"),
			},
		};
		// A count of 700 text tokens and what the images hold.
		const imageUsage = (imageTokens: number) => {
			const output = 700 + imageTokens;
			return {
				candidatesTokenCount: output,
				totalTokenCount: 1000 + output,
				...(imageTokens
					? {
							candidatesTokensDetails: [
								{ modality: "IMAGE", tokenCount: imageTokens },
							],
						}
					: {}),
			};
		};

		test.each([
			["counted", [{ modality: "IMAGE", tokenCount: 258 }], false],
			["not counted", undefined, true],
		])(
			"marks a sent image that is %s",
			async (_name, promptTokensDetails, estimatedCost) => {
				const usage = { ...imageUsage(1120), promptTokensDetails };
				const url = `data:image/png;base64,${image.inlineData.data.slice(0, 400)}`;
				const log = await cancelAfter([gemini([text, image], usage)], {
					model: "google-ai-studio/gemini-3-pro-image",
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: "draw" },
								{ type: "image_url", image_url: { url } },
							],
						},
					],
				});
				expect(log).toMatchObject({ completionTokens: "1820", estimatedCost });
			},
		);

		// One image in the details only.
		const imageOnly = {
			totalTokenCount: 2120,
			candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
		};

		test.each<
			[string, unknown[], Record<string, unknown>, number, number, number]
		>([
			[
				"an image after a count",
				[gemini([text], imageUsage(0)), gemini([image])],
				{},
				700,
				1,
				1120,
			],
			[
				"an image without a count",
				[gemini([text]), gemini([image])],
				{},
				1000,
				1,
				1120,
			],
			[
				"a 4K image after a count",
				[gemini([text], imageUsage(0)), gemini([image])],
				{ image_config: { image_size: "4K" } },
				700,
				1,
				2000,
			],
			[
				"a second image after a count of the first",
				[gemini([text, image], imageUsage(1120)), gemini([image])],
				{},
				700,
				2,
				1120,
			],
			[
				"an image reported with the output count",
				[gemini([image], { ...imageOnly, candidatesTokenCount: 1120 })],
				{},
				0,
				1,
				1120,
			],
			[
				"an image reported without an output count",
				[gemini([image], imageOnly)],
				{},
				0,
				1,
				1120,
			],
			[
				"a second image after one reported without an output count",
				[gemini([image], imageOnly), gemini([image])],
				{},
				0,
				2,
				1120,
			],
			[
				"an image reported without an output count after counted text",
				[gemini([text], imageUsage(0)), gemini([image], imageOnly)],
				{},
				700,
				1,
				1120,
			],
			[
				"a second image next to a repeated report of the first",
				[
					gemini([text, image], imageUsage(1120)),
					gemini([image], imageUsage(1120)),
				],
				{},
				700,
				2,
				1120,
			],
			[
				"two images next to a report of one",
				[gemini([text, image, image], imageUsage(1120))],
				{},
				700,
				2,
				1120,
			],
			[
				"two images next to a report of one without an output count",
				[gemini([image, image], imageOnly)],
				{},
				0,
				2,
				1120,
			],
			[
				"two images next to a report of both",
				[gemini([text, image, image], imageUsage(2240))],
				{},
				700,
				2,
				1120,
			],
		])(
			"bills %s at the image price",
			async (_name, upstream, body, textTokens, images, perImage) => {
				const log = await cancelAfter(upstream, {
					model: "google-ai-studio/gemini-3-pro-image",
					...body,
				});
				const imageTokens = images * perImage;
				expect(log).toMatchObject({
					completionTokens: String(textTokens + imageTokens),
					imageOutputTokens: String(imageTokens),
				});
				// $12 per million text tokens, $120 per million image tokens.
				const textCost = textTokens * 12e-6;
				const imageCost = imageTokens * 120e-6;
				expect(log.imageOutputCost).toBeCloseTo(imageCost, 10);
				expect(log.outputCost).toBeCloseTo(textCost + imageCost, 10);
			},
		);

		const PRO = "gemini-3-pro-image";
		const FLASH = "gemini-3.1-flash-image";
		const NANO = "gemini-nano-banana-3";
		test.each<
			[string, string, string | undefined, unknown[], number, number, number]
		>([
			[
				"two images sent as 512",
				FLASH,
				"512",
				[gemini([text, image, image], imageUsage(1494))],
				700,
				1494,
				60,
			],
			[
				"two 1K images instead of 4K on Flash",
				FLASH,
				"4K",
				[gemini([text, image, image], imageUsage(2240))],
				700,
				2240,
				60,
			],
			[
				"two 1K images instead of 4K on Pro",
				PRO,
				"4K",
				[gemini([text, image, image], imageUsage(2240))],
				700,
				2240,
				120,
			],
			[
				"four 1K images instead of 4K on Pro",
				PRO,
				"4K",
				[gemini([text, image, image, image, image], imageUsage(4480))],
				700,
				4480,
				120,
			],
			[
				"two 4K images instead of 8K",
				NANO,
				"8K",
				[gemini([text, image, image], imageUsage(7560))],
				700,
				7560,
				30,
			],
			[
				"one 1K image instead of 4K without an output count",
				PRO,
				"4K",
				[gemini([image], imageOnly)],
				0,
				1120,
				120,
			],
			[
				"one image sent as 512 without an output count",
				FLASH,
				"512",
				[
					gemini([image], {
						totalTokenCount: 1747,
						candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 747 }],
					}),
				],
				0,
				747,
				60,
			],
			[
				"two images reported before the second arrives",
				PRO,
				undefined,
				[gemini([text, image], imageUsage(2240)), gemini([image])],
				700,
				2240,
				120,
			],
			[
				"a third image after a report ahead of delivery",
				PRO,
				undefined,
				[gemini([text, image], imageUsage(2240)), gemini([image, image])],
				700,
				3360,
				120,
			],
		])(
			"bills %s as reported",
			async (_name, model, size, upstream, textTokens, tokens, price) => {
				const log = await cancelAfter(upstream, {
					model: `google-ai-studio/${model}`,
					...(size ? { image_config: { image_size: size } } : {}),
				});
				expect(log).toMatchObject({
					completionTokens: String(textTokens + tokens),
					imageOutputTokens: String(tokens),
				});
				expect(log.imageOutputCost).toBeCloseTo(tokens * price * 1e-6, 10);
			},
		);
	});

	describe("a tool call that starts without a name", () => {
		// 4,000 characters, estimated at 1,000 tokens.
		const args = JSON.stringify({ a: "x".repeat(3992) });
		const chunk = (calls: unknown[], output?: number) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o",
			choices: [
				{ index: 0, delta: { tool_calls: calls }, finish_reason: null },
			],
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
		const start = (index: number, fn: unknown = { arguments: "" }) => ({
			index,
			id: `call_${index}`,
			type: "function",
			...(fn ? { function: fn } : {}),
		});
		const name = (index: number) => ({ index, function: { name: "get_time" } });
		const rest = (index: number) => ({ index, function: { arguments: args } });

		const cases: [string, unknown[], number][] = [
			[
				"the name comes later",
				[chunk([start(0)]), chunk([name(0)]), chunk([rest(0)])],
				1000,
			],
			["the name never comes", [chunk([start(0)]), chunk([rest(0)])], 1000],
			[
				"the name is null",
				[chunk([start(0, { name: null, arguments: "" })]), chunk([rest(0)])],
				1000,
			],
			["the function never comes", [chunk([start(0, null)])], 0],
			[
				"several names come late",
				[
					chunk([start(0), start(1)]),
					chunk([rest(0)]),
					chunk([name(1), name(0)]),
					chunk([rest(1)]),
				],
				2000,
			],
			[
				"a count comes before the name",
				[chunk([start(0)], 5), chunk([name(0)], 7), chunk([rest(0)])],
				1007,
			],
		];

		test.each(cases)("%s: read to the end", async (_name, upstream) => {
			endStream = true;
			events = [
				...upstream,
				{
					...chunk([], 40),
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				},
			];
			const res = await post({ model: "openai/gpt-4o" });
			const body = await res.text();
			expect(body).not.toContain('"error"');
			expect(body).toContain('"finish_reason":"tool_calls"');
			expect(body).toContain("[DONE]");
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				hasError: false,
				canceled: false,
				promptTokens: "1000",
				completionTokens: "40",
			});
			expect(logs[0].cost).toBeCloseTo(0.0029, 10);
		});

		test.each(
			(["/v1/messages", "/v1/responses"] as const).flatMap((path) =>
				cases.map(([name, upstream]) => [name, path, upstream] as const),
			),
		)("%s: read to the end on %s", async (name, path, upstream) => {
			endStream = true;
			events = [
				...upstream,
				{
					...chunk([], 40),
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				},
			];
			const res = await post(
				{
					model: "openai/gpt-4o",
					...(path === "/v1/messages"
						? { max_tokens: 100 }
						: { messages: undefined, input: "hello" }),
				},
				undefined,
				path,
			);
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body).not.toMatch(/"type":"error"|response\.failed/);
			expect(body).toMatch(/message_stop|response\.completed/);
			if (name === "the name comes later" && path === "/v1/messages") {
				expect(body).toContain("get_time");
			}
			const logs = await waitForLogs(1);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				hasError: false,
				canceled: false,
				completionTokens: "40",
			});
			expect(logs[0].cost).toBeCloseTo(0.0029, 10);
		});

		test.each(cases)("%s: canceled", async (_name, upstream, output) => {
			const log = await cancelAfter(upstream, { model: "openai/gpt-4o" });
			expect(Number(log.completionTokens)).toBe(output);
		});
	});

	describe("when fetch misses the abort", () => {
		const text = "x".repeat(4000);
		const chunk = (output?: number) => ({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			created: 1,
			model: "gpt-4o",
			choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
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

		beforeEach(() => {
			const originalFetch = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
				originalFetch(input, { ...init, signal: undefined }),
			);
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		test.each<[string, unknown[], boolean, number]>([
			["the delivered output", [chunk(700), chunk()], false, 1700],
			[
				"a count the client has not read yet",
				[chunk(), 100, chunk(), 100, chunk(2400)],
				true,
				2400,
			],
		])("ends the stream and bills %s", async (_name, sse, late, output) => {
			const log = await cancelAfter(sse, { model: "openai/gpt-4o" }, late);
			expect(log.completionTokens).toBe(String(output));
		});

		test.each([
			["before a block opens", []],
			["after a thinking block opens", ["thinking"]],
			["after a text block opens", ["text"]],
		])("bills the usage held back %s", async (_name, blocks) => {
			const log = await cancelAfter(
				[
					{
						type: "message_start",
						message: {
							id: "msg_1",
							usage: {
								input_tokens: 5,
								cache_read_input_tokens: 100_000,
								cache_creation_input_tokens: 2000,
								output_tokens: 1,
							},
						},
					},
					...blocks.map((type) => ({
						type: "content_block_start",
						index: 0,
						content_block: { type, [type]: "" },
					})),
				],
				{ model: "anthropic/claude-opus-4-8" },
			);
			expect(log).toMatchObject({
				promptTokens: "102005",
				cachedTokens: "100000",
				cacheWriteTokens: "2000",
			});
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
