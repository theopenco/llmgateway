import { beforeEach, describe, expect, test } from "vitest";

import { redisClient } from "@llmgateway/cache";

import {
	estimateCanceledPromptUsage,
	type PromptUsage,
	type PromptUsageScope,
	rememberPromptUsage,
} from "./canceled-prompt-usage.js";

import type { CompletionsRequest } from "@/chat/schemas/completions.js";
import type { ProviderModelMapping } from "@llmgateway/models";

type Messages = CompletionsRequest["messages"];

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
	) {
		rememberPromptUsage(scope, { messages, tools }, reported, false, false);
		await new Promise((resolve) => setTimeout(resolve, 30));
	}

	async function estimate(
		scope: PromptUsageScope,
		messages: Messages,
		body: unknown = {},
		tools?: unknown[],
	) {
		return await estimateCanceledPromptUsage(
			scope,
			{ messages, tools },
			body,
			false,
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
				await estimate(anthropic, prompt, { system, messages }),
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
					mapping: mapping({ imageInputPrice: "1e-6" }),
				}),
			).toBe(1);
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
