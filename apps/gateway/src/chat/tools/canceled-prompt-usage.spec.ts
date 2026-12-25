import { createHash, createHmac } from "node:crypto";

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
	model: "gpt-6.1-sol",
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

const user = (tokens: number, letter = "a"): Messages[number] => ({
	role: "user",
	content: letter.repeat(tokens * 4),
});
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
		tools?: unknown[],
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
		tools?: unknown[],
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

	test("a turn's ratio of counted to estimated tokens corrects the addition", async () => {
		// Estimated at 2,000 each; limited to a quarter and double.
		for (const [letter, counted, added] of [
			["b", 3000, 3000],
			["c", 1600, 1600],
			["d", 9000, 4000],
			["e", 400, 500],
		] as const) {
			const opening = [user(2000, letter)];
			await remember(openai, opening, usage(counted));
			const later = await estimate(openai, [...opening, user(2000)]);
			expect(later.promptTokens).toBe(counted + added);
		}
		// Too short to tell.
		await remember(openai, [user(500)], usage(1000));
		const later = await estimate(openai, [user(500), user(2000)]);
		expect(later.promptTokens).toBe(3000);
	});

	test("a provider that caches on its own has the whole turn cached", async () => {
		const opening = [user(2000)];
		await remember(implicit, opening, usage(2000));
		expect(await estimate(implicit, [...opening, user(3000)])).toMatchObject({
			promptTokens: 5000,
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
			promptTokens: 510,
			cachedTokens: 0,
		});
	});

	test("the Anthropic format does not make a provider cache only marked text", async () => {
		const scope = { ...implicit, transport: "anthropic", mapping: mapping({}) };
		const opening = [user(2000)];
		await remember(scope, opening, usage(2000, 500));
		expect(await estimate(scope, [...opening, user(10)])).toMatchObject({
			promptTokens: 2010,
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
		// 3,500 tokens are below the model's 4,096.
		expect(
			await estimate(anthropic, [...short, user(2000)], body),
		).toMatchObject({ promptTokens: 3500, cacheWriteTokens: 0 });
		const long = [user(5000)];
		await remember(anthropic, long, usage(5000, 0, 5000));
		expect(await estimate(anthropic, [...long, user(600)], body)).toMatchObject(
			{ cachedTokens: 5000, cacheWriteTokens: 600 },
		);
	});

	test("a provider that caches what is marked has only that cached", async () => {
		const opening = [user(5000)];
		await remember(anthropic, opening, usage(5000));
		expect(await estimate(anthropic, [...opening, user(10)])).toMatchObject({
			promptTokens: 5010,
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
			const tail = text("b".repeat(4000));
			const unmarked = JSON.stringify(tail).length / 4;
			const body = { messages: [text("a", marker), tail] };
			expect(
				await estimate(anthropic, [user(6000), user(1000)], body),
			).toMatchObject({
				promptTokens: 7000,
				cacheWriteTokens: Math.round(7000 - unmarked),
				cacheWrite1hTokens: 0,
			});
		});

		describe("ends at the marked block", () => {
			const block = (tokens: number, extra?: object) => ({
				type: "text",
				text: "a".repeat(tokens * 4),
				...extra,
			});
			const message = (...content: object[]) => ({ role: "user", content });
			const point = { cachePoint: { type: "default" } };
			const tool = (tokens: number, extra?: object) => ({
				name: "read",
				description: "a".repeat(tokens * 4),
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
								tool_calls: [{ function: { arguments: "a".repeat(4000) } }],
							},
						],
					},
				],
			])("of %s", async (_, unmarked, body) => {
				const scope = { ...anthropic, sessionId: crypto.randomUUID() };
				const first = await estimate(scope, [user(10_000)], body);
				expect(first.promptTokens).toBe(10_000);
				// The JSON around the unmarked blocks counts with them.
				expect(first.cacheWriteTokens).toBeLessThanOrEqual(10_000 - unmarked);
				expect(first.cacheWriteTokens).toBeGreaterThan(10_000 - unmarked - 60);
				// A repeat pays the cached price for the marked part only.
				expect(await estimate(scope, [user(10_000)], body)).toMatchObject({
					promptTokens: 10_000,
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

			test("and an image after it is not measured by its data", async () => {
				const prompt: Messages = [
					{
						role: "user",
						content: [
							{ type: "text", text: "a".repeat(40_000) },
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
					expect(first.promptTokens).toBeGreaterThan(10_000);
					expect(first.cacheWriteTokens).toBeLessThanOrEqual(10_000);
					expect(first.cacheWriteTokens).toBeGreaterThan(9900);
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
			).toMatchObject({ promptTokens: 6000, cacheWriteTokens: 0 });
		});

		test("is written for an hour when every marker says so", async () => {
			const messages = [text("a", hour)];
			const prompt = [user(6000)];
			expect(await estimate(anthropic, prompt, { messages })).toMatchObject({
				cacheWriteTokens: 6000,
				cacheWrite1hTokens: 6000,
			});
			const system = [{ type: "text", text: "a", ...marker }];
			expect(
				await estimate({ ...anthropic, organizationId: "other" }, prompt, {
					system,
					messages,
				}),
			).toMatchObject({ cacheWriteTokens: 6000, cacheWrite1hTokens: 0 });
		});

		test("is not written below the model's minimum", async () => {
			const body = { messages: [text("a", marker)] };
			expect(await estimate(anthropic, [user(4000)], body)).toMatchObject({
				promptTokens: 4000,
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
			const tools = [{ type: "function", function: { name: "x" } }];
			const tokens = async (
				messages: Messages,
				scope = openai,
				t?: unknown[],
			) => (await estimate(scope, messages, {}, t)).promptTokens;
			expect(await tokens([user(100)], openai, tools)).toBe(
				100 + Math.round(JSON.stringify(tools).length / 4),
			);
			const call: Messages[number] = {
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "1",
						type: "function",
						function: { name: "read", arguments: "x".repeat(396) },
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
		const first = { promptTokens: 5000, cachedTokens: 0 };
		const repeat = { promptTokens: 5000, cachedTokens: 5000 };
		expect(await estimate(openai, prompt)).toMatchObject({
			...first,
			cacheWriteTokens: 5000,
		});
		expect(await estimate(openai, prompt)).toMatchObject({
			...repeat,
			cacheWriteTokens: 0,
		});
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
		expect((await estimate(openai, prompt)).fromEarlierTurn).toBe(false);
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
		await searched(usage(4000, 0, 3900));
		expect(await estimate(openai, prompt)).toMatchObject({
			promptTokens: 4000,
			cachedTokens: 3900,
		});
	});

	test("a prompt without a cacheable part is new input each time", async () => {
		const marked = { messages: [{ content: [markedText] }] };
		for (const [scope, prompt, body] of [
			[anthropic, [user(5000)], {}],
			[anthropic, [user(4000)], marked],
			[openai, [user(1000)], {}],
			[implicit, [user(1000)], {}],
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

	test("a prompt with a search stays new input", async () => {
		for (let repeat = 0; repeat < 2; repeat++) {
			expect(
				await estimate(openai, [user(5000)], {}, undefined, true),
			).toMatchObject({ cachedTokens: 0, fromEarlierTurn: false });
		}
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
		const found = async (messages: Messages, tools?: unknown[]) =>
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
						{ type: "text", text: "a".repeat(8000) },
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
});
