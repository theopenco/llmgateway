import { createHash, createHmac } from "node:crypto";
import { Worker } from "node:worker_threads";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";

import {
	estimateCanceledPromptUsage,
	type Prompt,
	type PromptUsage,
	type PromptUsageScope,
	rememberPromptUsage,
} from "./canceled-prompt-usage.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";
import type { ProviderModelMapping } from "@llmgateway/models";

type Messages = CompletionsRequest["messages"];
type Fields = Partial<Pick<Prompt, "responseFormat" | "webSearchTool">>;

const prices = { inputPrice: "2e-6", cachedInputPrice: "1e-7" };
const mapping = (extra: Partial<ProviderModelMapping>) =>
	({ providerId: "x", ...prices, ...extra }) as ProviderModelMapping;
const base = {
	organizationId: "org",
	providerKeyId: undefined,
	sessionId: undefined,
	region: undefined,
};
const openai: PromptUsageScope = {
	...base,
	provider: "openai",
	transport: "openai",
	model: "gpt-5.6-sol",
	mapping: mapping({ cacheWriteInputPrice: "2.5e-6" }),
};
const anthropic: PromptUsageScope = {
	...base,
	provider: "anthropic",
	transport: "anthropic",
	model: "claude-opus-4-8",
	mapping: mapping({
		cacheWriteInputPrice: "6.25e-6",
		minCacheableTokens: 4096,
	}),
};
/** Caches on its own and never reports what it wrote. */
const implicit: PromptUsageScope = {
	...base,
	provider: "google-ai-studio",
	transport: "google-ai-studio",
	model: "gemini-3-flash",
	mapping: mapping({ cacheWriteInputPrice: "1e-6" }),
};

const user = (tokens: number, word = "a"): Messages[number] => ({
	role: "user",
	content: ` ${word}`.repeat(tokens),
});
/** What a model without a published tokenizer is charged for. */
const least = (tokens: number) => Math.floor((tokens * 85) / 100);
const usage = (
	promptTokens: number,
	cachedTokens = 0,
	cacheWriteTokens = 0,
	cacheWrite1hTokens = 0,
): PromptUsage => ({
	promptTokens,
	cachedTokens,
	cacheWriteTokens,
	cacheWrite1hTokens,
});

const markedText = {
	type: "text",
	text: "a",
	cache_control: { type: "ephemeral" },
};

describe("canceled prompt usage", () => {
	beforeEach(async () => {
		const keys = await redisClient.keys("prompt_usage:*");
		if (keys.length > 0) {
			await redisClient.del(...keys);
		}
	});

	async function remember(
		scope: PromptUsageScope,
		messages: Messages,
		reported: PromptUsage,
		tools?: object[],
		fields?: Fields,
	) {
		rememberPromptUsage(
			scope,
			{ messages, tools, ...fields },
			reported,
			false,
			false,
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
	}

	async function estimate(
		scope: PromptUsageScope,
		messages: Messages,
		body: unknown = {},
		tools?: object[],
		searches = false,
		fields?: Fields,
	) {
		return await estimateCanceledPromptUsage(
			scope,
			{ messages, tools, ...fields },
			body,
			false,
			searches,
		);
	}

	const ttl = async () =>
		await redisClient.ttl((await redisClient.keys("prompt_usage:*"))[0]);

	test("an addition is lowered where the provider counted less than expected", async () => {
		// Expected are 1,700 for each turn; limited to a quarter.
		for (const [word, counted, added] of [
			["b", 3000, 1700],
			["c", 1700, 1700],
			["d", 850, 850],
			["e", 100, 425],
		] as const) {
			const opening = [user(2000, word)];
			await remember(implicit, opening, usage(counted));
			const later = await estimate(implicit, [...opening, user(2000)]);
			expect(later.promptTokens).toBe(counted + added);
		}
		// Too short to tell.
		await remember(implicit, [user(500)], usage(100));
		const later = await estimate(implicit, [user(500), user(2000)]);
		expect(later.promptTokens).toBe(1800);
		// Counted with the model's own tokenizer.
		await remember(openai, [user(2000)], usage(1000));
		const exact = await estimate(openai, [user(2000), user(2000)]);
		expect(exact.promptTokens).toBe(3000);
	});

	test("a provider that caches on its own has the whole turn cached", async () => {
		const opening = [user(2000)];
		await remember(implicit, opening, usage(2000));
		expect(await estimate(implicit, [...opening, user(3000)])).toMatchObject({
			promptTokens: 2000 + least(3000),
			cachedTokens: 2000,
			cacheWriteTokens: 0,
		});
		const minimum = {
			...implicit,
			mapping: mapping({ minCacheableTokens: 4096 }),
		};
		await remember(minimum, opening, usage(2000));
		expect(await estimate(minimum, [...opening, user(10)])).toMatchObject({
			cachedTokens: 0,
		});
		const short = [user(500, "b")];
		await remember(implicit, short, usage(500));
		expect(await estimate(implicit, [...short, user(10)])).toMatchObject({
			promptTokens: 508,
			cachedTokens: 0,
		});
	});

	test("the Anthropic format does not make a provider cache only marked text", async () => {
		const scope = { ...implicit, transport: "anthropic", mapping: mapping({}) };
		const opening = [user(2000)];
		await remember(scope, opening, usage(2000, 500));
		expect(await estimate(scope, [...opening, user(10)])).toMatchObject({
			promptTokens: 2008,
			cachedTokens: 2000,
		});
		expect(await ttl()).toBeGreaterThan(1790);
	});

	test("the cache minimum counts from the start of the prompt", async () => {
		const marked = { cache_control: { type: "ephemeral" } };
		const body = {
			messages: [{ role: "user", content: [{ type: "text", ...marked }] }],
		};
		const short = [user(1500)];
		await remember(anthropic, short, usage(1500));
		// 3,200 tokens are below the model's 4,096.
		expect(
			await estimate(anthropic, [...short, user(2000)], body),
		).toMatchObject({ promptTokens: 3200, cacheWriteTokens: 0 });
		const long = [user(5000)];
		await remember(anthropic, long, usage(5000, 0, 5000));
		expect(await estimate(anthropic, [...long, user(600)], body)).toMatchObject(
			{ cachedTokens: 5000, cacheWriteTokens: least(600) },
		);
	});

	describe("canceled again near the cache minimum", () => {
		// 4,500 tokens, of which only 3,825 are sure to be read.
		const prompt = [user(4500)];
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "a", cache_control: { type: "ephemeral" } },
					],
				},
			],
		};
		const again = async (
			scope: PromptUsageScope,
			messages: Messages,
			sent: unknown = {},
		) => {
			const first = await estimate(scope, messages, sent);
			await new Promise((resolve) => setTimeout(resolve, 30));
			return { first, second: await estimate(scope, messages, sent) };
		};

		test.each([
			["marked", anthropic, body],
			[
				"cached on its own",
				{ ...implicit, mapping: mapping({ minCacheableTokens: 4096 }) },
				{},
			],
		])("a prompt that is %s may be in the cache", async (_, scope, sent) => {
			const { first, second } = await again(scope, prompt, sent);
			expect(first).toMatchObject({
				promptTokens: least(4500),
				cachedTokens: 0,
				cacheWriteTokens: 0,
			});
			expect(second).toMatchObject({
				promptTokens: least(4500),
				cachedTokens: least(4500),
			});
			// Not where it is too short for any tokenizer.
			const short = await again(scope, [user(2000)], sent);
			expect(short.second).toMatchObject({
				promptTokens: least(2000),
				cachedTokens: 0,
			});
		});

		test("a turn that passes it with an earlier one is cached whole", async () => {
			const opening = [user(1500, "b")];
			await remember(anthropic, opening, usage(1500));
			const messages = [...opening, user(3000)];
			const { second } = await again(anthropic, messages, body);
			expect(second).toMatchObject({
				promptTokens: 1500 + least(3000),
				cachedTokens: 1500 + least(3000),
			});
		});

		test("what an earlier turn left uncached is cached before a later marker", async () => {
			const opening = [user(8000, "d")];
			await remember(anthropic, opening, usage(8000, 0, 5000));
			const messages = [...opening, user(1000)];
			const { first, second } = await again(anthropic, messages, body);
			expect(first).toMatchObject({
				cachedTokens: 5000,
				cacheWriteTokens: least(1000),
			});
			expect(second).toMatchObject({
				promptTokens: 8000 + least(1000),
				cachedTokens: 8000 + least(1000),
			});
		});

		test("text after the last marker is not cached", async () => {
			const opening = [user(5000, "c")];
			await remember(anthropic, opening, usage(5000, 0, 100));
			const messages = [...opening, user(9000)];
			const { second } = await again(anthropic, messages, {
				system: [
					{ type: "text", text: "a", cache_control: { type: "ephemeral" } },
				],
				messages,
			});
			expect(second.cachedTokens).toBe(100);
		});
	});

	test("a provider that caches what is marked has only that cached", async () => {
		const opening = [user(5000)];
		await remember(anthropic, opening, usage(5000));
		expect(await estimate(anthropic, [...opening, user(10)])).toMatchObject({
			promptTokens: 5008,
			cachedTokens: 0,
		});
	});

	test("an entry lives as long as the provider's cache", async () => {
		const marked = [user(5000)];
		await remember(anthropic, marked, usage(5000, 0, 4990));
		expect(await ttl()).toBeGreaterThan(290);
		expect(await ttl()).toBeLessThanOrEqual(300);
		await remember(anthropic, marked, usage(5000, 0, 4990, 4990));
		expect(await ttl()).toBeGreaterThan(3590);
		expect(await ttl()).toBeLessThanOrEqual(3600);
	});

	describe("new input", () => {
		const text = (value: string, marker?: object) => ({
			role: "user",
			content: [{ type: "text", text: value, ...marker }],
		});
		const marker = { cache_control: { type: "ephemeral" } };
		const hour = { cache_control: { type: "ephemeral", ttl: "1h" } };

		test("is written up to the last marker", async () => {
			const tail = text(" b".repeat(1000));
			const body = { messages: [text("a", marker), tail] };
			const { promptTokens, cacheWriteTokens, cacheWrite1hTokens } =
				await estimate(anthropic, [user(6000), user(1000)], body);
			expect(promptTokens).toBe(least(7000));
			// Counted with the JSON around it.
			expect(cacheWriteTokens).toBeLessThan(least(6000));
			expect(cacheWriteTokens).toBeGreaterThan(least(6000) - 20);
			expect(cacheWrite1hTokens).toBe(0);
		});

		describe("ends at the marked block", () => {
			const block = (tokens: number, extra?: object) => ({
				type: "text",
				text: " a".repeat(tokens),
				...extra,
			});
			const message = (...content: object[]) => ({ role: "user", content });
			const point = { cachePoint: { type: "default" } };
			const tool = (tokens: number, extra?: object) => ({
				name: "read",
				description: " a".repeat(tokens),
				...extra,
			});
			const image = {
				type: "image",
				source: { type: "base64", data: "QUJD".repeat(100_000) },
			};
			// 10,000 tokens each, of which the last 1,000 or 3,000 are unmarked.
			test.each([
				[
					"a message",
					1000,
					{ messages: [message(block(9000, marker), block(1000))] },
				],
				[
					"several marked blocks",
					1000,
					{
						messages: [
							message(block(4000, marker), block(5000, marker), block(1000)),
						],
					},
				],
				[
					"a message before others",
					3000,
					{
						messages: [
							message(block(7000, marker), block(1000)),
							message(block(2000)),
						],
					},
				],
				[
					"a tool result",
					1000,
					{
						messages: [
							message(
								{ type: "tool_result", content: [block(9000)], ...marker },
								block(1000),
							),
						],
					},
				],
				[
					"text in a tool result",
					1000,
					{
						messages: [
							message({
								type: "tool_result",
								content: [block(9000, marker), block(1000)],
							}),
						],
					},
				],
				[
					"the system prompt",
					3000,
					{
						messages: [message(block(2000))],
						system: [block(7000, marker), block(1000)],
					},
				],
				[
					"the tools, which come before the system prompt",
					3000,
					{
						system: [block(1000)],
						messages: [message(block(1000))],
						tools: [tool(7000, marker), tool(1000)],
					},
				],
				[
					"a message, whatever the tools and system prompt mark",
					1000,
					{
						tools: [tool(1000, marker)],
						system: [block(1000, marker)],
						messages: [message(block(7000, marker), block(1000))],
					},
				],
				[
					"a cache point of Bedrock",
					1000,
					{
						messages: [
							{ role: "user", content: [block(9000), point, block(1000)] },
						],
					},
				],
				[
					"a message with tool calls after it",
					1000,
					{
						messages: [
							{
								role: "assistant",
								content: [block(9000, marker)],
								tool_calls: [{ function: { arguments: " a".repeat(1000) } }],
							},
						],
					},
				],
			])("of %s", async (_, unmarked, body) => {
				const scope = { ...anthropic, sessionId: crypto.randomUUID() };
				const first = await estimate(scope, [user(10_000)], body);
				expect(first.promptTokens).toBe(least(10_000));
				// The JSON around the unmarked blocks counts with them.
				expect(first.cacheWriteTokens).toBeLessThanOrEqual(
					least(10_000 - unmarked),
				);
				expect(first.cacheWriteTokens).toBeGreaterThan(
					least(10_000 - unmarked) - 60,
				);
				// A repeat pays the cached price for the marked part only.
				expect(await estimate(scope, [user(10_000)], body)).toMatchObject({
					promptTokens: least(10_000),
					cachedTokens: first.cacheWriteTokens,
					cacheWriteTokens: 0,
				});
			});

			test("of a tool result with an image for OpenAI", async () => {
				const prompt: Messages = [
					{
						role: "tool",
						tool_call_id: "call_1",
						content: [
							{ type: "text", text: " a".repeat(10_000) },
							{ type: "image_url", image_url: { url: "https://a/b.png" } },
						],
					},
				];
				const marked = { prompt_cache_breakpoint: { mode: "explicit" } };
				const body = {
					prompt_cache_options: { mode: "explicit" },
					input: [
						{ type: "function_call_output", output: "listed" },
						{
							type: "function_call_output",
							output: [
								{ type: "input_text", text: " a".repeat(9000), ...marked },
								{ type: "input_text", text: " a".repeat(1000) },
								{ type: "input_image", image_url: "https://a/b.png" },
							],
						},
					],
				};
				const first = await estimate(openai, prompt, body);
				expect(first.promptTokens).toBeGreaterThan(10_000);
				expect(first.cacheWriteTokens).toBeLessThanOrEqual(9000);
				expect(first.cacheWriteTokens).toBeGreaterThan(9000 - 60);
				expect(await estimate(openai, prompt, body)).toMatchObject({
					cachedTokens: first.cacheWriteTokens,
					cacheWriteTokens: 0,
				});
			});

			test("and an argument of a tool call is no marker", async () => {
				const input = { messages: [message(block(1, marker))] };
				const messages = [message({ type: "tool_use", name: "post", input })];
				expect(
					await estimate(anthropic, [user(10_000)], { messages }),
				).toMatchObject({ cacheWriteTokens: 0 });
			});

			test.each([
				["Anthropic", (input: object) => ({ type: "tool_use", input })],
				["Bedrock", (input: object) => ({ toolUse: { input } })],
			])(
				"and encoded data in an argument for %s is after it",
				async (_, call) => {
					const args = {
						data: Array.from({ length: 6000 }, (__, i) => i.toString(36)).join(
							"",
						),
					};
					const prompt: Messages = [
						user(5000),
						{
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "a",
									type: "function",
									function: { name: "a", arguments: JSON.stringify(args) },
								},
							],
						},
					];
					const messages = [message(block(5000, marker)), message(call(args))];
					const first = await estimate(anthropic, prompt, { messages });
					expect(first.promptTokens).toBeGreaterThan(least(10_000));
					expect(first.cacheWriteTokens).toBeLessThanOrEqual(least(5000));
					expect(first.cacheWriteTokens).toBeGreaterThan(least(5000) - 100);
					await new Promise((resolve) => setTimeout(resolve, 30));
					const second = await estimate(anthropic, prompt, { messages });
					expect(second.cachedTokens).toBe(first.cacheWriteTokens);
				},
			);

			test("and an image after it is not measured by its data", async () => {
				const prompt: Messages = [
					{
						role: "user",
						content: [
							{ type: "text", text: " a".repeat(10_000) },
							{ type: "image_url", image_url: { url: "https://a/b.png" } },
						],
					},
				];
				for (const messages of [
					[message(block(10_000, marker), image)],
					[message(block(10_000, marker)), message(image)],
				]) {
					const scope = { ...anthropic, sessionId: crypto.randomUUID() };
					const first = await estimate(scope, prompt, { messages });
					expect(first.promptTokens).toBeGreaterThan(least(10_000));
					expect(first.cacheWriteTokens).toBeLessThanOrEqual(least(10_000));
					expect(first.cacheWriteTokens).toBeGreaterThan(least(10_000) - 100);
				}
			});
		});

		test("is not written without a marker, or when text only looks like one", async () => {
			const lookalike = text('{"cache_control":{"type":"ephemeral"}}');
			const tools = [
				{ input_schema: { properties: { cache_control: { type: "string" } } } },
			];
			expect(
				await estimate(anthropic, [user(6000)], {
					messages: [lookalike],
					tools,
				}),
			).toMatchObject({ promptTokens: least(6000), cacheWriteTokens: 0 });
		});

		test("is written for an hour when every marker says so", async () => {
			const messages = [text("a", hour)];
			const prompt = [user(6000)];
			expect(await estimate(anthropic, prompt, { messages })).toMatchObject({
				cacheWriteTokens: least(6000),
				cacheWrite1hTokens: least(6000),
			});
			const system = [{ type: "text", text: "a", ...marker }];
			expect(
				await estimate({ ...anthropic, organizationId: "other" }, prompt, {
					system,
					messages,
				}),
			).toMatchObject({
				cacheWriteTokens: least(6000),
				cacheWrite1hTokens: 0,
			});
		});

		test("is not written below the model's minimum", async () => {
			const body = { messages: [text("a", marker)] };
			expect(await estimate(anthropic, [user(4000)], body)).toMatchObject({
				promptTokens: least(4000),
				cacheWriteTokens: 0,
			});
		});

		test("follows OpenAI's explicit mode", async () => {
			const prompt = [user(6000)];
			expect(await estimate(openai, prompt)).toMatchObject({
				cacheWriteTokens: 6000,
			});
			const prompt_cache_options = { mode: "explicit" };
			expect(
				await estimate(openai, prompt, { prompt_cache_options, input: [] }),
			).toMatchObject({ cacheWriteTokens: 0 });
		});

		test("is not written where the provider never reports it", async () => {
			expect(await estimate(implicit, [user(6000)])).toMatchObject({
				cacheWriteTokens: 0,
			});
		});

		test("counts tools, tool calls and images, and is never empty", async () => {
			const tools = [
				{
					type: "function",
					function: {
						name: "search",
						description: " a".repeat(50),
						parameters: {
							type: "object",
							properties: {
								name: { type: "string", enum: ["one", "two"] },
								list: { items: { description: " b".repeat(40) } },
							},
						},
					},
				},
			];
			const tokens = async (messages: Messages, scope = openai, t?: object[]) =>
				(await estimate(scope, messages, {}, t)).promptTokens;
			// The names, descriptions and allowed values, each a token or more.
			expect(await tokens([user(100)], openai, tools)).toBe(
				100 + 1 + 50 + 1 + 2 + 1 + 40,
			);
			const call: Messages[number] = {
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "1",
						type: "function",
						function: { name: "read", arguments: " x".repeat(99) },
					},
				],
			};
			expect(await tokens([call])).toBe(100);
			const image: Messages[number] = {
				role: "user",
				content: [{ type: "image_url", image_url: { url: "https://a/b.png" } }],
			};
			expect(await tokens([image])).toBeGreaterThan(100);
			// Charged on its own line instead.
			expect(
				await tokens([image], {
					...openai,
					organizationId: "other",
					mapping: mapping({ imageInputPrice: "1e-6" }),
				}),
			).toBe(1);
		});
	});

	test("a prompt canceled twice is new input only once", async () => {
		const prompt = [user(5000)];
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 5000,
			cachedTokens: 0,
			cacheWriteTokens: 5000,
		});
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 5000,
			cachedTokens: 5000,
			cacheWriteTokens: 0,
		});
		const first = { promptTokens: least(5000), cachedTokens: 0 };
		const repeat = { ...first, cachedTokens: least(5000) };
		expect(await estimate(implicit, prompt)).toMatchObject(first);
		expect(await estimate(implicit, prompt)).toMatchObject(repeat);
		// Nothing was marked for the cache.
		expect(await estimate(anthropic, prompt)).toMatchObject(first);
		expect(await estimate(anthropic, prompt)).toMatchObject(first);
		// The provider's count replaces the estimate.
		await remember(openai, prompt, usage(6000, 0, 5900));
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 6000,
			cachedTokens: 5900,
		});
	});

	test("an estimate does not replace a count Redis was too slow to return", async () => {
		const prompt = [user(5000)];
		await remember(openai, prompt, usage(6000, 0, 5900));
		const pipeline = redisClient.pipeline.bind(redisClient);
		vi.spyOn(redisClient, "pipeline").mockImplementationOnce(() => {
			const slow = pipeline();
			vi.spyOn(slow, "exec").mockReturnValue(new Promise(() => {}));
			return slow;
		});
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 5000,
			cachedTokens: 5000,
			cacheWriteTokens: 0,
			fromEarlierTurn: true,
		});
		vi.restoreAllMocks();
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 6000,
			cachedTokens: 5900,
		});
	});

	test("an estimate does not replace a count reported while it is made", async () => {
		const opening = [user(5000)];
		const later = [...opening, user(1000)];
		await remember(openai, opening, usage(5000, 0, 5000));
		const pipeline = redisClient.pipeline.bind(redisClient);
		vi.spyOn(redisClient, "pipeline").mockImplementationOnce(() => {
			const reading = pipeline();
			const exec = reading.exec.bind(reading);
			vi.spyOn(reading, "exec").mockImplementation(async () => {
				const results = await exec();
				await remember(openai, later, usage(7000, 5000, 1900));
				return results;
			});
			return reading;
		});
		expect(await estimate(openai, later)).toMatchObject({
			promptTokens: 6000,
			fromEarlierTurn: true,
		});
		vi.restoreAllMocks();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(await estimate(openai, later)).toMatchObject({
			promptTokens: 7000,
			cachedTokens: 6900,
		});
	});

	test("a turn whose search added text does not replace a reported count", async () => {
		const prompt = [user(5000)];
		const searched = async (reported: PromptUsage) => {
			rememberPromptUsage(
				openai,
				{ messages: prompt, tools: undefined },
				reported,
				true,
				false,
			);
			await new Promise((resolve) => setTimeout(resolve, 30));
		};
		await remember(openai, prompt, usage(6000, 0, 5900));
		await searched(usage(9000, 0, 8900));
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 6000,
			cachedTokens: 5900,
		});
		// Less than expected without the search: that is a count.
		await searched(usage(2000, 0, 1900));
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 2000,
			cachedTokens: 1900,
		});
	});

	test("a prompt without a cacheable part is new input each time", async () => {
		const marked = { messages: [{ content: [markedText] }] };
		for (const [scope, prompt, body] of [
			[anthropic, [user(5000)], {}],
			[anthropic, [user(2000)], marked],
			[openai, [user(500)], {}],
			[implicit, [user(500)], {}],
		] as const) {
			const first = await estimate(scope, [...prompt], body);
			expect(first).toMatchObject({ cachedTokens: 0, cacheWriteTokens: 0 });
			expect(await estimate(scope, [...prompt], body)).toMatchObject({
				promptTokens: first.promptTokens,
				cachedTokens: 0,
				cacheWriteTokens: 0,
			});
		}
	});

	test("a prompt with a search is cached when repeated, but searches again", async () => {
		for (const cachedTokens of [0, 5000, 5000]) {
			expect(
				await estimate(openai, [user(5000)], {}, undefined, true),
			).toMatchObject({ cachedTokens, fromEarlierTurn: false });
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

	test("free cached input does not make a canceled request free", async () => {
		const scope = { ...implicit, mapping: mapping({ cachedInputPrice: "0" }) };
		await estimate(scope, [user(5000)]);
		await new Promise((resolve) => setTimeout(resolve, 30));
		const repeat = { cachedTokens: least(5000) - 1, cacheWriteTokens: 0 };
		expect(await estimate(scope, [user(5000)])).toMatchObject(repeat);
		vi.spyOn(redisClient, "pipeline").mockImplementationOnce(() => {
			throw new Error("redis down");
		});
		expect(await estimate(scope, [user(5000)])).toMatchObject(repeat);
		vi.restoreAllMocks();
	});

	test("an entry is renewed when the provider reads its cache again", async () => {
		const opening = [user(5000)];
		await remember(openai, opening, usage(5000, 0, 4990));
		const [key] = await redisClient.keys("prompt_usage:*");
		expect(await redisClient.ttl(key)).toBeGreaterThan(23 * 60 * 60);
		await redisClient.expire(key, 100);
		await estimate(openai, opening);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(await redisClient.ttl(key)).toBeGreaterThan(23 * 60 * 60);
	});

	describe("instructions shared with another conversation", () => {
		const system: Messages[number] = {
			role: "system",
			content: " rule".repeat(6000),
		};
		const marker = { cache_control: { type: "ephemeral" } };
		const question = {
			role: "user",
			content: [{ type: "text", text: " b".repeat(2000), ...marker }],
		};

		test("are cached where the provider caches on its own", async () => {
			await remember(implicit, [system, user(10)], usage(6010));
			expect(await estimate(implicit, [system, user(2000, "b")])).toMatchObject(
				{
					promptTokens: least(8000),
					cachedTokens: least(6000),
					fromEarlierTurn: false,
				},
			);
			// Too short for any cache.
			const short = [{ ...system, content: " rule".repeat(100) }] as Messages;
			await remember(implicit, [...short, user(5000)], usage(5100));
			expect(
				await estimate(implicit, [...short, user(5000, "b")]),
			).toMatchObject({ cachedTokens: 0 });
		});

		test("are cached with the tools only", async () => {
			const tools = [
				{ function: { name: "a", description: " word".repeat(3000) } },
			];
			await remember(implicit, [user(10)], usage(3010), tools);
			const { cachedTokens } = await estimate(
				implicit,
				[user(2000, "b")],
				{},
				tools,
			);
			expect(cachedTokens).toBeGreaterThanOrEqual(least(3000));
			expect(cachedTokens).toBeLessThan(least(3050));
		});

		test("are cached only up to a marker where one is needed", async () => {
			await remember(anthropic, [system, user(10)], usage(6010, 0, 6000));
			const later = [system, user(2000, "b")];
			const marked = [{ type: "text", text: system.content, ...marker }];
			expect(
				await estimate(anthropic, later, {
					system: marked,
					messages: [question],
				}),
			).toMatchObject({
				promptTokens: least(8000),
				cachedTokens: least(6000),
				cacheWriteTokens: least(8000) - least(6000),
			});
			await redisClient.flushdb();
			await remember(anthropic, [system, user(10)], usage(6010, 0, 6000));
			expect(
				await estimate(anthropic, later, {
					system: system.content,
					messages: [question],
				}),
			).toMatchObject({ cachedTokens: 0, cacheWriteTokens: least(8000) });
		});
	});

	describe("images", () => {
		const image = (
			width: number,
			height: number,
			detail?: "low",
		): Messages[number] => {
			const bytes = Buffer.alloc(33);
			bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
			bytes.writeUInt32BE(width, 16);
			bytes.writeUInt32BE(height, 20);
			const url = `data:image/png;base64,${bytes.toString("base64")}`;
			return {
				role: "user",
				content: [{ type: "image_url", image_url: { url, detail } }],
			};
		};
		const remote: Messages[number] = {
			role: "user",
			content: [{ type: "image_url", image_url: { url: "https://a/b.png" } }],
		};
		const older = { ...openai, model: "gpt-4o" };

		// What the real models reported: 1,229 and 1,369 for 1024 by 1024, 5 and 9
		// for 64 by 64, 4,915 and 4,761 for 2048 by 2048.
		test.each([
			["a square on GPT-6", openai, image(1024, 1024), 1024],
			["a square on Claude", anthropic, image(1024, 1024), 1024],
			["a tiny one", openai, image(64, 64), 4],
			["a large one", openai, image(2048, 2048), 1500],
			["a long one, which is scaled down", openai, image(15_680, 100), 15],
			["one in low detail", openai, image(1024, 1024, "low"), 70],
			["one counted in tiles", older, image(1024, 1024), 551],
			["a large one counted in tiles", older, image(2048, 2048), 560],
			["a remote one", openai, remote, 70],
		])("%s added to a turn", async (_, scope, added, tokens) => {
			const opening = [user(5000)];
			await remember(scope, opening, usage(5000, 0, 4990));
			expect(await estimate(scope, [...opening, added])).toMatchObject({
				promptTokens: 5000 + tokens,
				fromEarlierTurn: true,
			});
		});

		test("after the last marker are not written", async () => {
			const opening = [user(5000)];
			await remember(anthropic, opening, usage(5000, 0, 4990));
			const text = {
				type: "text",
				text: " b".repeat(1000),
				cache_control: { type: "ephemeral" },
			};
			const body = {
				messages: [
					{ role: "user", content: [text] },
					{ role: "user", content: [{ type: "image", source: {} }] },
				],
			};
			const { promptTokens, cacheWriteTokens } = await estimate(
				anthropic,
				[...opening, user(1000, "b"), image(1024, 1024)],
				body,
			);
			expect(promptTokens).toBe(5000 + least(1000) + 1024);
			expect(cacheWriteTokens).toBeLessThanOrEqual(least(1000));
			expect(cacheWriteTokens).toBeGreaterThan(least(1000) - 60);
		});

		test("the models price apart are not in the prompt", async () => {
			const scope = {
				...openai,
				mapping: mapping({ imageInputPrice: "1e-6" }),
			};
			await remember(scope, [user(5000)], usage(5000));
			expect(
				await estimate(scope, [user(5000), image(1024, 1024)]),
			).toMatchObject({ promptTokens: 5000 });
		});

		test("of a first turn are not charged for more than their size", async () => {
			const { promptTokens } = await estimate(openai, [image(64, 64)]);
			expect(promptTokens).toBe(4);
		});
	});

	describe("the work after a response", () => {
		const hash = Object.getPrototypeOf(createHash("sha256"));
		const hmac = Object.getPrototypeOf(createHmac("sha256", "key"));

		afterEach(() => {
			vi.restoreAllMocks();
		});

		const withImage = (url: string): Messages => [
			{ role: "user", content: [{ type: "image_url", image_url: { url } }] },
		];
		const imageUrl = (chars: number) =>
			`data:image/png;base64,${"QUJD".repeat(chars / 4)}`;

		test("reads a bounded part of an image or file", async () => {
			const update = vi.spyOn(hash, "update");
			const data = imageUrl(4_000_000);
			const messages: Messages = [
				...withImage(data),
				{
					role: "user",
					content: [
						{ type: "input_audio", input_audio: { data, format: "wav" } },
						{ type: "file", file: { filename: "a.pdf", file_data: data } },
					],
				},
				{ role: "tool", tool_call_id: "1", content: data },
			];
			await remember(openai, messages, usage(2000));
			const read = update.mock.calls.reduce(
				(sum, [chunk]) => sum + (chunk as string | Buffer).length,
				0,
			);
			expect(read).toBeGreaterThan(0);
			expect(read).toBeLessThan(1_200_000);
			expect((await estimate(openai, messages)).fromEarlierTurn).toBe(true);
		});

		test("tells images of the same length apart", async () => {
			const data = imageUrl(3_000_000);
			await remember(openai, withImage(data), usage(2000));
			for (const at of [30, 700_001, 1_500_000, 2_999_900]) {
				const other = `${data.slice(0, at)}${"x".repeat(60)}${data.slice(at + 60)}`;
				expect(other).toHaveLength(data.length);
				expect(
					(await estimate(openai, withImage(other), {}, undefined, true))
						.fromEarlierTurn,
				).toBe(false);
			}
		});

		test("reads a text completely, wherever it is split", async () => {
			const text = "🙂 data ".repeat(40_000);
			const split = (at: number): Messages => [
				{
					role: "user",
					content: [
						{ type: "text", text: text.slice(0, at) },
						{ type: "text", text: text.slice(at) },
					],
				},
			];
			await remember(openai, split(100_000), usage(9000));
			for (const at of [0, 1, 65_537]) {
				expect((await estimate(openai, split(at))).fromEarlierTurn).toBe(true);
			}
			const changed = `${text.slice(0, 200_001)}x${text.slice(200_002)}`;
			expect(
				(await estimate(openai, [{ role: "user", content: changed }]))
					.fromEarlierTurn,
			).toBe(false);
		});

		test("hands the event loop back in between", async () => {
			let turns = 0;
			let running = true;
			const count = () => {
				turns++;
				if (running) {
					setImmediate(count);
				}
			};
			const digest = vi.spyOn(hmac, "digest");
			rememberPromptUsage(
				openai,
				{ messages: [user(5_000_000)], tools: undefined },
				usage(9000),
				false,
				false,
			);
			setImmediate(count);
			await vi.waitFor(() => expect(digest).toHaveBeenCalled(), {
				timeout: 4000,
				interval: 1,
			});
			running = false;
			expect(turns).toBeGreaterThan(5);
		});

		test("hands the event loop back while it measures what is not cached", async () => {
			let turns = 0;
			let running = true;
			const count = () => {
				turns++;
				if (running) {
					setImmediate(count);
				}
			};
			const messages = [
				{ role: "user", content: [markedText] },
				{ role: "user", content: "word ".repeat(4e6) },
			];
			setImmediate(count);
			await estimate(anthropic, [user(10)], { messages });
			running = false;
			expect(turns).toBeGreaterThan(5);
		});

		test("reads large tools about as fast as they are written", async () => {
			const schema = { default: new Array<number>(1_000_000).fill(1) };
			const tools = [{ function: { name: "a", parameters: schema } }];
			const digest = vi.spyOn(hmac, "digest");
			const writing: number[] = [];
			const reading: number[] = [];
			for (let run = 1; run <= 5; run++) {
				let start = performance.now();
				JSON.stringify(tools);
				writing.push(performance.now() - start);

				rememberPromptUsage(
					openai,
					{ messages: [user(1)], tools },
					usage(2000),
					false,
					false,
				);
				start = performance.now();
				await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(run), {
					interval: 1,
				});
				reading.push(performance.now() - start);
			}
			expect(Math.min(...reading)).toBeLessThan(Math.min(...writing) * 5);
		});

		test("counts no tokens after a completed request", async () => {
			const counting = vi.spyOn(Worker.prototype, "postMessage");
			await remember(openai, [user(5000)], usage(5000));
			expect(counting).not.toHaveBeenCalled();
			await estimate(openai, [user(10)]);
			expect(counting).toHaveBeenCalled();
		});

		test("calculates one key", async () => {
			const digest = vi.spyOn(hmac, "digest");
			await remember(
				openai,
				Array.from({ length: 80 }, () => user(1)),
				usage(2000),
			);
			expect(digest).toHaveBeenCalledTimes(1);
		});
	});

	describe("the earlier turn", () => {
		const opening = [user(2000)];
		const found = async (messages: Messages, tools?: object[]) =>
			(await estimate(openai, messages, {}, tools)).fromEarlierTurn;

		test("is found when its cache marker moved on", async () => {
			const marked = (value: string): Messages[number] => ({
				role: "user",
				content: [
					{ type: "text", text: value, cache_control: { type: "ephemeral" } },
				],
			});
			await remember(openai, [marked("a")], usage(2000));
			expect(await found([{ role: "user", content: "a" }, marked("b")])).toBe(
				true,
			);
		});

		test("is found when the marker of its tools moved on", async () => {
			const tool = { type: "function", function: { name: "a" } };
			const marked = { ...tool, cache_control: { type: "ephemeral" } };
			await remember(openai, opening, usage(2000), [tool, marked]);
			expect(await found([...opening, user(1)], [marked, tool])).toBe(true);
		});

		test("is not found with another parameter named like a marker", async () => {
			const tool = (type: string) => ({
				function: { parameters: { properties: { cache_control: { type } } } },
			});
			await remember(openai, opening, usage(2000), [tool("string")]);
			expect(await found([...opening, user(1)], [tool("string")])).toBe(true);
			expect(await found([...opening, user(1)], [tool("number")])).toBe(false);
		});

		test("is not found with other tools or too many messages ago", async () => {
			await remember(openai, opening, usage(2000), [{ name: "a" }]);
			expect(await found([...opening, user(1)], [{ name: "a" }])).toBe(true);
			expect(await found([...opening, user(1)], [{ name: "b" }])).toBe(false);
			const later = (count: number) => [
				...opening,
				...Array.from({ length: count }, () => user(1)),
			];
			expect(await found(later(100), [{ name: "a" }])).toBe(false);
			expect(await found(later(64), [{ name: "a" }])).toBe(true);
		});

		test("is not found with another response format or web search tool", async () => {
			const schema = (field: string): Fields => ({
				responseFormat: {
					type: "json_schema",
					json_schema: {
						name: "answer",
						schema: { properties: { [field]: { type: "string" } } },
					},
				},
			});
			const search = (domain: string): Fields => ({
				webSearchTool: { type: "web_search", allowed_domains: [domain] },
			});
			const variants: Fields[] = [
				{},
				schema("a"),
				schema("b"),
				// A field of the answer, not a cache marker.
				schema("cache_control"),
				{ responseFormat: { type: "json_object" } },
				search("a.com"),
				search("b.com"),
			];
			for (const [index, variant] of variants.entries()) {
				const scope = { ...openai, sessionId: `session-${index}` };
				await remember(scope, opening, usage(2000), undefined, variant);
				const results = await Promise.all(
					variants.map(
						async (other) =>
							(
								await estimate(
									scope,
									[...opening, user(1)],
									{},
									undefined,
									true,
									other,
								)
							).fromEarlierTurn,
					),
				);
				expect(results).toEqual(variants.map((_, other) => other === index));
			}
		});

		test("is found when the response format is plain text, named or not", async () => {
			await remember(openai, opening, usage(2000));
			const later = await estimate(
				openai,
				[...opening, user(1)],
				{},
				undefined,
				false,
				{ responseFormat: { type: "text" } },
			);
			expect(later.fromEarlierTurn).toBe(true);
		});

		test("is the longest one", async () => {
			const second = [...opening, user(2000, "b")];
			await remember(openai, opening, usage(2000, 0, 2000));
			await remember(openai, second, usage(4000, 2000, 2000));
			expect(await estimate(openai, [...second, user(10)])).toMatchObject({
				promptTokens: 4010,
				cachedTokens: 4000,
			});
		});

		test("corrects nothing when it had images", async () => {
			const image: Messages = [
				{
					role: "user",
					content: [
						{ type: "text", text: " a".repeat(2000) },
						{ type: "image_url", image_url: { url: "https://a/b.png" } },
					],
				},
			];
			await remember(openai, image, usage(3000));
			expect(await estimate(openai, [...image, user(1000)])).toMatchObject({
				promptTokens: 4000,
			});
		});
	});

	test.each([
		["tools", (deep: unknown) => ({ tools: [{ parameters: deep }] })],
		["marked blocks", (deep: unknown) => ({ body: { messages: [deep] } })],
	])("very deeply nested %s are still priced", async (_, request) => {
		let deep: unknown = "end";
		for (let depth = 0; depth < 20_000; depth++) {
			deep = { content: deep };
		}
		const { tools, body } = request(deep) as {
			tools?: object[];
			body?: unknown;
		};
		expect(await estimate(anthropic, [user(2000)], body, tools)).toMatchObject({
			promptTokens: 1700,
			cachedTokens: 0,
			cacheWriteTokens: 0,
		});
	});
});
