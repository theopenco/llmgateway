import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@llmgateway/logger";
import { models } from "@llmgateway/models";

import {
	calculateCosts,
	isBilledFailureFinishReason,
	isRefusalFinishReason,
	resolveByResolution,
	shouldBillCancelledRequests,
	zeroInferenceCosts,
} from "./costs.js";

import type { ProviderModelMapping } from "@llmgateway/models";

const { mockGetEffectiveDiscount } = vi.hoisted(() => ({
	mockGetEffectiveDiscount: vi.fn(),
}));

vi.mock("@llmgateway/db", () => ({
	getEffectiveDiscount: mockGetEffectiveDiscount,
}));

describe("calculateCosts", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(mockGetEffectiveDiscount).mockImplementation(async () => ({
			discount: "0",
			source: "none",
		}));
	});

	it("should calculate costs with provided token counts", async () => {
		const result = await calculateCosts("gpt-4", "openai", null, 100, 50, null);

		expect(result.inputCost).toBeCloseTo(0.001); // 100 * 0.00001
		expect(result.outputCost).toBeCloseTo(0.0015); // 50 * 0.00003
		expect(result.totalCost).toBeCloseTo(0.0025); // 0.001 + 0.0015
		expect(result.promptTokens).toBe(100);
		expect(result.completionTokens).toBe(50);
		expect(result.cachedTokens).toBeNull();
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("should calculate costs with null token counts but provided text", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			null,
			null,
			null,
			{
				prompt: "Hello, how are you?",
				completion: "I'm doing well, thank you for asking!",
			},
		);

		// The exact token counts will depend on the tokenizer, but we can check that they're calculated
		expect(result.promptTokens).toBeGreaterThan(0);
		expect(result.completionTokens).toBeGreaterThan(0);
		expect(result.inputCost).toBeGreaterThan(0);
		expect(result.outputCost).toBeGreaterThan(0);
		expect(result.totalCost).toBeGreaterThan(0);
		expect(result.estimatedCost).toBe(true); // Should be estimated
	});

	it("should calculate costs with null token counts but provided chat messages", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			null,
			null,
			null,
			{
				messages: [
					{ role: "user", content: "Hello, how are you?" },
					{
						role: "assistant",
						content: "I'm doing well, thank you for asking!",
					},
				],
				completion: "I'm doing well, thank you for asking!",
			},
		);

		// The exact token counts will depend on the tokenizer, but we can check that they're calculated
		expect(result.promptTokens).toBeGreaterThan(0);
		expect(result.completionTokens).toBeGreaterThan(0);
		expect(result.inputCost).toBeGreaterThan(0);
		expect(result.outputCost).toBeGreaterThan(0);
		expect(result.totalCost).toBeGreaterThan(0);
		expect(result.estimatedCost).toBe(true); // Should be estimated
	});

	it("should return null costs when model info is not found", async () => {
		// Using a valid model with an invalid provider to test the not-found path
		const result = await calculateCosts(
			"gpt-4",
			"non-existent-provider",
			null,
			100,
			50,
			null,
		);

		expect(result.inputCost).toBeNull();
		expect(result.outputCost).toBeNull();
		expect(result.totalCost).toBeNull();
		expect(result.promptTokens).toBe(100);
		expect(result.completionTokens).toBe(50);
		expect(result.cachedTokens).toBeNull();
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("should return null costs when token counts are null and no text is provided", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			null,
			null,
			null,
		);

		expect(result.inputCost).toBeNull();
		expect(result.outputCost).toBeNull();
		expect(result.totalCost).toBeNull();
		expect(result.promptTokens).toBeNull();
		expect(result.completionTokens).toBeNull();
		expect(result.cachedTokens).toBeNull();
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("should calculate costs with cached tokens for OpenAI (prompt_tokens includes cached)", async () => {
		const result = await calculateCosts("gpt-4o", "openai", null, 100, 50, 20);

		expect(result.inputCost).toBeCloseTo(0.0002); // (100 - 20) * 0.0000025 = 80 * 0.0000025
		expect(result.outputCost).toBeCloseTo(0.0005); // 50 * 0.00001
		expect(result.cachedInputCost).toBeCloseTo(0.000025); // 20 * 0.00000125
		expect(result.totalCost).toBeCloseTo(0.000525); // 0.0002 + 0.0005 + 0.000025
		expect(result.promptTokens).toBe(100);
		expect(result.completionTokens).toBe(50);
		expect(result.cachedTokens).toBe(20);
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("does not add a separate cache write fee for OpenAI", async () => {
		const withoutCacheWrite = await calculateCosts(
			"gpt-4o",
			"openai",
			null,
			100,
			50,
			20,
		);
		const withCacheWrite = await calculateCosts(
			"gpt-4o",
			"openai",
			null,
			100,
			50,
			20,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 30,
			},
		);

		expect(withCacheWrite.inputCost).toBe(withoutCacheWrite.inputCost);
		expect(withCacheWrite.cachedInputCost).toBe(
			withoutCacheWrite.cachedInputCost,
		);
		expect(withCacheWrite.cacheWriteInputCost).toBe(0);
		expect(withCacheWrite.totalCost).toBe(withoutCacheWrite.totalCost);
		expect(withCacheWrite.cacheWriteTokens).toBe(30);
	});

	it("bills GPT-5.6 cache writes at the 1.25x rate (short context)", async () => {
		// prompt_tokens (2006) already includes cached (1920) and cache-write (40)
		// tokens — mirrors OpenAI's documented usage shape for GPT-5.6.
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			2006,
			300,
			1920,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 40,
			},
		);

		expect(result.inputCost).toBeCloseTo(46 * 5e-6, 10); // 2006 - 1920 - 40 uncached
		expect(result.cachedInputCost).toBeCloseTo(1920 * 0.5e-6, 10);
		expect(result.cacheWriteInputCost).toBeCloseTo(40 * 6.25e-6, 10);
		expect(result.outputCost).toBeCloseTo(300 * 30e-6, 10);
		expect(result.pricingTier).toBe("Up to 272K");
		expect(result.pricingPeriod).toBeUndefined();
	});

	it("applies GPT-5.6 long-context pricing above 272K prompt tokens", async () => {
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			300000,
			1000,
			100000,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 50000,
			},
		);

		// The whole request bills at the long-context tier: 2x input, 2x cached,
		// 2x cache write, 1.5x output.
		expect(result.inputCost).toBeCloseTo(150000 * 10e-6, 6); // 300000 - 100000 - 50000 uncached
		expect(result.cachedInputCost).toBeCloseTo(100000 * 1e-6, 6);
		expect(result.cacheWriteInputCost).toBeCloseTo(50000 * 12.5e-6, 6);
		expect(result.outputCost).toBeCloseTo(1000 * 45e-6, 6);
		expect(result.pricingTier).toBe("Over 272K");
	});

	it("bills exactly 272K prompt tokens at the GPT-5.6 short-context tier", async () => {
		// OpenAI documents the long tier as >272K input tokens, so 272,000 itself
		// is still short context.
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			272000,
			1000,
			null,
		);

		expect(result.inputCost).toBeCloseTo(272000 * 5e-6, 6);
		expect(result.outputCost).toBeCloseTo(1000 * 30e-6, 6);
		expect(result.pricingTier).toBe("Up to 272K");
	});

	it("bills 272,001 prompt tokens at the GPT-5.6 long-context tier", async () => {
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			272001,
			1000,
			null,
		);

		expect(result.inputCost).toBeCloseTo(272001 * 10e-6, 6);
		expect(result.outputCost).toBeCloseTo(1000 * 45e-6, 6);
		expect(result.pricingTier).toBe("Over 272K");
	});

	it.each([
		{
			model: "gpt-5.4",
			provider: "openai",
			input: 5e-6,
			cached: 0.5e-6,
			output: 22.5e-6,
		},
		{
			model: "gpt-5.4",
			provider: "azure",
			input: 5e-6,
			cached: 0.5e-6,
			output: 22.5e-6,
		},
		{
			model: "gpt-5.5",
			provider: "openai",
			input: 10e-6,
			cached: 1e-6,
			output: 45e-6,
		},
		{
			model: "gpt-5.5",
			provider: "azure",
			input: 10e-6,
			cached: 1e-6,
			output: 45e-6,
		},
	])(
		"applies $model long-context pricing on $provider above 272K prompt tokens",
		async ({ model, provider, input, cached, output }) => {
			const result = await calculateCosts(
				model,
				provider,
				null,
				300000,
				1000,
				100000,
			);

			expect(result.inputCost).toBeCloseTo(200000 * input, 6);
			expect(result.cachedInputCost).toBeCloseTo(100000 * cached, 6);
			expect(result.outputCost).toBeCloseTo(1000 * output, 6);
			expect(result.pricingTier).toBe("Over 272K");
		},
	);

	it.each([
		{ model: "gpt-5.4-pro", provider: "openai" },
		{ model: "gpt-5.4-pro", provider: "azure" },
		{ model: "gpt-5.5-pro", provider: "openai" },
	])(
		"applies $model long-context pricing on $provider above 272K prompt tokens",
		async ({ model, provider }) => {
			const result = await calculateCosts(
				model,
				provider,
				null,
				272001,
				1000,
				null,
			);

			expect(result.inputCost).toBeCloseTo(272001 * 60e-6, 6);
			expect(result.outputCost).toBeCloseTo(1000 * 270e-6, 6);
			expect(result.pricingTier).toBe("Over 272K");
		},
	);

	it("bills GPT-6 Astra cache writes at the short-context rate", async () => {
		const result = await calculateCosts(
			"gpt-6-astra",
			"openai",
			null,
			2006,
			300,
			1920,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ cacheWriteTokens: 40 },
		);

		expect(result.inputCost).toBeCloseTo(46 * 10e-6, 10);
		expect(result.cachedInputCost).toBeCloseTo(1920 * 1e-6, 10);
		expect(result.cacheWriteInputCost).toBeCloseTo(40 * 12.5e-6, 10);
		expect(result.outputCost).toBeCloseTo(300 * 50e-6, 10);
		expect(result.pricingTier).toBe("Up to 272K");
	});

	it("applies GPT-6 Astra long-context pricing above 272K", async () => {
		const result = await calculateCosts(
			"gpt-6-astra",
			"openai",
			null,
			300000,
			1000,
			100000,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ cacheWriteTokens: 50000 },
		);

		expect(result.inputCost).toBeCloseTo(150000 * 20e-6, 6);
		expect(result.cachedInputCost).toBeCloseTo(100000 * 2e-6, 6);
		expect(result.cacheWriteInputCost).toBeCloseTo(50000 * 25e-6, 6);
		expect(result.outputCost).toBeCloseTo(1000 * 75e-6, 6);
		expect(result.pricingTier).toBe("Over 272K");
	});

	const gpt6Rates = [
		{
			model: "gpt-6-sol",
			input: 2e-6,
			cached: 0.2e-6,
			write: 2.5e-6,
			output: 10e-6,
		},
		{
			model: "gpt-6-luna",
			input: 0.1e-6,
			cached: 0.01e-6,
			write: 0.125e-6,
			output: 0.5e-6,
		},
	];

	it.each(gpt6Rates)(
		"bills $model cache writes at the short-context rate",
		async ({ model, input, cached, write, output }) => {
			const result = await calculateCosts(
				model,
				"openai",
				null,
				2006,
				300,
				1920,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ cacheWriteTokens: 40 },
			);

			expect(result.inputCost).toBeCloseTo(46 * input, 10);
			expect(result.cachedInputCost).toBeCloseTo(1920 * cached, 10);
			expect(result.cacheWriteInputCost).toBeCloseTo(40 * write, 10);
			expect(result.outputCost).toBeCloseTo(300 * output, 10);
			expect(result.pricingTier).toBe("Up to 272K");
		},
	);

	it.each(gpt6Rates)(
		"applies $model long-context pricing above 272K",
		async ({ model, input, cached, write, output }) => {
			const result = await calculateCosts(
				model,
				"openai",
				null,
				300000,
				1000,
				100000,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ cacheWriteTokens: 50000 },
			);

			expect(result.inputCost).toBeCloseTo(150000 * input * 2, 8);
			expect(result.cachedInputCost).toBeCloseTo(100000 * cached * 2, 8);
			expect(result.cacheWriteInputCost).toBeCloseTo(50000 * write * 2, 8);
			expect(result.outputCost).toBeCloseTo(1000 * output * 1.5, 8);
			expect(result.pricingTier).toBe("Over 272K");
		},
	);

	it("should calculate costs with cached tokens for Anthropic (first request - cache creation)", async () => {
		// For Anthropic first request: 4 non-cached + 1659 cache creation = 1663 total tokens, 0 cache reads
		const result = await calculateCosts(
			"claude-3-5-sonnet-20241022",
			"anthropic",
			null,
			1663,
			50,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1659,
			},
		);

		expect(result.inputCost).toBeCloseTo(0.000012); // 4 * 0.000003 (non-cache-write tokens)
		expect(result.outputCost).toBeCloseTo(0.00075); // 50 * 0.000015
		expect(result.cachedInputCost).toBeCloseTo(0); // 0 cache reads
		expect(result.cacheWriteInputCost).toBeCloseTo(0.00622125); // 1659 * 0.00000375
		expect(result.totalCost).toBeCloseTo(0.00698325); // 0.000012 + 0.00075 + 0.00622125
		expect(result.promptTokens).toBe(1663);
		expect(result.completionTokens).toBe(50);
		expect(result.cachedTokens).toBe(0);
		expect(result.cacheWriteTokens).toBe(1659);
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("should price 1h cache writes at the 1h rate when cacheWrite1hTokens is provided", async () => {
		// claude-3-5-sonnet-20241022 input is 3.0/1M; 5m write 3.75/1M; 1h write 6.0/1M.
		// 4 non-cached + 1000 cache creation total (300 5m + 700 1h) = 1004 prompt tokens.
		const result = await calculateCosts(
			"claude-3-5-sonnet-20241022",
			"anthropic",
			null,
			1004,
			50,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: 700,
			},
		);

		expect(result.inputCost).toBeCloseTo(4 * (3.0 / 1e6));
		// 300 tokens at 5m rate (3.75/1M) + 700 tokens at 1h rate (6.0/1M)
		const fiveMinuteCost = 300 * (3.75 / 1e6);
		const oneHourCost = 700 * (6.0 / 1e6);
		expect(result.cacheWriteInputCost).toBeCloseTo(
			fiveMinuteCost + oneHourCost,
		);
		expect(result.cacheWriteTokens).toBe(1000);
	});

	it("should fall back to the 5m rate for cache writes when no 1h count is provided", async () => {
		// Pre-existing behavior: cacheWriteTokens is the sum, priced entirely at 5m rate.
		const result = await calculateCosts(
			"claude-3-5-sonnet-20241022",
			"anthropic",
			null,
			1004,
			50,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1000,
			},
		);

		expect(result.cacheWriteInputCost).toBeCloseTo(1000 * (3.75 / 1e6));
	});

	it("should calculate AWS Bedrock Claude cache write costs", async () => {
		// Bedrock Claude Haiku 4.5 input is 1.0/1M; 5m write 1.25/1M; 1h write 2.0/1M.
		const result = await calculateCosts(
			"claude-haiku-4-5",
			"aws-bedrock",
			null,
			1004,
			50,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1000,
				cacheWrite1hTokens: 700,
			},
		);

		expect(result.inputCost).toBeCloseTo(4 * (1.0 / 1e6));
		expect(result.outputCost).toBeCloseTo(50 * (5.0 / 1e6));
		const fiveMinuteCacheWriteCost = 300 * (1.25 / 1e6);
		const oneHourCacheWriteCost = 700 * (2.0 / 1e6);
		expect(result.cacheWriteInputCost).toBeCloseTo(
			fiveMinuteCacheWriteCost + oneHourCacheWriteCost,
		);
		expect(result.discount).toBeUndefined();
		expect(result.cacheWriteTokens).toBe(1000);
	});

	it.each([
		// model, input, 5m write, 1h write (USD per 1M tokens)
		["claude-sonnet-4-5", 3, 3.75, 6],
		["claude-sonnet-4-6", 3, 3.75, 6],
		["claude-haiku-4-5", 1, 1.25, 2],
		["claude-opus-4-5-20251101", 5, 6.25, 10],
		["claude-opus-4-6", 5, 6.25, 10],
		["claude-opus-4-7", 5, 6.25, 10],
		["claude-sonnet-5", 2, 2.5, 4],
	])(
		"bills Vertex %s cache writes at the write rates",
		async (model, input, write5m, write1h) => {
			// 4 uncached + 300 5m writes + 700 1h writes = 1004 prompt tokens.
			const result = await calculateCosts(
				model,
				"vertex-anthropic",
				null,
				1004,
				50,
				0,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{
					cacheWriteTokens: 1000,
					cacheWrite1hTokens: 700,
				},
			);

			const fiveMinuteWriteCost = 300 * write5m;
			const oneHourWriteCost = 700 * write1h;
			expect(result.inputCost).toBeCloseTo((4 * input) / 1e6, 12);
			expect(result.cacheWriteInputCost).toBeCloseTo(
				(fiveMinuteWriteCost + oneHourWriteCost) / 1e6,
				12,
			);
			expect(result.cacheWriteTokens).toBe(1000);
		},
	);

	it("applies AWS Bedrock 10% regional pricing but not global pricing", async () => {
		const global = await calculateCosts(
			"claude-opus-4-8",
			"aws-bedrock",
			"global",
			1_000_000,
			1_000_000,
			null,
		);

		expect(global.inputCost).toBeCloseTo(5);
		expect(global.outputCost).toBeCloseTo(25);

		const geo = await calculateCosts(
			"claude-opus-4-8",
			"aws-bedrock",
			"us",
			1_000_000,
			1_000_000,
			null,
		);

		expect(geo.inputCost).toBeCloseTo(5.5);
		expect(geo.outputCost).toBeCloseTo(27.5);

		const crossRegion = await calculateCosts(
			"claude-opus-4-6",
			"aws-bedrock",
			"eu-west-2",
			1_000_000,
			1_000_000,
			null,
		);

		expect(crossRegion.inputCost).toBeCloseTo(5.5);
		expect(crossRegion.outputCost).toBeCloseTo(27.5);

		const geoCacheWrite5m = await calculateCosts(
			"claude-opus-4-8",
			"aws-bedrock",
			"us",
			1_000_000,
			0,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1_000_000,
			},
		);

		expect(geoCacheWrite5m.cacheWriteInputCost).toBeCloseTo(6.875);

		const geoCacheWrite1h = await calculateCosts(
			"claude-opus-4-8",
			"aws-bedrock",
			"us",
			1_000_000,
			0,
			0,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{
				cacheWriteTokens: 1_000_000,
				cacheWrite1hTokens: 1_000_000,
			},
		);

		expect(geoCacheWrite1h.cacheWriteInputCost).toBeCloseTo(11);

		const geoCacheRead = await calculateCosts(
			"claude-opus-4-8",
			"aws-bedrock",
			"us",
			1_000_000,
			0,
			1_000_000,
		);

		expect(geoCacheRead.cachedInputCost).toBeCloseTo(0.55);
	});

	it.each([
		{ provider: "anthropic", region: null, cachedInputCost: 0.1 },
		{ provider: "azure-anthropic", region: null, cachedInputCost: 0.1 },
		{ provider: "aws-bedrock", region: "global", cachedInputCost: 0.1 },
		{ provider: "aws-bedrock", region: "us", cachedInputCost: 0.11 },
		{ provider: "aws-bedrock", region: "eu", cachedInputCost: 0.11 },
	])(
		"bills 1M cached Claude Sonnet 5.5 tokens on $provider:$region at 0.05x input",
		async ({ provider, region, cachedInputCost }) => {
			const result = await calculateCosts(
				"claude-sonnet-5-5",
				provider,
				region,
				1_000_000,
				0,
				1_000_000,
			);

			expect(result.cachedInputCost).toBeCloseTo(cachedInputCost, 10);
		},
	);

	it.each([
		["claude-opus-5-6", "anthropic", null, 4, 20, 0.2],
		["claude-opus-5-6", "azure-anthropic", null, 4, 20, 0.2],
		["claude-opus-5-6", "aws-bedrock", "global", 4, 20, 0.2],
		["claude-opus-5-6", "aws-bedrock", "us", 4.4, 22, 0.22],
		["claude-opus-5-6", "vertex-anthropic", "global", 4, 20, 0.2],
		["claude-opus-5-6", "vertex-anthropic", "eu", 4.4, 22, 0.22],
		["claude-sonnet-5-6", "anthropic", null, 2, 10, 0.1],
		["claude-sonnet-5-6", "azure-anthropic", null, 2, 10, 0.1],
		["claude-sonnet-5-6", "aws-bedrock", "global", 2, 10, 0.1],
		["claude-sonnet-5-6", "aws-bedrock", "us", 2.2, 11, 0.11],
		["claude-sonnet-5-6", "vertex-anthropic", "global", 2, 10, 0.1],
		["claude-sonnet-5-6", "vertex-anthropic", "eu", 2.2, 11, 0.11],
	] as const)(
		"bills %s on %s:%s at the published rates",
		async (model, provider, region, input, output, cached) => {
			const result = await calculateCosts(
				model,
				provider,
				region,
				2_000_000,
				1_000_000,
				1_000_000,
			);

			expect(result.inputCost).toBeCloseTo(input, 10);
			expect(result.outputCost).toBeCloseTo(output, 10);
			expect(result.cachedInputCost).toBeCloseTo(cached, 10);
		},
	);

	it("should calculate costs with cached tokens for Anthropic (subsequent request - cache read)", async () => {
		// For Anthropic subsequent request: 4 non-cached + 1659 cache read = 1663 total tokens, 1659 cache reads
		const result = await calculateCosts(
			"claude-3-5-sonnet-20241022",
			"anthropic",
			null,
			1663,
			50,
			1659,
		);

		expect(result.inputCost).toBeCloseTo(0.000012); // 4 * 0.000003 (only non-cached tokens at full price)
		expect(result.outputCost).toBeCloseTo(0.00075); // 50 * 0.000015
		expect(result.cachedInputCost).toBeCloseTo(0.0004977); // 1659 * 0.0000003 (cached token price)
		expect(result.cacheWriteInputCost).toBeCloseTo(0);
		expect(result.totalCost).toBeCloseTo(0.0012597); // 0.000012 + 0.00075 + 0.0004977
		expect(result.promptTokens).toBe(1663);
		expect(result.completionTokens).toBe(50);
		expect(result.cachedTokens).toBe(1659);
		expect(result.estimatedCost).toBe(false); // Not estimated
	});

	it("should apply discount when model has discount field", async () => {
		vi.mocked(mockGetEffectiveDiscount).mockResolvedValueOnce({
			discount: "0.1",
			source: "global_provider",
			discountId: "disc-global-openai",
		});
		const resultWithDiscount = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			100,
			50,
			null,
		);

		expect(resultWithDiscount.discount).toBeCloseTo(0.1);
		expect(resultWithDiscount.inputCost).toBeCloseTo(0.0009);
		expect(resultWithDiscount.outputCost).toBeCloseTo(0.00135);
		expect(resultWithDiscount.totalCost).toBeCloseTo(0.00225);
		expect(mockGetEffectiveDiscount).toHaveBeenCalledWith(
			null,
			"openai",
			"gpt-4",
		);
	});

	it("bills web search at full price when the discount excludes it", async () => {
		const run = () =>
			calculateCosts(
				"gemini-2.5-pro",
				"google-vertex",
				null,
				1000,
				700,
				200,
				undefined,
				null,
				0,
				undefined,
				0,
				2, // webSearchCount
			);
		const base = await run();
		vi.mocked(mockGetEffectiveDiscount).mockResolvedValueOnce({
			discount: "0.5",
			source: "global_provider",
			discountId: "disc-google",
			excludedCostTypes: ["web_search"],
		});
		const excluded = await run();
		vi.mocked(mockGetEffectiveDiscount).mockResolvedValueOnce({
			discount: "0.5",
			source: "global_provider",
			discountId: "disc-google",
			excludedCostTypes: [],
		});
		const included = await run();

		expect(base.webSearchCost).toBeGreaterThan(0);
		expect(base.cachedInputCost).toBeGreaterThan(0);
		expect(excluded.webSearchCost).toBeCloseTo(base.webSearchCost!);
		expect(included.webSearchCost).toBeCloseTo(base.webSearchCost! / 2);
		for (const result of [excluded, included]) {
			expect(result.discount).toBeCloseTo(0.5);
			expect(result.inputCost).toBeCloseTo(base.inputCost! / 2);
			expect(result.outputCost).toBeCloseTo(base.outputCost! / 2);
			expect(result.cachedInputCost).toBeCloseTo(base.cachedInputCost! / 2);
		}
		const discountedNonSearch = (base.totalCost! - base.webSearchCost!) / 2;
		expect(excluded.totalCost).toBeCloseTo(
			discountedNonSearch + base.webSearchCost!,
		);
	});

	it("should not include discount field when no discount applied", async () => {
		const result = await calculateCosts("gpt-4", "azure", null, 100, 50, null);

		expect(result.discount).toBeUndefined();
	});

	it("should calculate input costs even when output tokens are zero", async () => {
		const result = await calculateCosts("gpt-4", "openai", null, 100, 0, null);

		expect(result.inputCost).toBeCloseTo(0.001); // 100 * 0.00001
		expect(result.outputCost).toBeCloseTo(0); // 0 * 0.00003
		expect(result.totalCost).toBeCloseTo(0.001); // 0.001 + 0
		expect(result.promptTokens).toBe(100);
		expect(result.completionTokens).toBe(0);
		expect(result.estimatedCost).toBe(false);
	});

	it("should calculate input costs when completion tokens are null but prompt tokens exist", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			100,
			null,
			null,
		);

		expect(result.inputCost).toBeCloseTo(0.001); // 100 * 0.00001
		expect(result.outputCost).toBeCloseTo(0); // 0 * 0.00003 (completion tokens set to 0)
		expect(result.totalCost).toBeCloseTo(0.001); // 0.001 + 0
		expect(result.promptTokens).toBe(100);
		expect(result.completionTokens).toBe(0); // Should default to 0
		expect(result.estimatedCost).toBe(false);
	});

	it("should include tool results in completion token estimation", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			null,
			null,
			null,
			{
				prompt: "What's the weather like?",
				completion: "", // Empty completion
				toolResults: [
					{
						id: "call_1",
						type: "function",
						function: {
							name: "get_weather",
							arguments: '{"location": "San Francisco"}',
						},
					},
					{
						id: "call_2",
						type: "function",
						function: {
							name: "get_temperature",
							arguments: '{"location": "New York", "units": "celsius"}',
						},
					},
				],
			},
		);

		// Should calculate tokens for tool calls even with empty completion
		expect(result.promptTokens).toBeGreaterThan(3);
		expect(result.completionTokens).toBeGreaterThan(10); // Should include tool call tokens
		expect(result.inputCost).toBeGreaterThan(0.000001);
		expect(result.outputCost).toBeGreaterThan(0.00001); // Should have cost from tool calls
		expect(result.totalCost).toBeGreaterThan(0.00001);
		expect(result.estimatedCost).toBe(true);
	});

	it("should handle tool results with missing function data gracefully", async () => {
		const result = await calculateCosts(
			"gpt-4",
			"openai",
			null,
			null,
			null,
			null,
			{
				prompt: "What's the weather like?",
				completion: "Here's the weather:",
				toolResults: [
					{ id: "call_1", type: "function" } as any, // Missing function data
					{ id: "call_2", type: "function", function: {} as any }, // Missing name and arguments
					{
						id: "call_3",
						type: "function",
						function: {
							name: "get_weather",
							arguments: '{"location": "Paris"}',
						},
					},
				],
			},
		);

		// Should still work with partial tool result data
		expect(result.promptTokens).toBeGreaterThan(0);
		expect(result.completionTokens).toBeGreaterThan(0);
		expect(result.estimatedCost).toBe(true);
	});

	it("should include reasoning tokens in output cost calculation", async () => {
		// Test with Google model that has reasoning tokens
		// For Google providers, completionTokens already includes reasoning
		// (merged during token extraction), so we pass 700 = 500 output + 200 reasoning
		const result = await calculateCosts(
			"gemini-2.5-pro",
			"google-ai-studio",
			null,
			1000,
			700, // completionTokens includes reasoning for Google
			null,
			undefined,
			200, // 200 reasoning tokens (for display, not added again)
		);

		// For Google: gemini-2.5-pro
		// inputPrice: 1.25 / 1e6
		// outputPrice: 10.0 / 1e6
		// Total output tokens = 700 (completionTokens already includes reasoning)
		expect(result.inputCost).toBeCloseTo(0.00125); // 1000 * 1.25e-6
		expect(result.outputCost).toBeCloseTo(0.007); // 700 * 10.0e-6
		expect(result.totalCost).toBeCloseTo(0.00825); // 0.00125 + 0.007
		expect(result.promptTokens).toBe(1000);
		expect(result.completionTokens).toBe(700);
		expect(result.estimatedCost).toBe(false);
	});

	it("uses separately reported reasoning when completion is unavailable", async () => {
		const result = await calculateCosts(
			"gemini-2.5-pro",
			"google-ai-studio",
			null,
			1000,
			null,
			null,
			undefined,
			200,
		);

		expect(result.outputCost).toBeCloseTo(0.002);
		expect(result.totalCost).toBeCloseTo(0.00325);
		expect(result.completionTokens).toBe(200);
		expect(result.estimatedCost).toBe(false);
	});

	it("should not double-bill DeepSeek reasoning tokens", async () => {
		const result = await calculateCosts(
			"deepseek-v4-flash-vision-exp",
			"deepseek",
			null,
			1000,
			330,
			null,
			undefined,
			267,
		);

		expect([0.0002178, 0.0004356]).toContain(result.outputCost);
		expect(result.completionTokens).toBe(330);
	});

	it("should not double-bill Baidu reasoning tokens", async () => {
		// Qianfan reports reasoning in completion_tokens_details while already
		// counting it inside completion_tokens: a thinking-only reply comes back
		// as completion_tokens === reasoning_tokens, so adding it again would
		// double the billed output.
		const result = await calculateCosts(
			"glm-5.3",
			"baidu",
			null,
			1000,
			400, // completionTokens already includes the 400 reasoning tokens
			null,
			undefined,
			400,
		);

		// inputPrice 1.4e-6, outputPrice 4.4e-6.
		expect(result.inputCost).toBeCloseTo(0.0014, 10);
		expect(result.outputCost).toBeCloseTo(0.00176, 10); // 400 * 4.4e-6, not 800
		expect(result.completionTokens).toBe(400);
	});

	it("should handle null reasoning tokens gracefully", async () => {
		const result = await calculateCosts(
			"gemini-2.5-pro",
			"google-ai-studio",
			null,
			1000,
			500,
			null,
			undefined,
			null, // No reasoning tokens
		);

		// Should calculate costs normally with just completion tokens
		expect(result.inputCost).toBeCloseTo(0.00125); // 1000 * 1.25e-6
		expect(result.outputCost).toBeCloseTo(0.005); // 500 * 10.0e-6
		expect(result.totalCost).toBeCloseTo(0.00625); // 0.00125 + 0.005
	});

	it("should track image input tokens and costs separately", async () => {
		// Test with gemini-3-pro-image-preview which has imageInputPrice
		const result = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-ai-studio",
			null,
			1000, // text prompt tokens
			500, // completion tokens
			null, // no cached tokens
			undefined,
			null, // no reasoning tokens
			0, // no output images
			undefined, // no image size
			2, // 2 input images
		);

		// Each input image is 560 tokens at $2/1M = $0.00112 per image
		expect(result.imageInputTokens).toBe(1120); // 2 * 560
		expect(result.imageInputCost).toBeCloseTo(0.00224); // 1120 * 2e-6
		// promptTokens should include image input tokens
		expect(result.promptTokens).toBe(2120); // 1000 text + 1120 image
		// inputCost includes both text and image input costs
		// eslint-disable-next-line no-mixed-operators
		expect(result.inputCost).toBeCloseTo(1000 * (2 / 1e6) + 0.00224);
		// totalCost = inputCost + outputCost (image costs are folded into input/output costs)
		expect(result.totalCost).toBeCloseTo(
			(result.inputCost ?? 0) + (result.outputCost ?? 0),
		);
	});

	it("does not add reported Google image tokens on top of the prompt", async () => {
		// Google's promptTokenCount already includes the IMAGE modality tokens.
		const result = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-ai-studio",
			null,
			526, // 10 text + 516 image
			500,
			null,
			undefined,
			null,
			0,
			undefined,
			2, // input images; the reported count takes precedence
			null,
			null,
			undefined,
			516, // reported IMAGE modality tokens
		);

		expect(result.imageInputTokens).toBe(516);
		expect(result.imageInputCost).toBeCloseTo(516 * (2 / 1e6));
		expect(result.promptTokens).toBe(526);
		expect(result.inputCost).toBeCloseTo(526 * (2 / 1e6));
	});

	it("bills gemini-2.5-flash-image text output at the text rate", async () => {
		// Live AI Studio usage: 1302 candidate tokens, 1290 of them IMAGE
		const result = await calculateCosts(
			"gemini-2.5-flash-image",
			"google-vertex",
			null,
			5,
			1302,
			null,
			undefined,
			null,
			1,
			undefined,
			0,
			null,
			null,
			undefined,
			undefined,
			1290,
		);

		const imageCost = 1290 * (30 / 1e6);
		const textCost = 12 * (2.5 / 1e6);
		expect(result.imageOutputTokens).toBe(1290);
		expect(result.imageOutputCost).toBeCloseTo(imageCost);
		expect(result.outputCost).toBeCloseTo(textCost + imageCost);
		expect(result.inputCost).toBeCloseTo(5 * (0.3 / 1e6));
	});

	it("should track image output tokens and costs separately", async () => {
		// Test with gemini-3-pro-image-preview for image output
		const result = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-ai-studio",
			null,
			1000, // text prompt tokens
			2500, // completion tokens (includes 1120 * 2 = 2240 image tokens for 2 images)
			null, // no cached tokens
			undefined,
			null, // no reasoning tokens
			2, // 2 output images
			"1K", // 1K image size = 1120 tokens per image
			0, // no input images
		);

		// Each 1K output image is 1120 tokens at $120/1M
		expect(result.imageOutputTokens).toBe(2240); // 2 * 1120
		expect(result.imageOutputCost).toBeCloseTo(0.2688); // 2240 * 120e-6
		// outputCost includes both text and image output costs
		// text: (2500 - 2240) * 12e-6 = 260 * 12e-6 = 0.00312
		// image: 2240 * 120e-6 = 0.2688
		expect(result.outputCost).toBeCloseTo(0.00312 + 0.2688);
		// totalCost = inputCost + outputCost (image costs are folded into input/output costs)
		expect(result.totalCost).toBeCloseTo(
			(result.inputCost ?? 0) + (result.outputCost ?? 0),
		);
	});

	describe("service tiers (Flex / Priority)", () => {
		it("applies the Priority multiplier (1.8x) to token costs", async () => {
			const result = await calculateCosts(
				"gemini-2.5-pro",
				"google-vertex",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			expect(result.inputCost).toBeCloseTo(0.00125 * 1.8); // 0.00225
			expect(result.outputCost).toBeCloseTo(0.007 * 1.8); // 0.0126
			expect(result.totalCost).toBeCloseTo((0.00125 + 0.007) * 1.8);
		});

		it("halves Kimi K3 token costs on AWS Bedrock Flex", async () => {
			const result = await calculateCosts(
				"kimi-k3",
				"aws-bedrock",
				"us",
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "flex" },
			);
			expect(result.inputCost).toBeCloseTo(0.00165, 9);
			expect(result.outputCost).toBeCloseTo(0.005775, 9);
		});

		it("applies the Flex multiplier (0.5x) to token costs", async () => {
			const result = await calculateCosts(
				"gemini-3.5-flash",
				"google-vertex",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "flex" },
			);
			expect(result.inputCost).toBeCloseTo(0.0015 * 0.5);
			expect(result.outputCost).toBeCloseTo(0.0063 * 0.5);
		});

		it("applies Google AI Studio Flex multipliers to configured models", async () => {
			const result = await calculateCosts(
				"gemini-2.5-pro",
				"google-ai-studio",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "flex" },
			);
			expect(result.inputCost).toBeCloseTo(0.00125 * 0.5);
			expect(result.outputCost).toBeCloseTo(0.007 * 0.5);
			expect(result.totalCost).toBeCloseTo((0.00125 + 0.007) * 0.5);
		});

		it("applies model-specific OpenAI Priority multipliers", async () => {
			const result = await calculateCosts(
				"gpt-5.4",
				"openai",
				null,
				1000,
				700,
				200,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			const standardInputCost = 800 * 2.5e-6;
			const standardCachedInputCost = 200 * 0.25e-6;
			const standardOutputCost = 700 * 15e-6;
			const standardCost =
				standardInputCost + standardCachedInputCost + standardOutputCost;
			expect(result.inputCost).toBeCloseTo(standardInputCost * 2, 8);
			expect(result.cachedInputCost).toBeCloseTo(
				standardCachedInputCost * 2,
				8,
			);
			expect(result.outputCost).toBeCloseTo(standardOutputCost * 2, 8);
			expect(result.totalCost).toBeCloseTo(standardCost * 2, 8);
		});

		it("applies the Fireworks Priority multiplier (1.25x) to token costs", async () => {
			const result = await calculateCosts(
				"kimi-k3",
				"fireworks",
				null,
				1000,
				700,
				200,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			// Fireworks publishes Kimi K3 Priority at $3.75 / $0.375 / $18.75 per
			// million, i.e. exactly 1.25x the standard $3.00 / $0.30 / $15.00.
			expect(result.inputCost).toBeCloseTo(800 * 3.75e-6, 8);
			expect(result.cachedInputCost).toBeCloseTo(200 * 0.375e-6, 8);
			expect(result.outputCost).toBeCloseTo(700 * 18.75e-6, 8);
		});

		it("bills a downgraded request (servedServiceTier null) at standard rates", async () => {
			const result = await calculateCosts(
				"gemini-2.5-pro",
				"google-vertex",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: null },
			);
			expect(result.inputCost).toBeCloseTo(0.00125);
			expect(result.outputCost).toBeCloseTo(0.007);
		});

		it("scales image output cost by the served tier (Flex honored on image model)", async () => {
			const result = await calculateCosts(
				"gemini-3-pro-image-preview",
				"google-vertex",
				null,
				1000,
				2500,
				null,
				undefined,
				null,
				2,
				"1K",
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "flex" },
			);
			// image output 2240 tokens * 120e-6 * 0.5 (Flex)
			expect(result.imageOutputCost).toBeCloseTo(0.2688 * 0.5);
		});

		it("does not scale flat web-search fees by the tier", async () => {
			const result = await calculateCosts(
				"gemini-2.5-pro",
				"google-vertex",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				1, // webSearchCount
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			// token costs scale 1.8x, but the per-search fee stays flat at $0.035
			expect(result.inputCost).toBeCloseTo(0.00125 * 1.8);
			expect(result.webSearchCost).toBeCloseTo(0.035);
		});

		it("ignores the tier for providers without configured service tiers", async () => {
			const result = await calculateCosts(
				"claude-3-5-sonnet-20241022",
				"anthropic",
				null,
				100,
				50,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			expect(result.inputCost).toBeCloseTo(0.0003);
			expect(result.outputCost).toBeCloseTo(0.00075);
		});

		it("ignores the tier for model mappings without configured service tier support", async () => {
			const result = await calculateCosts(
				"gpt-4",
				"openai",
				null,
				100,
				50,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			expect(result.inputCost).toBeCloseTo(0.001);
			expect(result.outputCost).toBeCloseTo(0.0015);
		});

		it("ignores Google AI Studio tiers for unsupported model mappings", async () => {
			const result = await calculateCosts(
				"gemini-3.1-flash-image-preview",
				"google-ai-studio",
				null,
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "flex" },
			);
			expect(result.inputCost).toBeCloseTo(0.0005);
			expect(result.outputCost).toBeCloseTo(0.0021);
		});

		it("applies the Azure Priority multiplier (2.5x) to gpt-5.5", async () => {
			const result = await calculateCosts(
				"gpt-5.5",
				"azure",
				null,
				1000,
				700,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			expect(result.inputCost).toBeCloseTo(0.005 * 2.5);
			expect(result.outputCost).toBeCloseTo(0.021 * 2.5);
		});

		it("applies the Azure Priority multiplier (1.75x) to gpt-4.1", async () => {
			const result = await calculateCosts(
				"gpt-4.1",
				"azure",
				null,
				1000,
				700,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			expect(result.inputCost).toBeCloseTo(0.002 * 1.75);
			expect(result.outputCost).toBeCloseTo(0.0056 * 1.75);
		});

		it("bills an Azure request Microsoft downgraded to standard at standard rates", async () => {
			const result = await calculateCosts(
				"gpt-5.5",
				"azure",
				null,
				1000,
				700,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: null },
			);
			expect(result.inputCost).toBeCloseTo(0.005);
			expect(result.outputCost).toBeCloseTo(0.021);
		});

		it("ignores Google Vertex tiers outside the global endpoint", async () => {
			const result = await calculateCosts(
				"gemini-3.5-flash",
				"google-vertex",
				"eu",
				1000,
				700,
				null,
				undefined,
				200,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ servedServiceTier: "priority" },
			);
			// EU regional rates (1.65 / 9.9 per 1M), no Priority multiplier.
			expect(result.inputCost).toBeCloseTo(0.00165);
			expect(result.outputCost).toBeCloseTo(0.00693);
		});
	});

	const gptImageTokenModels = [
		"gpt-image-2",
		"gpt-image-2.5-sunburst",
		"gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst",
		"gpt-image-2.6-flare",
	];

	describe("SVG author usage", () => {
		async function svgCosts(
			model: string | null,
			organizationId: string | null = null,
			effectiveDiscount?: { discount: string; source: "org_provider_model" },
		) {
			return await calculateCosts(
				"gpt-image-2.6-flare",
				"openai",
				null,
				10,
				400,
				null,
				undefined,
				null,
				1,
				undefined,
				0,
				null,
				organizationId,
				"medium",
				0,
				400,
				{
					effectiveDiscount,
					svgAuthorUsage: {
						model,
						inputTokens: 1000,
						outputTokens: 2000,
						reasoningTokens: 500,
					},
				},
			);
		}

		it.each(["gpt-5.4-mini", "gpt-5.4-mini-2026-03-17"])(
			"bills %s authoring tokens at the author's rates",
			async (author) => {
				const result = await svgCosts(author);

				const imageInputCost = 10 * 5e-6;
				const authorInputCost = 1000 * 0.75e-6;
				const imageOutputCost = 400 * 30e-6;
				const authorOutputCost = 2000 * 4.5e-6;
				expect(result.inputCost).toBeCloseTo(
					imageInputCost + authorInputCost,
					10,
				);
				expect(result.outputCost).toBeCloseTo(
					imageOutputCost + authorOutputCost,
					10,
				);
				expect(result.imageOutputCost).toBeCloseTo(400 * 30e-6, 10);
				expect(result.totalCost).toBeCloseTo(0.0218, 10);
			},
		);

		it.each([null, "unlisted-svg-author"])(
			"does not invent a rate for an unknown author (%s)",
			async (author) => {
				const error = vi.spyOn(logger, "error");
				const result = await svgCosts(author);
				expect(result.inputCost).toBeCloseTo(10 * 5e-6, 10);
				expect(result.outputCost).toBeCloseTo(400 * 30e-6, 10);
				expect(error).toHaveBeenCalledWith(
					"Unknown SVG author model, authoring cost omitted for reconciliation",
					{ authorModel: author },
				);
			},
		);
		it.each([
			["0.2", "0", false],
			["0", "0.5", false],
			["0.2", "0.5", false],
			["0.2", "0.5", true],
		] as const)(
			"applies image discount %s and author discount %s independently (pre-resolved %s)",
			async (imageDiscount, authorDiscount, preResolved) => {
				mockGetEffectiveDiscount.mockImplementation(
					async (
						_organizationId: string | null,
						_provider: string,
						model: string,
					) => ({
						discount: model === "gpt-5.4-mini" ? authorDiscount : imageDiscount,
						source: "org_provider_model",
					}),
				);
				const result = await svgCosts(
					"gpt-5.4-mini-2026-03-17",
					"test-org",
					preResolved
						? { discount: imageDiscount, source: "org_provider_model" }
						: undefined,
				);
				const imageMultiplier = new Decimal(1).minus(imageDiscount);
				const authorMultiplier = new Decimal(1).minus(authorDiscount);
				expect(result.inputCost).toBeCloseTo(
					new Decimal("0.00005")
						.times(imageMultiplier)
						.plus(new Decimal("0.00075").times(authorMultiplier))
						.toNumber(),
					10,
				);
				expect(result.outputCost).toBeCloseTo(
					new Decimal("0.012")
						.times(imageMultiplier)
						.plus(new Decimal("0.009").times(authorMultiplier))
						.toNumber(),
					10,
				);
				expect(mockGetEffectiveDiscount).toHaveBeenCalledWith(
					"test-org",
					"openai",
					"gpt-5.4-mini",
				);
			},
		);
	});

	it.each(gptImageTokenModels)(
		"should use reported image output tokens for %s",
		async (model) => {
			const result = await calculateCosts(
				model,
				"openai",
				null,
				1000,
				2000,
				null,
				undefined,
				null,
				1,
				"1024x1024",
				0,
				null,
				null,
				"low",
			);

			const expectedInputCost = 1000 * (5 / 1e6);
			const expectedImageOutputCost = 2000 * (30 / 1e6);

			expect(result.imageOutputTokens).toBe(2000);
			expect(result.imageOutputCost).toBeCloseTo(expectedImageOutputCost);
			expect(result.outputCost).toBeCloseTo(expectedImageOutputCost);
			expect(result.inputCost).toBeCloseTo(expectedInputCost);
			expect(result.totalCost).toBeCloseTo(
				expectedInputCost + expectedImageOutputCost,
			);
		},
	);

	it.each(gptImageTokenModels)(
		"should bill reported image input tokens at imageInputPrice for %s edits",
		async (model) => {
			// /v1/images/edits sends input images as part of the prompt. OpenAI's
			// usage payload reports text vs image tokens via input_tokens_details.
			// We expect the gateway to bill the image portion at imageInputPrice
			// ($8/M) and the remaining text portion at inputPrice ($5/M) — without
			// double-billing image tokens at the text rate.
			const promptTokens = 524; // 12 text + 512 image (from real OpenAI response)
			const reportedImageInputTokens = 512;
			const completionTokens = 196;
			const reportedImageOutputTokens = 196;

			const result = await calculateCosts(
				model,
				"openai",
				null,
				promptTokens,
				completionTokens,
				null, // cachedTokens
				undefined, // fullOutput
				null, // reasoningTokens
				1, // outputImageCount
				"1024x1024", // imageSize
				0, // inputImageCount (not used for openai)
				null, // webSearchCount
				null, // organizationId
				"low", // imageQuality
				reportedImageInputTokens,
				reportedImageOutputTokens,
			);

			const expectedTextInputCost =
				(promptTokens - reportedImageInputTokens) * (5 / 1e6);
			const expectedImageInputCost = reportedImageInputTokens * (8 / 1e6);
			const expectedImageOutputCost = reportedImageOutputTokens * (30 / 1e6);

			expect(result.imageInputTokens).toBe(reportedImageInputTokens);
			expect(result.imageInputCost).toBeCloseTo(expectedImageInputCost);
			expect(result.imageOutputTokens).toBe(reportedImageOutputTokens);
			expect(result.imageOutputCost).toBeCloseTo(expectedImageOutputCost);
			expect(result.inputCost).toBeCloseTo(
				expectedTextInputCost + expectedImageInputCost,
			);
			expect(result.outputCost).toBeCloseTo(expectedImageOutputCost);
			expect(result.totalCost).toBeCloseTo(
				expectedTextInputCost +
					expectedImageInputCost +
					expectedImageOutputCost,
			);
		},
	);

	it("bills Google's reported image output tokens over the image count", async () => {
		const reported = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-vertex",
			null,
			13,
			1338, // 1120 image + 218 thinking
			null,
			undefined,
			218,
			2, // miscounted: interim thought image included
			"1K",
			0,
			null,
			null,
			undefined,
			null,
			1120,
		);
		const counted = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-vertex",
			null,
			13,
			1338,
			null,
			undefined,
			218,
			1,
			"1K",
		);

		expect(reported.imageOutputTokens).toBe(1120);
		expect(reported.imageOutputCost).toBeCloseTo(counted.imageOutputCost!);
		expect(reported.outputCost).toBeCloseTo(counted.outputCost!);
	});

	it.each(["gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"])(
		"should split azure image/text input pricing for %s",
		async (model) => {
			const promptTokens = 524;
			const reportedImageInputTokens = 512;
			const completionTokens = 196;
			const reportedImageOutputTokens = 196;

			const result = await calculateCosts(
				model,
				"azure",
				null,
				promptTokens,
				completionTokens,
				null,
				undefined,
				null,
				1,
				"1024x1024",
				0,
				null,
				null,
				"low",
				reportedImageInputTokens,
				reportedImageOutputTokens,
			);

			const expectedTextInputCost =
				(promptTokens - reportedImageInputTokens) * (5 / 1e6);
			const expectedImageInputCost = reportedImageInputTokens * (8 / 1e6);
			const expectedImageOutputCost = reportedImageOutputTokens * (30 / 1e6);

			expect(result.imageInputTokens).toBe(reportedImageInputTokens);
			expect(result.imageInputCost).toBeCloseTo(expectedImageInputCost);
			expect(result.inputCost).toBeCloseTo(
				expectedTextInputCost + expectedImageInputCost,
			);
			expect(result.outputCost).toBeCloseTo(expectedImageOutputCost);
			expect(result.discount).toBeUndefined();
		},
	);

	it.each(gptImageTokenModels)(
		"should split cached tokens between text and image rates for %s",
		async (model) => {
			// OpenAI returns a single cached_tokens count without splitting text/image,
			// so we apportion by the overall image:text ratio in prompt_tokens. With
			// promptTokens=1000, imageInputTokens=800, cachedTokens=500 → ratio 0.8 →
			// 400 cached image tokens billed at $2/M, 100 cached text at $1.25/M.
			const promptTokens = 1000;
			const reportedImageInputTokens = 800;
			const cachedTokens = 500;

			const result = await calculateCosts(
				model,
				"openai",
				null,
				promptTokens,
				0, // completionTokens
				cachedTokens,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				reportedImageInputTokens,
				null,
			);

			const expectedCachedImageTokens = 400; // 500 * (800/1000)
			const expectedCachedTextTokens = 100;
			const expectedUncachedImageTokens = 400; // 800 - 400
			const expectedUncachedTextTokens = 100; // (1000 - 800) - 100

			const expectedImageInputCost = expectedUncachedImageTokens * (8 / 1e6);
			const expectedTextInputCost = expectedUncachedTextTokens * (5 / 1e6);
			const cachedTextCost = (expectedCachedTextTokens * 1.25) / 1e6;
			const cachedImageCost = (expectedCachedImageTokens * 2) / 1e6;
			const expectedCachedInputCost = cachedTextCost + cachedImageCost;

			expect(result.imageInputTokens).toBe(reportedImageInputTokens);
			expect(result.imageInputCost).toBeCloseTo(expectedImageInputCost);
			expect(result.inputCost).toBeCloseTo(
				expectedTextInputCost + expectedImageInputCost,
			);
			expect(result.cachedInputCost).toBeCloseTo(expectedCachedInputCost);
			expect(result.totalCost).toBeCloseTo(
				expectedTextInputCost +
					expectedImageInputCost +
					expectedCachedInputCost,
			);
		},
	);

	it.each(gptImageTokenModels)(
		"should bill cached image tokens for %s even when fully cached",
		async (model) => {
			// Edge case: cached_tokens equals image_tokens. All image is cached, all
			// text is uncached. Image is billed entirely at the cached image rate.
			const promptTokens = 524;
			const reportedImageInputTokens = 512;
			const cachedTokens = 512; // every image token is a cache hit

			const result = await calculateCosts(
				model,
				"openai",
				null,
				promptTokens,
				0,
				cachedTokens,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				reportedImageInputTokens,
				null,
			);

			const ratio = reportedImageInputTokens / promptTokens;
			const expectedCachedImage = Math.min(
				cachedTokens,
				reportedImageInputTokens,
				Math.round(cachedTokens * ratio),
			);
			const expectedCachedText = cachedTokens - expectedCachedImage;
			const expectedUncachedImage =
				reportedImageInputTokens - expectedCachedImage;
			const expectedUncachedText =
				promptTokens - reportedImageInputTokens - expectedCachedText;

			const uncachedTextCost = (expectedUncachedText * 5) / 1e6;
			const uncachedImageCost = (expectedUncachedImage * 8) / 1e6;
			const cachedTextCost = (expectedCachedText * 1.25) / 1e6;
			const cachedImageCost = (expectedCachedImage * 2) / 1e6;
			expect(result.inputCost).toBeCloseTo(
				uncachedTextCost + uncachedImageCost,
			);
			expect(result.cachedInputCost).toBeCloseTo(
				cachedTextCost + cachedImageCost,
			);
		},
	);

	it("should fall back to single cached rate when cachedImageInputPrice is unset", async () => {
		// gpt-4o has imageInputPrice but no cachedImageInputPrice and no
		// output: ["image"], so the apportionment branch must NOT fire.
		// All cached tokens stay billed at cachedInputPrice.
		const result = await calculateCosts(
			"gpt-4o",
			"openai",
			null,
			1000,
			100,
			200,
		);

		expect(result.cachedInputCost).toBeCloseTo(200 * (1.25 / 1e6));
		expect(result.imageInputTokens).toBeNull();
	});

	it("should return null for all image fields when no images", async () => {
		const result = await calculateCosts("gpt-4", "openai", null, 100, 50, null);

		expect(result.imageInputTokens).toBeNull();
		expect(result.imageOutputTokens).toBeNull();
		expect(result.imageInputCost).toBeNull();
		expect(result.imageOutputCost).toBeNull();
	});

	it("should use resolution-specific token counts for Flash Image output (0.5K)", async () => {
		// gemini-3.1-flash-image-preview: 0.5K = 747 tokens/image
		const result = await calculateCosts(
			"gemini-3.1-flash-image-preview",
			"google-ai-studio",
			null,
			1000,
			800, // completion tokens (includes 747 image tokens for 1 image)
			null,
			undefined,
			null,
			1, // 1 output image
			"0.5K",
			0,
		);

		expect(result.imageOutputTokens).toBe(747); // 1 * 747
		expect(result.imageOutputCost).toBeCloseTo(747 * (60 / 1e6)); // 747 * $60/1M
		const textTokens = 800 - 747; // 53 text tokens
		const expectedTextCost = textTokens * (3 / 1e6);
		const expectedImageCost = 747 * (60 / 1e6);
		expect(result.outputCost).toBeCloseTo(expectedTextCost + expectedImageCost);
	});

	it("should use resolution-specific token counts for Flash Image output (4K)", async () => {
		// gemini-3.1-flash-image-preview: 4K = 2520 tokens/image
		const result = await calculateCosts(
			"gemini-3.1-flash-image-preview",
			"google-ai-studio",
			null,
			1000,
			5100, // completion tokens (includes 2520 * 2 = 5040 image tokens)
			null,
			undefined,
			null,
			2, // 2 output images
			"4K",
			0,
		);

		expect(result.imageOutputTokens).toBe(5040); // 2 * 2520
		expect(result.imageOutputCost).toBeCloseTo(5040 * (60 / 1e6));
		const textTokens = Math.max(0, 5100 - 5040); // 60 text tokens
		const expectedTextCost = textTokens * (3 / 1e6);
		const expectedImageCost = 5040 * (60 / 1e6);
		expect(result.outputCost).toBeCloseTo(expectedTextCost + expectedImageCost);
	});

	it("should use resolution-specific token counts for Pro Image output (4K = 2000 tokens)", async () => {
		// gemini-3-pro-image-preview: 4K = 2000 tokens/image
		const result = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-ai-studio",
			null,
			1000,
			2100,
			null,
			undefined,
			null,
			1, // 1 output image
			"4K",
			0,
		);

		expect(result.imageOutputTokens).toBe(2000); // 1 * 2000
		expect(result.imageOutputCost).toBeCloseTo(2000 * (120 / 1e6));
		const textTokens = Math.max(0, 2100 - 2000); // 100 text tokens
		const expectedTextCost = textTokens * (12 / 1e6);
		const expectedImageCost = 2000 * (120 / 1e6);
		expect(result.outputCost).toBeCloseTo(expectedTextCost + expectedImageCost);
	});

	it("bills Nano Banana 3 8K output at 11,340 image tokens", async () => {
		const result = await calculateCosts(
			"gemini-nano-banana-3",
			"google-ai-studio",
			null,
			1000,
			11440,
			null,
			undefined,
			null,
			1,
			"8K",
			0,
		);

		expect(result.imageOutputTokens).toBe(11340);
		expect(result.imageOutputCost).toBeCloseTo(0.3402);
		expect(result.outputCost).toBeCloseTo(0.00075 + 0.3402);
	});

	it("should fall back to default resolution when no imageSize is provided", async () => {
		// gemini-3.1-flash-image-preview default = 1120 tokens/image
		const result = await calculateCosts(
			"gemini-3.1-flash-image-preview",
			"google-ai-studio",
			null,
			1000,
			1200, // includes 1120 image tokens
			null,
			undefined,
			null,
			1, // 1 output image
			undefined, // no imageSize → use default
			0,
		);

		expect(result.imageOutputTokens).toBe(1120); // default = 1K
		expect(result.imageOutputCost).toBeCloseTo(1120 * (60 / 1e6));
	});

	it.each([
		[15000, 0.024],
		[20000, 0.032],
	])(
		"bills hy-image-v3.5-preview by TokenHub's reported %i tokens",
		async (tokens, expectedCost) => {
			const result = await calculateCosts(
				"hy-image-v3.5-preview",
				"tencent",
				null,
				0,
				tokens,
				null,
				undefined,
				null,
				1,
				"4096x2304",
				0,
				null,
				null,
				undefined,
				null,
				tokens,
			);

			expect(result.imageOutputTokens).toBe(tokens);
			expect(result.imageOutputCost).toBeCloseTo(expectedCost);
			expect(result.totalCost).toBeCloseTo(expectedCost);
		},
	);

	it("bills minimax-h3-image edits from MiniMax's reported text and image tokens", async () => {
		// Live /v1/images/edits usage: 2955 text + 2050 image input, 4096 output.
		const result = await calculateCosts(
			"minimax-h3-image",
			"minimax",
			null,
			5005,
			4096,
			null,
			undefined,
			null,
			1,
			"1K",
			1,
			null,
			null,
			undefined,
			2050,
			4096,
		);

		const textInputCost = 2955 * (2.3 / 1e6);
		const imageInputCost = 2050 * (1.5 / 1e6);
		const imageOutputCost = 4096 * (3.8 / 1e6);
		expect(result.imageInputCost).toBeCloseTo(imageInputCost, 10);
		expect(result.inputCost).toBeCloseTo(textInputCost + imageInputCost, 10);
		expect(result.imageOutputCost).toBeCloseTo(imageOutputCost, 10);
		expect(result.totalCost).toBeCloseTo(
			textInputCost + imageInputCost + imageOutputCost,
			10,
		);
	});

	it("bills minimax-h3-image at the 4K token count when usage is missing", async () => {
		const result = await calculateCosts(
			"minimax-h3-image",
			"minimax",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			undefined,
			0,
		);

		expect(result.imageOutputTokens).toBe(16384);
		expect(result.imageOutputCost).toBeCloseTo(16384 * (3.8 / 1e6), 10);
	});

	it("bills a lowercase minimax-h3-image tier at its token count when usage is missing", async () => {
		const result = await calculateCosts(
			"minimax-h3-image",
			"minimax",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"2k",
			0,
		);

		expect(result.imageOutputTokens).toBe(4096);
	});

	it("keeps the estimated text charge on a minimax-h3-image edit without usage", async () => {
		const result = await calculateCosts(
			"minimax-h3-image",
			"minimax",
			null,
			null,
			null,
			null,
			{ prompt: "Make it blue" },
			null,
			1,
			"1K",
			1,
		);

		expect(result.promptTokens).toBeGreaterThan(0);
		expect(result.imageInputTokens).toBe(560);
		const textCost = (result.promptTokens ?? 0) * (2.3 / 1e6);
		const imageCost = 560 * (1.5 / 1e6);
		expect(result.inputCost).toBeCloseTo(textCost + imageCost, 10);
	});

	it("bills hy-image-v3.5-preview at the 4K token count when usage is missing", async () => {
		const result = await calculateCosts(
			"hy-image-v3.5-preview",
			"tencent",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			undefined,
			0,
		);

		expect(result.imageOutputTokens).toBe(20000);
		expect(result.imageOutputCost).toBeCloseTo(0.032);
	});

	it("bills perImagePrice by the served resolution tier for qwen-image-3.0-pro", async () => {
		// qwen-image-3.0-pro: $0.04/image at 1K, $0.075/image at 2K
		const at1k = await calculateCosts(
			"qwen-image-3.0-pro",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			1, // outputImageCount
			"1K",
			0,
		);
		expect(at1k.imageOutputCost).toBeCloseTo(0.04);
		expect(at1k.outputCost).toBeCloseTo(0.04);

		const at2k = await calculateCosts(
			"qwen-image-3.0-pro",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			1,
			"2K",
			0,
		);
		expect(at2k.imageOutputCost).toBeCloseTo(0.075);
		expect(at2k.outputCost).toBeCloseTo(0.075);
	});

	it.each([
		["1K", 1, 0, 0.012],
		["2K", 1, 0, 0.024],
		["1K", 1, 3, 0.036],
		["2K", 2, 10, 0.128],
		["1500x1500", 1, 0, 0.012],
		["1504x1504", 1, 0, 0.024],
		[undefined, 1, 1, 0.032],
	])(
		"bills qwen-image-3.5 at %s for %i images from %i references",
		async (size, outputImages, inputImages, expected) => {
			const result = await calculateCosts(
				"qwen-image-3.5",
				"alibaba",
				null,
				100,
				0,
				null,
				undefined,
				null,
				outputImages,
				size,
				inputImages,
			);
			expect(result.imageInputCost ?? 0).toBeCloseTo(0.008 * inputImages, 10);
			expect(result.totalCost).toBeCloseTo(expected, 10);
		},
	);

	it("bills Seedream 5.5 per output image tier plus each reference image", async () => {
		// $0.02 per image up to 2.61MP (1K, 1.5K), $0.035 above (2K);
		// $0.008 per reference image.
		const at1k = await calculateCosts(
			"seedream-5-5",
			"bytedance",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"1K",
			0,
		);
		expect(at1k.imageOutputCost).toBeCloseTo(0.02);
		expect(at1k.imageInputCost).toBeNull();
		expect(at1k.totalCost).toBeCloseTo(0.02);

		const at2kWithRefs = await calculateCosts(
			"seedream-5-5",
			"bytedance",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"2K",
			3,
		);
		expect(at2kWithRefs.imageOutputCost).toBeCloseTo(0.035);
		expect(at2kWithRefs.imageInputCost).toBeCloseTo(0.024);
		expect(at2kWithRefs.totalCost).toBeCloseTo(0.059);

		const noSize = await calculateCosts(
			"seedream-5-5",
			"bytedance",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			undefined,
			0,
		);
		expect(noSize.imageOutputCost).toBeCloseTo(0.035);

		// Custom sizes bill by pixel area: 1024x1024 (1.05MP) is the low band,
		// 2560x1440 (3.69MP) the high one.
		const small = await calculateCosts(
			"seedream-5-5",
			"bytedance",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"1024x1024",
			0,
		);
		expect(small.imageOutputCost).toBeCloseTo(0.02);
		const large = await calculateCosts(
			"seedream-5-5",
			"bytedance",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"2560x1440",
			0,
		);
		expect(large.imageOutputCost).toBeCloseTo(0.035);
	});

	it("bills Seedream 5.0 Pro per output image tier plus references after the first", async () => {
		// $0.045 per image up to 2.61MP (1K, 1.5K), $0.09 above (2K);
		// first reference image free, $0.003 each after.
		const cost = (size: string | undefined, refs: number) =>
			calculateCosts(
				"seedream-5-0-pro",
				"bytedance",
				null,
				0,
				0,
				null,
				undefined,
				null,
				1,
				size,
				refs,
			);

		const at1k = await cost("1K", 0);
		expect(at1k.imageOutputCost).toBeCloseTo(0.045);
		expect(at1k.imageInputCost).toBeNull();
		expect(at1k.totalCost).toBeCloseTo(0.045);

		expect((await cost("1.5K", 0)).imageOutputCost).toBeCloseTo(0.045);
		expect((await cost("2K", 0)).imageOutputCost).toBeCloseTo(0.09);
		expect((await cost(undefined, 0)).imageOutputCost).toBeCloseTo(0.09);
		expect((await cost("1024x1024", 0)).imageOutputCost).toBeCloseTo(0.045);
		expect((await cost("2560x1440", 0)).imageOutputCost).toBeCloseTo(0.09);

		const oneRef = await cost("1K", 1);
		expect(oneRef.imageInputCost).toBeNull();
		expect(oneRef.totalCost).toBeCloseTo(0.045);

		const threeRefs = await cost("2K", 3);
		expect(threeRefs.imageInputCost).toBeCloseTo(0.006);
		expect(threeRefs.totalCost).toBeCloseTo(0.096);
	});

	it("falls back to the default perImagePrice tier for unknown or missing sizes", async () => {
		// A raw pixel size that is not a tier key must not undercharge: it falls
		// back to "default" ($0.075 for the pro model, the no-size 2K case).
		const unknownSize = await calculateCosts(
			"qwen-image-3.0-pro",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			1,
			"1024x1024",
			0,
		);
		expect(unknownSize.imageOutputCost).toBeCloseTo(0.075);

		const noSize = await calculateCosts(
			"qwen-image-3.0-pro",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			1,
			undefined,
			0,
		);
		expect(noSize.imageOutputCost).toBeCloseTo(0.075);
	});

	it.each([
		["flux-2-klein-4b", undefined, 1, 0.005],
		["flux-2-klein-4b", "1344x768", 1, 0.004921875],
		["flux-2-klein-4b", "2048x2048", 2, 0.04],
		["flux-3-klein", "1536x1024", 1, 0.011],
		["z-image-turbo", "1024x1536", 1, 0.01],
		["recraft-v4.1-flash", "2048x2048", 1, 0.007],
		["recraft-v4.1-flash-v2", undefined, 1, 0.007],
		["recraft-v4.1-flash-v2", "2048x2048", 1, 0.007],
		["flux-3.1-image", undefined, 1, 0.03],
		["flux-3.1-image", "2K", 1, 0.06],
		["flux-3.1-image", "4k", 1, 0.28],
		["flux-3.1-image", "1536x1024", 1, 0.03],
		["flux-3.1-image", "2048x2048", 1, 0.06],
		["flux-3.1-image", "4096x4096", 1, 0.28],
	] as const)(
		"bills fal %s at %s per megapixel tier",
		async (model, size, images, expected) => {
			const result = await calculateCosts(
				model,
				"fal-ai",
				null,
				0,
				0,
				null,
				undefined,
				null,
				images,
				size,
				0,
			);
			expect(result.imageOutputCost).toBeCloseTo(expected, 10);
			expect(result.totalCost).toBeCloseTo(expected, 10);
		},
	);

	it("multiplies perImagePrice by the output image count", async () => {
		// qwen-image-3.0 is $0.03/image at every tier; n=3 bills 3 images.
		const result = await calculateCosts(
			"qwen-image-3.0",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			3,
			"1K",
			0,
		);
		expect(result.imageOutputCost).toBeCloseTo(0.09);
		expect(result.outputCost).toBeCloseTo(0.09);
		expect(result.totalCost).toBeCloseTo(
			(result.inputCost ?? 0) + 0.09 + (result.requestCost ?? 0),
		);
	});

	it("bills Qwen Image 2.1 Turbo at its flat per-image price", async () => {
		const result = await calculateCosts(
			"qwen-image-2.1-turbo",
			"alibaba",
			null,
			100,
			0,
			null,
			undefined,
			null,
			2,
			"2048x1024",
			0,
		);

		expect(result.inputCost).toBe(0);
		expect(result.imageOutputCost).toBeCloseTo(0.032);
		expect(result.outputCost).toBeCloseTo(0.032);
		expect(result.totalCost).toBeCloseTo(0.032);
	});

	it.each([
		["arrow-2.5", 0.11939],
		["arrow-2.5-telos", 0.179085],
	] as const)(
		"bills %s cache writes at their own rate",
		async (model, total) => {
			// Live usage: 2512 input (2502 written to cache), 5342 output.
			const result = await calculateCosts(
				model,
				"quiver",
				null,
				2512,
				5342,
				0,
				undefined,
				5295,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ cacheWriteTokens: 2502 },
			);

			expect(result.totalCost).toBeCloseTo(total, 8);
		},
	);

	it("bills Muse at its flat per-image price", async () => {
		const result = await calculateCosts(
			"muse-image-1.0",
			"meta",
			null,
			9520,
			443,
			7936,
			undefined,
			160,
			1,
			"1024x1024",
			0,
		);

		expect(result.inputCost).toBe(0);
		expect(result.imageOutputCost).toBeCloseTo(0.01);
		expect(result.outputCost).toBeCloseTo(0.01);
		expect(result.totalCost).toBeCloseTo(0.01);
	});

	it("bills Muse Image 2 per returned image at any size", async () => {
		// Live usage for n=2 at 512x512; token counts are not billed.
		const result = await calculateCosts(
			"muse-image-2.0",
			"meta",
			null,
			2982,
			3009,
			undefined,
			undefined,
			undefined,
			2,
			"2560x1440",
			0,
		);

		expect(result.inputCost).toBe(0);
		expect(result.imageOutputCost).toBeCloseTo(0.02);
		expect(result.outputCost).toBeCloseTo(0.02);
		expect(result.totalCost).toBeCloseTo(0.02);
	});

	it("bills perImagePrice even when prompt usage is absent or zero", async () => {
		// An upstream response that omits prompt usage must still charge for the
		// generated images instead of bailing out of cost calculation entirely.
		const noPromptTokens = await calculateCosts(
			"qwen-image-3.0",
			"alibaba",
			null,
			null,
			null,
			null,
			undefined,
			null,
			1,
			"1K",
			0,
		);
		expect(noPromptTokens.imageOutputCost).toBeCloseTo(0.03);
		expect(noPromptTokens.outputCost).toBeCloseTo(0.03);
		expect(noPromptTokens.totalCost).toBeCloseTo(0.03);

		const zeroPromptTokens = await calculateCosts(
			"qwen-image-3.0",
			"alibaba",
			null,
			0,
			0,
			null,
			undefined,
			null,
			1,
			"1K",
			0,
		);
		expect(zeroPromptTokens.imageOutputCost).toBeCloseTo(0.03);
		expect(zeroPromptTokens.totalCost).toBeCloseTo(0.03);
	});

	it("bills grok-imagine-image-2.0 on the quality/resolution tier", async () => {
		// Verified against xAI's own usage.cost_in_usd_ticks for each combination:
		// low/1k $0.04, low/2k $0.06, medium/1k $0.06, medium/2k $0.08.
		const grid: [string | undefined, string | undefined, number][] = [
			["low", "1k", 0.04],
			["low", "2k", 0.06],
			["medium", "1k", 0.06],
			["medium", "2k", 0.08],
			// Omitted knobs fall back to what xAI serves by default: medium at 1k.
			[undefined, undefined, 0.06],
			[undefined, "2k", 0.08],
			["low", undefined, 0.04],
			// Pixel dimensions map onto the tier the request body sends.
			["low", "1024x1024", 0.04],
			["low", "2048x2048", 0.06],
			// A quality the gateway drops as unsupported bills at xAI's default.
			["auto", "1k", 0.06],
		];

		for (const [quality, size, expected] of grid) {
			const result = await calculateCosts(
				"grok-imagine-image-2-0",
				"xai",
				null,
				100,
				0,
				null,
				undefined,
				null,
				1,
				size,
				0,
				null,
				null,
				quality,
			);
			expect(
				result.imageOutputCost,
				`quality=${quality} size=${size}`,
			).toBeCloseTo(expected);
		}
	});

	it("matches xAI's own reported cost with normalized completion tokens", async () => {
		// Real grok-4.6 response: 213 prompt tokens (128 cached), 4 completion and
		// 310 reasoning tokens, billed by xAI at 21180000 usd ticks = $0.002118.
		// Extraction normalizes the raw output to 314 inclusive completion tokens.
		const result = await calculateCosts(
			"grok-4-6",
			"xai",
			null,
			213,
			314,
			128,
			undefined,
			310,
		);
		expect(result.totalCost).toBeCloseTo(0.002118, 9);
	});

	it("bills normalized Vertex Grok 4.6 completion tokens", async () => {
		const result = await calculateCosts(
			"grok-4-6",
			"vertex-openai",
			"global",
			216,
			101,
			0,
			undefined,
			100,
		);
		expect(result.totalCost).toBeCloseTo(0.001038, 9);
	});

	it("multiplies the grok-imagine-image-2.0 tier by the image count", async () => {
		// n=2 at low/1k billed $0.08 upstream, i.e. 2 x $0.04.
		const result = await calculateCosts(
			"grok-imagine-image-2-0",
			"xai",
			null,
			100,
			0,
			null,
			undefined,
			null,
			2,
			"1k",
			0,
			null,
			null,
			"low",
		);
		expect(result.imageOutputCost).toBeCloseTo(0.08);
		expect(result.outputCost).toBeCloseTo(0.08);
	});

	it("should include image costs in totalCost sum", async () => {
		// totalCost = inputCost + outputCost + cachedInputCost + requestCost + webSearchCost
		// (inputCost already includes imageInputCost, outputCost already includes imageOutputCost)
		const result = await calculateCosts(
			"gemini-3-pro-image-preview",
			"google-ai-studio",
			null,
			1000, // text prompt tokens
			2500, // completion tokens
			null, // no cached tokens
			undefined,
			null, // no reasoning tokens
			2, // 2 output images
			"1K", // 1K image size
			1, // 1 input image
		);

		// Calculate expected total (image costs are folded into input/output costs)
		const expectedTotal =
			(result.inputCost ?? 0) +
			(result.outputCost ?? 0) +
			(result.cachedInputCost ?? 0) +
			(result.requestCost ?? 0) +
			(result.webSearchCost ?? 0);

		expect(result.totalCost).toBeCloseTo(expectedTotal);
		// Verify image costs are still tracked as breakdown fields
		expect(result.imageInputCost).toBeGreaterThan(0);
		expect(result.imageOutputCost).toBeGreaterThan(0);
	});

	it("does not subtract text-cached tokens from audio billing on Gemini 2.5 Flash-Lite", async () => {
		// Repro for the prior bug: 100 audio tokens + 50 cached tokens that are
		// entirely text. The pre-fix code subtracted ALL cachedReadTokens from
		// audioInputTokens, leaving 50 audio billable. With the fix, audio
		// billing is reduced only by the reported cachedAudioInputTokens (here
		// 0), so all 100 audio tokens are billed at the audio rate.
		const promptTokens = 200;
		const audioInputTokens = 100;
		const cachedTokens = 50;
		const result = await calculateCosts(
			"gemini-2.5-flash-lite",
			"google-ai-studio",
			null,
			promptTokens,
			0,
			cachedTokens,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ audioInputTokens, cachedAudioInputTokens: 0 },
		);
		expect(result.audioInputCost).toBeCloseTo(audioInputTokens * (0.3 / 1e6));
		expect(result.cachedInputCost).toBeCloseTo(cachedTokens * (0.01 / 1e6));
	});

	it("bills cached audio at cachedInputAudioPrice on Gemini 2.5 Flash", async () => {
		// 100 audio tokens, all cached. Pre-fix: charged at cached text rate
		// ($0.03/M). Post-fix: charged at cached audio rate ($0.10/M).
		const audioInputTokens = 100;
		const cachedAudioInputTokens = 100;
		const cachedTokens = 100;
		const result = await calculateCosts(
			"gemini-2.5-flash",
			"google-ai-studio",
			null,
			audioInputTokens, // entire prompt is audio
			0,
			cachedTokens,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ audioInputTokens, cachedAudioInputTokens },
		);
		expect(result.audioInputCost).toBeNull();
		expect(result.cachedInputCost).toBeCloseTo(
			cachedAudioInputTokens * (0.1 / 1e6),
		);
	});

	it("splits mixed text+audio cache correctly on Gemini 2.0 Flash", async () => {
		// 80 audio (60 cached) + 120 text (40 cached). Audio cache @ $0.175/M,
		// text cache @ $0.025/M, uncached audio @ $0.70/M, uncached text @
		// $0.10/M (AI Studio).
		const promptTokens = 200;
		const audioInputTokens = 80;
		const cachedAudioInputTokens = 60;
		const cachedTokens = 100;
		const result = await calculateCosts(
			"gemini-2.0-flash",
			"google-ai-studio",
			null,
			promptTokens,
			0,
			cachedTokens,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ audioInputTokens, cachedAudioInputTokens },
		);
		const uncachedAudio = audioInputTokens - cachedAudioInputTokens;
		const uncachedText =
			promptTokens - audioInputTokens - (cachedTokens - cachedAudioInputTokens);
		expect(result.audioInputCost).toBeCloseTo(uncachedAudio * (0.7 / 1e6));
		const uncachedTextCost = uncachedText * (0.1 / 1e6);
		const uncachedAudioCost = uncachedAudio * (0.7 / 1e6);
		expect(result.inputCost).toBeCloseTo(uncachedTextCost + uncachedAudioCost);
		const cachedText = cachedTokens - cachedAudioInputTokens;
		const cachedAudioCost = cachedAudioInputTokens * (0.175 / 1e6);
		const cachedTextCost = cachedText * (0.025 / 1e6);
		expect(result.cachedInputCost).toBeCloseTo(
			cachedTextCost + cachedAudioCost,
		);
	});

	it("should compute exact cost values without IEEE-754 noise", async () => {
		// gpt-4o-mini has inputPrice 0.15/1e6 and outputPrice 0.6/1e6. Raw JS
		// arithmetic on these prices produces values like 2.5000000000000004e-7
		// (when 5 * 0.6/1e6 is computed naively). The Decimal-backed pipeline
		// must return the exact decimal value at the serialisation boundary.
		const result = await calculateCosts(
			"gpt-4o-mini",
			"openai",
			null,
			7,
			3,
			null,
		);

		// 7 * 0.15/1e6 = 0.00000105
		expect(result.inputCost).toBe(1.05e-6);
		// 3 * 0.6/1e6 = 0.0000018
		expect(result.outputCost).toBe(1.8e-6);
		expect(result.cachedInputCost).toBe(0);
		expect(result.cacheWriteInputCost).toBe(0);
		expect(result.requestCost).toBe(0);
		expect(result.webSearchCost).toBe(0);
		// 1.05e-6 + 1.8e-6 = 2.85e-6
		expect(result.totalCost).toBe(2.85e-6);
	});

	it("does not charge contentFilterCost when not triggered", async () => {
		const result = await calculateCosts(
			"grok-3",
			"xai",
			null,
			100,
			0,
			null,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			undefined,
			false,
		);

		expect(result.contentFilterCost).toBe(0);
	});

	it("charges xAI's $0.05 contentFilterCost when triggered", async () => {
		const result = await calculateCosts(
			"grok-3",
			"xai",
			null,
			100,
			0,
			null,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			undefined,
			true,
		);

		expect(result.contentFilterCost).toBeCloseTo(0.05);
		// Total includes the content filter fee in addition to input cost.
		expect(result.totalCost).toBeCloseTo((result.inputCost ?? 0) + 0.05);
	});

	it("bills only the rejection fee for a rejection that carries no usage", async () => {
		const result = await calculateCosts(
			"grok-3",
			"xai",
			null,
			100,
			0,
			null,
			undefined,
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ rejectionWithoutUsage: true },
			true,
		);

		expect(result.inputCost).toBe(0);
		expect(result.contentFilterCost).toBeCloseTo(0.05);
		expect(result.totalCost).toBeCloseTo(0.05);
		expect(result.estimatedCost).toBe(false);
		// Token counts stay for analytics even though they are not billed.
		expect(result.promptTokens).toBe(100);
	});

	it("does not bill a rejection on a provider without a rejection fee", async () => {
		const result = await calculateCosts(
			"gpt-image-2",
			"openai",
			null,
			100,
			0,
			null,
			undefined,
			null,
			0,
			"1024x1024",
			1,
			null,
			null,
			undefined,
			null,
			null,
			{ rejectionWithoutUsage: true },
			true,
		);

		expect(result.inputCost).toBe(0);
		expect(result.imageInputCost).toBe(0);
		expect(result.contentFilterCost).toBe(0);
		expect(result.totalCost).toBe(0);
		expect(result.estimatedCost).toBe(false);
	});

	describe("Alibaba explicit-vs-implicit cache pricing", () => {
		// qwen-plus has inputPrice 0.4e-6, cachedInputPrice 0.08e-6 (20%, implicit),
		// cacheReadInputPrice 0.04e-6 (10%, explicit). The same cachedTokens count
		// must bill at different rates depending on whether the request used
		// `cache_control`.
		const cachedTokens = 1000;

		it("bills cachedTokens at the implicit rate (20%) when no cache_control was sent", async () => {
			const result = await calculateCosts(
				"qwen-plus",
				"alibaba",
				null,
				cachedTokens,
				0,
				cachedTokens,
			);

			expect(result.cachedInputCost).toBeCloseTo(cachedTokens * 0.08e-6);
		});

		it("bills cachedTokens at the explicit rate (10%) when cache_control was sent", async () => {
			const result = await calculateCosts(
				"qwen-plus",
				"alibaba",
				null,
				cachedTokens,
				0,
				cachedTokens,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ explicitCacheUsed: true },
			);

			expect(result.cachedInputCost).toBeCloseTo(cachedTokens * 0.04e-6);
		});

		it("falls back to cachedInputPrice when explicitCacheUsed=true but the model has no cacheReadInputPrice (e.g., openai)", async () => {
			// gpt-4 has cachedInputPrice but no cacheReadInputPrice, so the
			// explicit flag is a no-op and we keep the existing OpenAI rate.
			const promptTokens = 100;
			const cached = 50;
			const explicit = await calculateCosts(
				"gpt-4",
				"openai",
				null,
				promptTokens,
				0,
				cached,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ explicitCacheUsed: true },
			);
			const implicit = await calculateCosts(
				"gpt-4",
				"openai",
				null,
				promptTokens,
				0,
				cached,
			);

			expect(explicit.cachedInputCost).toBeCloseTo(
				implicit.cachedInputCost ?? 0,
			);
		});
	});

	describe("custom provider catalog pricing", () => {
		it("returns null costs for a custom provider without an override", async () => {
			const result = await calculateCosts(
				"gpt-5.5",
				"custom",
				null,
				100,
				50,
				null,
			);

			expect(result.totalCost).toBeNull();
			expect(result.inputCost).toBeNull();
			expect(result.outputCost).toBeNull();
		});

		it("bills a custom provider request using the catalog override", async () => {
			const result = await calculateCosts(
				"gpt-5.5",
				"custom",
				null,
				100,
				50,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{
					customPricing: {
						providerId: "custom",
						externalId: "gpt-5.5",
						inputPrice: "0.000002",
						outputPrice: "0.000008",
						streaming: true,
					},
				},
			);

			expect(result.inputCost).toBeCloseTo(0.0002); // 100 * 0.000002
			expect(result.outputCost).toBeCloseTo(0.0004); // 50 * 0.000008
			expect(result.totalCost).toBeCloseTo(0.0006);
		});
	});
});

describe("isRefusalFinishReason", () => {
	it("is true for refusal on Anthropic-family providers", () => {
		expect(isRefusalFinishReason("refusal", "anthropic")).toBe(true);
		expect(isRefusalFinishReason("refusal", "vertex-anthropic")).toBe(true);
		expect(isRefusalFinishReason("refusal", "aws-bedrock")).toBe(true);
	});

	it("is false for non-refusal finish reasons", () => {
		expect(isRefusalFinishReason("stop", "anthropic")).toBe(false);
		expect(isRefusalFinishReason("content_filter", "aws-bedrock")).toBe(false);
		expect(isRefusalFinishReason(null, "anthropic")).toBe(false);
		expect(isRefusalFinishReason(undefined, "anthropic")).toBe(false);
	});

	it("is false for refusal on non-Anthropic providers", () => {
		expect(isRefusalFinishReason("refusal", "openai")).toBe(false);
		expect(isRefusalFinishReason("refusal", "google-ai-studio")).toBe(false);
		expect(isRefusalFinishReason("refusal", null)).toBe(false);
	});
});

describe("output-token estimation guardrails", () => {
	// Regression for the phantom-charge incident: a truncated agentic stream was
	// billed 1,165,619 output tokens (9.1x the mapping's maxOutput) estimated
	// from accumulated tool-call JSON, on a log row recording 0 output tokens.
	const bigToolCall = [
		{
			id: "call_1",
			type: "function" as const,
			function: {
				name: "search",
				arguments: JSON.stringify({ q: "x".repeat(2_000_000) }),
			},
		},
	];

	it("does not estimate output tokens when estimation is disallowed", async () => {
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			1000,
			null,
			null,
			{ prompt: "hi", completion: "", toolResults: bigToolCall },
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ allowOutputEstimate: false },
		);

		expect(result.completionTokens).toBe(0);
		expect(result.outputCost).toBe(0);
		expect(result.inputCost).toBeGreaterThan(0);
	});

	it("clamps an estimated output count to the mapping's maxOutput", async () => {
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			1000,
			null,
			null,
			{ prompt: "hi", completion: "", toolResults: bigToolCall },
		);

		// gpt-5.6-sol advertises maxOutput 128000; the raw estimate is far larger.
		expect(result.completionTokens).toBe(128000);
		expect(result.outputCost).toBeCloseTo(128000 * 30e-6, 6);
	});

	it("never clamps a provider-reported output count", async () => {
		const reported = 200000;
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			1000,
			reported,
		);

		expect(result.completionTokens).toBe(reported);
		expect(result.outputCost).toBeCloseTo(reported * 30e-6, 6);
	});

	it("does not re-encode tool-call arguments when estimating", async () => {
		// `arguments` is already a JSON string; JSON.stringify-ing it again
		// escapes every quote and inflates the chars/4 estimate.
		const args = JSON.stringify({ query: "a".repeat(400) });
		const result = await calculateCosts(
			"gpt-5.6-sol",
			"openai",
			null,
			1000,
			null,
			null,
			{
				prompt: "hi",
				completion: "",
				toolResults: [
					{
						id: "call_1",
						type: "function" as const,
						function: { name: "search", arguments: args },
					},
				],
			},
		);

		const withoutReEncoding = Math.ceil(("search" + args).length / 4);
		expect(result.completionTokens).toBeLessThanOrEqual(withoutReEncoding);
	});
});

describe("estimated-cost warning", () => {
	// So an estimated charge is auditable after the fact: grep the message, and
	// the trace id the logger attaches leads back to the log row it charged.
	beforeEach(() => {
		vi.mocked(mockGetEffectiveDiscount).mockImplementation(async () => ({
			discount: "0",
			source: "none",
		}));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("warns when a billed request used estimated token counts", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		await calculateCosts("gpt-4", "openai", null, null, null, null, {
			prompt: "Hello, how are you?",
			completion: "I'm doing well, thank you for asking!",
		});

		const call = warn.mock.calls.find(
			([message]) => message === "Billed a request on estimated token counts",
		);
		expect(call).toBeDefined();
		expect(call?.[1]).toMatchObject({
			model: "gpt-4",
			provider: "openai",
			promptTokensEstimated: true,
			completionTokensEstimated: true,
		});
	});

	it("does not warn when both token counts came from the provider", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		await calculateCosts("gpt-4", "openai", null, 100, 50, null);

		expect(
			warn.mock.calls.some(
				([message]) => message === "Billed a request on estimated token counts",
			),
		).toBe(false);
	});

	it("does not warn when the estimate produced no charge", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		// Prompt tokens reported, output estimation disallowed: nothing is
		// invented, so there is nothing to audit.
		await calculateCosts(
			"gpt-4",
			"openai",
			null,
			100,
			0,
			null,
			{ prompt: "hi", completion: "" },
			null,
			0,
			undefined,
			0,
			null,
			null,
			undefined,
			null,
			null,
			{ allowOutputEstimate: false },
		);

		expect(
			warn.mock.calls.some(
				([message]) => message === "Billed a request on estimated token counts",
			),
		).toBe(false);
	});
});

describe("zeroInferenceCosts", () => {
	it("zeroes every inference cost field in place but leaves data storage", () => {
		const costs = {
			inputCost: 0.5,
			outputCost: 0.5,
			cachedInputCost: 0.1,
			cacheWriteInputCost: 0.1,
			requestCost: 0.2,
			webSearchCost: 0.3,
			contentFilterCost: 0.05,
			imageInputCost: 0.4,
			imageOutputCost: 0.4,
			audioInputCost: 0.2,
			totalCost: 3.25,
			dataStorageCost: 0.01 as number | null,
		};

		zeroInferenceCosts(costs);

		expect(costs.inputCost).toBe(0);
		expect(costs.outputCost).toBe(0);
		expect(costs.cachedInputCost).toBe(0);
		expect(costs.cacheWriteInputCost).toBe(0);
		expect(costs.requestCost).toBe(0);
		expect(costs.webSearchCost).toBe(0);
		expect(costs.contentFilterCost).toBe(0);
		expect(costs.imageInputCost).toBe(0);
		expect(costs.imageOutputCost).toBe(0);
		expect(costs.audioInputCost).toBe(0);
		expect(costs.totalCost).toBe(0);
		// Storage retention is billed separately from inference.
		expect(costs.dataStorageCost).toBe(0.01);
	});
});

describe("isBilledFailureFinishReason", () => {
	it("keeps client errors and content filters billable", () => {
		expect(isBilledFailureFinishReason("client_error")).toBe(true);
		expect(isBilledFailureFinishReason("content_filter")).toBe(true);
	});

	it("is false for gateway- and upstream-side failures", () => {
		expect(isBilledFailureFinishReason("upstream_error")).toBe(false);
		expect(isBilledFailureFinishReason("gateway_error")).toBe(false);
		// A timeout or buffer overflow aborts before any finish reason is known.
		expect(isBilledFailureFinishReason(null)).toBe(false);
		expect(isBilledFailureFinishReason(undefined)).toBe(false);
	});
});

describe("shouldBillCancelledRequests", () => {
	const original = process.env.BILL_CANCELLED_REQUESTS;

	afterEach(() => {
		if (original === undefined) {
			delete process.env.BILL_CANCELLED_REQUESTS;
		} else {
			process.env.BILL_CANCELLED_REQUESTS = original;
		}
	});

	// Regression for GHSA-724j-f2pf-phf7: an unset value must bill cancelled
	// requests so a client cannot abort a stream after receiving content to
	// dodge usage/cost accounting.
	it("defaults to true when unset", () => {
		delete process.env.BILL_CANCELLED_REQUESTS;
		expect(shouldBillCancelledRequests()).toBe(true);
	});

	it("defaults to true for an empty string (Helm's empty ConfigMap value)", () => {
		process.env.BILL_CANCELLED_REQUESTS = "";
		expect(shouldBillCancelledRequests()).toBe(true);
	});

	it("stays enabled when explicitly set to true", () => {
		process.env.BILL_CANCELLED_REQUESTS = "true";
		expect(shouldBillCancelledRequests()).toBe(true);
	});

	it("only disables billing when explicitly set to false", () => {
		process.env.BILL_CANCELLED_REQUESTS = "false";
		expect(shouldBillCancelledRequests()).toBe(false);
	});
});

describe("peak / off-peak time-of-day pricing", () => {
	beforeEach(() => {
		vi.mocked(mockGetEffectiveDiscount).mockImplementation(async () => ({
			discount: "0",
			source: "none",
		}));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const setTime = (iso: string) => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.setSystemTime(new Date(iso));
	};

	it("bills off-peak rates outside the peak window", async () => {
		setTime("2026-08-17T12:00:00Z"); // 12:00 UTC — off-peak

		const flash = await calculateCosts(
			"deepseek-v4-flash",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(flash.inputCost).toBeCloseTo(0.22);
		expect(flash.outputCost).toBeCloseTo(0.66);
		expect(flash.cachedInputCost).toBeCloseTo(0.007);
		expect(flash.pricingPeriod).toBe("off_peak");

		const pro = await calculateCosts(
			"deepseek-v4-pro",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(pro.inputCost).toBeCloseTo(0.66);
		expect(pro.outputCost).toBeCloseTo(1.98);
		expect(pro.cachedInputCost).toBeCloseTo(0.022);
	});

	it("bills peak rates inside the peak window", async () => {
		setTime("2026-08-17T02:00:00Z"); // 02:00 UTC — peak (01:00-04:00)

		const flash = await calculateCosts(
			"deepseek-v4-flash",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(flash.inputCost).toBeCloseTo(0.44);
		expect(flash.outputCost).toBeCloseTo(1.32);
		expect(flash.cachedInputCost).toBeCloseTo(0.014);
		expect(flash.pricingPeriod).toBe("peak");

		const pro = await calculateCosts(
			"deepseek-v4-pro",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(pro.inputCost).toBeCloseTo(1.32);
		expect(pro.outputCost).toBeCloseTo(3.96);
		expect(pro.cachedInputCost).toBeCloseTo(0.044);
	});

	it("bills off-peak rates during Beijing weekends", async () => {
		setTime("2026-08-29T02:00:00Z"); // Saturday 10:00 Beijing — normally peak

		const flash = await calculateCosts(
			"deepseek-v4-flash",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(flash.inputCost).toBeCloseTo(0.22);
		expect(flash.outputCost).toBeCloseTo(0.66);
		expect(flash.cachedInputCost).toBeCloseTo(0.007);

		const pro = await calculateCosts(
			"deepseek-v4-pro",
			"deepseek",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(pro.inputCost).toBeCloseTo(0.66);
		expect(pro.outputCost).toBeCloseTo(1.98);
		expect(pro.cachedInputCost).toBeCloseTo(0.022);
	});

	it("bills off-peak rates at the first window boundary (04:00 UTC)", async () => {
		setTime("2026-08-17T04:00:00Z");

		const flash = await calculateCosts(
			"deepseek-v4-flash",
			"deepseek",
			null,
			1_000_000,
			0,
			null,
		);
		expect(flash.inputCost).toBeCloseTo(0.22);
	});

	it("bills peak rates in the second window (06:00-10:00 UTC)", async () => {
		setTime("2026-08-17T08:00:00Z");

		const flash = await calculateCosts(
			"deepseek-v4-flash",
			"deepseek",
			null,
			1_000_000,
			0,
			null,
		);
		expect(flash.inputCost).toBeCloseTo(0.44);
	});

	describe("with context-length tiers", () => {
		const tieredPeakPricing = {
			providerId: "custom",
			externalId: "tiered-peak",
			inputPrice: "1e-6",
			outputPrice: "2e-6",
			streaming: true,
			peakPricing: {
				peak: { inputPrice: "1e-6", outputPrice: "2e-6" },
				offPeak: { inputPrice: "0.5e-6", outputPrice: "1e-6" },
				hoursUtc: [[1, 4]],
			},
			pricingTiers: [
				{
					name: "Up to 256K",
					upToTokens: 256000,
					inputPrice: "1e-6",
					outputPrice: "2e-6",
					peakPricing: {
						peak: { inputPrice: "1e-6", outputPrice: "2e-6" },
						offPeak: { inputPrice: "0.5e-6", outputPrice: "1e-6" },
					},
				},
				{
					name: "Over 256K",
					upToTokens: Infinity,
					inputPrice: "3e-6",
					outputPrice: "6e-6",
					peakPricing: {
						peak: { inputPrice: "3e-6", outputPrice: "6e-6" },
						offPeak: { inputPrice: "1.5e-6", outputPrice: "3e-6" },
					},
				},
			],
		} satisfies ProviderModelMapping;

		const bill = (promptTokens: number) =>
			calculateCosts(
				"tiered-peak",
				"custom",
				null,
				promptTokens,
				1_000_000,
				null,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				null,
				undefined,
				null,
				null,
				{ customPricing: tieredPeakPricing },
			);

		it.each([
			["peak", "2026-08-17T02:00:00Z", 100_000, "Up to 256K", 0.1, 2],
			["off_peak", "2026-08-17T12:00:00Z", 100_000, "Up to 256K", 0.05, 1],
			["peak", "2026-08-17T02:00:00Z", 300_000, "Over 256K", 0.9, 6],
			["off_peak", "2026-08-17T12:00:00Z", 300_000, "Over 256K", 0.45, 3],
		] as const)(
			"bills the tier's %s rates (%s, %d prompt tokens)",
			async (period, iso, promptTokens, tierName, inputCost, outputCost) => {
				setTime(iso);
				const result = await bill(promptTokens);
				expect(result.pricingTier).toBe(tierName);
				expect(result.pricingPeriod).toBe(period);
				expect(result.inputCost).toBeCloseTo(inputCost);
				expect(result.outputCost).toBeCloseTo(outputCost);
			},
		);
	});
});

describe("Baidu exact pricing", () => {
	beforeEach(() => {
		vi.mocked(mockGetEffectiveDiscount).mockImplementation(async () => ({
			discount: "0",
			source: "none",
		}));
	});

	it("bills Baidu GLM-5.2 at its exact price", async () => {
		const costs = await calculateCosts(
			"glm-5.2",
			"baidu",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(1.4);
		expect(costs.outputCost).toBeCloseTo(4.4);
		expect(costs.cachedInputCost).toBeCloseTo(0.26);
	});

	it("bills Baidu GLM-5.3 at its exact price", async () => {
		const costs = await calculateCosts(
			"glm-5.3",
			"baidu",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(1.4);
		expect(costs.outputCost).toBeCloseTo(4.4);
		expect(costs.cachedInputCost).toBeCloseTo(0.26);
	});

	it("bills Baidu DeepSeek V4 Pro at its exact price", async () => {
		const costs = await calculateCosts(
			"deepseek-v4-pro",
			"baidu",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(1.32);
		expect(costs.outputCost).toBeCloseTo(3.96);
		expect(costs.cachedInputCost).toBeCloseTo(0.042);
	});

	it("bills Baidu DeepSeek V4 Flash at its exact price", async () => {
		const costs = await calculateCosts(
			"deepseek-v4-flash",
			"baidu",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(0.44);
		expect(costs.outputCost).toBeCloseTo(1.32);
		expect(costs.cachedInputCost).toBeCloseTo(0.014);
	});

	it("bills Baidu DeepSeek V4.1 Flash at its exact price", async () => {
		const costs = await calculateCosts(
			"deepseek-v4.1-flash",
			"baidu",
			null,
			2_000_000,
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(0.3);
		expect(costs.outputCost).toBeCloseTo(1.2);
		expect(costs.cachedInputCost).toBeCloseTo(0.006);
	});
});

describe("Vertex EU regional pricing", () => {
	beforeEach(() => {
		vi.mocked(mockGetEffectiveDiscount).mockImplementation(async () => ({
			discount: "0",
			source: "none",
		}));
	});

	it.each([
		["claude-opus-4-7", "vertex-anthropic", null, 5, 25, 0.5],
		["claude-opus-4-7", "vertex-anthropic", "global", 5, 25, 0.5],
		["claude-opus-4-7", "vertex-anthropic", "eu", 5.5, 27.5, 0.55],
		["claude-sonnet-4-6", "vertex-anthropic", "europe-west1", 3.3, 16.5, 0.33],
		["gemini-4-neon", "google-vertex", null, 3, 15, 0.15],
		["gemini-4-neon", "google-vertex", "global", 3, 15, 0.15],
		["gemini-4-neon", "google-vertex", "eu", 3.3, 16.5, 0.165],
	])(
		"bills %s on %s:%s at %s / %s (cached %s) per 1M",
		async (model, provider, region, input, output, cached) => {
			const costs = await calculateCosts(
				model,
				provider,
				region,
				2_000_000,
				1_000_000,
				1_000_000,
			);
			expect(costs.inputCost).toBeCloseTo(input);
			expect(costs.outputCost).toBeCloseTo(output);
			expect(costs.cachedInputCost).toBeCloseTo(cached);
		},
	);

	it("bills the Claude Haiku 5.5 EU long-context tier", async () => {
		const costs = await calculateCosts(
			"claude-haiku-5-5",
			"vertex-anthropic",
			"eu",
			1_000_000,
			1_000_000,
		);
		expect(costs.inputCost).toBeCloseTo(0.55);
		expect(costs.outputCost).toBeCloseTo(2.75);
	});
});

describe("image size 512", () => {
	beforeEach(() => {
		vi.mocked(mockGetEffectiveDiscount).mockResolvedValue({
			discount: "0",
			source: "none",
		});
	});

	const imageMappings = models.flatMap((model) =>
		(model.providers as readonly ProviderModelMapping[])
			.filter((mapping) => mapping.imageOutputPrice || mapping.perImagePrice)
			.map((mapping) => ({
				model: model.id,
				provider: mapping.providerId,
				mapping,
			})),
	);
	const hasHalfK = (mapping: ProviderModelMapping) =>
		mapping.imageOutputTokensByResolution?.["0.5K"] !== undefined;
	const costOf = (
		{ model, provider }: { model: string; provider: string },
		size: string | undefined,
		reported: number | null = null,
	) =>
		calculateCosts(
			model,
			provider,
			null,
			1000,
			5000,
			null,
			undefined,
			null,
			2,
			size,
			1,
			null,
			undefined,
			undefined,
			null,
			reported,
			{ allowOutputEstimate: false },
		);

	it("covers all mappings with a 0.5K tier", () => {
		expect(
			imageMappings
				.filter(({ mapping }) => hasHalfK(mapping))
				.map(({ model, provider }) => `${provider}/${model}`)
				.sort(),
		).toEqual([
			"google-ai-studio/gemini-3.1-flash-image",
			"google-ai-studio/gemini-3.1-flash-image-preview",
			"google-vertex/gemini-3.1-flash-image",
			"google-vertex/gemini-3.1-flash-image-preview",
			"quartz/gemini-3.1-flash-image",
			"quartz/gemini-3.1-flash-image-preview",
		]);
	});

	it.each(imageMappings.filter(({ mapping }) => hasHalfK(mapping)))(
		"costs the same as 0.5K on $provider/$model",
		async (entry) => {
			const costs = await costOf(entry, "512");
			expect(costs.imageOutputTokens).toBe(2 * 747);
			expect(costs).toEqual(await costOf(entry, "0.5K"));
			// The provider's report decides.
			expect((await costOf(entry, "512", 1120)).imageOutputTokens).toBe(1120);
			// Every other size keeps its own tokens.
			for (const [size, tokens] of [
				["1K", 1120],
				["2K", 1680],
				["4K", 2520],
				["512x512", 1120],
				[undefined, 1120],
			] as const) {
				expect((await costOf(entry, size)).imageOutputTokens).toBe(2 * tokens);
			}
		},
	);

	it.each(imageMappings.filter(({ mapping }) => !hasHalfK(mapping)))(
		"stays an unlisted size on $provider/$model",
		async (entry) => {
			expect(await costOf(entry, "512")).toEqual(
				await costOf(entry, "unlisted"),
			);
		},
	);

	it("prefers a tier a table lists as 512", () => {
		const table = { "512": 1, "0.5K": 2, default: 3 };
		expect(resolveByResolution(table, "512")).toBe(1);
		expect(resolveByResolution({ default: 3 }, "512")).toBe(3);
	});
});
