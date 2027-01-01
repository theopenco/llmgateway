import { describe, expect, test, vi } from "vitest";

import { models } from "@llmgateway/models";

import {
	hashPromptCacheKey,
	hashSessionCacheKey,
	mapFalImageResolution,
	prepareRequestBody,
	RequestError,
} from "./prepare-request-body.js";

import type {
	AnthropicRequestBody,
	BaseMessage,
	OpenAIRequestBody,
	OpenAIResponsesRequestBody,
	ProviderCacheControlMode,
	ProviderModelMapping,
	WebSearchTool,
} from "@llmgateway/models";

/**
 * The OpenAI-compatible body Ling-3.0-flash requests get, plus the vLLM
 * chat-template flag the gateway injects to control thinking. That flag is not
 * part of `OpenAIRequestBody` (it is added dynamically in prepare-request-body),
 * so tests reach it through this local intersection instead of `as any`.
 */
type LingRequestBody = OpenAIRequestBody & {
	chat_template_kwargs?: Record<string, boolean>;
};

function getCacheControl(block: unknown): unknown {
	if (block && typeof block === "object" && "cache_control" in block) {
		return (block as { cache_control: unknown }).cache_control;
	}
	return undefined;
}

async function prepareOpenAIImageRequest(imageConfig: {
	aspect_ratio?: string;
	image_size?: string;
	image_quality?: string;
	moderation?: string;
	n?: number;
}) {
	return await prepareRequestBody(
		"openai",
		"gpt-image-2",
		null,
		"gpt-image-2",
		[{ role: "user", content: "Generate a cinematic landscape" }],
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
		false,
		20,
		null,
		undefined,
		imageConfig,
		undefined,
		true,
	);
}

async function prepareMetaImageRequest(imageConfig: {
	image_size?: string;
	image_quality?: string;
}) {
	return (await prepareRequestBody(
		"meta",
		"muse-image-1.0",
		null,
		"muse-image-1.0",
		[{ role: "user", content: "Generate a cinematic landscape" }],
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		true,
		false,
		20,
		null,
		undefined,
		imageConfig,
		undefined,
		true,
		undefined,
		undefined,
		true,
	)) as OpenAIResponsesRequestBody;
}

async function prepareOpenAITextRequest(options: {
	provider?: "openai" | "azure" | "aws-mantle";
	model?: string;
	region?: string;
	useResponsesApi?: boolean;
	promptCacheKey?: string;
	promptCacheRetention?: "in_memory" | "24h";
	promptCacheOptions?: { mode?: "implicit" | "explicit"; ttl?: "30m" };
	serviceTier?: "flex" | "priority";
	verbosity?: "low" | "medium" | "high";
	messages?: { role: string; content: unknown }[];
	providerCacheControlMode?: ProviderCacheControlMode;
}) {
	const model = options.model ?? "gpt-5.5";
	return await prepareRequestBody(
		options.provider ?? "openai",
		model,
		options.region ?? null,
		options.provider === "aws-mantle" ? `openai.${model}` : model,
		(options.messages as any) ?? [{ role: "user", content: "Hello!" }],
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
		false,
		20,
		null,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		options.useResponsesApi ?? false,
		options.promptCacheKey,
		options.promptCacheRetention,
		options.providerCacheControlMode ?? "auto",
		undefined,
		options.serviceTier,
		options.verbosity,
		options.promptCacheOptions,
	);
}

describe("prepareRequestBody - Anthropic", () => {
	test("should throw a typed RequestError for malformed tool_call arguments", async () => {
		await expect(
			prepareRequestBody(
				"anthropic",
				"claude-3-5-sonnet-20241022",
				null,
				"claude-3-5-sonnet-20241022",
				[
					{ role: "user", content: "Hello!" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"Berlin"',
								},
							},
						],
					},
				],
				false,
				undefined,
				1024,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
			),
		).rejects.toBeInstanceOf(RequestError);
	});

	test("should extract system messages to system field for caching", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: "You are a helpful assistant." },
				{ role: "user", content: "Hello!" },
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as AnthropicRequestBody;

		expect(requestBody.system).toBeDefined();
		expect(Array.isArray(requestBody.system)).toBe(true);
		expect(requestBody.system).toHaveLength(1);
		expect((requestBody.system as any)[0].type).toBe("text");
		expect((requestBody.system as any)[0].text).toBe(
			"You are a helpful assistant.",
		);
		// Short system messages should not have cache_control
		expect((requestBody.system as any)[0].cache_control).toBeUndefined();

		// Messages should only contain user message
		expect(requestBody.messages).toHaveLength(1);
		expect(requestBody.messages[0].role).toBe("user");
	});

	test("should add cache_control for long system prompts", async () => {
		// Create a long system prompt (>4096 characters)
		const longSystemPrompt = "A".repeat(5000);

		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longSystemPrompt },
				{ role: "user", content: "Hello!" },
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as AnthropicRequestBody;

		expect(requestBody.system).toBeDefined();
		expect(Array.isArray(requestBody.system)).toBe(true);
		expect((requestBody.system as any)[0].cache_control).toEqual({
			type: "ephemeral",
		});
	});

	test("should handle array content in system messages", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{
					role: "system",
					content: [
						{ type: "text", text: "Part 1. " },
						{ type: "text", text: "Part 2." },
					],
				},
				{ role: "user", content: "Hello!" },
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as AnthropicRequestBody;

		expect(requestBody.system).toBeDefined();
		expect(Array.isArray(requestBody.system)).toBe(true);
		expect((requestBody.system as any)[0].text).toBe("Part 1. Part 2.");
	});

	test("should limit cache_control blocks to 4 total across system and user messages", async () => {
		// Create 5 long prompts that would each trigger cache_control
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent }, // Would be cache block 1
				{ role: "system", content: longContent }, // Would be cache block 2
				{ role: "user", content: longContent }, // Would be cache block 3
				{ role: "user", content: longContent }, // Would be cache block 4
				{ role: "user", content: longContent }, // Should NOT get cache_control (limit reached)
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as AnthropicRequestBody;

		// Count total cache_control blocks
		let totalCacheControlBlocks = 0;

		// Count in system messages
		if (requestBody.system && Array.isArray(requestBody.system)) {
			for (const block of requestBody.system) {
				if ((block as any).cache_control) {
					totalCacheControlBlocks++;
				}
			}
		}

		// Count in user messages
		for (const msg of requestBody.messages) {
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if ((block as any).cache_control) {
						totalCacheControlBlocks++;
					}
				}
			}
		}

		// Should be exactly 4 (the limit)
		expect(totalCacheControlBlocks).toBe(4);
	});

	test("does not spend cache_control budget on tool-result messages", async () => {
		// A tool-result message's text content is rebuilt into a tool_result
		// block (which carries no cache_control), so the long tool outputs below
		// must not consume any of the 4 cache_control slots — the real cacheable
		// user turns after them should still receive markers.
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "search", arguments: "{}" },
						},
						{
							id: "call_2",
							type: "function",
							function: { name: "search", arguments: "{}" },
						},
						{
							id: "call_3",
							type: "function",
							function: { name: "search", arguments: "{}" },
						},
						{
							id: "call_4",
							type: "function",
							function: { name: "search", arguments: "{}" },
						},
					],
				},
				{ role: "tool", tool_call_id: "call_1", content: longContent },
				{ role: "tool", tool_call_id: "call_2", content: longContent },
				{ role: "tool", tool_call_id: "call_3", content: longContent },
				{ role: "tool", tool_call_id: "call_4", content: longContent },
				{ role: "user", content: longContent },
				{ role: "user", content: longContent },
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as AnthropicRequestBody;

		let totalCacheControlBlocks = 0;
		for (const msg of requestBody.messages) {
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (getCacheControl(block)) {
						totalCacheControlBlocks++;
					}
				}
			}
		}

		// Both trailing user turns get a marker; without the fix the four tool
		// results exhaust the budget and this is 0.
		expect(totalCacheControlBlocks).toBe(2);
	});

	test("keeps a caller breakpoint on the tool_result block it was set on", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "user", content: "Look up the weather." },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "sunny",
					tool_result_cache_control: { type: "ephemeral" },
				},
				{ role: "user", content: "What should I wear?" },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
		)) as AnthropicRequestBody;

		const marked = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		);

		// The caller's marker stays on its tool_result, where the turn boundary
		// leaves it alone; the conversation tail gets the automatic one.
		expect(marked).toEqual([
			expect.objectContaining({
				type: "tool_result",
				cache_control: { type: "ephemeral" },
			}),
			expect.objectContaining({
				type: "text",
				text: "What should I wear?",
				cache_control: { type: "ephemeral" },
			}),
		]);
	});

	test("suppresses auto-injection when a tool_result carries a 1h ttl", async () => {
		// Anthropic processes tools, then system, then messages, and rejects a
		// ttl:"1h" breakpoint that comes after a ttl:"5m" one. The gateway's
		// heuristics only ever emit ttl-less (5m) markers, so a caller 1h marker
		// anywhere in the messages has to disable them — including when it sits on
		// a tool_result rather than a text block.
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "sunny",
					tool_result_cache_control: { type: "ephemeral", ttl: "1h" },
				},
				{ role: "user", content: "What should I wear?" },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
		)) as AnthropicRequestBody;

		// The long system prompt and the long user turn would both attract a 5m
		// marker, and either would land before the caller's 1h one — a 400.
		if (requestBody.system && Array.isArray(requestBody.system)) {
			for (const block of requestBody.system) {
				expect(getCacheControl(block)).toBeUndefined();
			}
		}
		const marked = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		);
		expect(marked).toHaveLength(1);
		expect((marked[0] as { type: string }).type).toBe("tool_result");
		expect(getCacheControl(marked[0])).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
	});

	test("places the turn-boundary marker on a bare tool_result message", async () => {
		// A native-format turn that mixes a tool result with new text arrives as
		// two messages, so the boundary message holds only a tool_result block.
		// Anthropic accepts a breakpoint there; skipping it caches nothing.
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "user", content: "Look up the weather." },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: "{}" },
						},
					],
				},
				{ role: "tool", tool_call_id: "call_1", content: "sunny" },
				{ role: "user", content: "What should I wear?" },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
		)) as AnthropicRequestBody;

		const boundaryMsg = requestBody.messages[2]!;
		const boundaryBlock = (boundaryMsg.content as unknown[])[0] as {
			type: string;
		};
		expect(boundaryBlock.type).toBe("tool_result");
		expect(getCacheControl(boundaryBlock)).toEqual({ type: "ephemeral" });
	});

	test("drops a tool_result breakpoint for a non-Anthropic provider", async () => {
		const requestBody = (await prepareRequestBody(
			"openai",
			"gpt-4o-mini",
			null,
			"gpt-4o-mini",
			[
				{ role: "user", content: "Look up the weather." },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "sunny",
					tool_result_cache_control: { type: "ephemeral" },
				},
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
		)) as OpenAIRequestBody;

		// OpenAI rejects unknown message fields, so the carrier must not survive.
		for (const msg of requestBody.messages) {
			expect(msg).not.toHaveProperty("tool_result_cache_control");
		}
	});

	test("drops a tool_result breakpoint when provider cache writes are disabled", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "user", content: "Look up the weather." },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "get_weather", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "sunny",
					tool_result_cache_control: { type: "ephemeral" },
				},
				{ role: "user", content: "What should I wear?" },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"off", // providerCacheControlMode
		)) as AnthropicRequestBody;

		for (const msg of requestBody.messages) {
			expect(msg).not.toHaveProperty("tool_result_cache_control");
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					expect(getCacheControl(block)).toBeUndefined();
				}
			}
		}
	});

	test("forwards a caller breakpoint on the last tool definition", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
				},
				{
					type: "function",
					function: { name: "get_time", parameters: { type: "object" } },
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			], // tools
		)) as AnthropicRequestBody;

		expect(requestBody.tools).toHaveLength(2);
		expect(getCacheControl(requestBody.tools![0])).toBeUndefined();
		expect(getCacheControl(requestBody.tools![1])).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
	});

	test("counts a tool breakpoint before system and messages", async () => {
		// Anthropic renders tools first, so the tool marker has to consume the
		// first of the 4 slots — otherwise the system pass below spends all four
		// and the request ships 5 breakpoints, which Anthropic rejects.
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent },
				{ role: "system", content: longContent },
				{ role: "system", content: longContent },
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
				{ role: "assistant", content: "Hi!" },
				{ role: "user", content: longContent },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral" },
				},
			], // tools
		)) as AnthropicRequestBody;

		const toolMarkers = (requestBody.tools ?? []).filter((tool) =>
			getCacheControl(tool),
		).length;
		const systemMarkers = Array.isArray(requestBody.system)
			? requestBody.system.filter((block) => getCacheControl(block)).length
			: 0;
		const messageMarkers = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		).length;

		expect(toolMarkers).toBe(1);
		// The system prompts take one more slot and leave two for the
		// conversation markers.
		expect(systemMarkers).toBe(1);
		expect(messageMarkers).toBe(2);
		expect(toolMarkers + systemMarkers + messageMarkers).toBe(4);
	});

	test.each([
		{
			name: "a later 1h system marker",
			messages: [
				{
					role: "system" as const,
					content: [
						{
							type: "text" as const,
							text: "A".repeat(5000),
							cache_control: { type: "ephemeral" as const, ttl: "1h" as const },
						},
					],
				},
				{ role: "user" as const, content: "Hello!" },
			],
		},
		{
			name: "a later 1h message marker",
			messages: [
				{
					role: "user" as const,
					content: [
						{
							type: "text" as const,
							text: "A".repeat(5000),
							cache_control: { type: "ephemeral" as const, ttl: "1h" as const },
						},
					],
				},
			],
		},
	])(
		"drops a 5m tool breakpoint that would precede $name",
		async ({ messages }) => {
			// Anthropic renders tools first, so a 5m tool marker would sit ahead of
			// the caller's 1h marker and the whole request is rejected. Keep the 1h
			// breakpoint and drop the 5m one rather than 400.
			const requestBody = (await prepareRequestBody(
				"anthropic",
				"claude-3-5-sonnet-20241022",
				null,
				"claude-3-5-sonnet-20241022",
				messages,
				false, // stream
				undefined, // temperature
				1024, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				[
					{
						type: "function",
						function: { name: "get_weather", parameters: { type: "object" } },
						cache_control: { type: "ephemeral" },
					},
				], // tools
			)) as AnthropicRequestBody;

			for (const tool of requestBody.tools ?? []) {
				expect(getCacheControl(tool)).toBeUndefined();
			}

			// The caller's 1h marker is untouched, and nothing 5m precedes it.
			const oneHourMarkers = [
				...(Array.isArray(requestBody.system) ? requestBody.system : []),
				...requestBody.messages.flatMap((msg) =>
					Array.isArray(msg.content) ? msg.content : [],
				),
			].filter(
				(block) =>
					(getCacheControl(block) as { ttl?: string } | undefined)?.ttl ===
					"1h",
			);
			expect(oneHourMarkers).toHaveLength(1);
		},
	);

	test("drops a 5m tool breakpoint that precedes a 1h tool breakpoint", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral" },
				},
				{
					type: "function",
					function: { name: "get_time", parameters: { type: "object" } },
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			], // tools
		)) as AnthropicRequestBody;

		// Within the tools array the same ordering rule applies.
		expect(getCacheControl(requestBody.tools![0])).toBeUndefined();
		expect(getCacheControl(requestBody.tools![1])).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
	});

	test("keeps a 1h tool breakpoint ahead of auto-injected 5m markers", async () => {
		// The safe direction: the gateway only ever injects ttl-less (5m) markers,
		// and they land after the tools, so a 1h tool marker stays valid.
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			], // tools
		)) as AnthropicRequestBody;

		expect(getCacheControl(requestBody.tools![0])).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});
		expect(getCacheControl((requestBody.system as unknown[])[0])).toEqual({
			type: "ephemeral",
		});
	});

	test("trims caller message markers against a retained tool marker", async () => {
		// The tool marker seeds the budget at 1, so only 3 of the caller's 4
		// message markers fit. Forwarding all of them ships 5 breakpoints and
		// Anthropic rejects the request outright.
		const marked = (text: string) => ({
			role: "user" as const,
			content: [
				{
					type: "text" as const,
					text,
					cache_control: { type: "ephemeral" as const },
				},
			],
		});
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[marked("one"), marked("two"), marked("three"), marked("four")],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral" },
				},
			], // tools
		)) as AnthropicRequestBody;

		const toolMarkers = (requestBody.tools ?? []).filter((tool) =>
			getCacheControl(tool),
		).length;
		const messageMarkers = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		).length;

		expect(toolMarkers).toBe(1);
		expect(messageMarkers).toBe(3);
		expect(toolMarkers + messageMarkers).toBe(4);
	});

	test("drops a tool breakpoint for a non-Anthropic provider", async () => {
		const requestBody = (await prepareRequestBody(
			"openai",
			"gpt-4o-mini",
			null,
			"gpt-4o-mini",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral" },
				},
			], // tools
		)) as OpenAIRequestBody;

		// OpenAI rejects unknown properties on a tool definition.
		for (const tool of requestBody.tools ?? []) {
			expect(tool).not.toHaveProperty("cache_control");
		}
	});

	test("drops a tool breakpoint when provider cache writes are disabled", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			[
				{
					type: "function",
					function: { name: "get_weather", parameters: { type: "object" } },
					cache_control: { type: "ephemeral" },
				},
			], // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"off", // providerCacheControlMode
		)) as AnthropicRequestBody;

		for (const tool of requestBody.tools ?? []) {
			expect(getCacheControl(tool)).toBeUndefined();
		}
	});

	test("degrades an unfetchable image inside a tool message to a placeholder", async () => {
		// Images inside a tool result are forwarded as image blocks, so the URL
		// is fetched. A fetch failure must not fail the whole request.
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("network access is not allowed here"));
		try {
			const requestBody = (await prepareRequestBody(
				"anthropic",
				"claude-3-5-sonnet-20241022",
				null,
				"claude-3-5-sonnet-20241022",
				[
					{ role: "user", content: "Screenshot the page." },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "screenshot", arguments: "{}" },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "call_1",
						content: [
							{
								type: "image_url",
								image_url: { url: "https://example.com/huge.png" },
							},
						],
					},
				],
				false, // stream
				undefined, // temperature
				1024, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
			)) as AnthropicRequestBody;

			expect(fetchSpy).toHaveBeenCalled();
			const toolMsg = requestBody.messages[2]!;
			expect((toolMsg.content as unknown[])[0]).toMatchObject({
				type: "tool_result",
				tool_use_id: "call_1",
				content: [{ type: "text", text: "[Image failed to load]" }],
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test.each(["claude-fable-5", "claude-opus-5"])(
		"strips cache_control for %s when provider cache writes are disabled",
		async (model) => {
			const longContent = "A".repeat(5000);
			const requestBody = (await prepareRequestBody(
				"anthropic",
				model,
				null,
				model,
				[
					{
						role: "system",
						content: [
							{
								type: "text",
								text: longContent,
								cache_control: { type: "ephemeral", ttl: "1h" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "text",
								text: longContent,
								cache_control: { type: "ephemeral" },
							},
						],
					},
				],
				false, // stream
				undefined, // temperature
				1024, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				undefined, // reasoning_effort
				undefined, // supportsReasoning
				false, // isProd
				20, // maxImageSizeMB
				null, // userPlan
				undefined, // sensitive_word_check
				undefined, // image_config
				undefined, // effort
				undefined, // imageGenerations
				undefined, // webSearchTool
				undefined, // reasoning_max_tokens
				undefined, // useResponsesApi
				undefined, // prompt_cache_key
				undefined, // prompt_cache_retention
				"off", // providerCacheControlMode
			)) as AnthropicRequestBody;

			// System: no caller marker preserved, no heuristic-added marker.
			if (requestBody.system && Array.isArray(requestBody.system)) {
				for (const block of requestBody.system) {
					expect(getCacheControl(block)).toBeUndefined();
				}
			}

			// User content: no caller marker preserved, no heuristic-added marker.
			for (const msg of requestBody.messages) {
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						expect(getCacheControl(block)).toBeUndefined();
					}
				}
			}
		},
	);

	test("passthrough forwards caller markers without adding any", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-opus-5",
			null,
			"claude-opus-5",
			[
				{
					role: "system",
					content: [
						{
							type: "text",
							text: longContent,
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: longContent,
							cache_control: { type: "ephemeral" },
						},
					],
				},
				{
					role: "user",
					content: [{ type: "text", text: longContent }],
				},
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"passthrough", // providerCacheControlMode
		)) as AnthropicRequestBody;

		// The caller's system marker survives untouched.
		expect(Array.isArray(requestBody.system)).toBe(true);
		expect(getCacheControl((requestBody.system as unknown[])[0])).toEqual({
			type: "ephemeral",
			ttl: "1h",
		});

		// Exactly the caller's own message marker, and nothing added on top: the
		// second long message carried no marker and must not gain one.
		const messageMarkers = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.map(getCacheControl).filter(Boolean)
				: [],
		);
		expect(messageMarkers).toEqual([{ type: "ephemeral" }]);
	});

	test("passthrough adds no markers at all when the caller sends none", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-opus-5",
			null,
			"claude-opus-5",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"passthrough", // providerCacheControlMode
		)) as AnthropicRequestBody;

		if (Array.isArray(requestBody.system)) {
			for (const block of requestBody.system) {
				expect(getCacheControl(block)).toBeUndefined();
			}
		}
		for (const msg of requestBody.messages) {
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					expect(getCacheControl(block)).toBeUndefined();
				}
			}
		}
	});

	test("defers auto-injection when caller supplies a 1h ttl marker in messages", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
				{ role: "assistant", content: "Hi!" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
		)) as AnthropicRequestBody;

		// Long system prompt must NOT get a heuristic (5m) marker — it would
		// precede the caller's 1h marker and Anthropic rejects that ordering.
		expect(Array.isArray(requestBody.system)).toBe(true);
		for (const block of requestBody.system as unknown[]) {
			expect(getCacheControl(block)).toBeUndefined();
		}

		// No auto-injected markers in messages either (long-block heuristic and
		// turn-boundary placement are both suppressed); only the caller's own
		// 1h marker survives, with its ttl intact.
		const markers: unknown[] = [];
		for (const msg of requestBody.messages) {
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					const cacheControl = getCacheControl(block);
					if (cacheControl) {
						markers.push(cacheControl);
					}
				}
			}
		}
		expect(markers).toEqual([{ type: "ephemeral", ttl: "1h" }]);
	});

	test("keeps auto-injection when caller markers do not use a 1h ttl", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: "Hello!" },
				{ role: "assistant", content: "Hi!" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
		)) as AnthropicRequestBody;

		// ttl-less caller markers are all 5m, same as the heuristics — no
		// ordering conflict is possible, so the existing behavior is preserved:
		// long system prompt and turn boundary still get auto markers.
		expect(getCacheControl((requestBody.system as unknown[])[0])).toEqual({
			type: "ephemeral",
		});

		const boundaryMsg = requestBody.messages[1];
		expect(boundaryMsg.role).toBe("assistant");
		expect(getCacheControl((boundaryMsg.content as unknown[])[0])).toEqual({
			type: "ephemeral",
		});

		const explicitMsg = requestBody.messages[2];
		expect(getCacheControl((explicitMsg.content as unknown[])[0])).toEqual({
			type: "ephemeral",
		});
	});

	test("drops the auto system marker when caller markers already fill the limit", async () => {
		// Long enough to clear the model's minCacheableTokens threshold so the
		// system heuristic would fire.
		const longSystemPrompt = "A".repeat(30000);
		const marker = { type: "ephemeral" as const };
		const requestBody = (await prepareRequestBody(
			"vertex-anthropic",
			"claude-opus-4-6",
			null,
			"claude-opus-4-6",
			[
				{ role: "system", content: longSystemPrompt },
				{
					role: "user",
					content: [{ type: "text", text: "one", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "two", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "three", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "four", cache_control: marker }],
				},
			] as any,
			true,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		// System and messages draw from one budget, so the auto-injected system
		// marker plus the caller's four cannot add up to the five Vertex rejects.
		const systemMarkers = (requestBody.system as unknown[]).filter((block) =>
			getCacheControl(block),
		).length;
		const messageMarkers = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		).length;
		expect(systemMarkers + messageMarkers).toBe(4);
	});

	const midConversationMessages = [
		{ role: "system", content: "You are a helpful assistant." },
		{ role: "user", content: "Hello!" },
		{ role: "system", content: "The date changed." },
		{ role: "assistant", content: "Hi." },
		{ role: "user", content: "Continue." },
	];

	test("keeps a mid-conversation system message in place where the mapping accepts it", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-5",
			null,
			"claude-sonnet-5",
			midConversationMessages as any,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		// Hoisting it would rewrite the cached prefix on every turn.
		expect(requestBody.system).toEqual([
			{ type: "text", text: "You are a helpful assistant." },
		]);
		expect(requestBody.messages.map((msg) => msg.role)).toEqual([
			"user",
			"system",
			"assistant",
			"user",
		]);
		expect(requestBody.messages[1].content).toEqual([
			{ type: "text", text: "The date changed." },
		]);
	});

	test.each([
		{
			position: "after an assistant turn",
			messages: [
				{ role: "user", content: "Hello!" },
				{ role: "assistant", content: "Hi." },
				{ role: "system", content: "The date changed." },
				{ role: "user", content: "Continue." },
			],
			roles: ["user", "assistant", "user", "user"],
			reminderIndex: 2,
		},
		{
			position: "after an assistant turn at the end",
			messages: [
				{ role: "user", content: "Hello!" },
				{ role: "assistant", content: "Hi." },
				{ role: "system", content: "The date changed." },
			],
			roles: ["user", "assistant", "user"],
			reminderIndex: 2,
		},
		{
			position: "before a user turn",
			messages: [
				{ role: "user", content: "Hello!" },
				{ role: "system", content: "The date changed." },
				{ role: "user", content: "Continue." },
			],
			roles: ["user", "user", "user"],
			reminderIndex: 1,
		},
		{
			position: "before a user turn once an empty assistant turn is dropped",
			messages: [
				{ role: "user", content: "Hello!" },
				{ role: "system", content: "The date changed." },
				{ role: "assistant", content: "" },
				{ role: "user", content: "Continue." },
			],
			roles: ["user", "user", "user"],
			reminderIndex: 1,
		},
	])(
		"sends a mid-conversation system message $position as a user reminder where the mapping accepts the role",
		async ({ messages, roles, reminderIndex }) => {
			const requestBody = (await prepareRequestBody(
				"anthropic",
				"claude-sonnet-5",
				null,
				"claude-sonnet-5",
				messages as any,
				false,
				undefined,
				1024,
				undefined,
				undefined,
				undefined,
				undefined,
			)) as AnthropicRequestBody;

			expect(requestBody.messages.map((msg) => msg.role)).toEqual(roles);
			expect(requestBody.messages[reminderIndex].content).toMatchObject([
				{
					type: "text",
					text: "<system-reminder>\nThe date changed.\n</system-reminder>",
				},
			]);
		},
	);

	test("keeps a run of mid-conversation system messages in place between a user and an assistant turn", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-5",
			null,
			"claude-sonnet-5",
			[
				{ role: "user", content: "Hello!" },
				{ role: "system", content: "The date changed." },
				{ role: "system", content: "Reply briefly." },
				{ role: "assistant", content: "Hi." },
				{ role: "user", content: "Continue." },
				{ role: "system", content: "Wrap up." },
			] as any,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		expect(requestBody.messages.map((msg) => msg.role)).toEqual([
			"user",
			"system",
			"system",
			"assistant",
			"user",
			"system",
		]);
	});

	test("sends a mid-conversation system message as a user reminder elsewhere", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-haiku-4-5",
			null,
			"claude-haiku-4-5",
			midConversationMessages as any,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		expect(requestBody.system).toEqual([
			{ type: "text", text: "You are a helpful assistant." },
		]);
		expect(requestBody.messages.map((msg) => msg.role)).toEqual([
			"user",
			"user",
			"assistant",
			"user",
		]);
		expect(requestBody.messages[1].content).toEqual([
			{
				type: "text",
				text: "<system-reminder>\nThe date changed.\n</system-reminder>",
			},
		]);
	});

	test("keeps a mid-conversation system message in place on Bedrock", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			midConversationMessages as any,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.system).toEqual([
			{ text: "You are a helpful assistant." },
		]);
		expect(
			requestBody.messages.map((msg: { role: string }) => msg.role),
		).toEqual(["user", "user", "assistant", "user"]);
		expect(requestBody.messages[1].content).toEqual([
			{ text: "<system-reminder>\nThe date changed.\n</system-reminder>" },
		]);
	});

	test("Bedrock keeps the caller's tool_result breakpoint ahead of heuristic ones", async () => {
		const long = "A".repeat(30000);
		const marker = { type: "ephemeral" as const };
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{
					role: "system",
					content: [
						{ type: "text", text: "one", cache_control: marker },
						{ type: "text", text: "two", cache_control: marker },
					],
				},
				{ role: "user", content: long },
				{ role: "system", content: long },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "run", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "done",
					tool_result_cache_control: marker,
				},
				{ role: "system", content: "Reminder." },
			] as any,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as any;

		const blocks = requestBody.messages.map((msg: { content: any[] }) =>
			msg.content.map((block) => Object.keys(block)[0]),
		);
		expect(blocks).toEqual([
			["text"],
			["text"],
			["toolUse"],
			["toolResult", "cachePoint"],
			["text", "cachePoint"],
		]);
	});

	test.each(["passthrough", "auto"] as const)(
		"Bedrock sorts tool results into toolUse order ahead of the caller's breakpoint (%s)",
		async (mode) => {
			const toolCall = (id: string) => ({
				id,
				type: "function" as const,
				function: { name: "read", arguments: "{}" },
			});
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[
					{ role: "user", content: "Read three files." },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							toolCall("call_1"),
							toolCall("call_2"),
							toolCall("call_3"),
						],
					},
					// Results arrive in completion order, as Claude Code sends them.
					{ role: "tool", tool_call_id: "call_3", content: "three" },
					{ role: "tool", tool_call_id: "call_1", content: "one" },
					{
						role: "tool",
						tool_call_id: "call_2",
						content: "two",
						tool_result_cache_control: { type: "ephemeral" },
					},
				],
				false, // stream
				undefined, // temperature
				1024, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				undefined, // reasoning_effort
				undefined, // supportsReasoning
				false, // isProd
				20, // maxImageSizeMB
				null, // userPlan
				undefined, // sensitive_word_check
				undefined, // image_config
				undefined, // effort
				undefined, // imageGenerations
				undefined, // webSearchTool
				undefined, // reasoning_max_tokens
				undefined, // useResponsesApi
				undefined, // prompt_cache_key
				undefined, // prompt_cache_retention
				mode, // providerCacheControlMode
			)) as any;

			const last = requestBody.messages[requestBody.messages.length - 1];
			expect(
				last.content.map(
					(block: any) => block.toolResult?.toolUseId ?? Object.keys(block)[0],
				),
			).toEqual(["call_1", "call_2", "call_3", "cachePoint"]);
			expect(
				last.content.filter((block: any) => block.cachePoint),
			).toHaveLength(1);
		},
	);

	test("auto-injection leaves budget for the caller's trailing breakpoint", async () => {
		const long = "A".repeat(30000);
		const marker = { type: "ephemeral" as const };
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-5",
			null,
			"claude-sonnet-5",
			[
				{
					role: "system",
					content: [
						{ type: "text", text: "one", cache_control: marker },
						{ type: "text", text: "two", cache_control: marker },
					],
				},
				{ role: "user", content: long },
				{ role: "assistant", content: long },
				{ role: "user", content: long },
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "tail", cache_control: marker }],
				},
			] as any,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		const lastMessage = requestBody.messages[requestBody.messages.length - 1];
		expect(getCacheControl((lastMessage.content as unknown[])[0])).toEqual(
			marker,
		);
		const messageMarkers = requestBody.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content.filter((block) => getCacheControl(block))
				: [],
		).length;
		expect(messageMarkers).toBe(2);
	});

	test.each(
		[
			["anthropic", "claude-sonnet-5", "claude-sonnet-5"],
			[
				"aws-bedrock",
				"claude-sonnet-4-5",
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
			],
		].flatMap(([provider, model, upstreamModel]) =>
			(["field", "parts", "override"] as const).map((source) => ({
				provider,
				model,
				upstreamModel,
				source,
			})),
		),
	)(
		"$provider reserves caller breakpoints before caching opening system messages ($source marker)",
		async ({ provider, model, upstreamModel, source }) => {
			const resultText =
				source === "field"
					? "Lookup complete."
					: JSON.stringify([{ type: "text", text: "Lookup complete." }]);
			const messages: BaseMessage[] = [
				...Array.from({ length: 4 }, () => ({
					role: "system" as const,
					content: "Stable system context. ".repeat(2000),
				})),
				{
					role: "user",
					content: [
						{ type: "text", text: "Run the lookup tool." },
						{ type: "text", text: " ", cache_control: { type: "ephemeral" } },
					],
				},
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "call_lookup",
							type: "function",
							function: { name: "lookup", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_lookup",
					content:
						source === "field"
							? "Lookup complete."
							: [
									{
										type: "text",
										text: "Lookup complete.",
										cache_control: {
											type: "ephemeral",
											...(source === "override" && { ttl: "1h" }),
										},
									},
								],
					...(source !== "parts" && {
						tool_result_cache_control: { type: "ephemeral" },
					}),
				},
			];
			const body = await prepareRequestBody(
				provider,
				model,
				null,
				upstreamModel,
				messages,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			);
			const resultContent =
				provider === "anthropic"
					? [
							{
								type: "tool_result",
								tool_use_id: "call_lookup",
								content: resultText,
								cache_control: { type: "ephemeral" },
							},
						]
					: [
							{
								toolResult: {
									toolUseId: "call_lookup",
									content: [{ text: resultText }],
								},
							},
							{ cachePoint: { type: "default" } },
						];
			expect(body).toHaveProperty("messages.2.content", resultContent);
			// Anthropic cannot mark the tool-use-only boundary; Bedrock can.
			expect(
				JSON.stringify(body).match(/"cache_control"|"cachePoint"/g),
			).toHaveLength(provider === "anthropic" ? 3 : 4);
			const withoutMarker = messages.map((message) =>
				message.role === "tool"
					? {
							...message,
							content:
								source === "field"
									? "Lookup complete."
									: [{ type: "text" as const, text: "Lookup complete." }],
							tool_result_cache_control: undefined,
						}
					: message,
			);
			const nextBody = await prepareRequestBody(
				provider,
				model,
				null,
				upstreamModel,
				withoutMarker,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			);
			expect(nextBody).toHaveProperty(
				provider === "anthropic"
					? "messages.2.content.0.content"
					: "messages.2.content.0.toolResult.content.0.text",
				resultText,
			);
		},
	);
});

describe("prepareRequestBody - OpenAI image generation", () => {
	test.each([
		"1024x1024",
		"1536x1024",
		"1024x1536",
		"2048x2048",
		"3072x2160",
		"3840x2160",
		"2160x3840",
		"auto",
	])("should pass image_size %s straight through", async (size) => {
		const requestBody = (await prepareOpenAIImageRequest({
			image_size: size,
			image_quality: "high",
			n: 1,
		})) as any;

		expect(requestBody).toMatchObject({
			model: "gpt-image-2",
			prompt: "Generate a cinematic landscape",
			size,
			quality: "high",
			n: 1,
		});
	});

	test("should not derive size from aspect_ratio", async () => {
		const requestBody = (await prepareOpenAIImageRequest({
			aspect_ratio: "16:9",
		})) as any;

		expect(requestBody.size).toBeUndefined();
	});

	test("should drop unsupported quality values", async () => {
		const requestBody = (await prepareOpenAIImageRequest({
			image_size: "1024x1024",
			image_quality: "standard",
		})) as any;

		expect(requestBody.size).toBe("1024x1024");
		expect(requestBody.quality).toBeUndefined();
	});

	test.each(["auto", "low"])(
		"should forward moderation %s",
		async (moderation) => {
			const requestBody = (await prepareOpenAIImageRequest({
				image_size: "1024x1024",
				moderation,
			})) as any;

			expect(requestBody.moderation).toBe(moderation);
		},
	);

	test("should omit moderation when not requested", async () => {
		const requestBody = (await prepareOpenAIImageRequest({
			image_size: "1024x1024",
		})) as any;

		expect(requestBody.moderation).toBeUndefined();
	});

	test("should drop unsupported moderation values", async () => {
		const requestBody = (await prepareOpenAIImageRequest({
			image_size: "1024x1024",
			moderation: "strict",
		})) as any;

		expect(requestBody.moderation).toBeUndefined();
	});
});

describe("prepareRequestBody - Meta image generation", () => {
	test.each(["1024x1024", "1024x1536", "1536x1024"])(
		"adds the Muse image tool with size %s",
		async (size) => {
			const requestBody = await prepareMetaImageRequest({
				image_size: size,
				image_quality: "high",
			});

			expect(requestBody).toMatchObject({
				model: "muse-image-1.0",
				tools: [{ type: "image_generation", size }],
			});
		},
	);

	test("rejects a size Muse does not support", async () => {
		await expect(
			prepareMetaImageRequest({ image_size: "2048x2048" }),
		).rejects.toBeInstanceOf(RequestError);
	});
});

describe("prepareRequestBody - Tencent Hy Image generation", () => {
	async function prepareTencentImageRequest(
		messages: BaseMessage[],
		imageConfig?: { image_size?: string; seed?: number; n?: number },
	) {
		return (await prepareRequestBody(
			"tencent",
			"hy-image-v3.5-preview",
			null,
			"hy-image-v3.5-preview",
			messages,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			imageConfig,
			undefined,
			true,
		)) as any;
	}

	test("sends the last user turn as Chat/Messages content with size and seed", async () => {
		const requestBody = await prepareTencentImageRequest(
			[
				{ role: "user", content: "An earlier prompt" },
				{ role: "assistant", content: "Image generated" },
				{
					role: "user",
					content: [
						{ type: "text", text: "Make it a watercolor" },
						{
							type: "image_url",
							image_url: { url: "https://example.com/ref.png" },
						},
					],
				},
			],
			{ image_size: "4096x2304", seed: 42, n: 2 },
		);

		expect(requestBody).toEqual({
			model: "hy-image-v3.5-preview",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Make it a watercolor" },
						{
							type: "image_url",
							image_url: { url: "https://example.com/ref.png" },
						},
					],
				},
			],
			size: "4096x2304",
			seed: 42,
		});
	});

	test("omits size so the model picks it from the prompt", async () => {
		const requestBody = await prepareTencentImageRequest([
			{ role: "user", content: "A lighthouse at dawn" },
		]);

		expect(requestBody).toEqual({
			model: "hy-image-v3.5-preview",
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "A lighthouse at dawn" }],
				},
			],
		});
	});
});

describe("prepareRequestBody - MiniMax H3 Image", () => {
	async function prepareMinimaxImageRequest(
		messages: BaseMessage[],
		imageConfig?: {
			aspect_ratio?: string;
			image_size?: string;
			n?: number;
			output_format?: string;
		},
	) {
		return (await prepareRequestBody(
			"minimax",
			"minimax-h3-image",
			null,
			"MiniMax-H3-Image",
			messages,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			imageConfig,
			undefined,
			true,
		)) as any;
	}

	test("maps an area tier and aspect ratio, and drops unsupported formats", async () => {
		const requestBody = await prepareMinimaxImageRequest(
			[{ role: "user", content: "A lighthouse at dawn" }],
			{ image_size: "2k", aspect_ratio: "16:9", n: 2, output_format: "svg" },
		);

		expect(requestBody).toEqual({
			model: "MiniMax-H3-Image",
			prompt: "A lighthouse at dawn",
			area: "2K",
			aspect_ratio: "16:9",
			n: 2,
		});
	});

	test("sends a WxH size without aspect ratio and reference images for edits", async () => {
		const requestBody = await prepareMinimaxImageRequest(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "Make it a watercolor" },
						{
							type: "image_url",
							image_url: { url: "https://example.com/ref.png" },
						},
					],
				},
			],
			{ image_size: "1536x1024", aspect_ratio: "3:2", output_format: "png" },
		);

		expect(requestBody).toEqual({
			model: "MiniMax-H3-Image",
			prompt: "Make it a watercolor",
			images: [{ image_url: "https://example.com/ref.png" }],
			size: "1536x1024",
			output_format: "png",
		});
	});
});

describe("prepareRequestBody - xAI image generation", () => {
	async function prepareXaiImageRequest(imageConfig: {
		aspect_ratio?: string;
		image_size?: string;
		image_quality?: string;
		n?: number;
	}) {
		return (await prepareRequestBody(
			"xai",
			"grok-imagine-image-2-0",
			null,
			"grok-imagine-image-2.0",
			[{ role: "user", content: "Generate a cinematic landscape" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			imageConfig,
			undefined,
			true,
		)) as any;
	}

	test("should forward quality and resolution", async () => {
		const requestBody = await prepareXaiImageRequest({
			image_quality: "low",
			image_size: "2k",
			n: 2,
		});

		expect(requestBody).toMatchObject({
			model: "grok-imagine-image-2.0",
			prompt: "Generate a cinematic landscape",
			quality: "low",
			resolution: "2k",
			n: 2,
		});
	});

	// xAI's `resolution` enum only accepts the lowercase tier names, so pixel
	// dimensions and casing variants are normalized rather than passed through.
	test.each([
		["1K", "1k"],
		["2K", "2k"],
		["1024x1024", "1k"],
		["1536x1024", "1k"],
		["2048x2048", "2k"],
		["3840x2160", "2k"],
	])("should map image_size %s to resolution %s", async (size, resolution) => {
		const requestBody = await prepareXaiImageRequest({ image_size: size });

		expect(requestBody.resolution).toBe(resolution);
	});

	test("should omit resolution for sizes that name no xAI tier", async () => {
		const requestBody = await prepareXaiImageRequest({ image_size: "auto" });

		expect(requestBody.resolution).toBeUndefined();
	});

	test("should drop the unified auto quality", async () => {
		const requestBody = await prepareXaiImageRequest({
			image_quality: "auto",
			image_size: "1k",
		});

		expect(requestBody.quality).toBeUndefined();
		expect(requestBody.resolution).toBe("1k");
	});
});

describe("prepareRequestBody - OpenAI prompt caching", () => {
	test("should forward prompt cache controls to OpenAI chat completions", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			promptCacheKey: "tenant-a",
			promptCacheRetention: "24h",
		})) as any;

		expect(requestBody.prompt_cache_key).toBe(hashPromptCacheKey("tenant-a"));
		expect(requestBody.prompt_cache_retention).toBe("24h");
	});

	test("should forward prompt cache controls to OpenAI Responses API", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			useResponsesApi: true,
			promptCacheKey: "tenant-a",
			promptCacheRetention: "in_memory",
		})) as any;

		expect(requestBody.prompt_cache_key).toBe(hashPromptCacheKey("tenant-a"));
		expect(requestBody.prompt_cache_retention).toBe("in_memory");
	});

	test("should throw a typed RequestError for tool messages without tool_call_id", async () => {
		await expect(
			prepareRequestBody(
				"openai",
				"gpt-5.5",
				null,
				"gpt-5.5",
				[
					{ role: "user", content: "Hello!" },
					{ role: "tool", content: "result" } as any,
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
			),
		).rejects.toBeInstanceOf(RequestError);
	});

	test("should not forward OpenAI prompt cache controls to Azure", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "azure",
			promptCacheKey: "tenant-a",
			promptCacheRetention: "24h",
		})) as any;

		expect(requestBody.prompt_cache_key).toBeUndefined();
		expect(requestBody.prompt_cache_retention).toBeUndefined();
	});

	test("should strip prompt_cache_retention=24h on models that don't support extended retention", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-4o",
			promptCacheKey: "tenant-a",
			promptCacheRetention: "24h",
		})) as any;

		expect(requestBody.prompt_cache_key).toBe(hashPromptCacheKey("tenant-a"));
		expect(requestBody.prompt_cache_retention).toBeUndefined();
	});

	test("should still forward prompt_cache_retention=in_memory on models without 24h support", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-4o",
			promptCacheRetention: "in_memory",
		})) as any;

		expect(requestBody.prompt_cache_retention).toBe("in_memory");
	});

	test("should forward prompt_cache_retention=24h on models that do support extended retention", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-4.1",
			promptCacheRetention: "24h",
		})) as any;

		expect(requestBody.prompt_cache_retention).toBe("24h");
	});
});

describe("prepareRequestBody - OpenAI explicit prompt caching", () => {
	const explicitCacheMessages = [
		{
			role: "system",
			content: [
				{
					type: "text",
					text: "stable reusable prefix",
					prompt_cache_breakpoint: { mode: "explicit" },
				},
			],
		},
		{ role: "user", content: "dynamic input" },
	];

	test.each(["gpt-5.6-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"])(
		"forwards prompt_cache_options and breakpoints for %s",
		async (model) => {
			const requestBody = (await prepareOpenAITextRequest({
				model,
				promptCacheOptions: { mode: "explicit" },
				messages: explicitCacheMessages,
			})) as any;

			expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
			expect(
				requestBody.messages[0].content[0].prompt_cache_breakpoint,
			).toEqual({ mode: "explicit" });
		},
	);

	test("carries breakpoints through the Responses API content transform", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			useResponsesApi: true,
			promptCacheOptions: { mode: "explicit", ttl: "30m" },
			messages: explicitCacheMessages,
		})) as any;

		expect(requestBody.prompt_cache_options).toEqual({
			mode: "explicit",
			ttl: "30m",
		});
		expect(requestBody.input[0].content[0]).toEqual({
			type: "input_text",
			text: "stable reusable prefix",
			prompt_cache_breakpoint: { mode: "explicit" },
		});
	});

	test("strips prompt_cache_options and breakpoints on models without explicit caching", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.5",
			promptCacheOptions: { mode: "explicit" },
			messages: explicitCacheMessages,
		})) as any;

		expect(requestBody.prompt_cache_options).toBeUndefined();
		expect(
			requestBody.messages[0].content[0].prompt_cache_breakpoint,
		).toBeUndefined();
	});

	test("strips breakpoints when provider cache writes are disabled for the project", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			promptCacheOptions: { mode: "explicit" },
			messages: explicitCacheMessages,
			providerCacheControlMode: "off",
		})) as any;

		expect(
			requestBody.messages[0].content[0].prompt_cache_breakpoint,
		).toBeUndefined();
		expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
	});

	test("forces explicit mode when provider cache writes are disabled (implicit auto-writes bill at 1.25x)", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			messages: explicitCacheMessages,
			providerCacheControlMode: "off",
		})) as any;

		expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
		expect(
			requestBody.messages[0].content[0].prompt_cache_breakpoint,
		).toBeUndefined();
	});

	test("does not force explicit mode on models without explicit caching support", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.5",
			providerCacheControlMode: "off",
		})) as any;

		expect(requestBody.prompt_cache_options).toBeUndefined();
	});

	test("passthrough keeps caller breakpoints and forces explicit mode", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			messages: explicitCacheMessages,
			providerCacheControlMode: "passthrough",
		})) as any;

		expect(
			requestBody.messages[0].content[0].prompt_cache_breakpoint,
		).toBeDefined();
		// Implicit caching would auto-write without the caller asking, so
		// passthrough pins the request to the caller's own breakpoints.
		expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
	});

	test("passthrough honors a caller-supplied prompt_cache_options", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			promptCacheOptions: { mode: "explicit" },
			messages: explicitCacheMessages,
			providerCacheControlMode: "passthrough",
		})) as any;

		expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
	});

	test("passthrough forwards an explicitly requested implicit mode", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			promptCacheOptions: { mode: "implicit" },
			messages: explicitCacheMessages,
			providerCacheControlMode: "passthrough",
		})) as any;

		// Passthrough means the caller decides. Only an absent
		// prompt_cache_options is pinned to explicit, because that is the case
		// where nobody asked for implicit auto-writes; asking for them outright
		// is a caching strategy we forward rather than override.
		expect(requestBody.prompt_cache_options).toEqual({ mode: "implicit" });
	});

	test.each([false, true])(
		"forces explicit mode on aws-mantle when provider cache writes are disabled (responses=%s)",
		async (useResponsesApi) => {
			const requestBody = (await prepareOpenAITextRequest({
				provider: "aws-mantle",
				model: "gpt-6.2-sol",
				region: "us-east-1",
				useResponsesApi,
				messages: explicitCacheMessages,
				providerCacheControlMode: "off",
			})) as any;

			expect(requestBody.prompt_cache_options).toEqual({ mode: "explicit" });
			expect(requestBody.prompt_cache_key).toBeUndefined();
			const firstPart = useResponsesApi
				? requestBody.input[0].content[0]
				: requestBody.messages[0].content[0];
			expect(firstPart.prompt_cache_breakpoint).toBeUndefined();
		},
	);

	test("leaves aws-mantle caching untouched when provider cache writes are allowed", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "aws-mantle",
			model: "gpt-6.2-sol",
			region: "us-east-1",
			messages: explicitCacheMessages,
		})) as any;

		expect(requestBody.prompt_cache_options).toBeUndefined();
	});

	test("does not force explicit mode on aws-mantle models without explicit caching", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "aws-mantle",
			model: "gpt-5.5",
			region: "us-east-1",
			providerCacheControlMode: "off",
		})) as any;

		expect(requestBody.prompt_cache_options).toBeUndefined();
	});
});

describe("prepareRequestBody - OpenAI service tiers", () => {
	test("should forward service_tier to OpenAI chat completions", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			serviceTier: "flex",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBe("flex");
	});

	test("should forward service_tier to OpenAI Responses API", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			useResponsesApi: true,
			serviceTier: "priority",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBe("priority");
	});

	test("should not forward service_tier to unsupported OpenAI models", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-4o",
			serviceTier: "priority",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBeUndefined();
	});

	test("should forward service_tier to Azure chat completions", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "azure",
			serviceTier: "priority",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBe("priority");
	});

	test("should forward service_tier to the Azure Responses API", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "azure",
			useResponsesApi: true,
			serviceTier: "priority",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBe("priority");
	});

	test("should not forward flex to Azure, which only sells priority", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "azure",
			serviceTier: "flex",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBeUndefined();
	});

	test("should not forward service_tier to unsupported Azure models", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "azure",
			model: "gpt-4o",
			serviceTier: "priority",
		})) as { service_tier?: string };

		expect(requestBody.service_tier).toBeUndefined();
	});
});

describe("prepareRequestBody - Fireworks service tiers", () => {
	async function prepareFireworksRequest(options: {
		provider?: "fireworks" | "novita";
		serviceTier?: "flex" | "priority";
	}) {
		return (await prepareRequestBody(
			options.provider ?? "fireworks",
			"kimi-k3",
			null,
			"accounts/fireworks/models/kimi-k3",
			[{ role: "user", content: "Hello!" }] as any,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			"auto",
			undefined,
			options.serviceTier,
		)) as { service_tier?: string };
	}

	test("forwards priority to Fireworks chat completions", async () => {
		const requestBody = await prepareFireworksRequest({
			serviceTier: "priority",
		});

		expect(requestBody.service_tier).toBe("priority");
	});

	test("does not forward flex, which Fireworks has no rate card for", async () => {
		const requestBody = await prepareFireworksRequest({ serviceTier: "flex" });

		expect(requestBody.service_tier).toBeUndefined();
	});

	test("does not forward a tier to another provider serving the same model", async () => {
		const requestBody = await prepareFireworksRequest({
			provider: "novita",
			serviceTier: "priority",
		});

		expect(requestBody.service_tier).toBeUndefined();
	});

	test("omits service_tier for standard requests", async () => {
		const requestBody = await prepareFireworksRequest({});

		expect(requestBody.service_tier).toBeUndefined();
	});
});

describe("prepareRequestBody - reasoning summaries", () => {
	test.each([
		{ region: "global", prefix: "global." },
		{ region: "us", prefix: "us." },
		{ region: "us-east-1", prefix: "" },
		{ region: "us-west-2", prefix: "" },
	])("routes Astra through the $region profile", async ({ region, prefix }) => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "aws-mantle",
			model: "gpt-6-astra",
			region,
			useResponsesApi: true,
		})) as OpenAIResponsesRequestBody;

		expect(requestBody.model).toBe(`${prefix}openai.gpt-6-astra`);
		expect(requestBody.reasoning).toEqual({
			effort: "medium",
			summary: "auto",
		});
		expect(requestBody.store).toBe(false);
	});

	test.each([
		{ region: "global", prefix: "global." },
		{ region: "us", prefix: "us." },
		{ region: "us-east-1", prefix: "" },
		{ region: "us-east-2", prefix: "" },
	])(
		"routes GPT-5.6 through the $region deployment",
		async ({ region, prefix }) => {
			const requestBody = (await prepareOpenAITextRequest({
				provider: "aws-mantle",
				model: "gpt-5.6-sol",
				region,
				useResponsesApi: true,
			})) as OpenAIResponsesRequestBody;

			expect(requestBody.model).toBe(`${prefix}openai.gpt-5.6-sol`);
			expect(requestBody.store).toBe(false);
		},
	);

	test.each([
		{ provider: "aws-mantle", model: "gpt-6-astra", summary: "auto" },
		{ provider: "aws-mantle", model: "gpt-5.6-sol", summary: "auto" },
		{ provider: "aws-mantle", model: "gpt-6-sol", summary: "auto" },
		{ provider: "openai", model: "gpt-6-astra", summary: "detailed" },
	] as const)(
		"uses the summary mode for $provider/$model",
		async ({ provider, model, summary }) => {
			const requestBody = (await prepareOpenAITextRequest({
				provider,
				model,
				useResponsesApi: true,
			})) as OpenAIResponsesRequestBody;

			expect(requestBody.reasoning).toEqual({
				effort: "medium",
				summary,
			});
		},
	);

	test.each([
		{ model: "gpt-5.4", region: "us-east-2" },
		{ model: "gpt-5.5", region: "us-east-1" },
	])("requests no summary for aws-mantle/$model", async ({ model, region }) => {
		const requestBody = (await prepareOpenAITextRequest({
			provider: "aws-mantle",
			model,
			region,
			useResponsesApi: true,
		})) as OpenAIResponsesRequestBody;

		expect(requestBody.model).toBe(`openai.${model}`);
		expect(requestBody.reasoning).not.toHaveProperty("summary");
	});
});

describe("prepareRequestBody - verbosity", () => {
	test("forwards verbosity to gpt-5.6 chat completions", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-terra",
			verbosity: "low",
		})) as { verbosity?: string };

		expect(requestBody.verbosity).toBe("low");
	});

	test("forwards verbosity as text.verbosity to gpt-5.6 Responses API", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.6-sol",
			useResponsesApi: true,
			verbosity: "high",
		})) as { text?: { verbosity?: string } };

		expect(requestBody.text?.verbosity).toBe("high");
	});

	test("keeps text.format when verbosity is combined with response_format", async () => {
		const requestBody = (await prepareRequestBody(
			"openai",
			"gpt-5.6-luna",
			null,
			"gpt-5.6-luna",
			[{ role: "user", content: "Hello!" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ type: "json_object" },
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true, // useResponsesApi
			undefined,
			undefined,
			"auto",
			undefined,
			undefined,
			"medium", // verbosity
		)) as { text?: { format?: { type: string }; verbosity?: string } };

		expect(requestBody.text?.format?.type).toBe("json_object");
		expect(requestBody.text?.verbosity).toBe("medium");
	});

	test("strips verbosity for models without verbosity support", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-4o",
			verbosity: "low",
		})) as { verbosity?: string };

		expect(requestBody.verbosity).toBeUndefined();
	});

	test("strips verbosity from the Responses API body for unsupported models", async () => {
		const requestBody = (await prepareOpenAITextRequest({
			model: "gpt-5.1-codex",
			useResponsesApi: true,
			verbosity: "low",
		})) as { text?: { verbosity?: string } };

		expect(requestBody.text?.verbosity).toBeUndefined();
	});
});

describe("prepareRequestBody - AWS Bedrock service tier", () => {
	const bedrockMapping = (modelId: string) =>
		models
			.find((m) => m.id === modelId)
			?.providers.find((p) => p.providerId === "aws-bedrock") as
			ProviderModelMapping | undefined;

	async function prepare(modelId: string, externalId: string) {
		return (await prepareRequestBody(
			"openai",
			modelId,
			"global",
			externalId,
			[{ role: "user", content: "Hello!" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			"flex",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			bedrockMapping(modelId),
		)) as any;
	}

	test("forwards flex for a mapping that declares it", async () => {
		const requestBody = await prepare("kimi-k3", "global.moonshotai.kimi-k3");
		expect(requestBody.service_tier).toBe("flex");
	});

	test("drops flex for a mapping that does not declare it", async () => {
		const requestBody = await prepare("grok-4-7", "global.xai.grok-4.7");
		expect(requestBody.service_tier).toBeUndefined();
	});
});

describe("prepareRequestBody - hy4.1-flash without a thinking level", () => {
	async function sentEffort(
		provider: "deepinfra" | "tencent",
		model: string,
		effort?: "none" | "low",
		budget?: number,
		supportsReasoning = true,
	) {
		const body = (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			effort,
			supportsReasoning,
			false, // isProd
			20,
			null,
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			budget,
		)) as { reasoning_effort?: string };
		return body.reasoning_effort;
	}

	test("asks DeepInfra for high", async () => {
		expect(await sentEffort("deepinfra", "hy4.1-flash")).toBe("high");
	});

	test("keeps an explicit level or budget as sent", async () => {
		expect(await sentEffort("deepinfra", "hy4.1-flash", "none")).toBe("none");
		expect(await sentEffort("deepinfra", "hy4.1-flash", "low")).toBe("low");
		expect(
			await sentEffort("deepinfra", "hy4.1-flash", undefined, 2000),
		).toBeUndefined();
	});

	test.each([
		["tencent", "hy4.1-flash"],
		["deepinfra", "hy4-flash"],
		["deepinfra", "deepseek-v4-pro"],
	] as const)("sends nothing new to %s/%s", async (provider, model) => {
		expect(await sentEffort(provider, model)).toBeUndefined();
	});

	test("leaves callers that switch reasoning off alone", async () => {
		expect(
			await sentEffort("deepinfra", "hy4.1-flash", undefined, undefined, false),
		).toBeUndefined();
	});
});

describe("prepareRequestBody - reasoning_effort none", () => {
	async function prepare(options: {
		provider: Parameters<typeof prepareRequestBody>[0];
		model: string;
		useResponsesApi?: boolean;
		resolvedProviderMapping?: ProviderModelMapping;
	}) {
		return (await prepareRequestBody(
			options.provider,
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"none", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			options.useResponsesApi ?? false,
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			undefined, // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			options.resolvedProviderMapping,
		)) as any;
	}

	test("forwards none to OpenAI chat completions", async () => {
		const requestBody = await prepare({ provider: "openai", model: "gpt-5.5" });
		expect(requestBody.reasoning_effort).toBe("none");
	});

	test("forwards none to OpenAI Responses API", async () => {
		const requestBody = await prepare({
			provider: "openai",
			model: "gpt-5.5",
			useResponsesApi: true,
		});
		expect(requestBody.reasoning.effort).toBe("none");
	});

	test("forwards none to ByteDance GLM-5.2", async () => {
		const requestBody = await prepare({
			provider: "bytedance",
			model: "glm-5.2",
		});
		expect(requestBody.reasoning_effort).toBe("none");
	});

	test("forwards none to xAI Grok when the mapping declares it", async () => {
		// xai/grok-4-3 publishes `none` in reasoningEfforts but xai is not in
		// the handlesNoneNatively allowlist, so the gateway used to strip the
		// value before the request was built (#3423).
		const requestBody = await prepare({
			provider: "xai",
			model: "grok-4-3",
		});
		expect(requestBody.reasoning_effort).toBe("none");
	});

	test.each([
		["deepinfra", "deepseek-v4-pro"],
		["deepinfra", "hy3"],
		["deepinfra", "hy4.1-flash"],
		["novita", "hy3"],
		["canopywave", "kimi-k3"],
	])(
		"forwards none to %s when the mapping declares it",
		async (provider, model) => {
			// These providers are in the handlesNoneNatively allowlist, and
			// their catalog entries also publish `none` — both paths must
			// agree so a mapping-declared opt-in is never stripped (#3423).
			const requestBody = await prepare({ provider, model });
			expect(requestBody.reasoning_effort).toBe("none");
		},
	);

	test.each(["deepseek-v4-flash", "deepseek-v4-pro", "gemma-4-31b-it"])(
		"forwards none to a runware Airside listing of %s that declares it",
		async (model) => {
			const requestBody = await prepare({
				provider: "runware",
				model,
				resolvedProviderMapping: {
					providerId: "runware",
					externalId: model,
					streaming: true,
					reasoning: true,
					reasoningEfforts: ["none", "low", "medium", "high"],
				},
			});
			expect(requestBody.reasoning_effort).toBe("none");
		},
	);

	test("strips none for an OpenAI-compatible mapping that does not declare it", async () => {
		// grok-4-1-fast-reasoning via xai speaks a non-allowlisted provider and
		// its catalog entry omits `none` from reasoningEfforts. The mapping
		// must be the authority: with `none` undeclared, the value is
		// normalized away instead of forwarded to a provider that may 4xx.
		const requestBody = await prepare({
			provider: "xai",
			model: "grok-4-1-fast-reasoning",
		});
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("disables thinking for Google on none", async () => {
		const requestBody = await prepare({
			provider: "google-ai-studio",
			model: "gemini-2.5-pro",
		});
		expect(requestBody.generationConfig.thinkingConfig.includeThoughts).toBe(
			false,
		);
		expect(
			requestBody.generationConfig.thinkingConfig.thinkingBudget,
		).toBeUndefined();
	});

	test("forwards none to Anthropic as thinking disabled", async () => {
		const requestBody = (await prepare({
			provider: "anthropic",
			model: "claude-sonnet-4-20250514",
		})) as AnthropicRequestBody;
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});
});

describe("prepareRequestBody - Moonshot thinking", () => {
	async function prepare(options: {
		model: string;
		reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "max";
		maxTokens?: number;
	}) {
		return (await prepareRequestBody(
			"moonshot",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			options.maxTokens, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			true, // supportsReasoning
		)) as any;
	}

	test("maps reasoning_effort to thinking enabled and never forwards reasoning_effort", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.6",
			reasoningEffort: "high",
		});
		expect(requestBody.thinking).toEqual({ type: "enabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("maps none to thinking disabled on models that can turn thinking off", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.6",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("maps minimal to thinking disabled on models that can turn thinking off", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.5",
			reasoningEffort: "minimal",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("keeps the provider default when no reasoning_effort is requested", async () => {
		const requestBody = await prepare({ model: "kimi-k2.6" });
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("never sends disabled to always-on models (kimi-k2.7-code)", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.7-code",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("sends thinking enabled to always-on models when effort is requested", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.7-code",
			reasoningEffort: "medium",
		});
		expect(requestBody.thinking).toEqual({ type: "enabled" });
	});

	test("forwards reasoning_effort natively for kimi-k3 (no thinking toggle)", async () => {
		const requestBody = await prepare({
			model: "kimi-k3",
			reasoningEffort: "max",
		});
		expect(requestBody.reasoning_effort).toBe("max");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("collapses disable requests onto the provider default for kimi-k3", async () => {
		const requestBody = await prepare({
			model: "kimi-k3",
			reasoningEffort: "none",
		});
		expect(requestBody.reasoning_effort).toBeUndefined();
		expect(requestBody.thinking).toBeUndefined();
	});

	test("sends max_completion_tokens instead of max_tokens for kimi-k3", async () => {
		const requestBody = await prepare({
			model: "kimi-k3",
			maxTokens: 4096,
		});
		expect(requestBody.max_completion_tokens).toBe(4096);
		expect(requestBody.max_tokens).toBeUndefined();
	});

	test.each(["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"])(
		"forwards reasoning_effort and max_completion_tokens for %s",
		async (model) => {
			const requestBody = await prepare({
				model,
				reasoningEffort: "low",
				maxTokens: 4096,
			});
			expect(requestBody.reasoning_effort).toBe("low");
			expect(requestBody.thinking).toBeUndefined();
			expect(requestBody.max_completion_tokens).toBe(4096);
			expect(requestBody.max_tokens).toBeUndefined();
		},
	);

	test("collapses disable requests onto the provider default for kimi-k3.1-pro", async () => {
		const requestBody = await prepare({
			model: "kimi-k3.1-pro",
			reasoningEffort: "none",
		});
		expect(requestBody.reasoning_effort).toBeUndefined();
		expect(requestBody.thinking).toBeUndefined();
	});

	type Effort = Parameters<typeof prepareRequestBody>[14];
	const xaiEffortCases: Array<
		[Parameters<typeof prepareRequestBody>[0], string, Extract<Effort, string>]
	> = [
		// xAI mappings that declare reasoning: true but previously omitted
		// reasoning_effort from supportedParameters, silently dropping any
		// effort value before the request was built (#3436, #3403).
		["azure", "grok-4-3", "medium"],
		["azure", "grok-4-1-fast-reasoning", "high"],
		["xai", "grok-4", "high"],
	];

	test.each(xaiEffortCases)(
		"forwards reasoning_effort for %s/%s once declared in supportedParameters",
		async (provider, model, effort) => {
			// Direct capability assertion on the mapping itself: the fix's
			// whole point is that these mappings now declare
			// reasoning_effort in supportedParameters. A serialization-only
			// test could keep passing while the capability check silently
			// regresses (e.g. a refactor that stops reading
			// supportedParameters) — asserting the array directly catches
			// that class of regression.
			const modelDef = models.find((m) => m.id === model);
			const mapping = modelDef?.providers.find(
				(p) => p.providerId === provider,
			) as ProviderModelMapping | undefined;
			expect(mapping?.supportedParameters).toContain("reasoning_effort");

			const requestBody = (await prepareRequestBody(
				provider,
				model,
				null,
				model,
				[{ role: "user", content: "Hello!" }],
				false, // stream
				undefined, // temperature
				undefined, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				effort,
				true, // supportsReasoning
			)) as unknown as Record<string, unknown>;
			expect(requestBody.reasoning_effort).toBe(effort);
		},
	);

	// The mirror image of the table above, and the more fragile half: these
	// Grok deployments reason unconditionally but answer `reasoning_effort`
	// with 400 "does not support parameter reasoningEffort" (verified against
	// api.x.ai). Declaring the parameter for them — the obvious-looking
	// completion of #3436/#3403 — turns every effort-bearing request into an
	// upstream 400, so the drop is load-bearing and must stay asserted.
	const xaiEffortRejectingCases: Array<
		[Parameters<typeof prepareRequestBody>[0], string]
	> = [
		["vertex-openai", "grok-4-20-reasoning"],
		["xai", "grok-4-20-beta-0309-reasoning"],
		["xai", "grok-build-0-1"],
	];

	test.each(xaiEffortRejectingCases)(
		"drops reasoning_effort for %s/%s, which rejects it upstream",
		async (provider, model) => {
			const modelDef = models.find((m) => m.id === model);
			const mapping = modelDef?.providers.find(
				(p) => p.providerId === provider,
			) as ProviderModelMapping | undefined;
			expect(mapping?.reasoning).toBe(true);
			expect(mapping?.supportedParameters).not.toContain("reasoning_effort");

			const requestBody = (await prepareRequestBody(
				provider,
				model,
				null,
				model,
				[{ role: "user", content: "Hello!" }],
				false, // stream
				undefined, // temperature
				undefined, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				"high",
				true, // supportsReasoning
			)) as unknown as Record<string, unknown>;
			expect(requestBody.reasoning_effort).toBeUndefined();
		},
	);
});

describe("prepareRequestBody - InclusionAI Ling-3.0-flash thinking", () => {
	// prepareRequestBody always receives the canonical (bare) catalog id as
	// usedInternalModel — the provider prefix is stripped by parseModelInput
	// before chat.ts calls it. These tests therefore exercise the same body
	// path a bare "ling-3.0-flash" request goes through; the gateway-level
	// resolution of that bare id to a provider is covered in api.spec.ts.
	async function prepare(options: {
		provider: Parameters<typeof prepareRequestBody>[0];
		reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "max";
		tools?: Parameters<typeof prepareRequestBody>[12];
		toolChoice?: Parameters<typeof prepareRequestBody>[13];
		responseFormat?: Parameters<typeof prepareRequestBody>[11];
	}) {
		// Derive supportsReasoning from the catalog the same way chat.ts does
		// (`selectedProviderMapping?.reasoning === true`) so a regression in the
		// derivation can't silently drop the thinking-disable translation.
		const mapping = models
			.find((m) => m.id === "ling-3.0-flash")
			?.providers.find((p) => p.providerId === options.provider);
		const supportsReasoning = mapping?.reasoning === true;

		return (await prepareRequestBody(
			options.provider,
			"ling-3.0-flash",
			null,
			options.provider === "deepinfra"
				? "inclusionAI/Ling-3.0-flash"
				: "inclusionai/ling-3.0-flash",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			options.responseFormat, // response_format
			options.tools, // tools
			options.toolChoice, // tool_choice
			options.reasoningEffort, // reasoning_effort
			supportsReasoning,
		)) as LingRequestBody;
	}

	test.each(["deepinfra", "novita"] as const)(
		"maps none to enable_thinking disabled on %s and never forwards reasoning_effort",
		async (provider) => {
			const requestBody = await prepare({
				provider,
				reasoningEffort: "none",
			});
			// DeepInfra honors the chat-template flag; Novita ignores it (verified
			// live 2026-08-10), so it gets no chat_template_kwargs and thinking
			// stays on.
			if (provider === "deepinfra") {
				expect(requestBody.chat_template_kwargs).toEqual({
					enable_thinking: false,
				});
			} else {
				expect(requestBody.chat_template_kwargs).toBeUndefined();
			}
			expect(requestBody.reasoning_effort).toBeUndefined();
		},
	);

	test.each(["deepinfra", "novita"] as const)(
		"maps high to enable_thinking enabled on %s and never forwards reasoning_effort",
		async (provider) => {
			const requestBody = await prepare({
				provider,
				reasoningEffort: "high",
			});
			if (provider === "deepinfra") {
				expect(requestBody.chat_template_kwargs).toEqual({
					enable_thinking: true,
				});
			} else {
				expect(requestBody.chat_template_kwargs).toBeUndefined();
			}
			expect(requestBody.reasoning_effort).toBeUndefined();
		},
	);

	test.each(["deepinfra", "novita"] as const)(
		"keeps the provider default (thinking on) when no reasoning_effort is requested on %s",
		async (provider) => {
			const requestBody = await prepare({ provider });
			expect(requestBody.chat_template_kwargs).toBeUndefined();
			expect(requestBody.reasoning_effort).toBeUndefined();
		},
	);

	const tools = [
		{
			type: "function" as const,
			function: {
				name: "get_weather",
				description: "Get the weather for a city",
				parameters: {
					type: "object",
					properties: {
						city: { type: "string" },
					},
					required: ["city"],
				},
			},
		},
	];

	test.each(["deepinfra", "novita"] as const)(
		"forwards function tools with parameters and tool_choice intact on %s",
		async (provider) => {
			const requestBody = await prepare({
				provider,
				tools,
				toolChoice: {
					type: "function",
					function: { name: "get_weather" },
				},
			});
			expect(requestBody.tools).toEqual(tools);
			expect(requestBody.tool_choice).toEqual({
				type: "function",
				function: { name: "get_weather" },
			});
		},
	);

	test.each(["deepinfra", "novita"] as const)(
		"leaves tool_choice absent when none is requested on %s",
		async (provider) => {
			const requestBody = await prepare({ provider, tools });
			expect(requestBody.tools).toEqual(tools);
			expect(requestBody.tool_choice).toBeUndefined();
		},
	);

	// Only DeepInfra serves this model with structured outputs — Novita rejects
	// any response_format ("does not support feature: structured-outputs"), so
	// its mapping is jsonOutput: false and such requests never reach this layer.
	test.each(["deepinfra"] as const)(
		"passes through json_object response_format on %s",
		async (provider) => {
			const requestBody = await prepare({
				provider,
				responseFormat: { type: "json_object" },
			});
			expect(requestBody.response_format).toEqual({ type: "json_object" });
		},
	);

	test.each(["deepinfra"] as const)(
		"passes through json_schema response_format on %s",
		async (provider) => {
			const schema = {
				name: "weather",
				strict: true,
				schema: {
					type: "object",
					properties: {
						city: { type: "string" },
					},
					required: ["city"],
					additionalProperties: false,
				},
			};
			const requestBody = await prepare({
				provider,
				responseFormat: { type: "json_schema", json_schema: schema },
			});
			expect(requestBody.response_format).toEqual({
				type: "json_schema",
				json_schema: schema,
			});
		},
	);

	test.each(["deepinfra", "novita"] as const)(
		"maps none to enable_thinking disabled while tools and response_format are present on %s",
		async (provider) => {
			// response_format is only valid on DeepInfra (see above).
			const responseFormat =
				provider === "deepinfra"
					? ({ type: "json_object" } as const)
					: undefined;
			const requestBody = await prepare({
				provider,
				reasoningEffort: "none",
				tools,
				responseFormat,
			});
			if (provider === "deepinfra") {
				expect(requestBody.chat_template_kwargs).toEqual({
					enable_thinking: false,
				});
			} else {
				expect(requestBody.chat_template_kwargs).toBeUndefined();
			}
			expect(requestBody.reasoning_effort).toBeUndefined();
			expect(requestBody.tools).toEqual(tools);
			expect(requestBody.response_format).toEqual(responseFormat);
		},
	);
});

describe("prepareRequestBody - Alibaba thinking", () => {
	async function prepare(options: {
		model: string;
		reasoningEffort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
		reasoningMaxTokens?: number;
		maxTokens?: number;
		supportsReasoning?: boolean;
	}) {
		return (await prepareRequestBody(
			"alibaba",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			options.maxTokens, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			options.supportsReasoning ?? true, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			options.reasoningMaxTokens, // reasoning_max_tokens
		)) as any;
	}

	test("maps reasoning_effort to enable_thinking with a native thinking_budget and never forwards reasoning_effort", async () => {
		const requestBody = await prepare({
			model: "qwen3.7-max",
			reasoningEffort: "high",
		});
		expect(requestBody.enable_thinking).toBe(true);
		expect(requestBody.thinking_budget).toBe(24576);
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("maps none to an explicit thinking disable", async () => {
		const requestBody = await prepare({
			model: "qwen3.7-max",
			reasoningEffort: "none",
		});
		expect(requestBody.enable_thinking).toBe(false);
		expect(requestBody.thinking_budget).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("keeps the provider default when no reasoning parameter is requested", async () => {
		const requestBody = await prepare({ model: "qwen3.7-max" });
		expect(requestBody.enable_thinking).toBeUndefined();
		expect(requestBody.thinking_budget).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("forwards reasoning.max_tokens as thinking_budget verbatim", async () => {
		const requestBody = await prepare({
			model: "glm-5.2",
			reasoningMaxTokens: 1234,
		});
		expect(requestBody.enable_thinking).toBe(true);
		expect(requestBody.thinking_budget).toBe(1234);
	});

	test("keeps thinking_budget below the caller's max_tokens", async () => {
		const requestBody = await prepare({
			model: "glm-5.2",
			reasoningEffort: "medium",
			maxTokens: 100,
		});
		expect(requestBody.enable_thinking).toBe(true);
		expect(requestBody.thinking_budget).toBe(99);
		expect(requestBody.max_tokens).toBe(100);
	});

	test("sends enable_thinking and thinking_budget for kimi-k2.5 (budget-controlled thinking)", async () => {
		const requestBody = await prepare({
			model: "kimi-k2.5",
			reasoningEffort: "high",
		});
		expect(requestBody.enable_thinking).toBe(true);
		expect(requestBody.thinking_budget).toBe(24576);
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("sends enable_thinking and thinking_budget for glm-5 (budget-controlled thinking)", async () => {
		const requestBody = await prepare({
			model: "glm-5",
			reasoningEffort: "high",
		});
		expect(requestBody.enable_thinking).toBe(true);
		expect(requestBody.thinking_budget).toBe(24576);
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test.each([
		"none",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	] as const)(
		"forwards native %s effort for kimi-k3",
		async (reasoningEffort) => {
			const requestBody = await prepare({ model: "kimi-k3", reasoningEffort });
			expect(requestBody.reasoning_effort).toBe(reasoningEffort);
			expect(requestBody.enable_thinking).toBeUndefined();
			expect(requestBody.thinking_budget).toBeUndefined();
		},
	);

	test("sends nothing for mappings without reasoning controls", async () => {
		const requestBody = await prepare({
			model: "qwq-plus",
			reasoningEffort: "high",
		});
		expect(requestBody.enable_thinking).toBeUndefined();
		expect(requestBody.thinking_budget).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});
});

describe("prepareRequestBody - MiniMax thinking", () => {
	async function prepare(options: {
		model: string;
		messages?: Parameters<typeof prepareRequestBody>[4];
		maxTokens?: number;
		reasoningEffort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	}) {
		return (await prepareRequestBody(
			"minimax",
			options.model,
			null,
			options.model,
			options.messages ?? [{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			options.maxTokens,
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			true, // supportsReasoning
		)) as any;
	}

	test("maps reasoning_effort to thinking adaptive and never forwards reasoning_effort", async () => {
		const requestBody = await prepare({
			model: "minimax-m3",
			reasoningEffort: "high",
		});
		expect(requestBody.thinking).toEqual({ type: "adaptive" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("maps none to thinking disabled on models that can turn thinking off", async () => {
		const requestBody = await prepare({
			model: "minimax-m3",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("keeps the provider default when no reasoning_effort is requested", async () => {
		const requestBody = await prepare({ model: "minimax-m3" });
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("never sends disabled to always-on models (M2.x family)", async () => {
		const requestBody = await prepare({
			model: "minimax-m2.7",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("sends thinking adaptive to always-on models when effort is requested", async () => {
		const requestBody = await prepare({
			model: "minimax-m2.7",
			reasoningEffort: "medium",
		});
		expect(requestBody.thinking).toEqual({ type: "adaptive" });
		expect(requestBody.extra_body).toEqual({ reasoning_split: true });
	});

	test("forwards graduated reasoning_effort when the mapping supports it", async () => {
		const requestBody = await prepare({
			model: "minimax-m3.1-flash",
			reasoningEffort: "xhigh",
		});
		expect(requestBody.reasoning_effort).toBe("xhigh");
		expect(requestBody.thinking).toBeUndefined();
	});

	test.each([
		["minimax-m3.1-flash", "none"],
		["minimax-m3.1-flash", "minimal"],
		["minimax-m4", "none"],
		["minimax-m4", "minimal"],
	] as const)(
		"%s collapses %s onto the lowest declared tier on always-on effort models",
		async (model, reasoningEffort) => {
			const requestBody = await prepare({ model, reasoningEffort });
			expect(requestBody.reasoning_effort).toBe("low");
			expect(requestBody.thinking).toBeUndefined();
		},
	);
	test.each(["low", "medium", "high", "xhigh", "max"] as const)(
		"forwards M4 effort %s",
		async (reasoningEffort) => {
			const body = await prepare({ model: "minimax-m4", reasoningEffort });
			expect(body.reasoning_effort).toBe(reasoningEffort);
			expect(body.thinking).toBeUndefined();
		},
	);

	test("keeps max_tokens and reasoning_split for M3.1 Flash", async () => {
		const body = await prepare({ model: "minimax-m3.1-flash", maxTokens: 123 });
		expect(body.max_tokens).toBe(123);
		expect(body.max_completion_tokens).toBeUndefined();
		expect(body.extra_body).toEqual({ reasoning_split: true });
	});

	test("uses M4's completion limit and keeps its adaptive default", async () => {
		const body = await prepare({ model: "minimax-m4", maxTokens: 123 });
		expect(body.max_completion_tokens).toBe(123);
		expect(body.max_tokens).toBeUndefined();
		expect(body.reasoning_effort).toBeUndefined();
		expect(body.extra_body).toBeUndefined();
	});

	test("replays M4 tool reasoning only when it was returned", async () => {
		const toolCall = {
			id: "test-call",
			type: "function" as const,
			function: { name: "get_weather", arguments: "{}" },
		};
		const assistant = {
			role: "assistant" as const,
			content: "",
			tool_calls: [toolCall],
		};
		const body = await prepare({
			model: "minimax-m4",
			messages: [
				{ ...assistant, reasoning: "Check the forecast." },
				{ ...assistant, reasoning: "Fallback", reasoning_content: "Original" },
				assistant,
			],
		});
		expect(body.messages).toEqual([
			{ ...assistant, reasoning_content: "Check the forecast." },
			{ ...assistant, reasoning_content: "Original" },
			assistant,
		]);
	});
});

describe("prepareRequestBody - Xiaomi thinking", () => {
	async function prepare(options: {
		model: string;
		reasoningEffort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	}) {
		return (await prepareRequestBody(
			"xiaomi",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			true, // supportsReasoning
		)) as any;
	}

	test("forwards native effort tiers verbatim without a thinking parameter", async () => {
		const requestBody = await prepare({
			model: "mimo-v2.6-pro",
			reasoningEffort: "high",
		});
		expect(requestBody.reasoning_effort).toBe("high");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("maps none to thinking disabled and never forwards reasoning_effort", async () => {
		const requestBody = await prepare({
			model: "mimo-v2.6-pro",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("keeps the provider default when no reasoning_effort is requested", async () => {
		const requestBody = await prepare({ model: "mimo-v2.6-pro" });
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("forwards unsupported tiers verbatim so the provider rejects them", async () => {
		const requestBody = await prepare({
			model: "mimo-v2.6-flash",
			reasoningEffort: "xhigh",
		});
		expect(requestBody.reasoning_effort).toBe("xhigh");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("drops none for mappings that do not declare it", async () => {
		const requestBody = await prepare({
			model: "mimo-v2-pro",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});
});

describe("prepareRequestBody - DeepSeek thinking", () => {
	async function prepare(options: {
		model: string;
		reasoningEffort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
		supportsReasoning?: boolean;
	}) {
		return (await prepareRequestBody(
			"deepseek",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			options.supportsReasoning ?? true, // supportsReasoning
		)) as unknown as Record<string, unknown>;
	}

	test("maps none to thinking disabled and never forwards reasoning_effort", async () => {
		const requestBody = await prepare({
			model: "deepseek-v4-pro",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("forwards native effort tiers verbatim without a thinking parameter", async () => {
		const requestBody = await prepare({
			model: "deepseek-v4-pro",
			reasoningEffort: "high",
		});
		expect(requestBody.reasoning_effort).toBe("high");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("forwards max natively", async () => {
		const requestBody = await prepare({
			model: "deepseek-v4-pro",
			reasoningEffort: "max",
		});
		expect(requestBody.reasoning_effort).toBe("max");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("keeps the provider default when no reasoning_effort is requested", async () => {
		const requestBody = await prepare({ model: "deepseek-v4-pro" });
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("forwards unsupported tiers verbatim so the provider rejects them", async () => {
		const requestBody = await prepare({
			model: "deepseek-v4-pro",
			reasoningEffort: "xhigh",
		});
		expect(requestBody.reasoning_effort).toBe("xhigh");
		expect(requestBody.thinking).toBeUndefined();
	});

	test("drops none for models that do not declare it in reasoningEfforts", async () => {
		// deepseek-v3.2 on the deepseek provider has reasoning: false
		// and no reasoningEfforts, so supportsReasoning is false
		const requestBody = await prepare({
			model: "deepseek-v3.2",
			reasoningEffort: "none",
			supportsReasoning: false,
		});
		expect(requestBody.thinking).toBeUndefined();
		expect(requestBody.reasoning_effort).toBeUndefined();
	});
});

describe("prepareRequestBody - Z.ai thinking", () => {
	async function prepare(options: {
		model: string;
		reasoningEffort?:
			"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
		responseFormat?: Parameters<typeof prepareRequestBody>[11];
		tools?: Parameters<typeof prepareRequestBody>[12];
	}) {
		return (await prepareRequestBody(
			"zai",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			options.responseFormat, // response_format
			options.tools, // tools
			undefined, // tool_choice
			options.reasoningEffort, // reasoning_effort
			true, // supportsReasoning
		)) as unknown as Record<string, unknown>;
	}

	test("maps none to thinking disabled", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("enables thinking for explicit effort tiers", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			reasoningEffort: "high",
		});
		expect(requestBody.thinking).toEqual({ type: "enabled" });
	});

	test("disables thinking by default when no effort is requested", async () => {
		const requestBody = await prepare({ model: "glm-4.7" });
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("treats minimal as disabled", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			reasoningEffort: "minimal",
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("none disables thinking even when tools are present", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			reasoningEffort: "none",
			tools: [
				{
					type: "function",
					function: { name: "get_weather" },
				},
			],
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("none disables thinking even with a response_format", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			reasoningEffort: "none",
			responseFormat: { type: "json_object" },
		});
		expect(requestBody.thinking).toEqual({ type: "disabled" });
	});

	test("leaves thinking on provider default for tool requests without an effort", async () => {
		const requestBody = await prepare({
			model: "glm-4.7",
			tools: [
				{
					type: "function",
					function: { name: "get_weather" },
				},
			],
		});
		expect(requestBody.thinking).toBeUndefined();
	});

	// glm-5.3 cannot disable thinking (its zai mapping declares
	// reasoningEfforts without "none"): thinking stays enabled and the effort
	// tier is forwarded via the native reasoning_effort field.

	test("glm-5.3 enables thinking and forwards the effort tier", async () => {
		const requestBody = await prepare({
			model: "glm-5.3",
			reasoningEffort: "max",
		});
		expect(requestBody.thinking).toEqual({ type: "enabled" });
		expect(requestBody.reasoning_effort).toBe("max");
	});

	test("glm-5.3 keeps thinking enabled when no effort is requested", async () => {
		const requestBody = await prepare({ model: "glm-5.3" });
		expect(requestBody.thinking).toEqual({ type: "enabled" });
		expect(requestBody.reasoning_effort).toBeUndefined();
	});

	test("glm-5.3 sends low for none, since Z.ai defaults to max", async () => {
		const requestBody = await prepare({
			model: "glm-5.3",
			reasoningEffort: "none",
		});
		expect(requestBody.thinking).toEqual({ type: "enabled" });
		expect(requestBody.reasoning_effort).toBe("low");
	});
});

describe("prepareRequestBody - reasoning_effort max", () => {
	async function prepare(options: {
		provider: Parameters<typeof prepareRequestBody>[0];
		model: string;
		useResponsesApi?: boolean;
	}) {
		return (await prepareRequestBody(
			options.provider,
			options.model,
			null,
			options.model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"max", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			options.useResponsesApi ?? false,
		)) as any;
	}

	test("forwards max to OpenAI chat completions verbatim", async () => {
		const requestBody = await prepare({
			provider: "openai",
			model: "gpt-5.6-sol",
		});
		expect(requestBody.reasoning_effort).toBe("max");
	});

	test("forwards max to OpenAI Responses API verbatim", async () => {
		const requestBody = await prepare({
			provider: "openai",
			model: "gpt-5.6-terra",
			useResponsesApi: true,
		});
		expect(requestBody.reasoning.effort).toBe("max");
	});

	test("lowers max to the top declared tier, since OpenAI rejects it", async () => {
		const requestBody = await prepare({ provider: "openai", model: "gpt-5.5" });
		expect(requestBody.reasoning_effort).toBe("xhigh");
	});

	test("lowers max to the top declared tier on the Responses API", async () => {
		const requestBody = await prepare({
			provider: "openai",
			model: "gpt-5.5",
			useResponsesApi: true,
		});
		expect(requestBody.reasoning.effort).toBe("xhigh");
	});
});

describe("prepareRequestBody - undeclared reasoning efforts", () => {
	async function prepare(
		provider: Parameters<typeof prepareRequestBody>[0],
		model: string,
		effort: Parameters<typeof prepareRequestBody>[14],
	) {
		const body = (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			effort,
			true, // supportsReasoning
		)) as any;
		return {
			thinking: body.thinking,
			// OpenAI and Azure models go through the Responses API here.
			effort: body.reasoning_effort ?? body.reasoning?.effort,
		};
	}

	test.each([
		["zai", "glm-5.3-flash", "medium", "high"],
		["zai", "glm-5.3-flash", "xhigh", "max"],
		["zai", "glm-5.4", "medium", "high"],
		["mistral", "mistral-5-nano", "medium", "high"],
		["inference.net", "deepseek-v4.1-flash", "medium", "high"],
		["openai", "gpt-6.3-astra", "none", "low"],
		["openai", "gpt-6.3-astra", "minimal", "low"],
		["openai", "gpt-6-luna", "minimal", "low"],
		["azure", "gpt-5-nano", "none", "minimal"],
		// Always-on models whose provider default is their highest effort.
		["zai", "glm-5.3-flash", "none", "low"],
		["zai", "glm-5.4", "minimal", "low"],
		["mistral", "mistral-large-latest", "none", "low"],
		["mistral", "mistral-5-nano", "none", "low"],
	] as const)(
		"%s/%s sends %s as %s",
		async (provider, model, requested, sent) => {
			const body = await prepare(provider, model, requested);
			expect(body.effort).toBe(sent);
		},
	);

	test.each([
		["openai", "gpt-5.2-pro", "none", "medium, high, xhigh"],
		["openai", "gpt-5.2-pro", "minimal", "medium, high, xhigh"],
		["openai", "gpt-5.2-pro", "low", "medium, high, xhigh"],
		["azure", "gpt-5-pro", "none", "high"],
	] as const)(
		"%s/%s refuses %s instead of raising it above low",
		async (provider, model, requested, supported) => {
			await expect(prepare(provider, model, requested)).rejects.toThrow(
				`does not support reasoning_effort "${requested}". Supported values are: ${supported}.`,
			);
		},
	);

	test("zai glm-5.2 takes low, which Z.ai maps itself", async () => {
		const body = await prepare("zai", "glm-5.2", "low");
		expect(body.thinking).toEqual({ type: "enabled" });
	});

	test.each([
		// Declared tiers are never moved.
		["zai", "glm-5.3-flash", "low"],
		["openai", "gpt-6.3-astra", "medium"],
		// Accepted by the upstream although the mapping does not declare it.
		["inference.net", "deepseek-v4.1-flash", "xhigh"],
		// No refusal known for this upstream, so the tier passes through.
		["tencent", "glm-5.3-flash", "medium"],
	] as const)(
		"%s/%s forwards %s unchanged",
		async (provider, model, effort) => {
			const body = await prepare(provider, model, effort);
			expect(body.effort).toBe(effort);
		},
	);

	test.each(["none", "minimal"] as const)(
		"zai glm-5.2 still disables thinking for %s",
		async (effort) => {
			const body = await prepare("zai", "glm-5.2", effort);
			expect(body.thinking).toEqual({ type: "disabled" });
		},
	);
});

describe("prepareRequestBody - xAI reasoning_effort", () => {
	async function prepare(effort: "low" | "medium" | "high" | "xhigh") {
		return (await prepareRequestBody(
			"xai",
			"grok-4-5",
			null,
			"grok-4.5",
			[{ role: "user", content: "Hello!" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			effort, // reasoning_effort
			true, // supportsReasoning
			false, // isProd
			20,
			null,
		)) as any;
	}

	test("forwards low to xAI", async () => {
		const requestBody = await prepare("low");
		expect(requestBody.reasoning_effort).toBe("low");
	});

	test("forwards high to xAI", async () => {
		const requestBody = await prepare("high");
		expect(requestBody.reasoning_effort).toBe("high");
	});

	test("forwards medium to xAI", async () => {
		const requestBody = await prepare("medium");
		expect(requestBody.reasoning_effort).toBe("medium");
	});

	test("forwards effort verbatim and lets xAI reject unsupported tiers", async () => {
		const requestBody = await prepare("xhigh");
		expect(requestBody.reasoning_effort).toBe("xhigh");
	});
});

describe("prepareRequestBody - Google AI Studio", () => {
	// web_search is passed separately from `tools`; the gateway extracts it from
	// the request before calling prepareRequestBody.
	const googleTools = (tools: any, webSearchTool?: any) =>
		prepareRequestBody(
			"google-ai-studio",
			"gemini-3.5-flash",
			null,
			"gemini-3.5-flash",
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			tools,
			undefined,
			undefined,
			undefined,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			webSearchTool,
		) as Promise<any>;

	test("opts into server-side tool invocation when web_search joins functions", async () => {
		// Gemini 3 rejects built-in tools alongside functionDeclarations unless
		// this is set; agentic clients (Codex CLI) always send both.
		const requestBody = await googleTools(
			[
				{
					type: "function",
					function: { name: "calc", parameters: { type: "object" } },
				},
			],
			{ type: "web_search" },
		);

		expect(requestBody.tools).toEqual([
			{ functionDeclarations: [expect.objectContaining({ name: "calc" })] },
			{ google_search: {} },
		]);
		expect(requestBody.toolConfig?.includeServerSideToolInvocations).toBe(true);
	});

	test("leaves toolConfig alone when web_search is the only tool", async () => {
		const requestBody = await googleTools(undefined, { type: "web_search" });

		expect(requestBody.tools).toEqual([{ google_search: {} }]);
		expect(requestBody.toolConfig).toBeUndefined();
	});

	test("leaves toolConfig alone when there is no built-in tool", async () => {
		const requestBody = await googleTools([
			{
				type: "function",
				function: { name: "calc", parameters: { type: "object" } },
			},
		]);

		expect(requestBody.toolConfig).toBeUndefined();
	});

	test("normalizes primitive enums in tool parameters", async () => {
		const requestBody = await googleTools([
			{
				type: "function",
				function: {
					name: "choose_value",
					parameters: {
						type: "object",
						properties: {
							integer: { type: "integer", enum: [3, 5] },
							mixed: { type: "string", enum: ["one", 2, true, null] },
							unsupported: {
								type: "object",
								enum: [{ value: 3 }],
							},
						},
					},
				},
			},
		]);

		const properties =
			requestBody.tools[0].functionDeclarations[0].parameters.properties;
		expect(properties.integer.enum).toEqual(["3", "5"]);
		expect(properties.mixed.enum).toEqual(["one", "2", "true", "null"]);
		expect(properties.unsupported.enum).toBeUndefined();
	});

	test("should map gateway 0.5K image size to Google 512", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-3.1-flash-image-preview",
			null,
			"gemini-3.1-flash-image-preview",
			[
				{
					role: "user",
					content: "Generate a small colorful abstract painting",
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			{
				aspect_ratio: "1:1",
				image_size: "0.5K",
			},
		)) as any;

		expect(requestBody.generationConfig.imageConfig).toEqual({
			aspectRatio: "1:1",
			imageSize: "512",
		});
		expect(requestBody.generationConfig.responseModalities).toEqual([
			"TEXT",
			"IMAGE",
		]);
	});

	test.each([
		["gemini-nano-banana-3", { imageSize: "8K", background: "TRANSPARENT" }],
		["gemini-nano-banana-2.1", { imageSize: "8K" }],
	])(
		"forwards background to Google only for native-alpha mappings (%s)",
		async (model, expected) => {
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				model,
				null,
				model,
				[{ role: "user", content: "A sticker of a paper crane" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				{ image_size: "8K", background: "transparent" },
			)) as any;

			expect(requestBody.generationConfig.imageConfig).toEqual(expected);
		},
	);

	test("requests a layered SVG from Nano Banana 3 for svg output", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-nano-banana-3",
			null,
			"gemini-nano-banana-3",
			[{ role: "user", content: "A jazz festival poster" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			{ output_format: "svg" },
		)) as any;

		expect(requestBody.generationConfig.imageConfig).toEqual({
			task: "SVG_LAYERING",
		});
	});

	test("enables image output for a background-only Nano Banana 3 request", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-nano-banana-3",
			null,
			"gemini-nano-banana-3",
			[{ role: "user", content: "A sticker of a paper crane" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			{ background: "opaque" },
		)) as any;

		expect(requestBody.generationConfig.imageConfig).toEqual({
			background: "OPAQUE",
		});
		expect(requestBody.generationConfig.responseModalities).toEqual([
			"TEXT",
			"IMAGE",
		]);
	});

	test("converts json_schema with array type (nullable) to Google schema", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-2.5-flash",
			null,
			"gemini-2.5-flash",
			[{ role: "user", content: "Extract the user info" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "user_info",
					schema: {
						type: "object",
						properties: {
							name: { type: "string" },
							nickname: { type: ["string", "null"] },
							tags: { type: ["array", "null"], items: { type: "string" } },
						},
						required: ["name", "nickname"],
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseMimeType).toBe(
			"application/json",
		);
		expect(requestBody.generationConfig.responseSchema).toEqual({
			type: "OBJECT",
			properties: {
				name: { type: "STRING" },
				nickname: { type: "STRING", nullable: true },
				tags: {
					type: "ARRAY",
					nullable: true,
					items: { type: "STRING" },
				},
			},
			required: ["name", "nickname"],
		});
	});

	test("keeps unions and $ref definitions in Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-2.5-flash",
			null,
			"gemini-2.5-flash",
			[{ role: "user", content: "Extract the user info" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "user_info",
					schema: {
						type: "object",
						properties: {
							nickname: { anyOf: [{ type: "string" }, { type: "null" }] },
							id: { anyOf: [{ type: "string" }, { type: "integer" }] },
							address: { $ref: "#/$defs/Address" },
							previous: { type: "array", items: { $ref: "#/$defs/Address" } },
						},
						required: ["nickname", "id", "address"],
						$defs: {
							Address: {
								type: "object",
								properties: { city: { type: "string" } },
								required: ["city"],
							},
						},
					},
				},
			},
		)) as any;

		const address = {
			type: "OBJECT",
			properties: { city: { type: "STRING" } },
			required: ["city"],
		};
		expect(requestBody.generationConfig.responseSchema).toEqual({
			type: "OBJECT",
			properties: {
				nickname: { type: "STRING", nullable: true },
				id: { anyOf: [{ type: "STRING" }, { type: "INTEGER" }] },
				address,
				previous: { type: "ARRAY", items: address },
			},
			required: ["nickname", "id", "address"],
		});
	});

	test("folds Optional[Model] and collapses recursive $ref in Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-2.5-flash",
			null,
			"gemini-2.5-flash",
			[{ role: "user", content: "Extract the tree" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "tree",
					schema: {
						type: "object",
						properties: {
							root: {
								anyOf: [{ $ref: "#/definitions/Node" }, { type: "null" }],
								description: "Tree root",
								default: null,
							},
						},
						required: ["root"],
						definitions: {
							Node: {
								type: "object",
								properties: {
									value: { type: "string" },
									child: { $ref: "#/definitions/Node", description: "Next" },
								},
								required: ["value"],
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema).toEqual({
			type: "OBJECT",
			properties: {
				root: {
					type: "OBJECT",
					description: "Tree root",
					nullable: true,
					properties: {
						value: { type: "STRING" },
						child: { type: "OBJECT", description: "Next" },
					},
					required: ["value"],
				},
			},
			required: ["root"],
		});
	});

	test("sends AI Studio response schemas as raw JSON Schema", async () => {
		const schema = {
			type: "object",
			properties: {
				name: { type: ["string", "null"] },
				reports: { type: "array", items: { $ref: "#" } },
				address: { $ref: "#/$defs/Address" },
			},
			required: ["name"],
			additionalProperties: false,
			$defs: {
				Address: { type: "object", properties: { city: { type: "string" } } },
			},
		};
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Extract" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ type: "json_schema", json_schema: { name: "org", schema: schema } },
		)) as any;

		expect(requestBody.generationConfig.responseMimeType).toBe(
			"application/json",
		);
		expect(requestBody.generationConfig.responseJsonSchema).toEqual(schema);
		expect(requestBody.generationConfig.responseSchema).toBeUndefined();
	});

	test("folds single-member allOf in AI Studio raw JSON Schema", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Extract" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "user",
					schema: {
						type: "object",
						properties: {
							shipping: {
								allOf: [{ $ref: "#/$defs/Address" }],
								description: "Shipping address",
							},
							tags: { allOf: [{ type: "string" }, { minLength: 1 }] },
						},
						$defs: {
							Address: {
								type: "object",
								properties: { city: { type: "string" } },
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseJsonSchema).toEqual({
			type: "object",
			properties: {
				shipping: {
					$ref: "#/$defs/Address",
					description: "Shipping address",
				},
				tags: { allOf: [{ type: "string" }, { minLength: 1 }] },
			},
			$defs: {
				Address: {
					type: "object",
					properties: { city: { type: "string" } },
				},
			},
		});
	});

	test("resolves #/definitions refs when the schema also has $defs", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Extract" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "mixed",
					schema: {
						type: "object",
						properties: {
							a: { $ref: "#/$defs/Item" },
							b: { $ref: "#/definitions/Item" },
						},
						$defs: { Item: { type: "string" } },
						definitions: { Item: { type: "integer" } },
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema.properties).toEqual({
			a: { type: "STRING" },
			b: { type: "INTEGER" },
		});
	});

	test("resolves root and nested JSON pointer refs in Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Extract" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "org",
					schema: {
						type: "object",
						properties: {
							name: { type: "string" },
							reports: { type: "array", items: { $ref: "#" } },
							city: { $ref: "#/$defs/Address/properties/city" },
						},
						required: ["name"],
						$defs: {
							Address: {
								type: "object",
								properties: { city: { type: "string", description: "City" } },
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema).toEqual({
			type: "OBJECT",
			properties: {
				name: { type: "STRING" },
				reports: {
					type: "ARRAY",
					items: {
						type: "OBJECT",
						properties: {
							name: { type: "STRING" },
							reports: { type: "ARRAY", items: { type: "OBJECT" } },
							city: { type: "STRING", description: "City" },
						},
						required: ["name"],
					},
				},
				city: { type: "STRING", description: "City" },
			},
			required: ["name"],
		});
	});

	test("folds a single-member allOf in Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Extract" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "user",
					schema: {
						type: "object",
						properties: {
							address: {
								allOf: [{ $ref: "#/definitions/Address" }],
								description: "Home address",
							},
						},
						definitions: {
							Address: {
								type: "object",
								properties: { city: { type: "string" } },
								required: ["city"],
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema).toEqual({
			type: "OBJECT",
			properties: {
				address: {
					type: "OBJECT",
					description: "Home address",
					properties: { city: { type: "STRING" } },
					required: ["city"],
				},
			},
		});
	});

	test("normalizes primitive enums in response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.7-flash",
			null,
			"gemini-3.7-flash",
			[{ role: "user", content: "Choose a value" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "choice",
					schema: {
						type: "object",
						properties: {
							value: { type: "integer", enum: [3, 5] },
						},
						required: ["value"],
					},
				},
			},
		)) as any;

		expect(
			requestBody.generationConfig.responseSchema.properties.value,
		).toEqual({
			type: "INTEGER",
			description: "Allowed values: 3, 5",
		});
	});

	test("keeps string enums in converted Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.1-pro-preview",
			null,
			"gemini-3.1-pro-preview",
			[{ role: "user", content: "Choose a value" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "choice",
					schema: {
						type: "object",
						properties: {
							status: { type: "string", enum: ["open", "closed"] },
							flag: { type: "boolean", enum: [true], description: "Set" },
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema.properties).toEqual({
			status: { type: "STRING", enum: ["open", "closed"] },
			flag: { type: "BOOLEAN", description: "Set (Allowed values: true)" },
		});
	});

	test("pins const values in converted Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.1-pro-preview",
			null,
			"gemini-3.1-pro-preview",
			[{ role: "user", content: "Classify the document" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "document",
					schema: {
						type: "object",
						properties: {
							kind: { type: "string", const: "invoice" },
							tag: { const: "v1" },
							version: { type: "integer", const: 2 },
							status: { type: "string", const: "a", enum: ["a", "b"] },
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema.properties).toEqual({
			kind: { type: "STRING", enum: ["invoice"] },
			tag: { type: "STRING", enum: ["v1"] },
			version: { type: "INTEGER", description: "Allowed values: 2" },
			status: { type: "STRING", enum: ["a", "b"] },
		});
	});

	test("does not pin an empty const or a const beside a union in converted Google response schemas", async () => {
		const requestBody = (await prepareRequestBody(
			"quartz",
			"gemini-3.1-pro-preview",
			null,
			"gemini-3.1-pro-preview",
			[{ role: "user", content: "Classify the document" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "document",
					schema: {
						type: "object",
						properties: {
							note: { type: "string", const: "" },
							id: {
								anyOf: [{ type: "string" }, { type: "integer" }],
								const: "a",
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema.properties).toEqual({
			note: { type: "STRING" },
			id: { anyOf: [{ type: "STRING" }, { type: "INTEGER" }] },
		});
	});

	test.each(["google-ai-studio", "google-vertex"] as const)(
		"pins const values in raw JSON Schema sent to %s",
		async (provider) => {
			const unpinned = {
				kind: { $ref: "#/$defs/Kind", const: "invoice" },
				status: { type: "string", const: "a", enum: ["a", "b"] },
				id: { anyOf: [{ type: "string" }, { type: "integer" }], const: "a" },
				flag: { type: "boolean", const: true },
				note: { type: "string", const: "" },
				count: { type: "string", const: 7 },
				serial: { type: "integer", const: 2 ** 53 },
				payload: { type: "object", enum: [{ const: "invoice" }] },
				preset: { type: "object", default: { const: "v1" } },
				const: { type: "string" },
			};
			const requestBody = (await prepareRequestBody(
				provider,
				"gemini-3.8-flash",
				null,
				"gemini-3.8-flash",
				[{ role: "user", content: "Classify the document" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					type: "json_schema",
					json_schema: {
						name: "document",
						schema: {
							type: "object",
							properties: {
								...unpinned,
								tag: { const: "v1" },
								version: { type: ["integer", "null"], const: 2 },
								parts: {
									type: "array",
									items: { anyOf: [{ const: "a" }, { const: 1.5 }] },
								},
							},
							$defs: { Kind: { type: "string", const: "invoice" } },
						},
					},
				},
			)) as any;

			expect(requestBody.generationConfig.responseJsonSchema).toEqual({
				type: "object",
				properties: {
					...unpinned,
					tag: { type: "string", enum: ["v1"] },
					version: { type: "integer", enum: [2] },
					parts: {
						type: "array",
						items: {
							anyOf: [
								{ type: "string", enum: ["a"] },
								{ type: "number", enum: [1.5] },
							],
						},
					},
				},
				$defs: { Kind: { type: "string", enum: ["invoice"] } },
			});
		},
	);

	test("sends Vertex response schemas as raw JSON Schema", async () => {
		const requestBody = (await prepareRequestBody(
			"google-vertex",
			"gemini-3.8-flash",
			null,
			"gemini-3.8-flash",
			[{ role: "user", content: "Choose a value" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				type: "json_schema",
				json_schema: {
					name: "choice",
					schema: {
						type: "object",
						properties: {
							value: { type: "integer", enum: [3, 5] },
							address: { allOf: [{ $ref: "#/$defs/Address" }] },
						},
						$defs: {
							Address: {
								type: "object",
								properties: { city: { type: "string" } },
							},
						},
					},
				},
			},
		)) as any;

		expect(requestBody.generationConfig.responseSchema).toBeUndefined();
		expect(requestBody.generationConfig.responseJsonSchema).toEqual({
			type: "object",
			properties: {
				value: { type: "integer", enum: [3, 5] },
				address: { $ref: "#/$defs/Address" },
			},
			$defs: {
				Address: {
					type: "object",
					properties: { city: { type: "string" } },
				},
			},
		});
	});

	test("should map gateway 0.5K image size to Google 512 for Vertex", async () => {
		const requestBody = (await prepareRequestBody(
			"google-vertex",
			"gemini-3.1-flash-image-preview",
			null,
			"gemini-3.1-flash-image-preview",
			[
				{
					role: "user",
					content: "Generate a small colorful abstract painting",
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			{
				aspect_ratio: "1:1",
				image_size: "0.5K",
			},
		)) as any;

		expect(requestBody.generationConfig.imageConfig).toEqual({
			aspectRatio: "1:1",
			imageSize: "512",
		});
	});

	test("should set thinkingBudget when reasoning_effort is provided", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.5-pro",
			null,
			"gemini-2.5-pro",
			[{ role: "user", content: "What is 2+2?" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"medium", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.generationConfig).toBeDefined();
		expect(requestBody.generationConfig.thinkingConfig).toBeDefined();
		expect(requestBody.generationConfig.thinkingConfig.includeThoughts).toBe(
			true,
		);
		expect(requestBody.generationConfig.thinkingConfig.thinkingBudget).toBe(
			8192,
		);
	});

	test("should map reasoning_effort values correctly", async () => {
		const effortMapping = [
			{ effort: "minimal", expected: 512 },
			{ effort: "low", expected: 2048 },
			{ effort: "medium", expected: 8192 },
			{ effort: "high", expected: 24576 },
		];

		for (const { effort, expected } of effortMapping) {
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				"gemini-2.5-pro",
				null,
				"gemini-2.5-pro",
				[{ role: "user", content: "test" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				effort as "minimal" | "low" | "medium" | "high",
				true,
				false,
			)) as any;

			expect(requestBody.generationConfig.thinkingConfig.thinkingBudget).toBe(
				expected,
			);
		}
	});

	test('preserves "max" effort natively for adaptive Anthropic models', async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-opus-4-7",
			null,
			"claude-opus-4-7",
			[{ role: "user", content: "test" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"max", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
		expect(requestBody.output_config.effort).toBe("max");
	});

	test('preserves "max" effort natively for adaptive Anthropic models on Bedrock', async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-opus-4-7",
			null,
			"claude-opus-4-7",
			[{ role: "user", content: "test" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"max", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
		expect(requestBody.output_config.effort).toBe("max");
	});

	test('sets display "summarized" for adaptive thinking on Bedrock', async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-opus-4-7",
			null,
			"claude-opus-4-7",
			[{ role: "user", content: "test" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"high", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
	});

	test('sets display "summarized" for adaptive thinking on Anthropic', async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-opus-4-7",
			null,
			"claude-opus-4-7",
			[{ role: "user", content: "test" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"high", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
	});

	test('maps "max" effort to the top Google thinking budget', async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.5-pro",
			null,
			"gemini-2.5-pro",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"max", // reasoning_effort
			true,
			false,
		)) as any;

		// Google has no effort enum, so "max" shares xhigh's top thinking
		// budget rather than falling through to the medium default (8192).
		expect(requestBody.generationConfig.thinkingConfig.thinkingBudget).toBe(
			65536,
		);
	});

	test("maps reasoning_effort to thinkingLevel on Gemini 3+", async () => {
		const cases = [
			{ model: "gemini-3.6-flash", effort: "minimal", expected: "minimal" },
			{ model: "gemini-3.6-flash", effort: "medium", expected: "medium" },
			{ model: "gemini-3.6-flash", effort: "max", expected: "high" },
			// minimal is undeclared (and 400s) on 3.8 Flash and Pro.
			{ model: "gemini-3.8-flash", effort: "minimal", expected: "low" },
			{ model: "gemini-3.1-pro-preview", effort: "minimal", expected: "low" },
			// xhigh is sent only where declared.
			{ model: "gemini-3.6-flash", effort: "xhigh", expected: "high" },
			{ model: "gemini-4-hydrogen", effort: "xhigh", expected: "xhigh" },
			{ model: "gemini-4-hydrogen", effort: "max", expected: "xhigh" },
			{ model: "gemini-4-hydrogen", effort: "minimal", expected: "low" },
		] as const;

		for (const { model, effort, expected } of cases) {
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				model,
				null,
				model,
				[{ role: "user", content: "test" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				effort,
				true,
				false,
			)) as any;

			expect(requestBody.generationConfig.thinkingConfig).toEqual({
				includeThoughts: true,
				thinkingLevel: expected,
			});
		}
	});

	test("should not set thinkingBudget when reasoning_effort is not provided", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.5-pro",
			null,
			"gemini-2.5-pro",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined, // reasoning_effort not provided
			true, // supportsReasoning
			false,
		)) as any;

		expect(requestBody.generationConfig.thinkingConfig.includeThoughts).toBe(
			true,
		);
		expect(
			requestBody.generationConfig.thinkingConfig.thinkingBudget,
		).toBeUndefined();
	});

	test("should not set thinkingConfig when supportsReasoning is false", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-1.5-pro",
			null,
			"gemini-1.5-pro",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
			false, // supportsReasoning is false
			false,
		)) as any;

		expect(requestBody.generationConfig.thinkingConfig).toBeUndefined();
	});

	test("should expand $ref references in tool parameters", async () => {
		const toolsWithRef = [
			{
				type: "function" as const,
				function: {
					name: "ask_question",
					description: "Ask a question",
					parameters: {
						type: "object",
						properties: {
							question: { type: "string" },
							options: {
								type: "array",
								items: { $ref: "#/$defs/QuestionOption" },
							},
						},
						$defs: {
							QuestionOption: {
								type: "object",
								properties: {
									label: { type: "string" },
									value: { type: "string" },
								},
								required: ["label", "value"],
							},
						},
						required: ["question"],
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithRef,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.tools).toBeDefined();
		expect(requestBody.tools[0].functionDeclarations).toBeDefined();

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		// Should not have $defs anymore
		expect(params.$defs).toBeUndefined();

		// The $ref should be expanded inline
		expect(params.properties.options.items).toEqual({
			type: "object",
			properties: {
				label: { type: "string" },
				value: { type: "string" },
			},
			required: ["label", "value"],
		});
	});

	test("should not overflow the stack on self-referential $ref schemas", async () => {
		const recursiveTools = [
			{
				type: "function" as const,
				function: {
					name: "build_tree",
					description: "Build a recursive tree",
					parameters: {
						type: "object",
						properties: {
							root: { $ref: "#/$defs/TreeNode" },
						},
						$defs: {
							TreeNode: {
								type: "object",
								properties: {
									value: { type: "string" },
									children: {
										type: "array",
										items: { $ref: "#/$defs/TreeNode" },
									},
								},
								required: ["value"],
							},
						},
						required: ["root"],
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			recursiveTools,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;
		expect(params.$defs).toBeUndefined();
		// The recursive node is expanded one level then collapsed to a generic
		// object where it would otherwise recurse forever.
		expect(params.properties.root.properties.value).toEqual({
			type: "string",
		});
		expect(params.properties.root.properties.children.items).toEqual({
			type: "object",
		});
	});

	test("should not overflow the stack on self-referential $ref schemas for bedrock", async () => {
		const recursiveTools = [
			{
				type: "function" as const,
				function: {
					name: "build_tree",
					description: "Build a recursive tree",
					parameters: {
						type: "object",
						properties: {
							root: { $ref: "#/$defs/TreeNode" },
						},
						$defs: {
							TreeNode: {
								type: "object",
								properties: {
									value: { type: "string" },
									children: {
										type: "array",
										items: { $ref: "#/$defs/TreeNode" },
									},
								},
								required: ["value"],
							},
						},
						required: ["root"],
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"claude-sonnet-4-5",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			recursiveTools,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const toolSpec = requestBody.toolConfig.tools[0].toolSpec;
		const schema = toolSpec.inputSchema.json;
		expect(schema.properties.root.properties.children.items).toEqual({
			type: "object",
			properties: {},
		});
	});

	test("should strip additionalProperties from tool parameters", async () => {
		const toolsWithAdditionalProps = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							name: { type: "string" },
						},
						additionalProperties: false,
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithAdditionalProps,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		// Should not have additionalProperties
		expect(params.additionalProperties).toBeUndefined();
	});

	test("should strip advanced JSON Schema properties from Google tool parameters", async () => {
		const toolsWithAdvancedSchema = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							count: {
								type: "number",
								exclusiveMinimum: 0,
								exclusiveMaximum: 100,
								multipleOf: 5,
							},
							name: {
								type: "string",
								const: "fixed_value",
							},
							nickname: {
								const: null,
							},
							fixedNull: {
								const: null,
								enum: ["a"],
							},
							handle: {
								type: "string",
								pattern: "^(alice|bob)$",
							},
							metadata: {
								type: "object",
								properties: {
									key: { type: "string" },
								},
								additionalProperties: false,
								propertyNames: { type: "string" },
								minProperties: 1,
								maxProperties: 10,
							},
							items: {
								type: "array",
								items: { type: "string" },
								minItems: 1,
								maxItems: 50,
								uniqueItems: true,
								contains: { type: "string" },
								prefixItems: [{ type: "string" }],
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithAdvancedSchema,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		// Number properties: should strip exclusiveMinimum, exclusiveMaximum, multipleOf
		expect(params.properties.count.exclusiveMinimum).toBeUndefined();
		expect(params.properties.count.exclusiveMaximum).toBeUndefined();
		expect(params.properties.count.multipleOf).toBeUndefined();
		expect(params.properties.count.type).toBe("number");

		// String const: pin the value as a single-member enum (#4148)
		expect(params.properties.name.const).toBeUndefined();
		expect(params.properties.name.enum).toEqual(["fixed_value"]);
		expect(params.properties.name.type).toBe("string");
		// Null const: never emit enum ["null"]; widen to nullable (#4148)
		expect(params.properties.nickname.const).toBeUndefined();
		expect(params.properties.nickname.enum).toBeUndefined();
		expect(params.properties.nickname.nullable).toBe(true);
		expect(params.properties.nickname.type).toBe("string");
		// Explicit enum suppresses the null widening (#4148)
		expect(params.properties.fixedNull.enum).toEqual(["a"]);
		expect(params.properties.fixedNull.nullable).toBeUndefined();
		// String pattern survives (#4148)
		expect(params.properties.handle).toEqual({
			type: "string",
			pattern: "^(alice|bob)$",
		});

		// Object properties: should strip propertyNames, minProperties,
		// maxProperties and additionalProperties (no field in the carrier)
		expect(params.properties.metadata.additionalProperties).toBeUndefined();
		expect(params.properties.metadata.propertyNames).toBeUndefined();
		expect(params.properties.metadata.minProperties).toBeUndefined();
		expect(params.properties.metadata.maxProperties).toBeUndefined();
		expect(params.properties.metadata.properties.key.type).toBe("string");

		// Array properties: should strip minItems, maxItems, uniqueItems, contains, prefixItems
		expect(params.properties.items.minItems).toBeUndefined();
		expect(params.properties.items.maxItems).toBeUndefined();
		expect(params.properties.items.uniqueItems).toBeUndefined();
		expect(params.properties.items.contains).toBeUndefined();
		expect(params.properties.items.prefixItems).toBeUndefined();
		expect(params.properties.items.type).toBe("array");
		expect(params.properties.items.items.type).toBe("string");
	});

	test("should prefer an explicit enum over const in Google tool parameters", async () => {
		const toolsWithConstAndEnum = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							withBoth: {
								type: "string",
								const: "pinned",
								enum: ["choice_a", "choice_b"],
							},
							withObjectConst: {
								type: "object",
								const: { pinned: true },
							},
							version: {
								const: 2,
								type: "integer",
								description: "Schema version",
							},
							confirmed: {
								type: "boolean",
								const: true,
							},
							currency: {
								const: "USD",
							},
							count: {
								type: "integer",
								pattern: "^[0-9]+$",
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithConstAndEnum,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params.properties.withBoth.enum).toEqual(["choice_a", "choice_b"]);
		expect(params.properties.withObjectConst.enum).toBeUndefined();
		expect(params.properties.withObjectConst.const).toBeUndefined();
		// Vertex rejects an enum on a non-STRING type: keep it as a hint
		expect(params.properties.version).toEqual({
			type: "integer",
			description: "Schema version (Allowed values: 2)",
		});
		expect(params.properties.confirmed).toEqual({
			type: "boolean",
			description: "Allowed values: true",
		});
		// Untyped const: the type comes from the value (Vertex rejects untyped nodes)
		expect(params.properties.currency).toEqual({
			type: "string",
			enum: ["USD"],
		});
		// pattern has nothing to match on a non-string node
		expect(params.properties.count).toEqual({ type: "integer" });
	});

	test("should strip $id, examples, enumTitles, prefill from Google tool parameters", async () => {
		const toolsWithMetaSchema = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						$id: "https://example.com/schema.json",
						$comment: "internal note",
						type: "object",
						properties: {
							field_a: {
								type: "string",
								prefill: "hello",
								examples: ["a", "b"],
							},
							field_b: {
								type: "string",
								examples: ["x"],
							},
							field_c: {
								type: "array",
								items: {
									type: "string",
									enum: ["one", "two"],
									enumTitles: ["One", "Two"],
								},
								examples: [["one"]],
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithMetaSchema,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params.$id).toBeUndefined();
		expect(params.$comment).toBeUndefined();
		expect(params.properties.field_a.prefill).toBeUndefined();
		expect(params.properties.field_a.examples).toBeUndefined();
		expect(params.properties.field_b.examples).toBeUndefined();
		expect(params.properties.field_c.examples).toBeUndefined();
		expect(params.properties.field_c.items.enumTitles).toBeUndefined();
		expect(params.properties.field_a.type).toBe("string");
		expect(params.properties.field_c.items.enum).toEqual(["one", "two"]);
	});

	test("should preserve user-named fields that collide with stripped schema keywords", async () => {
		const toolsWithCollidingNames = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							examples: {
								type: "array",
								items: { type: "string" },
								description: "User-provided examples list",
							},
							prefill: {
								type: "string",
								description: "User-provided prefill text",
							},
							const: {
								type: "string",
								description: "A field literally named const",
							},
							nested: {
								type: "object",
								properties: {
									examples: { type: "string" },
								},
								required: ["examples"],
							},
						},
						required: ["examples", "prefill"],
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithCollidingNames,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		// User-named fields must survive, even though they collide with stripped keywords
		expect(params.properties.examples).toBeDefined();
		expect(params.properties.examples.type).toBe("array");
		expect(params.properties.examples.description).toBe(
			"User-provided examples list",
		);
		expect(params.properties.prefill).toBeDefined();
		expect(params.properties.prefill.type).toBe("string");
		expect(params.properties.const).toBeDefined();
		expect(params.properties.const.type).toBe("string");

		// Nested properties map should also preserve user field names
		expect(params.properties.nested.properties.examples).toBeDefined();
		expect(params.properties.nested.properties.examples.type).toBe("string");
		expect(params.properties.nested.required).toContain("examples");

		// And `required` should still mention these user fields
		expect(params.required).toContain("examples");
		expect(params.required).toContain("prefill");
	});

	test("should strip unknown vendor extensions from Google tool parameters", async () => {
		// Google's schema parser rejects any key it does not model, failing the
		// whole request with `Unknown name "<key>" … Cannot find field.` — so a
		// single `~optional` marker left in by a client's schema generator 400s
		// every tool call. These keys are not enumerable in advance, which is why
		// the filter is an allowlist.
		const toolsWithVendorExtensions = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						"~standard": { version: 1, vendor: "zod" },
						properties: {
							field_a: {
								type: "string",
								"~optional": true,
							},
							field_b: {
								type: "string",
								readOnly: true,
								writeOnly: true,
								deprecated: true,
							},
							field_c: {
								type: "array",
								items: { type: "string", "x-vendor-hint": "list" },
								additionalItems: false,
							},
							field_d: {
								type: "string",
								enum: ["one"],
								enumNames: ["One"],
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithVendorExtensions,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params["~standard"]).toBeUndefined();
		expect(params.properties.field_a["~optional"]).toBeUndefined();
		expect(params.properties.field_b.readOnly).toBeUndefined();
		expect(params.properties.field_b.writeOnly).toBeUndefined();
		expect(params.properties.field_b.deprecated).toBeUndefined();
		expect(params.properties.field_c.additionalItems).toBeUndefined();
		expect(params.properties.field_c.items["x-vendor-hint"]).toBeUndefined();
		expect(params.properties.field_d.enumNames).toBeUndefined();

		// The supported parts of each schema must survive untouched
		expect(params.type).toBe("object");
		expect(params.properties.field_a.type).toBe("string");
		expect(params.properties.field_c.items.type).toBe("string");
		expect(params.properties.field_d.enum).toEqual(["one"]);
	});

	test("should keep the schema keys Google supports in tool parameters", async () => {
		const toolsWithSupportedKeys = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						title: "Params",
						description: "Parameters",
						propertyOrdering: ["choice", "config"],
						properties: {
							choice: {
								type: "string",
								format: "enum",
								nullable: true,
								enum: ["a", "b"],
								default: "a",
								example: "b",
							},
							union: {
								anyOf: [{ type: "string" }, { type: "number" }],
							},
							// An object-valued default must survive verbatim: it holds an
							// instance value, not a subschema, so its own keys are not
							// schema keywords and must not be filtered.
							config: {
								type: "object",
								properties: { retries: { type: "number" } },
								default: { retries: 3, mode: "fast" },
							},
						},
						required: ["choice"],
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithSupportedKeys,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params.title).toBe("Params");
		expect(params.description).toBe("Parameters");
		expect(params.propertyOrdering).toEqual(["choice", "config"]);
		expect(params.required).toEqual(["choice"]);
		expect(params.properties.choice).toEqual({
			type: "string",
			format: "enum",
			nullable: true,
			enum: ["a", "b"],
			default: "a",
			example: "b",
		});
		expect(params.properties.union.anyOf).toEqual([
			{ type: "string" },
			{ type: "number" },
		]);
		expect(params.properties.config.default).toEqual({
			retries: 3,
			mode: "fast",
		});
	});

	test("should collapse union type arrays in Google tool parameters", async () => {
		// Google's `Schema` proto models `type` as a single enum, so the JSON
		// Schema list form (`["string", "null"]`, which is how most generators
		// spell an optional field) 400s the whole request with `Unknown name
		// "type" … Proto field is not repeating, cannot start list.`
		const toolsWithUnionTypes = [
			{
				type: "function" as const,
				function: {
					name: "create_memory",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							extra: {
								description: "Nullable string",
								type: ["string", "null"],
							},
							sourceIds: {
								items: { type: "string" },
								type: ["array", "null"],
							},
							nested: {
								type: "object",
								properties: {
									inner: { type: ["number", "null"] },
								},
							},
							listed: {
								type: "array",
								items: {
									type: ["object", "null"],
									properties: {
										flag: { type: ["boolean", "null"] },
									},
								},
							},
							multi: { type: ["string", "number"] },
							onlyNull: { type: ["null"] },
							contradictory: { type: ["string", "null"], nullable: false },
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithUnionTypes,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params.properties.extra).toEqual({
			description: "Nullable string",
			type: "string",
			nullable: true,
		});
		expect(params.properties.sourceIds).toEqual({
			items: { type: "string" },
			type: "array",
			nullable: true,
		});
		expect(params.properties.nested.properties.inner).toEqual({
			type: "number",
			nullable: true,
		});
		expect(params.properties.listed.items.type).toBe("object");
		expect(params.properties.listed.items.nullable).toBe(true);
		expect(params.properties.listed.items.properties.flag).toEqual({
			type: "boolean",
			nullable: true,
		});
		// A union with no `null` member keeps its first type and stays non-nullable
		expect(params.properties.multi).toEqual({ type: "string" });
		// Google's Type enum has no NULL member, so `["null"]` degrades to a
		// nullable string rather than an unset type
		expect(params.properties.onlyNull).toEqual({
			type: "string",
			nullable: true,
		});
		expect(params.properties.contradictory.nullable).toBe(true);
	});

	test("should collapse tuple-form items in Google tool parameters", async () => {
		const toolsWithTupleItems = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							pair: {
								type: "array",
								items: [
									{ type: "string", "x-vendor": true },
									{ type: "number" },
								],
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.0-flash",
			null,
			"gemini-2.0-flash",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithTupleItems,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].functionDeclarations[0].parameters;

		expect(params.properties.pair.items).toEqual({ type: "string" });
	});

	test("should add additionalProperties: false to Cerebras tool parameters", async () => {
		const toolsWithoutAdditionalProps = [
			{
				type: "function" as const,
				function: {
					name: "test_tool",
					description: "Test tool",
					parameters: {
						type: "object",
						properties: {
							name: { type: "string" },
							nested: {
								type: "object",
								properties: {
									value: { type: "string" },
								},
							},
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"cerebras",
			"llama-4-scout-17b-16e-instruct",
			null,
			"llama-4-scout-17b-16e-instruct",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithoutAdditionalProps,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].function.parameters;

		// Should have additionalProperties: false at root
		expect(params.additionalProperties).toBe(false);
		// Should have additionalProperties: false on nested objects
		expect(params.properties.nested.additionalProperties).toBe(false);
		// Should have strict: true on function
		expect(requestBody.tools[0].function.strict).toBe(true);
	});

	test("should strip unsupported string fields from Cerebras tool parameters", async () => {
		const toolsWithStringFields = [
			{
				type: "function" as const,
				function: {
					name: "fetch_url",
					description: "Fetch a URL",
					parameters: {
						type: "object",
						properties: {
							url: { type: "string", format: "uri" },
							email: { type: "string", format: "email" },
							name: { type: "string", minLength: 1, maxLength: 100 },
							code: { type: "string", pattern: "^[A-Z]+$" },
							plainString: { type: "string" },
						},
					},
				},
			},
		];

		const requestBody = (await prepareRequestBody(
			"cerebras",
			"llama-4-scout-17b-16e-instruct",
			null,
			"llama-4-scout-17b-16e-instruct",
			[{ role: "user", content: "test" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			toolsWithStringFields,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const params = requestBody.tools[0].function.parameters;

		// Should strip format field from string schemas
		expect(params.properties.url.format).toBeUndefined();
		expect(params.properties.email.format).toBeUndefined();
		// Should strip minLength/maxLength
		expect(params.properties.name.minLength).toBeUndefined();
		expect(params.properties.name.maxLength).toBeUndefined();
		// Should strip pattern
		expect(params.properties.code.pattern).toBeUndefined();
		// Should preserve type
		expect(params.properties.url.type).toBe("string");
		expect(params.properties.email.type).toBe("string");
		expect(params.properties.name.type).toBe("string");
		expect(params.properties.code.type).toBe("string");
		expect(params.properties.plainString.type).toBe("string");
	});
});

describe("prepareRequestBody - MiniMax", () => {
	test("should enable reasoning_split for reasoning-capable models", async () => {
		const requestBody = (await prepareRequestBody(
			"minimax",
			"MiniMax-M2",
			null,
			"MiniMax-M2",
			[{ role: "user", content: "What is 2+2?" }],
			true,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
			true,
			false,
		)) as { extra_body?: Record<string, unknown> };

		expect(requestBody.extra_body).toEqual({
			reasoning_split: true,
		});
	});

	test("should not set reasoning_split when supportsReasoning is false", async () => {
		const requestBody = (await prepareRequestBody(
			"minimax",
			"MiniMax-M2",
			null,
			"MiniMax-M2",
			[{ role: "user", content: "What is 2+2?" }],
			true,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
			false,
			false,
		)) as { extra_body?: Record<string, unknown> };

		expect(requestBody.extra_body?.reasoning_split).toBeUndefined();
	});
});

describe("prepareRequestBody - function tool parameter normalization", () => {
	test("should default missing parameters to a JSON Schema object for DeepSeek", async () => {
		const requestBody = (await prepareRequestBody(
			"deepseek",
			"deepseek-v3.2",
			null,
			"deepseek-chat",
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					type: "function" as const,
					function: {
						name: "web_search",
						description: "Search the web",
					},
				},
			],
			undefined,
			undefined,
			false,
			false,
		)) as { tools?: any[] };

		expect(requestBody.tools).toBeDefined();
		expect(requestBody.tools?.[0].function.parameters).toEqual({
			type: "object",
			properties: {},
		});
	});

	test("should rewrite parameters with type: null to type: object", async () => {
		const requestBody = (await prepareRequestBody(
			"deepseek",
			"deepseek-v3.2",
			null,
			"deepseek-chat",
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					type: "function" as const,
					function: {
						name: "web_search",
						description: "Search the web",
						parameters: { type: null as unknown as string },
					},
				},
			],
			undefined,
			undefined,
			false,
			false,
		)) as { tools?: any[] };

		expect(requestBody.tools?.[0].function.parameters).toEqual({
			type: "object",
			properties: {},
		});
	});

	test("should preserve valid object parameters as-is", async () => {
		const params = {
			type: "object",
			properties: { query: { type: "string" } },
			required: ["query"],
		};
		const requestBody = (await prepareRequestBody(
			"deepseek",
			"deepseek-v3.2",
			null,
			"deepseek-chat",
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					type: "function" as const,
					function: {
						name: "web_search",
						description: "Search the web",
						parameters: params,
					},
				},
			],
			undefined,
			undefined,
			false,
			false,
		)) as { tools?: any[] };

		expect(requestBody.tools?.[0].function.parameters).toEqual(params);
	});
});

describe("prepareRequestBody - AWS Bedrock", () => {
	test("should throw a typed RequestError for malformed tool_call arguments", async () => {
		await expect(
			prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[
					{ role: "user", content: "Hello!" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"Berlin"',
								},
							},
						],
					},
				],
				false,
				undefined,
				1024,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
			),
		).rejects.toBeInstanceOf(RequestError);
	});

	test("should keep Grok 4.3 as Bedrock Mantle OpenAI chat completions", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"grok-4-3",
			"us-west-2",
			"xai.grok-4.3",
			[{ role: "user", content: "Hello!" }],
			true,
			0.2,
			128,
			0.9,
			undefined,
			undefined,
			{ type: "json_object" },
			undefined,
			undefined,
			"high",
			true,
			false,
		)) as any;

		expect(requestBody).toMatchObject({
			model: "xai.grok-4.3",
			messages: [{ role: "user", content: "Hello!" }],
			stream: true,
			stream_options: { include_usage: true },
			temperature: 0.2,
			max_completion_tokens: 128,
			top_p: 0.9,
			response_format: { type: "json_object" },
			reasoning_effort: "high",
		});
		expect(requestBody.reasoning).toBeUndefined();
		expect(requestBody.inferenceConfig).toBeUndefined();
		expect(requestBody.system).toBeUndefined();
	});

	test("should preserve xhigh reasoning for Grok 4.6 on Bedrock", async () => {
		const requestBody = await prepareRequestBody(
			"aws-bedrock",
			"grok-4-6",
			"us-west-2",
			"xai.grok-4.6",
			[{ role: "user", content: "Hello!" }],
			true,
			undefined,
			128,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"xhigh",
			true,
			false,
		);

		expect(requestBody).toMatchObject({
			model: "xai.grok-4.6",
			max_completion_tokens: 128,
			reasoning_effort: "xhigh",
		});
	});

	test("should preserve explicit cache_control ttl as Bedrock cachePoint ttl", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{
					role: "system",
					content: [
						{
							type: "text",
							text: "Cache this system prompt.",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral", ttl: "5m" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.system).toEqual([
			{ text: "Cache this system prompt." },
			{ cachePoint: { type: "default", ttl: "1h" } },
		]);
		expect(requestBody.messages[0].content).toEqual([
			{ text: "What should I do next?" },
			{ cachePoint: { type: "default", ttl: "5m" } },
		]);
	});

	test.each(["claude-fable-5", "claude-opus-5"])(
		"omits cache points for %s when provider cache writes are disabled",
		async (model) => {
			const mapping = models
				.find((candidate) => candidate.id === model)
				?.providers.find((candidate) => candidate.providerId === "aws-bedrock");
			expect(mapping).toBeDefined();
			const longContent = "A".repeat(20_000);
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				model,
				null,
				mapping!.externalId,
				[
					{
						role: "system",
						content: [
							{
								type: "text",
								text: longContent,
								cache_control: { type: "ephemeral", ttl: "1h" },
							},
						],
					},
					{
						role: "user",
						content: [
							{
								type: "text",
								text: longContent,
								cache_control: { type: "ephemeral" },
							},
						],
					},
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"off",
			)) as {
				system?: Array<Record<string, unknown>>;
				messages: Array<{ content: Array<Record<string, unknown>> }>;
			};

			expect(requestBody.system).not.toContainEqual(
				expect.objectContaining({ cachePoint: expect.anything() }),
			);
			expect(requestBody.messages[0].content).not.toContainEqual(
				expect.objectContaining({ cachePoint: expect.anything() }),
			);
		},
	);

	test("caps cachePoint blocks at 4 — Bedrock enforces Anthropic's limit too", async () => {
		const marker = { type: "ephemeral" as const };
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{
					role: "system",
					content: [
						{ type: "text", text: "A".repeat(30000), cache_control: marker },
					],
				},
				{
					role: "user",
					content: [{ type: "text", text: "one", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "two", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "three", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "four", cache_control: marker }],
				},
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [{ type: "text", text: "five", cache_control: marker }],
				},
			] as any,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as any;

		let cachePoints = (requestBody.system as unknown[]).filter(
			(block) => (block as { cachePoint?: unknown }).cachePoint,
		).length;
		for (const msg of requestBody.messages) {
			cachePoints += (msg.content as unknown[]).filter(
				(block) => (block as { cachePoint?: unknown }).cachePoint,
			).length;
		}
		expect(cachePoints).toBe(4);
	});

	test("forwards base64 image blocks as Bedrock image content", async () => {
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "What is in this image?" },
						{
							type: "image_url",
							image_url: {
								url: `data:image/png;base64,${pngBase64}`,
							},
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
		)) as any;

		expect(requestBody.messages[0].content).toEqual([
			{ text: "What is in this image?" },
			{
				image: {
					format: "png",
					source: { bytes: pngBase64 },
				},
			},
		]);
	});

	test("suppresses heuristic cachePoints when caller supplies a 1h ttl marker in messages", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: "Hello!" },
				{ role: "assistant", content: "Hi!" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
		)) as any;

		// No heuristic cachePoint on the long system prompt and no turn-boundary
		// cachePoint — a default-ttl (5m) point would precede the caller's 1h
		// point, which Bedrock rejects.
		expect(requestBody.system).toEqual([{ text: longContent }]);
		expect(requestBody.messages[1]).toEqual({
			role: "assistant",
			content: [{ text: "Hi!" }],
		});
		expect(requestBody.messages[2].content).toEqual([
			{ text: "What should I do next?" },
			{ cachePoint: { type: "default", ttl: "1h" } },
		]);
	});

	test("emits no cachePoints for a model without prompt caching", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"pixtral-large-2502",
			null,
			"mistral.pixtral-large-2502-v1:0",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: longContent },
				{ role: "assistant", content: "Hi!" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as any;

		expect(JSON.stringify(requestBody)).not.toContain("cachePoint");
		expect(requestBody.system).toEqual([{ text: longContent }]);
		expect(requestBody.messages[2].content).toEqual([
			{ text: "What should I do next?" },
		]);
	});

	test("keeps heuristic cachePoints when a caller 1h ttl is downgraded to 5m", async () => {
		const longContent = "A".repeat(5000);
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-3-7-sonnet",
			null,
			"anthropic.claude-3-7-sonnet-20250219-v1:0",
			[
				{ role: "system", content: longContent },
				{ role: "user", content: "Hello!" },
				{ role: "assistant", content: "Hi!" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
		)) as any;

		// claude-3-7-sonnet has no 1h TTL on Bedrock, so the caller's marker is
		// downgraded to a default (5m) cachePoint. With every point at 5m there
		// is no ordering conflict, so the heuristics stay active.
		expect(requestBody.system).toEqual([
			{ text: longContent },
			{ cachePoint: { type: "default" } },
		]);
		expect(requestBody.messages[1]).toEqual({
			role: "assistant",
			content: [{ text: "Hi!" }, { cachePoint: { type: "default" } }],
		});
		expect(requestBody.messages[2].content).toEqual([
			{ text: "What should I do next?" },
			{ cachePoint: { type: "default" } },
		]);
	});

	test("should drop ttl:1h on bedrock models that do not support 1h TTL", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-3-7-sonnet",
			null,
			"anthropic.claude-3-7-sonnet-20250219-v1:0",
			[
				{
					role: "system",
					content: [
						{
							type: "text",
							text: "Cache this system prompt.",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "What should I do next?",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.system).toEqual([
			{ text: "Cache this system prompt." },
			{ cachePoint: { type: "default" } },
		]);
		expect(requestBody.messages[0].content).toEqual([
			{ text: "What should I do next?" },
			{ cachePoint: { type: "default" } },
		]);
	});

	test("should sanitize complex tool schemas for Bedrock Converse", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[{ role: "user", content: "Run a tool" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					type: "function" as const,
					function: {
						name: "exec",
						description: "Execute shell commands",
						parameters: {
							type: "object",
							required: ["command"],
							properties: {
								command: {
									type: "string",
									minLength: 1,
								},
								env: {
									type: "object",
									patternProperties: {
										"^(.*)$": {
											type: "string",
											minLength: 1,
										},
									},
								},
								yieldMs: {
									type: "number",
									minimum: 0,
								},
								fields: {
									type: "array",
									items: {
										type: "object",
										additionalProperties: true,
										properties: {},
									},
								},
							},
							additionalProperties: false,
						},
					},
				},
			],
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const schema = requestBody.toolConfig.tools[0].toolSpec.inputSchema.json;

		expect(schema).toEqual({
			type: "object",
			required: ["command"],
			properties: {
				command: {
					type: "string",
				},
				env: {
					type: "object",
					properties: {},
				},
				yieldMs: {
					type: "number",
				},
				fields: {
					type: "array",
					items: {
						type: "object",
						properties: {},
					},
				},
			},
		});
	});

	test("should group consecutive tool results into a single user message", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{ role: "user", content: "What is the weather and time in Berlin?" },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "tool_1",
							type: "function",
							function: {
								name: "get_weather",
								arguments: JSON.stringify({ city: "Berlin" }),
							},
						},
						{
							id: "tool_2",
							type: "function",
							function: {
								name: "get_time",
								arguments: JSON.stringify({ city: "Berlin" }),
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "tool_1",
					content: JSON.stringify({ temperature: 17, unit: "celsius" }),
				},
				{
					role: "tool",
					tool_call_id: "tool_2",
					content: JSON.stringify({ time: "20:52" }),
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages).toHaveLength(3);
		expect(requestBody.messages[0]).toEqual({
			role: "user",
			content: [{ text: "What is the weather and time in Berlin?" }],
		});
		expect(requestBody.messages[1].role).toBe("assistant");
		// 2 toolUse blocks + 1 turn-boundary cachePoint
		expect(requestBody.messages[1].content).toHaveLength(3);
		expect(requestBody.messages[1].content[0]).toEqual({
			toolUse: {
				toolUseId: "tool_1",
				name: "get_weather",
				input: { city: "Berlin" },
			},
		});
		expect(requestBody.messages[1].content[1]).toEqual({
			toolUse: {
				toolUseId: "tool_2",
				name: "get_time",
				input: { city: "Berlin" },
			},
		});
		expect(requestBody.messages[1].content[2]).toEqual({
			cachePoint: { type: "default" },
		});
		expect(requestBody.messages[2]).toEqual({
			role: "user",
			content: [
				{
					toolResult: {
						toolUseId: "tool_1",
						content: [
							{ text: JSON.stringify({ temperature: 17, unit: "celsius" }) },
						],
					},
				},
				{
					toolResult: {
						toolUseId: "tool_2",
						content: [{ text: JSON.stringify({ time: "20:52" }) }],
					},
				},
				{ cachePoint: { type: "default" } },
			],
		});
	});
	test("sends text parts of an assistant message with tool calls as text blocks", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{ role: "user", content: "What is the weather in Berlin?" },
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Let me check." },
						{ type: "text", text: "   " },
						{ type: "text", text: "One moment." },
					],
					tool_calls: [
						{
							id: "tool_1",
							type: "function",
							function: {
								name: "get_weather",
								arguments: JSON.stringify({ city: "Berlin" }),
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "tool_1",
					content: JSON.stringify({ temperature: 17 }),
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		const assistant = requestBody.messages[1];
		expect(assistant.role).toBe("assistant");
		expect(assistant.content[0]).toEqual({ text: "Let me check." });
		expect(assistant.content[1]).toEqual({ text: "One moment." });
		expect(assistant.content[2]).toEqual({
			toolUse: {
				toolUseId: "tool_1",
				name: "get_weather",
				input: { city: "Berlin" },
			},
		});
	});
	test("synthesizes toolConfig when history has tool blocks but request omits tools", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[
				{ role: "user", content: "What is the weather in Berlin?" },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "tool_1",
							type: "function",
							function: {
								name: "get_weather",
								arguments: JSON.stringify({ city: "Berlin" }),
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "tool_1",
					content: JSON.stringify({ temperature: 17, unit: "celsius" }),
				},
				{ role: "user", content: "Thanks, what should I wear?" },
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined, // tools omitted on the follow-up turn
			undefined,
			undefined,
			false,
			false,
		)) as any;

		// Bedrock requires toolConfig whenever toolUse/toolResult blocks are
		// present in the history, so it must be synthesized from the tool
		// names seen in the assistant toolUse blocks.
		expect(requestBody.toolConfig).toEqual({
			tools: [
				{
					toolSpec: {
						name: "get_weather",
						inputSchema: {
							json: {
								type: "object",
								properties: {},
							},
						},
					},
				},
			],
		});
	});

	test("does not synthesize toolConfig when history has no tool blocks", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[{ role: "user", content: "Hello there" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.toolConfig).toBeUndefined();
	});
});

describe("prepareRequestBody - reasoning.max_tokens forwarding", () => {
	const budget = 1024;

	test("anthropic forwards budget into thinking.budget_tokens", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-4-6",
			null,
			"claude-sonnet-4-6",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens (raised by the gateway to clear the thinking budget)
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			true, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			budget, // reasoning_max_tokens
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "enabled",
			budget_tokens: budget,
		});
		expect(requestBody.max_tokens).toBeGreaterThan(budget);
	});

	test("anthropic raises max_tokens above a low-effort thinking budget", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-4-6",
			null,
			"claude-sonnet-4-6",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false, // stream
			undefined, // temperature
			1024, // max_tokens (equal to the "low" budget — Anthropic 400s on this)
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"low", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.thinking).toEqual({
			type: "enabled",
			budget_tokens: 1024,
		});
		expect(requestBody.max_tokens).toBe(2024);
	});

	test("anthropic leaves a max_tokens that already clears the budget", async () => {
		const requestBody = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-4-6",
			null,
			"claude-sonnet-4-6",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false, // stream
			undefined, // temperature
			8000, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			"low", // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as any;

		expect(requestBody.max_tokens).toBe(8000);
	});

	test("aws-bedrock forwards budget into additionalModelRequestFields.thinking.budget_tokens", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			budget,
		)) as any;

		expect(requestBody.additionalModelRequestFields?.thinking).toEqual({
			type: "enabled",
			budget_tokens: budget,
		});
	});

	test("google-ai-studio forwards budget into generationConfig.thinkingConfig.thinkingBudget", async () => {
		const requestBody = (await prepareRequestBody(
			"google-ai-studio",
			"gemini-2.5-pro",
			null,
			"gemini-2.5-pro",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			budget,
		)) as any;

		expect(requestBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(
			budget,
		);
	});

	test("google-vertex forwards budget into generationConfig.thinkingConfig.thinkingBudget", async () => {
		const requestBody = (await prepareRequestBody(
			"google-vertex",
			"gemini-2.5-pro",
			null,
			"gemini-2.5-pro",
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			budget,
		)) as any;

		expect(requestBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(
			budget,
		);
	});
});

describe("prepareRequestBody - Claude thinking budget fits maxOutput", () => {
	async function prepareClaude(
		provider: "anthropic" | "vertex-anthropic" | "aws-bedrock",
		model: string,
		options: {
			maxTokens?: number;
			effort?: "low" | "high" | "xhigh" | "max";
			reasoningMaxTokens?: number;
		},
	) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "What is 2/3 + 1/4 + 5/6?" }],
			false, // stream
			undefined, // temperature
			options.maxTokens,
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			options.effort,
			true, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			options.reasoningMaxTokens,
		)) as any;
	}

	test("effort max on a 32K-output model keeps max_tokens at maxOutput", async () => {
		// claude-opus-4-5-20251101 on Vertex: maxOutput 32000, budget thinking.
		const requestBody = await prepareClaude(
			"vertex-anthropic",
			"claude-opus-4-5-20251101",
			{ effort: "max" },
		);

		expect(requestBody.thinking).toEqual({
			type: "enabled",
			budget_tokens: 31000,
		});
		expect(requestBody.max_tokens).toBe(32000);
	});

	test("a caller max_tokens is raised no further than maxOutput", async () => {
		const requestBody = await prepareClaude(
			"vertex-anthropic",
			"claude-opus-4-5-20251101",
			{ effort: "max", maxTokens: 4000 },
		);

		expect(requestBody.thinking.budget_tokens).toBe(31000);
		expect(requestBody.max_tokens).toBe(32000);
	});

	test("reasoning.max_tokens above maxOutput is capped below it", async () => {
		// claude-sonnet-4-6: maxOutput 64000.
		const requestBody = await prepareClaude("anthropic", "claude-sonnet-4-6", {
			reasoningMaxTokens: 100000,
		});

		expect(requestBody.thinking).toEqual({
			type: "enabled",
			budget_tokens: 63000,
		});
		expect(requestBody.max_tokens).toBe(64000);
	});

	test("adaptive models default max_tokens to maxOutput for any reasoning.max_tokens", async () => {
		// claude-opus-4-7: adaptive, maxOutput 128000.
		const requestBody = await prepareClaude("anthropic", "claude-opus-4-7", {
			reasoningMaxTokens: 128000,
		});

		expect(requestBody.thinking.type).toBe("adaptive");
		expect(requestBody.max_tokens).toBe(128000);
	});

	test("efforts that fit maxOutput are unchanged", async () => {
		const requestBody = await prepareClaude("anthropic", "claude-sonnet-4-6", {
			effort: "max",
		});

		expect(requestBody.thinking.budget_tokens).toBe(32000);
		expect(requestBody.max_tokens).toBe(64000);
	});

	test("aws-bedrock Converse caps the budget and maxTokens at maxOutput", async () => {
		// claude-sonnet-4-5 on Bedrock Converse: maxOutput 8192.
		const requestBody = await prepareClaude(
			"aws-bedrock",
			"claude-sonnet-4-5",
			{
				effort: "xhigh",
			},
		);

		expect(requestBody.additionalModelRequestFields?.thinking).toEqual({
			type: "enabled",
			budget_tokens: 7192,
		});
		expect(requestBody.inferenceConfig.maxTokens).toBe(8192);
	});
});

describe("prepareRequestBody - Alibaba Qwen image", () => {
	async function prepareQwenImageRequest(
		model: string,
		content: BaseMessage["content"],
		image_config: { [key: string]: string | number },
	) {
		return (await prepareRequestBody(
			"alibaba",
			model,
			null,
			model,
			[{ role: "user", content }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			image_config,
			undefined,
			true,
		)) as any;
	}

	test("asks for alpha and says so in the prompt", async () => {
		const body = await prepareQwenImageRequest("qwen-image-3.5", "A fox icon", {
			background: "transparent",
			output_format: "png",
		});
		expect(body.parameters.force_rgba).toBe(true);
		expect(body.input.messages[0].content).toEqual([
			{ text: "A fox icon\n\nBackground: transparent." },
		]);
	});

	test("does not repeat the hint image edits add", async () => {
		const prompt = "Cut out the fox\n\nBackground: transparent.";
		const body = await prepareQwenImageRequest("qwen-image-3.5", prompt, {
			background: "transparent",
		});
		expect(body.input.messages[0].content).toEqual([{ text: prompt }]);
	});

	test.each([
		["qwen-image-3.5", "opaque"],
		["qwen-image-3.5", "auto"],
		["qwen-image-3.0", "transparent"],
	])("leaves %s alone for %s", async (model, background) => {
		const body = await prepareQwenImageRequest(model, "A fox", { background });
		expect(body.parameters).not.toHaveProperty("force_rgba");
		expect(body.input.messages[0].content).toEqual([{ text: "A fox" }]);
	});

	const references = (count: number): BaseMessage["content"] => [
		{ type: "text", text: "Combine them" },
		...Array.from({ length: count }, (_, index) => ({
			type: "image_url" as const,
			image_url: { url: `https://example.com/${index}.png` },
		})),
	];

	test.each([
		["1024x1024", "1024*1024"],
		["1024X1024", "1024*1024"],
		["1024*1024", "1024*1024"],
		["512x512", "512*512"],
		["2560x2560", "2560*2560"],
		["5792x724", "5792*724"],
		["auto", undefined],
	])("sends size %s as %s", async (image_size, size) => {
		const body = await prepareQwenImageRequest("qwen-image-3.5", "A fox", {
			image_size,
			n: 6,
		});
		expect(body.parameters.size).toBe(size);
		expect(body.parameters.n).toBe(6);
	});

	test.each([
		["4096x4096", "262144 to 6553600 pixels in total"],
		["480x480", "262144 to 6553600 pixels in total"],
		["5400x600", "aspect ratios from 1:8 to 8:1"],
		["600x5400", "aspect ratios from 1:8 to 8:1"],
		["1K", "takes WIDTHxHEIGHT"],
	])("refuses size %s", async (image_size, reason) => {
		await expect(
			prepareQwenImageRequest("qwen-image-3.5", "A fox", { image_size }),
		).rejects.toThrow(reason);
	});

	test("refuses more images than one request draws", async () => {
		await expect(
			prepareQwenImageRequest("qwen-image-3.5", "A fox", { n: 7 }),
		).rejects.toThrow("generates at most 6 images per request; n=7");
	});

	test("refuses more references than the model takes", async () => {
		const body = await prepareQwenImageRequest(
			"qwen-image-3.5",
			references(10),
			{},
		);
		expect(body.input.messages[0].content).toHaveLength(11);
		await expect(
			prepareQwenImageRequest("qwen-image-3.5", references(11), {}),
		).rejects.toThrow("qwen-image-3.5 accepts at most 10 input images");
	});

	test.each(["jpeg", "webp"])(
		"refuses transparent %s output",
		async (output_format) => {
			await expect(
				prepareQwenImageRequest("qwen-image-3.5", "A fox", {
					background: "transparent",
					output_format,
				}),
			).rejects.toThrow("returns transparent images as PNG");
			await expect(
				prepareQwenImageRequest("qwen-image-3.0", "A fox", {
					background: "transparent",
					output_format,
				}),
			).resolves.toBeDefined();
		},
	);
});

describe("prepareRequestBody - Alibaba Wan 2.7 image size", () => {
	async function prepareWanImageRequest(
		content: BaseMessage["content"],
		image_size: string,
	) {
		return (await prepareRequestBody(
			"alibaba",
			"wan-2-7-image-pro",
			null,
			"wan2.7-image-pro",
			[{ role: "user", content }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			{ image_size },
			undefined,
			true,
		)) as any;
	}

	test("forwards 4K for text-to-image", async () => {
		const body = await prepareWanImageRequest("A teapot", "4K");
		expect(body.parameters.size).toBe("4K");
	});

	const editContent: BaseMessage["content"] = [
		{ type: "text", text: "Make it blue" },
		{
			type: "image_url",
			image_url: { url: "https://example.com/teapot.png" },
		},
	];

	test.each(["4K", "4096x4096", "3000x2000", "3000X2000", "3000*2000"])(
		"rejects %s with an input image",
		async (size) => {
			await expect(prepareWanImageRequest(editContent, size)).rejects.toThrow(
				"Wan 2.7 image edits support at most 2K",
			);
		},
	);

	test.each(["2K", "2048x2048", "1536x1024"])(
		"forwards %s with an input image",
		async (size) => {
			const body = await prepareWanImageRequest(editContent, size);
			expect(body.parameters.size).toBe(size.replace("x", "*"));
		},
	);
});

describe("prepareRequestBody - Alibaba cache_control", () => {
	test("forwards cache_control: {type: 'ephemeral'} unchanged", async () => {
		const requestBody = (await prepareRequestBody(
			"alibaba",
			"qwen-plus",
			null,
			"qwen-plus",
			[
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "Cache this content.",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages[0].content[0].cache_control).toEqual({
			type: "ephemeral",
		});
	});

	test("strips ttl from cache_control because Alibaba only supports 5m", async () => {
		const requestBody = (await prepareRequestBody(
			"alibaba",
			"qwen-plus",
			null,
			"qwen-plus",
			[
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "Cache this content.",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "And this.",
							cache_control: { type: "ephemeral", ttl: "5m" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages[0].content[0].cache_control).toEqual({
			type: "ephemeral",
		});
		expect(requestBody.messages[1].content[0].cache_control).toEqual({
			type: "ephemeral",
		});
	});

	test("drops cache_control entirely when stripping ttl leaves an empty marker", async () => {
		const requestBody = (await prepareRequestBody(
			"alibaba",
			"qwen-plus",
			null,
			"qwen-plus",
			[
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "Caller forgot the type field.",
							cache_control: { ttl: "1h" } as any,
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect("cache_control" in requestBody.messages[0].content[0]).toBe(false);
	});
});

// Sibling to the Anthropic max_tokens regression tests above. Every provider
// gets the same three checks (caller-supplied, caller-omitted, reasoning) so
// we never silently regress to a stale fallback the way the Anthropic 1024
// default did (see PR #2289). Claude needs an explicit max_tokens on every
// platform; for other providers the omit path must leave the field undefined
// so the provider's own default wins.
describe("prepareRequestBody - max_tokens forwarding", () => {
	describe("aws-bedrock (Anthropic via Converse)", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.inferenceConfig?.maxTokens).toBe(32000);
		});

		test("falls back to model maxOutput when caller omits (no reasoning)", async () => {
			// Converse silently caps Claude at 4096 output tokens when maxTokens
			// is omitted.
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.inferenceConfig?.maxTokens).toBe(8192);
		});

		test("falls back to model maxOutput when caller omits with reasoning enabled", async () => {
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"high",
				true,
				false,
			)) as any;

			// claude-sonnet-4-5's aws-bedrock provider mapping declares maxOutput:
			// 8192. Falling back to a flat 1024 (the old historical Anthropic
			// default) silently truncates large reasoning + tool responses.
			expect(requestBody.inferenceConfig?.maxTokens).toBe(8192);
		});

		test("preserves caller max_tokens even when reasoning is enabled", async () => {
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"high",
				true,
				false,
			)) as any;

			expect(requestBody.inferenceConfig?.maxTokens).toBe(32000);
		});

		test("preserves max_tokens=0 instead of overwriting it", async () => {
			// Regression: the original `if (!inferenceConfig.maxTokens)` guard
			// silently rewrote a caller-supplied 0 to the fallback. The fix uses
			// `=== undefined`, so 0 survives the undefined branch and then gets
			// floored by the reasoning check on the way out.
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				0,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"high",
				true,
				false,
			)) as any;

			// thinking budget for "high" is 4000, floor is 5000. 0 is below the
			// floor, so it gets bumped to the reasoning floor — NOT silently
			// replaced by the model maxOutput.
			expect(requestBody.inferenceConfig?.maxTokens).toBe(5000);
		});

		test("drops messages whose content resolves to empty", async () => {
			// Bedrock's Converse API 400s on messages with an empty content array
			// ("The content field in the Message object at messages.N is empty"),
			// while the Anthropic API accepts empty assistant turns and the
			// Anthropic transform drops empty messages entirely. The Bedrock
			// builder must drop them too.
			const requestBody = (await prepareRequestBody(
				"aws-bedrock",
				"claude-sonnet-4-5",
				null,
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
				[
					{ role: "user", content: "say hi" },
					{ role: "assistant", content: "" },
					{ role: "user", content: [{ type: "text", text: "" }] as any },
					{ role: "assistant", content: [] as any },
					{ role: "assistant", content: "", tool_calls: [] },
					{ role: "user", content: "say hi again" },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.messages).toEqual([
				{ role: "user", content: [{ text: "say hi" }] },
				{ role: "user", content: [{ text: "say hi again" }] },
			]);
		});
	});

	describe("openai (Chat Completions)", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-4o-mini",
				null,
				"gpt-4o-mini",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-4o-mini",
				null,
				"gpt-4o-mini",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
			expect(requestBody.max_completion_tokens).toBeUndefined();
		});

		test("uses max_completion_tokens for gpt-5 family", async () => {
			// gpt-5 defaults to the Responses API, but the Chat Completions
			// branch still needs to translate max_tokens to max_completion_tokens
			// for callers who explicitly bypass the Responses API.
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // useResponsesApi
			)) as any;

			expect(requestBody.max_completion_tokens).toBe(32000);
			expect(requestBody.max_tokens).toBeUndefined();
		});

		test("strips reasoning_details from chat-completions messages", async () => {
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				[
					{ role: "user", content: "Hello!" },
					{
						role: "assistant",
						content: "Hi!",
						reasoning_details: [
							{
								type: "reasoning.encrypted",
								data: "gAAAA-blob",
								format: "openai-responses-v1",
							},
						],
					},
					{ role: "user", content: "Again" },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // useResponsesApi
			)) as any;

			expect(
				requestBody.messages.every(
					(m: any) => m.reasoning_details === undefined,
				),
			).toBe(true);
		});

		test("strips reasoning from replayed assistant turns on fireworks", async () => {
			const requestBody = (await prepareRequestBody(
				"fireworks",
				"accounts/fireworks/models/kimi-k3",
				null,
				"kimi-k3",
				[
					{ role: "user", content: "My name is Ada." },
					{
						role: "assistant",
						content: "Got it, Ada!",
						reasoning: "The user told me their name.",
					},
					{
						role: "assistant",
						content: "Anything else?",
						reasoning: "Dropped — Fireworks rejects this field.",
						reasoning_content:
							"Kept — a caller-supplied field we pass through.",
					},
					{ role: "user", content: "What is my name?" },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // useResponsesApi
			)) as any;

			expect(
				requestBody.messages.every((m: any) => m.reasoning === undefined),
			).toBe(true);
			expect(requestBody.messages[1].content).toBe("Got it, Ada!");
			// Stripping `reasoning` must not disturb a caller-supplied
			// `reasoning_content` on the same message.
			expect(requestBody.messages[2].content).toBe("Anything else?");
			expect(requestBody.messages[2].reasoning_content).toBe(
				"Kept — a caller-supplied field we pass through.",
			);
		});

		test("strips reasoning and reasoning_content on mistral", async () => {
			const requestBody = (await prepareRequestBody(
				"mistral",
				"zai-glm-5-3",
				null,
				"glm-5.3",
				[
					{ role: "user", content: "My name is Ada." },
					{
						role: "assistant",
						content: "Got it, Ada!",
						reasoning: "Dropped — Mistral rejects this field.",
						reasoning_content: "Dropped — Mistral rejects this one too.",
					},
					{ role: "user", content: "What is my name?" },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // useResponsesApi
			)) as any;

			expect(
				requestBody.messages.every(
					(m: any) =>
						m.reasoning === undefined && m.reasoning_content === undefined,
				),
			).toBe(true);
			expect(requestBody.messages[1].content).toBe("Got it, Ada!");
		});

		test.each([
			["openai", "deepseek-v4.1-flash", [" ", "Now Rome."], undefined],
			["novita", "deepseek-v4-flash", [" ", "Now Rome."], undefined],
			["deepseek", "deepseek-v4.1-flash", ["", "Now Rome."], undefined],
			["openai", "gpt-4o-mini", [undefined, undefined], "Now Rome."],
		] as const)(
			"backfills reasoning_content on tool turns only for DeepSeek V4: %s %s",
			async (provider, model, expected, reasoningLeft) => {
				// Airside carriers with an OpenAI chat-completions apiFormat reach
				// prepareRequestBody with the "openai" transport, so only the
				// canonical model id says the upstream is DeepSeek V4.
				const requestBody = (await prepareRequestBody(
					provider,
					model,
					null,
					model,
					[
						{ role: "user", content: "Weather in Paris, then Rome?" },
						{
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: {
										name: "get_weather",
										arguments: '{"city":"Paris"}',
									},
								},
							],
						},
						{ role: "tool", tool_call_id: "call_1", content: "sunny" },
						{
							role: "assistant",
							content: "",
							reasoning: "Now Rome.",
							tool_calls: [
								{
									id: "call_2",
									type: "function",
									function: {
										name: "get_weather",
										arguments: '{"city":"Rome"}',
									},
								},
							],
						},
						{ role: "tool", tool_call_id: "call_2", content: "rain" },
						{ role: "assistant", content: "Paris sunny, Rome rainy." },
						{ role: "user", content: "Thanks!" },
					],
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					false,
					20,
					null,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					false, // useResponsesApi
				)) as any;

				expect(
					[1, 3].map((i) => requestBody.messages[i].reasoning_content),
				).toEqual(expected);
				expect(requestBody.messages[5].reasoning_content).toBeUndefined();
				// Runware treats `reasoning` as an alias of `reasoning_content` and
				// rejects a message that carries both, so the backfill moves it.
				expect(requestBody.messages[3].reasoning).toBe(reasoningLeft);
			},
		);

		test("backfills reasoning_content on every assistant turn for Reflection Beam", async () => {
			// Beam's chat template rejects any earlier assistant turn without a
			// non-empty reasoning_content, tool call or not (verified 2026-11-16).
			const requestBody = (await prepareRequestBody(
				"together-ai",
				"beam-1.0-501b-a23b",
				null,
				"reflection/Beam-1.0-501B-A23B",
				[
					{ role: "user", content: "Hi" },
					{ role: "assistant", content: "Hello!" },
					{ role: "user", content: "Weather in Paris?" },
					{
						role: "assistant",
						content: "",
						reasoning: "Look it up.",
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"Paris"}',
								},
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "sunny" },
					{ role: "assistant", content: "Sunny.", reasoning_content: "" },
					{ role: "user", content: "Thanks!" },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false, // useResponsesApi
			)) as any;

			expect(
				[1, 3, 5].map((i) => requestBody.messages[i].reasoning_content),
			).toEqual([" ", "Look it up.", " "]);
			expect(requestBody.messages[3].reasoning).toBeUndefined();
			expect(requestBody.messages[0].reasoning_content).toBeUndefined();
		});
	});

	describe("openai (Responses API)", () => {
		test("forwards caller-supplied max_tokens to max_output_tokens", async () => {
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // useResponsesApi
			)) as any;

			expect(requestBody.max_output_tokens).toBe(32000);
		});

		test("leaves max_output_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // useResponsesApi
			)) as any;

			expect(requestBody.max_output_tokens).toBeUndefined();
		});

		test("passes image_url data URLs through to input_image unchanged", async () => {
			const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
			const requestBody = (await prepareRequestBody(
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				[
					{
						role: "user",
						content: [
							{ type: "text", text: "describe this" },
							{ type: "image_url", image_url: { url: dataUrl } },
						],
					},
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // useResponsesApi
			)) as any;

			const userItem = requestBody.input.find((i: any) => i.role === "user");
			expect(userItem.content).toContainEqual({
				type: "input_text",
				text: "describe this",
			});
			expect(userItem.content).toContainEqual({
				type: "input_image",
				image_url: dataUrl,
			});
		});

		const responsesArgs = (messages: any[]) =>
			[
				"openai",
				"gpt-5",
				null,
				"gpt-5",
				messages,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				false,
				20,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true, // useResponsesApi
			] as const;

		test("pairs tool result with preceding tool_call via explicit tool_call_id", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "user", content: "weather in Berlin?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_abc",
								type: "function",
								function: {
									name: "get_weather",
									arguments: JSON.stringify({ city: "Berlin" }),
								},
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "call_abc",
						content: JSON.stringify({ temperature: 17 }),
					},
				]),
			)) as any;

			const output = requestBody.input.find(
				(i: any) => i.type === "function_call_output",
			);
			expect(output).toEqual({
				type: "function_call_output",
				call_id: "call_abc",
				output: JSON.stringify({ temperature: 17 }),
			});
		});

		test("recovers call_id when a lone tool result omits tool_call_id", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "user", content: "weather in Berlin?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_abc",
								type: "function",
								function: {
									name: "get_weather",
									arguments: JSON.stringify({ city: "Berlin" }),
								},
							},
						],
					},
					{
						role: "tool",
						content: JSON.stringify({ temperature: 17 }),
					},
				]),
			)) as any;

			const output = requestBody.input.find(
				(i: any) => i.type === "function_call_output",
			);
			expect(output.call_id).toBe("call_abc");
		});

		test("matches legacy function-role results by unique name", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "user", content: "weather and time in Berlin?" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_weather",
								type: "function",
								function: { name: "get_weather", arguments: "{}" },
							},
							{
								id: "call_time",
								type: "function",
								function: { name: "get_time", arguments: "{}" },
							},
						],
					},
					// Legacy `function` role: no tool_call_id, only name. Matched by
					// unique name, so out-of-order results still resolve correctly.
					{
						role: "function",
						name: "get_time",
						content: JSON.stringify({ time: "20:52" }),
					},
					{
						role: "function",
						name: "get_weather",
						content: JSON.stringify({ temperature: 17 }),
					},
				]),
			)) as any;

			const outputs = requestBody.input.filter(
				(i: any) => i.type === "function_call_output",
			);
			expect(outputs).toEqual([
				{
					type: "function_call_output",
					call_id: "call_time",
					output: JSON.stringify({ time: "20:52" }),
				},
				{
					type: "function_call_output",
					call_id: "call_weather",
					output: JSON.stringify({ temperature: 17 }),
				},
			]);
		});

		test("throws when explicit tool_call_id matches no preceding call", async () => {
			await expect(
				prepareRequestBody(
					...responsesArgs([
						{ role: "user", content: "weather in Berlin?" },
						{
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_abc",
									type: "function",
									function: { name: "get_weather", arguments: "{}" },
								},
							],
						},
						{
							role: "tool",
							tool_call_id: "call_does_not_exist",
							content: JSON.stringify({ temperature: 17 }),
						},
					]),
				),
			).rejects.toBeInstanceOf(RequestError);
		});

		test("throws for ambiguous parallel results missing tool_call_id", async () => {
			await expect(
				prepareRequestBody(
					...responsesArgs([
						{ role: "user", content: "weather and time?" },
						{
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: { name: "get_weather", arguments: "{}" },
								},
								{
									id: "call_2",
									type: "function",
									function: { name: "get_time", arguments: "{}" },
								},
							],
						},
						// Two unmatched calls, no id, no name → ambiguous, must throw
						// rather than guess which call this output belongs to.
						{ role: "tool", content: JSON.stringify({ temperature: 17 }) },
					]),
				),
			).rejects.toBeInstanceOf(RequestError);
		});

		test("drops message `name` (Responses API rejects input[N].name)", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "system", content: "be terse", name: "system_helper" },
					{ role: "user", content: "hello", name: "alice" },
				]),
			)) as any;

			expect(requestBody.input.every((i: any) => i.name === undefined)).toBe(
				true,
			);
			expect(requestBody.input).toEqual([
				{ role: "system", content: [{ type: "input_text", text: "be terse" }] },
				{ role: "user", content: [{ type: "input_text", text: "hello" }] },
			]);
		});

		test("runs stateless and requests encrypted reasoning payloads", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([{ role: "user", content: "Hello!" }]),
			)) as any;

			expect(requestBody.store).toBe(false);
			expect(requestBody.include).toEqual(["reasoning.encrypted_content"]);
		});

		test("replays encrypted reasoning_details as reasoning input items", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "user", content: "weather in Berlin?" },
					{
						role: "assistant",
						content: "",
						reasoning_details: [
							{
								type: "reasoning.encrypted",
								data: "gAAAA-encrypted-blob",
								id: "rs_upstream",
								format: "openai-responses-v1",
								index: 0,
							},
						],
						tool_calls: [
							{
								id: "call_abc",
								type: "function",
								function: {
									name: "get_weather",
									arguments: JSON.stringify({ city: "Berlin" }),
								},
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "call_abc",
						content: JSON.stringify({ temperature: 17 }),
					},
				]),
			)) as any;

			const reasoningIndex = requestBody.input.findIndex(
				(i: any) => i.type === "reasoning",
			);
			const functionCallIndex = requestBody.input.findIndex(
				(i: any) => i.type === "function_call",
			);
			expect(reasoningIndex).toBeGreaterThan(-1);
			expect(reasoningIndex).toBeLessThan(functionCallIndex);
			expect(requestBody.input[reasoningIndex]).toEqual({
				type: "reasoning",
				id: "rs_upstream",
				summary: [],
				encrypted_content: "gAAAA-encrypted-blob",
			});
		});

		test("skips foreign-format reasoning_details entries", async () => {
			const requestBody = (await prepareRequestBody(
				...responsesArgs([
					{ role: "user", content: "hello" },
					{
						role: "assistant",
						content: "hi",
						reasoning_details: [
							{
								type: "reasoning.encrypted",
								data: "anthropic-blob",
								format: "anthropic-claude-v1",
							},
						],
					},
					{ role: "user", content: "again" },
				]),
			)) as any;

			expect(requestBody.input.some((i: any) => i.type === "reasoning")).toBe(
				false,
			);
		});
	});

	describe("google-ai-studio", () => {
		test("forwards caller-supplied max_tokens to maxOutputTokens (Gemini 2.x)", async () => {
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				"gemini-2.5-pro",
				null,
				"gemini-2.5-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				8192,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.generationConfig?.maxOutputTokens).toBe(8192);
		});

		test("leaves maxOutputTokens unset when caller omits (Gemini 2.x)", async () => {
			// Gemini 2.5+ has thinking enabled by default and counts thinking
			// tokens against maxOutputTokens. Setting a low default starves the
			// response. Leave it unset so the provider's own default wins.
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				"gemini-2.5-pro",
				null,
				"gemini-2.5-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.generationConfig?.maxOutputTokens).toBeUndefined();
		});

		test("preserves caller max_tokens when reasoning is enabled (Gemini 2.x)", async () => {
			const requestBody = (await prepareRequestBody(
				"google-ai-studio",
				"gemini-2.5-pro",
				null,
				"gemini-2.5-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				16000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"high",
				true,
				false,
			)) as any;

			expect(requestBody.generationConfig?.maxOutputTokens).toBe(16000);
		});
	});

	describe("google-vertex", () => {
		test("leaves maxOutputTokens unset on Gemini 2.x when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"google-vertex",
				"gemini-2.5-pro",
				null,
				"gemini-2.5-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.generationConfig?.maxOutputTokens).toBeUndefined();
		});
	});

	describe("groq", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"groq",
				"moonshotai/kimi-k2-instruct",
				null,
				"moonshotai/kimi-k2-instruct",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"groq",
				"moonshotai/kimi-k2-instruct",
				null,
				"moonshotai/kimi-k2-instruct",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});
	});

	describe("mistral", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"mistral",
				"mistral-large-latest",
				null,
				"mistral-large-latest",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"mistral",
				"mistral-large-latest",
				null,
				"mistral-large-latest",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});
	});

	describe("together-ai", () => {
		test("requests usage details for streams", async () => {
			const requestBody = (await prepareRequestBody(
				"together-ai",
				"kimi-k3",
				null,
				"moonshotai/Kimi-K3",
				[{ role: "user", content: "Hello!" }],
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				false,
			)) as { stream_options?: { include_usage: boolean } };

			expect(requestBody.stream_options).toEqual({ include_usage: true });
		});

		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"together-ai",
				"meta-llama/llama-3.3-70b-instruct",
				null,
				"meta-llama/llama-3.3-70b-instruct",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"together-ai",
				"meta-llama/llama-3.3-70b-instruct",
				null,
				"meta-llama/llama-3.3-70b-instruct",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});

		// Together AI takes graded tiers through `reasoning_effort` everywhere,
		// but disabling thinking differs per serving stack: the gpt-oss and Gemma
		// deployments take `reasoning_effort: "none"`, while the DeepSeek/MiniMax/
		// Kimi deployments only honour `thinking: { type: "disabled" }` and mark
		// themselves with `requiresDisableThinkingParam`. Verified live.
		const togetherReasoning = (
			model: string,
			externalId: string,
			reasoning_effort:
				| "none"
				| "minimal"
				| "low"
				| "medium"
				| "high"
				| "xhigh"
				| "max"
				| undefined,
		) =>
			prepareRequestBody(
				"together-ai",
				model,
				null,
				externalId,
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				reasoning_effort,
				true,
				false,
			) as Promise<any>;

		test("forwards reasoning_effort on validating routes", async () => {
			const requestBody = await togetherReasoning(
				"gpt-oss-120b",
				"openai/gpt-oss-120b",
				"high",
			);

			expect(requestBody.reasoning_effort).toBe("high");
			expect(requestBody.thinking).toBeUndefined();
		});

		test("forwards none as an effort on validating routes", async () => {
			const requestBody = await togetherReasoning(
				"gemma-4-31b-it",
				"google/gemma-4-31b-it",
				"none",
			);

			expect(requestBody.reasoning_effort).toBe("none");
			expect(requestBody.thinking).toBeUndefined();
		});

		test("drops none on routes that do not declare it", async () => {
			const requestBody = await togetherReasoning(
				"gpt-oss-120b",
				"openai/gpt-oss-120b",
				"none",
			);

			expect(requestBody.reasoning_effort).toBeUndefined();
			expect(requestBody.thinking).toBeUndefined();
		});

		test("maps none onto the thinking switch when the mapping needs it", async () => {
			const requestBody = await togetherReasoning(
				"deepseek-v4-pro",
				"deepseek-ai/DeepSeek-V4-Pro",
				"none",
			);

			expect(requestBody.thinking).toEqual({ type: "disabled" });
			expect(requestBody.reasoning_effort).toBeUndefined();
		});

		test("forwards graded tiers verbatim on thinking-switch routes", async () => {
			const requestBody = await togetherReasoning(
				"kimi-k3",
				"moonshotai/Kimi-K3",
				"high",
			);

			expect(requestBody.reasoning_effort).toBe("high");
			expect(requestBody.thinking).toBeUndefined();
		});

		test("sends no reasoning parameters when the caller omits effort", async () => {
			const requestBody = await togetherReasoning(
				"minimax-m3",
				"MiniMaxAI/MiniMax-M3",
				undefined,
			);

			expect(requestBody.reasoning_effort).toBeUndefined();
			expect(requestBody.thinking).toBeUndefined();
		});
	});

	describe("inference.net", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"inference.net",
				"meta-llama/llama-3.1-8b-instruct/fp-8",
				null,
				"meta-llama/llama-3.1-8b-instruct/fp-8",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"inference.net",
				"meta-llama/llama-3.1-8b-instruct/fp-8",
				null,
				"meta-llama/llama-3.1-8b-instruct/fp-8",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});
	});

	describe("cerebras", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"cerebras",
				"llama-3.3-70b",
				null,
				"llama-3.3-70b",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"cerebras",
				"llama-3.3-70b",
				null,
				"llama-3.3-70b",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});
	});

	describe("perplexity", () => {
		test("forwards caller-supplied max_tokens verbatim on the legacy Sonar path", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar-pro",
				null,
				"sonar-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
			expect(requestBody.messages).toEqual([
				{ role: "user", content: "Hello!" },
			]);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar-pro",
				null,
				"sonar-pro",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});

		test("builds an Agent API body for sonar", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar",
				null,
				"perplexity/sonar",
				[
					{ role: "system", content: "Be brief." },
					{ role: "user", content: "Hello!" },
				],
				true,
				0.3,
				32000,
				0.9,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.model).toBe("perplexity/sonar");
			expect(requestBody.messages).toBeUndefined();
			expect(requestBody.input).toEqual([
				{
					role: "system",
					content: [{ type: "input_text", text: "Be brief." }],
				},
				{
					role: "user",
					content: [{ type: "input_text", text: "Hello!" }],
				},
			]);
			// Sonar always searched; the Agent API only does when forced.
			expect(requestBody.tools).toEqual([{ type: "web_search" }]);
			expect(requestBody.tool_choice).toBe("required");
			expect(requestBody.stream).toBe(true);
			expect(requestBody.temperature).toBe(0.3);
			expect(requestBody.top_p).toBe(0.9);
			expect(requestBody.max_output_tokens).toBe(32000);
			expect(requestBody.max_tokens).toBeUndefined();
		});

		test("sends no forced search for GLM on the Agent API", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"glm-5.3-flash",
				null,
				"perplexity/glm-5.3-flash",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"max",
				true,
				false,
			)) as any;

			expect(requestBody.model).toBe("perplexity/glm-5.3-flash");
			expect(requestBody.tools).toBeUndefined();
			expect(requestBody.tool_choice).toBeUndefined();
			expect(requestBody.reasoning).toEqual({ effort: "max" });
		});

		test("omits reasoning for GLM on the Agent API without an effort", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"glm-5.3-flash",
				null,
				"perplexity/glm-5.3-flash",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				false,
			)) as any;

			expect(requestBody.tools).toBeUndefined();
			expect(requestBody.reasoning).toBeUndefined();
		});

		test("maps web search options onto the Agent web_search tool", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar",
				null,
				"perplexity/sonar",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					type: "web_search",
					max_uses: 7,
					search_context_size: "high",
					allowed_domains: ["nasa.gov"],
					blocked_domains: ["example.com"],
				},
			)) as any;

			expect(requestBody.tools).toEqual([
				{
					type: "web_search",
					max_results: 7,
					search_context_size: "high",
					filters: {
						search_domain_filter: ["nasa.gov", "-example.com"],
					},
				},
			]);
		});

		test("drops empty text parts and the messages left empty", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar",
				null,
				"perplexity/sonar",
				[
					{
						role: "user",
						content: [
							{ type: "text", text: "describe this" },
							{ type: "text", text: "" },
						],
					},
					{ role: "assistant", content: "   " },
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			// Perplexity 400s on an empty text part where chat/completions did not.
			expect(requestBody.input).toEqual([
				{
					role: "user",
					content: [{ type: "input_text", text: "describe this" }],
				},
			]);
		});

		test("maps json_schema response_format to text.format", async () => {
			const requestBody = (await prepareRequestBody(
				"perplexity",
				"sonar",
				null,
				"perplexity/sonar",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					type: "json_schema",
					json_schema: {
						name: "answer",
						strict: true,
						schema: {
							type: "object",
							properties: { answer: { type: "string" } },
						},
					},
				},
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.response_format).toBeUndefined();
			expect(requestBody.text).toEqual({
				format: {
					type: "json_schema",
					name: "answer",
					schema: {
						type: "object",
						properties: { answer: { type: "string" } },
					},
				},
			});
		});
	});

	describe("zai", () => {
		test("forwards caller-supplied max_tokens verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"zai",
				"glm-4.6",
				null,
				"glm-4.6",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32000,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBe(32000);
		});

		test("leaves max_tokens unset when caller omits", async () => {
			const requestBody = (await prepareRequestBody(
				"zai",
				"glm-4.6",
				null,
				"glm-4.6",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as any;

			expect(requestBody.max_tokens).toBeUndefined();
		});
	});

	describe("meta", () => {
		test.each([
			["meta", "muse-wonder-1.0"],
			["meta-contributor", "muse-spark-1.3-contributor"],
		] as const)(
			"raises max_tokens below 16 to 16 for %s",
			async (provider, model) => {
				const requestBody = (await prepareRequestBody(
					provider,
					model,
					null,
					model,
					[{ role: "user", content: "Hello!" }],
					false,
					undefined,
					1,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					false,
				)) as OpenAIResponsesRequestBody;

				expect(requestBody.max_output_tokens).toBe(16);
			},
		);

		test("forwards max_tokens of 16 or more verbatim", async () => {
			const requestBody = (await prepareRequestBody(
				"meta",
				"muse-wonder-1.0",
				null,
				"muse-wonder-1.0",
				[{ role: "user", content: "Hello!" }],
				false,
				undefined,
				32,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as OpenAIResponsesRequestBody;

			expect(requestBody.max_output_tokens).toBe(32);
		});
	});

	describe("quiver", () => {
		async function prepareArrow(
			messages: BaseMessage[],
			options: {
				maxTokens?: number;
				effort?: "low";
				imageConfig?: { image_size?: string; image_quality?: string };
			} = {},
		) {
			return (await prepareRequestBody(
				"quiver",
				"arrow-2.5",
				null,
				"arrow-2.5",
				messages,
				true, // stream
				undefined, // temperature
				options.maxTokens,
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				options.effort,
				true, // supportsReasoning
				false, // isProd
				undefined, // maxImageSizeMB
				undefined, // userPlan
				undefined, // sensitive_word_check
				options.imageConfig,
			)) as OpenAIResponsesRequestBody;
		}

		test("maps image quality to effort unless the caller set one", async () => {
			const messages: BaseMessage[] = [{ role: "user", content: "A cat" }];
			const effortFor = async (image_quality: string, effort?: "low") =>
				(
					await prepareArrow(messages, {
						effort,
						imageConfig: { image_quality },
					})
				).reasoning?.effort;

			expect(await effortFor("high")).toBe("high");
			expect(await effortFor("high", "low")).toBe("low");
			expect(await effortFor("auto")).toBeUndefined();
		});

		test("sends the image size as a canvas", async () => {
			const requestBody = await prepareArrow(
				[{ role: "user", content: "A cat" }],
				{ imageConfig: { image_size: "1536x1024" } },
			);

			expect(JSON.stringify(requestBody.input)).toContain("0 0 1536 1024");
		});

		test("sends a stateless Responses body without fields Arrow rejects", async () => {
			const requestBody = await prepareArrow(
				[{ role: "user", content: "A blue circle icon" }],
				{ maxTokens: 1 },
			);

			expect(requestBody).toEqual({
				model: "arrow-2.5",
				input: [
					{
						role: "user",
						content: [{ type: "input_text", text: "A blue circle icon" }],
					},
				],
				reasoning: { summary: "detailed" },
				store: false,
				stream: true,
				max_output_tokens: 16,
			});
		});

		test("maps a reference image and a follow-up edit", async () => {
			const image = "data:image/png;base64,iVBORw0KGgo=";
			const svg = '<svg viewBox="0 0 24 24"><circle r="10"/></svg>';
			const requestBody = await prepareArrow(
				[
					{
						role: "user",
						content: [
							{ type: "text", text: "Trace this" },
							{ type: "image_url", image_url: { url: image } },
						],
					},
					{ role: "assistant", content: svg },
					{ role: "user", content: "Make it green" },
				],
				{ effort: "low" },
			);

			expect(requestBody.reasoning?.effort).toBe("low");
			expect(requestBody.input).toEqual([
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Trace this" },
						expect.objectContaining({ type: "input_image", image_url: image }),
					],
				},
				expect.objectContaining({ role: "assistant" }),
				{
					role: "user",
					content: [{ type: "input_text", text: "Make it green" }],
				},
			]);
			expect(JSON.stringify(requestBody.input)).toContain("circle r=");
		});

		test("drops foreign encrypted reasoning but keeps the message phase", async () => {
			const reasoning_details = [
				{
					type: "reasoning.encrypted",
					id: "rs_1",
					data: "foreign",
					format: "openai-responses-v1",
				},
			];
			const requestBody = await prepareArrow([
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: "", reasoning_details },
				{
					role: "assistant",
					content: "Hello",
					phase: "final_answer",
					reasoning_details,
				},
				{ role: "user", content: "A blue circle icon" },
			]);

			expect(requestBody.input).toHaveLength(3);
			expect(requestBody.input[1]).toMatchObject({
				role: "assistant",
				phase: "final_answer",
			});
			expect(JSON.stringify(requestBody.input)).not.toContain("foreign");
		});
	});

	describe("Meta Muse on Vertex", () => {
		const vertexMapping = models
			.find((m) => m.id === "muse-wonder-1.0")!
			.providers.find((p) => p.providerId === "vertex-openai")!;

		async function prepareVertexMuse(reasoningEffort?: "low" | "max") {
			return (await prepareRequestBody(
				"openai", // transport of the openai-responses apiFormat
				"muse-wonder-1.0",
				"global",
				"muse-wonder-1.0",
				[{ role: "user", content: "Hello!" }],
				false, // stream
				undefined, // temperature
				8, // max_tokens
				undefined, // top_p
				undefined, // frequency_penalty
				undefined, // presence_penalty
				undefined, // response_format
				undefined, // tools
				undefined, // tool_choice
				reasoningEffort,
				true, // supportsReasoning
				false, // isProd
				20, // maxImageSizeMB
				null, // userPlan
				undefined, // sensitive_word_check
				undefined, // image_config
				undefined, // effort
				undefined, // imageGenerations
				undefined, // webSearchTool
				undefined, // reasoning_max_tokens
				true, // useResponsesApi
				undefined, // prompt_cache_key
				undefined, // prompt_cache_retention
				"auto", // providerCacheControlMode
				undefined, // n
				undefined, // service_tier
				undefined, // verbosity
				undefined, // prompt_cache_options
				undefined, // session_id
				undefined, // reasoning_context
				undefined, // safety_identifier
				vertexMapping,
			)) as OpenAIResponsesRequestBody;
		}

		test("sends the bare model id and lets Muse pick its own effort", async () => {
			const requestBody = await prepareVertexMuse();

			expect(requestBody.model).toBe("muse-wonder-1.0");
			expect(requestBody.reasoning?.effort).toBeUndefined();
			expect(requestBody.store).toBe(false);
			expect(requestBody.max_output_tokens).toBe(16);
			// Vertex routes cache hits on the key, as Meta's API does.
			expect(requestBody.prompt_cache_key).toEqual(expect.any(String));
		});

		test("forwards an explicit effort", async () => {
			const requestBody = await prepareVertexMuse("low");

			expect(requestBody.reasoning?.effort).toBe("low");
		});

		test("does not apply OpenAI's effort rule to an undeclared effort", async () => {
			expect(vertexMapping.reasoningEfforts).not.toContain("max");
			const requestBody = await prepareVertexMuse("max");

			expect(requestBody.reasoning?.effort).toBe("max");
		});
	});
});

describe("prepareRequestBody - upstream prompt_cache_key", () => {
	async function prepareCacheKeyRequest(
		provider: Parameters<typeof prepareRequestBody>[0],
		model: string,
		messages: Parameters<typeof prepareRequestBody>[4],
		opts: {
			promptCacheKey?: string;
			promptCacheRetention?: "in_memory" | "24h";
			sessionId?: string;
			providerCacheControlMode?: ProviderCacheControlMode;
		} = {},
	) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			messages,
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			opts.promptCacheKey,
			opts.promptCacheRetention,
			opts.providerCacheControlMode ?? "auto",
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			opts.sessionId,
		)) as {
			prompt_cache_key?: string;
			prompt_cache_retention?: string;
		};
	}

	const conversation = [
		{ role: "system" as const, content: "You are a coding agent." },
		{ role: "user" as const, content: "Fix the failing test." },
	];

	test("meta: derives a stable per-conversation key across turns", async () => {
		const firstTurn = await prepareCacheKeyRequest(
			"meta",
			"muse-spark-1.1",
			conversation,
		);
		const secondTurn = await prepareCacheKeyRequest("meta", "muse-spark-1.1", [
			...conversation,
			{ role: "assistant", content: "Reading the test file now." },
			{ role: "user", content: "It's in api.spec.ts." },
		]);

		expect(firstTurn.prompt_cache_key).toBeDefined();
		expect(firstTurn.prompt_cache_key).toBe(secondTurn.prompt_cache_key);
	});

	test("meta: derives different keys for different conversations", async () => {
		const a = await prepareCacheKeyRequest(
			"meta",
			"muse-spark-1.1",
			conversation,
		);
		const b = await prepareCacheKeyRequest("meta", "muse-spark-1.1", [
			{ role: "system", content: "You are a coding agent." },
			{ role: "user", content: "Refactor the auth module." },
		]);

		expect(a.prompt_cache_key).toBeDefined();
		expect(b.prompt_cache_key).toBeDefined();
		expect(a.prompt_cache_key).not.toBe(b.prompt_cache_key);
	});

	test("meta: caller-supplied prompt_cache_key wins over everything", async () => {
		const requestBody = await prepareCacheKeyRequest(
			"meta",
			"muse-spark-1.1",
			conversation,
			{ promptCacheKey: "caller-session-key", sessionId: "sess-123" },
		);

		expect(requestBody.prompt_cache_key).toBe(
			hashPromptCacheKey("caller-session-key"),
		);
	});

	test("meta: session id beats the conversation-derived key and is hashed", async () => {
		const sessionId = "session-uuid-abc-123";
		const withSession = await prepareCacheKeyRequest(
			"meta",
			"muse-spark-1.1",
			conversation,
			{ sessionId },
		);
		const withoutSession = await prepareCacheKeyRequest(
			"meta",
			"muse-spark-1.1",
			conversation,
		);

		expect(withSession.prompt_cache_key).toBe(hashSessionCacheKey(sessionId));
		expect(withSession.prompt_cache_key).not.toBe(
			withoutSession.prompt_cache_key,
		);
	});

	test("together-ai: derives a stable key per conversation", async () => {
		const firstTurn = await prepareCacheKeyRequest(
			"together-ai",
			"kimi-k3",
			conversation,
		);
		const secondTurn = await prepareCacheKeyRequest("together-ai", "kimi-k3", [
			...conversation,
			{ role: "assistant", content: "Which file?" },
			{ role: "user", content: "It's in api.spec.ts." },
		]);

		expect(firstTurn.prompt_cache_key).toHaveLength(32);
		expect(firstTurn.prompt_cache_key).toBe(secondTurn.prompt_cache_key);
	});

	test("together-ai: derived key stays stable after a user-only first turn", async () => {
		const firstUser = {
			role: "user" as const,
			content: "Fix the failing test.",
		};
		const firstTurn = await prepareCacheKeyRequest("together-ai", "kimi-k3", [
			firstUser,
		]);
		const secondTurn = await prepareCacheKeyRequest("together-ai", "kimi-k3", [
			firstUser,
			{ role: "assistant", content: "Which file?" },
			{ role: "user", content: "It's in api.spec.ts." },
		]);

		expect(firstTurn.prompt_cache_key).toBeDefined();
		expect(firstTurn.prompt_cache_key).toBe(secondTurn.prompt_cache_key);
	});

	test("together-ai: caller key, then session id, beat the derived key", async () => {
		const withCallerKey = await prepareCacheKeyRequest(
			"together-ai",
			"kimi-k3",
			conversation,
			{ promptCacheKey: "caller-session-key", sessionId: "sess-123" },
		);
		const withSession = await prepareCacheKeyRequest(
			"together-ai",
			"kimi-k3",
			conversation,
			{ sessionId: "sess-123" },
		);

		expect(withCallerKey.prompt_cache_key).toBe(
			hashPromptCacheKey("caller-session-key"),
		);
		expect(withSession.prompt_cache_key).toBe(hashSessionCacheKey("sess-123"));
	});

	test("openai responses API: uses hashed session id when no caller key", async () => {
		const sessionId = "session-uuid-abc-123";
		const requestBody = await prepareCacheKeyRequest(
			"openai",
			"gpt-5-mini",
			conversation,
			{ sessionId },
		);

		expect(requestBody.prompt_cache_key).toBe(hashSessionCacheKey(sessionId));
	});

	test("openai chat completions: uses hashed session id when no caller key", async () => {
		const sessionId = "session-uuid-abc-123";
		const requestBody = await prepareCacheKeyRequest(
			"openai",
			"gpt-4o-mini",
			conversation,
			{ sessionId },
		);

		expect(requestBody.prompt_cache_key).toBe(hashSessionCacheKey(sessionId));
	});

	test("azure responses API: uses hashed session id when no caller key", async () => {
		const sessionId = "session-uuid-abc-123";
		const requestBody = await prepareCacheKeyRequest(
			"azure",
			"gpt-5-mini",
			conversation,
			{ sessionId },
		);

		expect(requestBody.prompt_cache_key).toBe(hashSessionCacheKey(sessionId));
	});

	test("openai/azure: no key at all when neither caller key nor session id", async () => {
		const openai = await prepareCacheKeyRequest(
			"openai",
			"gpt-5-mini",
			conversation,
		);
		const azure = await prepareCacheKeyRequest(
			"azure",
			"gpt-5-mini",
			conversation,
		);

		expect(openai.prompt_cache_key).toBeUndefined();
		expect(azure.prompt_cache_key).toBeUndefined();
	});

	test("cache-off mode omits all upstream cache-routing keys", async () => {
		for (const [provider, model] of [
			["meta", "muse-spark-1.1"],
			["openai", "gpt-5-mini"],
			["openai", "gpt-4o-mini"],
			["azure", "gpt-5-mini"],
			["together-ai", "kimi-k3"],
		] as const) {
			const requestBody = await prepareCacheKeyRequest(
				provider,
				model,
				conversation,
				{
					promptCacheKey: "caller-session-key",
					promptCacheRetention: "in_memory",
					sessionId: "sess-123",
					providerCacheControlMode: "off",
				},
			);
			expect(requestBody.prompt_cache_key).toBeUndefined();
			expect(requestBody.prompt_cache_retention).toBeUndefined();
		}
	});

	test("sakana: never receives a prompt_cache_key", async () => {
		const requestBody = await prepareCacheKeyRequest(
			"sakana",
			"fugu-ultra",
			conversation,
			{ sessionId: "sess-123" },
		);

		expect(requestBody.prompt_cache_key).toBeUndefined();
	});

	test("raw session id never appears anywhere in the upstream body", async () => {
		const sessionId = "super-secret-session-uuid";
		for (const [provider, model] of [
			["meta", "muse-spark-1.1"],
			["openai", "gpt-5-mini"],
			["openai", "gpt-4o-mini"],
			["azure", "gpt-5-mini"],
			["together-ai", "kimi-k3"],
		] as const) {
			const requestBody = await prepareCacheKeyRequest(
				provider,
				model,
				conversation,
				{ sessionId },
			);
			expect(JSON.stringify(requestBody)).not.toContain(sessionId);
		}
	});

	test("hashSessionCacheKey is deterministic and does not contain the input", async () => {
		const a = hashSessionCacheKey("sess-1");
		expect(a).toBe(hashSessionCacheKey("sess-1"));
		expect(a).not.toBe(hashSessionCacheKey("sess-2"));
		expect(a).toHaveLength(32);
		expect(a).not.toContain("sess-1");
	});

	test("hashPromptCacheKey always hashes to a stable 32-char digest", () => {
		expect(hashPromptCacheKey("tenant-a")).toHaveLength(32);
		expect(hashPromptCacheKey("tenant-a")).toBe(hashPromptCacheKey("tenant-a"));
		expect(hashPromptCacheKey("tenant-a")).not.toBe(
			hashPromptCacheKey("tenant-b"),
		);
		expect(hashPromptCacheKey("tenant-a")).not.toContain("tenant-a");
	});

	test("openai chat completions: hashes the caller key within the 64-char limit", async () => {
		const requestBody = await prepareCacheKeyRequest(
			"openai",
			"gpt-4o-mini",
			conversation,
			{ promptCacheKey: "z".repeat(72) },
		);

		expect(requestBody.prompt_cache_key).toBe(
			hashPromptCacheKey("z".repeat(72)),
		);
		expect(requestBody.prompt_cache_key?.length).toBeLessThanOrEqual(64);
	});

	test("openai responses API: hashes the caller key within the 64-char limit", async () => {
		const requestBody = await prepareCacheKeyRequest(
			"openai",
			"gpt-5-mini",
			conversation,
			{ promptCacheKey: "z".repeat(72) },
		);

		expect(requestBody.prompt_cache_key).toBe(
			hashPromptCacheKey("z".repeat(72)),
		);
		expect(requestBody.prompt_cache_key?.length).toBeLessThanOrEqual(64);
	});
});

describe("prepareRequestBody - Xiaomi", () => {
	test("flattens tool message with array content (text + image) to plain string", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[
				{ role: "user", content: "describe this" },
				{
					role: "tool",
					tool_call_id: "call_1",
					content: [
						{ type: "text", text: "screenshot taken" },
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64,abc" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages).toHaveLength(3);
		expect(requestBody.messages[0].content).toBe("describe this");
		expect(requestBody.messages[1].role).toBe("tool");
		expect(requestBody.messages[1].content).toBe("screenshot taken");
		// The image moves to a user turn instead of being dropped.
		expect(requestBody.messages[2].role).toBe("user");
		expect(requestBody.messages[2].content).toContainEqual({
			type: "image_url",
			image_url: { url: "data:image/png;base64,abc" },
		});
	});

	test("leaves tool message with plain string content unchanged", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[
				{ role: "user", content: "What is the weather?" },
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "sunny, 22°C",
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages).toHaveLength(2);
		expect(requestBody.messages[1].content).toBe("sunny, 22°C");
	});

	test("leaves user message array content unchanged (images still work)", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "describe this image" },
						{
							type: "image_url",
							image_url: { url: "https://example.com/photo.jpg" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages).toHaveLength(1);
		expect(requestBody.messages[0].role).toBe("user");
		expect(Array.isArray(requestBody.messages[0].content)).toBe(true);
		expect(requestBody.messages[0].content).toHaveLength(2);
		expect(requestBody.messages[0].content[0]).toEqual({
			type: "text",
			text: "describe this image",
		});
		expect(requestBody.messages[0].content[1]).toEqual({
			type: "image_url",
			image_url: { url: "https://example.com/photo.jpg" },
		});
	});

	test("handles tool message with multiple text blocks", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[
				{
					role: "tool",
					tool_call_id: "call_1",
					content: [
						{ type: "text", text: "part one " },
						{ type: "text", text: "part two" },
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages[0].content).toBe("part one \npart two");
	});

	test("handles tool message with only images, no text (empty string)", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[
				{
					role: "tool",
					tool_call_id: "call_1",
					content: [
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64,abc" },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;

		expect(requestBody.messages[0].content).toBe(
			"The tool returned an image, attached in the next user message.",
		);
		expect(requestBody.messages[1].role).toBe("user");
		expect(requestBody.messages[1].content).toContainEqual({
			type: "image_url",
			image_url: { url: "data:image/png;base64,abc" },
		});
	});

	test("applies standard default params (stream_options, temperature, etc.)", async () => {
		const requestBody = (await prepareRequestBody(
			"xiaomi",
			"mimo-v2.6-flash",
			null,
			"mimo-v2.6-flash",
			[{ role: "user", content: "Hello" }],
			true,
			0.7,
			1024,
			0.9,
			0.5,
			0.5,
			{ type: "json_object" },
			undefined,
			undefined,
			"medium",
			false,
			false,
		)) as any;

		expect(requestBody.stream_options).toEqual({ include_usage: true });
		expect(requestBody.response_format).toEqual({ type: "json_object" });
		expect(requestBody.temperature).toBe(0.7);
		expect(requestBody.max_tokens).toBe(1024);
		expect(requestBody.top_p).toBe(0.9);
		expect(requestBody.frequency_penalty).toBe(0.5);
		expect(requestBody.presence_penalty).toBe(0.5);
		expect(requestBody.reasoning_effort).toBe("medium");
	});
});

describe("prepareRequestBody - Anthropic thinking disabled", () => {
	const tools = [
		{
			type: "function" as const,
			function: {
				name: "get_weather",
				parameters: {
					type: "object",
					properties: { city: { type: "string" } },
				},
			},
		},
	];

	async function prepare(options: {
		provider?:
			"anthropic" | "vertex-anthropic" | "azure-anthropic" | "aws-bedrock";
		model: string;
		reasoningEffort?: Parameters<typeof prepareRequestBody>[14];
		toolChoice?: Parameters<typeof prepareRequestBody>[13];
	}) {
		return (await prepareRequestBody(
			options.provider ?? "anthropic",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "What is the weather in Paris?" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			options.toolChoice ? tools : undefined,
			options.toolChoice,
			options.reasoningEffort,
			true, // supportsReasoning
			false, // isProd
		)) as any;
	}

	test.each([
		["anthropic", "claude-haiku-5-5"],
		["anthropic", "claude-sonnet-5"],
		["anthropic", "claude-sonnet-4-5"],
		["vertex-anthropic", "claude-sonnet-4-5"],
		["aws-bedrock", "claude-haiku-5-5"],
		["aws-bedrock", "claude-sonnet-5"],
	] as const)(
		"%s %s forwards none as thinking disabled",
		async (provider, model) => {
			const requestBody = await prepare({
				provider,
				model,
				reasoningEffort: "none",
			});

			expect(requestBody.thinking).toEqual({ type: "disabled" });
			expect(requestBody.output_config?.effort).toBeUndefined();
			expect(requestBody.reasoning_effort).toBeUndefined();
		},
	);

	test("keeps a forced tool choice with thinking disabled", async () => {
		const requestBody = await prepare({
			model: "claude-haiku-5-5",
			reasoningEffort: "none",
			toolChoice: { type: "function", function: { name: "get_weather" } },
		});

		expect(requestBody.thinking).toEqual({ type: "disabled" });
		expect(requestBody.tool_choice).toEqual({
			type: "tool",
			name: "get_weather",
		});
	});

	test("sends no thinking field when no effort is requested", async () => {
		const requestBody = await prepare({ model: "claude-haiku-5-5" });

		expect(requestBody.thinking).toBeUndefined();
	});

	test.each(["claude-sonnet-4-5"])(
		"aws-bedrock Converse %s forwards none as thinking disabled",
		async (model) => {
			const requestBody = await prepare({
				provider: "aws-bedrock",
				model,
				reasoningEffort: "none",
				toolChoice: { type: "function", function: { name: "get_weather" } },
			});

			expect(requestBody.additionalModelRequestFields?.thinking).toEqual({
				type: "disabled",
			});
			expect(
				requestBody.additionalModelRequestFields?.output_config,
			).toBeUndefined();
		},
	);

	test("aws-bedrock sends no thinking field when no effort is requested", async () => {
		const requestBody = await prepare({
			provider: "aws-bedrock",
			model: "claude-sonnet-4-5",
		});

		expect(requestBody.additionalModelRequestFields?.thinking).toBeUndefined();
	});
	describe("aws-bedrock forced tool choice", () => {
		test.each([
			["required", "required" as const, { any: {} } as Record<string, unknown>],
			[
				"a named function",
				{
					type: "function" as const,
					function: { name: "get_weather" },
				},
				{ tool: { name: "get_weather" } },
			],
		])(
			"forwards %s as toolConfig.toolChoice",
			async (_label, toolChoice, expected) => {
				for (const reasoningEffort of [undefined, "none"] as const) {
					const requestBody = await prepare({
						provider: "aws-bedrock",
						model: "claude-sonnet-4-5",
						reasoningEffort,
						toolChoice,
					});

					expect(requestBody.toolConfig.toolChoice).toEqual(expected);
					expect(requestBody.tool_choice).toBeUndefined();
				}
			},
		);

		test("keeps sonnet-5 forced tool choice on every provider", async () => {
			for (const provider of [
				"anthropic",
				"vertex-anthropic",
				"azure-anthropic",
				"aws-bedrock",
			] as const) {
				const requestBody = await prepare({
					provider,
					model: "claude-sonnet-5",
					toolChoice: "required",
				});
				expect(requestBody.tool_choice).toEqual({ type: "any" });
			}
		});

		test("leaves auto unset", async () => {
			const requestBody = await prepare({
				provider: "aws-bedrock",
				model: "claude-sonnet-4-5",
				toolChoice: "auto",
			});

			expect(requestBody.toolConfig.toolChoice).toBeUndefined();
		});

		test("stays on auto with budget thinking, which rejects forced tool use", async () => {
			const requestBody = await prepare({
				provider: "aws-bedrock",
				model: "claude-sonnet-4-5",
				reasoningEffort: "high",
				toolChoice: "required",
			});

			expect(requestBody.additionalModelRequestFields.thinking.type).toBe(
				"enabled",
			);
			expect(requestBody.toolConfig.toolChoice).toBeUndefined();
		});

		test("forwards forced tool choice to budget-era models without thinking", async () => {
			const requestBody = await prepare({
				provider: "aws-bedrock",
				model: "claude-sonnet-4-5",
				toolChoice: "required",
			});

			expect(requestBody.toolConfig.toolChoice).toEqual({ any: {} });
		});
	});

	// These models 400 on `thinking: { type: "disabled" }`: the 5.6 rows per
	// Anthropic's migration guides, the rest verified live.
	test.each([
		["anthropic", "claude-sonnet-5-6"],
		["azure-anthropic", "claude-sonnet-5-6"],
		["aws-bedrock", "claude-sonnet-5-6"],
		["vertex-anthropic", "claude-sonnet-5-6"],
		["anthropic", "claude-opus-5-6"],
		["azure-anthropic", "claude-opus-5-6"],
		["aws-bedrock", "claude-opus-5-6"],
		["vertex-anthropic", "claude-opus-5-6"],
		["anthropic", "claude-sonnet-5-5"],
		["anthropic", "claude-fable-5"],
		["anthropic", "claude-opus-5-5"],
		["azure-anthropic", "claude-opus-5-5"],
		["aws-bedrock", "claude-sonnet-5-5"],
		["aws-bedrock", "claude-fable-5-1"],
	] as const)(
		"%s %s never sends disabled to a model that cannot turn thinking off",
		async (provider, model) => {
			const requestBody = await prepare({
				provider,
				model,
				reasoningEffort: "none",
			});

			expect(requestBody.thinking).toBeUndefined();
			expect(
				requestBody.additionalModelRequestFields?.thinking,
			).toBeUndefined();
			expect(requestBody.output_config?.effort).toBeUndefined();
		},
	);
});

describe("prepareRequestBody - developer role normalization", () => {
	async function prepare(
		provider: string,
		model: string,
		region: string | null = null,
	) {
		return (await prepareRequestBody(
			provider,
			model,
			region,
			model,
			[
				{ role: "developer", content: "You are a helpful assistant." },
				{ role: "user", content: "Hello" },
			] as any,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
		)) as any;
	}

	test("rewrites developer to system for alibaba/glm-5.2 (supportsDeveloperRole: false)", async () => {
		const requestBody = await prepare("alibaba", "glm-5.2");
		expect(requestBody.messages[0].role).toBe("system");
		expect(requestBody.messages[1].role).toBe("user");
	});

	test("resolves the flag through region expansion for alibaba/glm-5.2 (singapore)", async () => {
		const requestBody = await prepare("alibaba", "glm-5.2", "singapore");
		expect(requestBody.messages[0].role).toBe("system");
		expect(requestBody.messages[1].role).toBe("user");
	});

	test("preserves developer role for a mapping that supports it (zai/glm-5.2)", async () => {
		const requestBody = await prepare("zai", "glm-5.2");
		expect(requestBody.messages[0].role).toBe("developer");
	});

	test("preserves developer role for OpenAI", async () => {
		const requestBody = await prepare("openai", "gpt-4o-mini");
		expect(requestBody.messages[0].role).toBe("developer");
	});

	test("rewrites developer to system for deepseek/deepseek-v4-pro", async () => {
		const requestBody = await prepare("deepseek", "deepseek-v4-pro");
		expect(requestBody.messages[0].role).toBe("system");
		expect(requestBody.messages[0].content).toBe(
			"You are a helpful assistant.",
		);
		expect(requestBody.messages[1].role).toBe("user");
	});

	test("rewrites developer to system for deepseek/deepseek-v4-flash", async () => {
		const requestBody = await prepare("deepseek", "deepseek-v4-flash");
		expect(requestBody.messages[0].role).toBe("system");
		expect(requestBody.messages[1].role).toBe("user");
	});

	// These deployments answer 400 to `developer`, so it must arrive as `system`.
	test.each([
		["alibaba", "qwen3.5-122b-a10b"],
		["alibaba", "qwen4-max"],
		["tencent", "kimi-k2.6"],
	] as const)(
		"rewrites developer to system for %s/%s",
		async (provider, model) => {
			const requestBody = await prepare(provider, model);
			expect(requestBody.messages[0].role).toBe("system");
			expect(requestBody.messages[1].role).toBe("user");
		},
	);

	// DeepInfra's schema for this model lists no `developer` role.
	test("rewrites developer to system for deepinfra/hy4.1-flash", async () => {
		const requestBody = await prepare("deepinfra", "hy4.1-flash");
		expect(requestBody.messages[0].role).toBe("system");
	});

	test("preserves developer role for another deepseek-v4-pro provider (deepinfra)", async () => {
		const requestBody = await prepare("deepinfra", "deepseek-v4-pro");
		expect(requestBody.messages[0].role).toBe("developer");
	});
});

describe("prepareRequestBody - Sakana Fugu reasoning effort", () => {
	async function prepare(
		reasoning_effort:
			| "none"
			| "minimal"
			| "low"
			| "medium"
			| "high"
			| "xhigh"
			| "max"
			| undefined,
		stream: boolean,
	) {
		return (await prepareRequestBody(
			"sakana",
			"fugu-ultra",
			null,
			"fugu-ultra",
			[{ role: "user", content: "Hello" }] as any,
			stream,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			reasoning_effort,
			true,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			// useResponsesApi mirrors the endpoint choice: Responses when
			// non-streaming, Chat Completions when streaming.
			!stream,
		)) as any;
	}

	describe("Responses API (non-streaming)", () => {
		test("forwards max unchanged as its own tier", async () => {
			const requestBody = await prepare("max", false);
			expect(requestBody.reasoning.effort).toBe("max");
		});

		test("forwards xhigh unchanged", async () => {
			const requestBody = await prepare("xhigh", false);
			expect(requestBody.reasoning.effort).toBe("xhigh");
		});

		test.each(["none", "minimal", "low", "medium", "high"] as const)(
			"collapses %s onto high",
			async (effort) => {
				const requestBody = await prepare(effort, false);
				expect(requestBody.reasoning.effort).toBe("high");
			},
		);
	});

	describe("Chat Completions (streaming)", () => {
		test("forwards max unchanged as its own tier", async () => {
			const requestBody = await prepare("max", true);
			expect(requestBody.reasoning_effort).toBe("max");
		});

		test("forwards xhigh unchanged", async () => {
			const requestBody = await prepare("xhigh", true);
			expect(requestBody.reasoning_effort).toBe("xhigh");
		});

		test.each(["minimal", "low", "medium", "high"] as const)(
			"collapses %s onto high",
			async (effort) => {
				const requestBody = await prepare(effort, true);
				expect(requestBody.reasoning_effort).toBe("high");
			},
		);

		// "none" is stripped before the provider switch (the mapping does not
		// declare it), so nothing is sent and Fugu applies its own Chat
		// Completions default, which is "high".
		test("omits reasoning_effort entirely for none", async () => {
			const requestBody = await prepare("none", true);
			expect(requestBody.reasoning_effort).toBeUndefined();
		});
	});

	test("both API surfaces agree on every declared tier", async () => {
		for (const effort of ["high", "xhigh", "max"] as const) {
			const responses = await prepare(effort, false);
			const chat = await prepare(effort, true);
			expect(responses.reasoning.effort).toBe(chat.reasoning_effort);
			expect(responses.reasoning.effort).toBe(effort);
		}
	});
});

describe("prepareRequestBody - DashScope web search", () => {
	const prepare = (provider: string, model: string, webSearchTool?: any) =>
		prepareRequestBody(
			provider as any,
			model,
			null,
			model,
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			webSearchTool,
		) as Promise<any>;

	test.each(["alibaba"])(
		"%s pairs enable_search with forced_search when forced",
		async (provider) => {
			const requestBody = await prepare(provider, "qwen3.8-max", {
				type: "web_search",
				forced: true,
			});

			// enable_search alone is a hint the model ignores; forced_search is what
			// actually retrieves, so the two must always travel together.
			expect(requestBody.enable_search).toBe(true);
			expect(requestBody.search_options).toEqual({ forced_search: true });
		},
	);

	test.each(["alibaba"])("%s omits search_strategy", async (provider) => {
		const requestBody = await prepare(provider, "qwen3.8-max", {
			type: "web_search",
			forced: true,
		});

		// The Qwen max models 400 on the documented "agent" policy.
		expect(requestBody.search_options.search_strategy).toBeUndefined();
	});

	test.each(["alibaba"])(
		"%s sends no search params for a merely offered tool",
		async (provider) => {
			// A chat client that leaves a web search toggle on attaches the tool to
			// every turn. Forcing there would search and bill on each one, so an
			// unforced tool must send nothing — routing keeps these mappings out of
			// such a request in the first place.
			const requestBody = await prepare(provider, "qwen3.8-max", {
				type: "web_search",
			});

			expect(requestBody.enable_search).toBeUndefined();
			expect(requestBody.search_options).toBeUndefined();
		},
	);

	test("openai forwards a forced search on the Responses API", async () => {
		const requestBody = await prepare("openai", "gpt-5", {
			type: "web_search",
			forced: true,
		});

		// OpenAI takes the gateway's own directive verbatim here. Verified live:
		// "What is 2+2?" yields no web_search_call without it, one with it.
		expect(requestBody.tool_choice).toEqual({ type: "web_search" });
		expect(requestBody.tools).toContainEqual({ type: "web_search" });
	});

	test("aws-mantle forces a search with required", async () => {
		const requestBody = (await prepareRequestBody(
			"aws-mantle",
			"gpt-5.6-luna",
			"us-east-1",
			"openai.gpt-5.6-luna",
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			{ type: "web_search", forced: true },
		)) as any;

		// Mantle 400s on `{type: "web_search"}`: "Tool choice 'web_search' is
		// not supported".
		expect(requestBody.tool_choice).toBe("required");
		expect(requestBody.tools).toEqual([{ type: "web_search" }]);
	});

	test("openai leaves an offered search to the model", async () => {
		const requestBody = await prepare("openai", "gpt-5", {
			type: "web_search",
		});

		expect(requestBody.tool_choice).toBeUndefined();
		expect(requestBody.tools).toContainEqual({ type: "web_search" });
	});

	test.each(["alibaba"])(
		"%s sends no search params without a web_search tool",
		async (provider) => {
			const requestBody = await prepare(provider, "qwen3.8-max");

			expect(requestBody.enable_search).toBeUndefined();
			expect(requestBody.search_options).toBeUndefined();
		},
	);
});

describe("prepareRequestBody - cache-only web search", () => {
	const cachedOnly = {
		type: "web_search",
		external_web_access: false,
	} as const;
	const prepare = (
		provider: string,
		model: string,
		useResponsesApi?: boolean,
		webSearchTool: WebSearchTool = cachedOnly,
	) =>
		prepareRequestBody(
			provider as any,
			model,
			null,
			model,
			[{ role: "user", content: "hi" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			webSearchTool,
			undefined,
			useResponsesApi,
		) as Promise<any>;

	test("openai forwards external_web_access on the Responses API", async () => {
		const requestBody = await prepare("openai", "gpt-5");

		expect(requestBody.tools).toEqual([
			{ type: "web_search", external_web_access: false },
		]);
	});

	test("openai drops it on Chat Completions, which has no cache-only mode", async () => {
		const requestBody = await prepare("openai", "gpt-5", false);

		expect(requestBody.tools).toBeUndefined();
		expect(requestBody.web_search_options).toBeUndefined();
	});

	test.each([
		["azure", "gpt-5"],
		["anthropic", "claude-sonnet-4-6"],
		["google-ai-studio", "gemini-2.5-flash"],
	])(
		"%s drops it instead of running a live search",
		async (provider, model) => {
			const requestBody = await prepare(provider, model);

			expect(JSON.stringify(requestBody)).not.toMatch(
				/web_search|googleSearch|google_search/,
			);
		},
	);

	test("openai asks for every source a live search read", async () => {
		const requestBody = await prepare("openai", "gpt-5", undefined, {
			type: "web_search",
		});

		expect(requestBody.include).toContain("web_search_call.action.sources");
	});

	test("azure keeps the default include", async () => {
		const requestBody = await prepare("azure", "gpt-5", undefined, {
			type: "web_search",
		});

		expect(requestBody.include ?? []).not.toContain(
			"web_search_call.action.sources",
		);
	});

	test("zai asks for its search results", async () => {
		const requestBody = await prepare("zai", "glm-5", undefined, {
			type: "web_search",
		});

		expect(requestBody.tools).toEqual([
			{
				type: "web_search",
				web_search: {
					enable: true,
					search_engine: "search-prime",
					search_result: true,
				},
			},
		]);
	});

	test("live search is unchanged on a provider without cache-only mode", async () => {
		const requestBody = await prepare(
			"anthropic",
			"claude-sonnet-4-6",
			undefined,
			{
				type: "web_search",
				external_web_access: true,
			},
		);

		expect(JSON.stringify(requestBody.tools)).toContain("web_search");
	});
});

describe("prepareRequestBody - declared web search format", () => {
	const prepare = (
		provider: string,
		webSearchTool: any,
		webSearchFormat?: "web_search_options" | "web_search_tool",
		tools?: unknown[],
	) => {
		const args: unknown[] = [
			provider,
			"qwen3.8-max",
			null,
			"qwen3.8-max",
			[{ role: "user", content: "hi" }],
			false,
		];
		args[12] = tools;
		args[23] = webSearchTool;
		args[25] = false;
		args[40] = webSearchFormat;
		return (prepareRequestBody as (...a: unknown[]) => Promise<any>)(...args);
	};

	test.each(["openai", "custom"])(
		"%s sends the tool shape, forcing with required",
		async (provider) => {
			const body = await prepare(
				provider,
				{ type: "web_search", search_context_size: "low", forced: true },
				"web_search_tool",
			);
			expect(body.tools).toEqual([
				{ type: "web_search", search_context_size: "low" },
			]);
			expect(body.tool_choice).toBe("required");
			expect(body.enable_search).toBeUndefined();
			expect(body.web_search_options).toBeUndefined();
		},
	);

	test.each(["openai", "custom"])(
		"%s sends web_search_options for an offered search",
		async (provider) => {
			const body = await prepare(
				provider,
				{ type: "web_search" },
				"web_search_options",
			);
			expect(body.web_search_options).toEqual({});
			expect(body.tools).toBeUndefined();
			expect(body.tool_choice).toBeUndefined();
		},
	);

	test.each(["openai", "custom"])(
		"%s leaves a forced search to the model next to function tools",
		async (provider) => {
			const fn = {
				type: "function",
				function: {
					name: "get_weather",
					parameters: { type: "object", properties: {} },
				},
			};
			const body = await prepare(
				provider,
				{ type: "web_search", forced: true },
				"web_search_tool",
				[fn],
			);
			// "required" could be met by calling get_weather instead of searching.
			expect(body.tools).toEqual([
				expect.objectContaining({ type: "function" }),
				{ type: "web_search" },
			]);
			expect(body.tool_choice).toBeUndefined();
		},
	);

	test("sends nothing without a web search tool", async () => {
		const body = await prepare("custom", undefined, "web_search_tool");
		expect(body.tools).toBeUndefined();
		expect(body.web_search_options).toBeUndefined();
	});

	test.each(["zai", "alibaba", "moonshot", "together-ai"])(
		"%s sends only the declared shape",
		async (provider) => {
			const body = await prepare(
				provider,
				{ type: "web_search", forced: true },
				"web_search_tool",
			);
			expect(body.tools).toEqual([{ type: "web_search" }]);
			expect(body.tool_choice).toBe("required");
			expect(body.enable_search).toBeUndefined();
			expect(body.search_options).toBeUndefined();
		},
	);

	test("leaves alibaba's DashScope translation alone", async () => {
		const body = await prepare("alibaba", {
			type: "web_search",
			forced: true,
		});
		expect(body.enable_search).toBe(true);
		expect(body.search_options).toEqual({ forced_search: true });
	});
});

describe("prepareRequestBody - forced Anthropic web search", () => {
	const prepare = (
		provider: string,
		model: string,
		webSearchTool: unknown,
		reasoningMaxTokens?: number,
	) => {
		const args: unknown[] = [
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "hi" }],
			false,
		];
		args[15] = reasoningMaxTokens !== undefined;
		args[23] = webSearchTool;
		args[24] = reasoningMaxTokens;
		return (prepareRequestBody as (...a: unknown[]) => Promise<any>)(...args);
	};

	test.each(["anthropic", "vertex-anthropic", "azure-anthropic"])(
		"%s forces the server tool",
		async (provider) => {
			const body = await prepare(provider, "claude-sonnet-5", {
				type: "web_search",
				forced: true,
			});
			expect(body.tools).toEqual([
				{ type: "web_search_20250305", name: "web_search" },
			]);
			expect(body.tool_choice).toEqual({ type: "tool", name: "web_search" });
		},
	);

	test("does not force on a model without forced tool choice", async () => {
		const body = await prepare("anthropic", "claude-fable-5-2", {
			type: "web_search",
			forced: true,
		});
		expect(body.tool_choice).toBeUndefined();
	});

	test("leaves an offered search to the model", async () => {
		const body = await prepare("anthropic", "claude-sonnet-5", {
			type: "web_search",
		});
		expect(body.tool_choice).toBeUndefined();
	});

	test("does not force under budgeted thinking, which rejects it", async () => {
		const body = await prepare(
			"anthropic",
			"claude-sonnet-4-5",
			{ type: "web_search", forced: true },
			2048,
		);
		expect(body.thinking).toMatchObject({ type: "enabled" });
		expect(body.tool_choice).toBeUndefined();
	});
});

describe("prepareRequestBody - tool_choice with thinking disabled", () => {
	const tools = [
		{
			type: "function" as const,
			function: {
				name: "get_weather",
				parameters: {
					type: "object",
					properties: { city: { type: "string" } },
				},
			},
		},
	];

	async function prepare(options: {
		model: string;
		toolChoice: Parameters<typeof prepareRequestBody>[13];
		reasoningEffort?: Parameters<typeof prepareRequestBody>[14];
	}) {
		return await prepareRequestBody(
			"canopywave",
			options.model,
			null,
			options.model,
			[{ role: "user", content: "What is the weather in Paris?" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			tools,
			options.toolChoice,
			options.reasoningEffort,
			true, // supportsReasoning
		);
	}

	test.each(["deepseek-v4-pro", "deepseek-v4-flash"])(
		"%s coerces required to auto while thinking is on",
		async (model) => {
			const requestBody = await prepare({ model, toolChoice: "required" });

			expect(requestBody).toMatchObject({ tool_choice: "auto" });
		},
	);

	test.each(["deepseek-v4-pro", "deepseek-v4-flash"])(
		"%s keeps required when thinking is disabled",
		async (model) => {
			// CanopyWave's DeepSeek V4 deployments accept "required" and named
			// functions only with thinking off, so the mapping's extra modes apply
			// exactly for reasoning_effort "none".
			const requestBody = await prepare({
				model,
				toolChoice: "required",
				reasoningEffort: "none",
			});

			expect(requestBody).toMatchObject({
				reasoning_effort: "none",
				tool_choice: "required",
			});
		},
	);

	test.each(["deepseek-v4-pro", "deepseek-v4-flash"])(
		"%s keeps a named function when thinking is disabled",
		async (model) => {
			const requestBody = await prepare({
				model,
				toolChoice: { type: "function", function: { name: "get_weather" } },
				reasoningEffort: "none",
			});

			expect(requestBody).toMatchObject({
				tool_choice: {
					type: "function",
					function: { name: "get_weather" },
				},
			});
		},
	);

	test("coerces required to auto with a non-none effort", async () => {
		const requestBody = await prepare({
			model: "deepseek-v4-flash",
			toolChoice: "required",
			reasoningEffort: "low",
		});

		expect(requestBody).toMatchObject({ tool_choice: "auto" });
	});

	test("does not widen a mapping without the thinking-disabled opt-in", async () => {
		// novita/deepseek-v4-flash rejects "required" regardless of thinking, so
		// its coercion must survive a thinking-disabled request.
		const requestBody = await prepareRequestBody(
			"novita",
			"deepseek-v4-flash",
			null,
			"deepseek-v4-flash",
			[{ role: "user", content: "What is the weather in Paris?" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			tools,
			"required",
			"none",
			true,
		);

		expect(requestBody).toMatchObject({ tool_choice: "auto" });
	});

	test("matches routing when supportedParameters omits tool_choice", async () => {
		const requestBody = await prepareRequestBody(
			"deepseek",
			"deepseek-v4-flash",
			null,
			"deepseek-v4-flash",
			[{ role: "user", content: "What is the weather in Paris?" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			tools,
			"required",
			"none",
			true,
		);

		expect(requestBody).toMatchObject({ tool_choice: "auto" });
	});
});

describe("prepareRequestBody - alibaba forced tool use", () => {
	const tools = [
		{
			type: "function" as const,
			function: {
				name: "get_weather",
				parameters: {
					type: "object",
					properties: { city: { type: "string" } },
				},
			},
		},
	];

	const prepare = (model: string, region: string | null) =>
		prepareRequestBody(
			"alibaba",
			model,
			region,
			model,
			[{ role: "user", content: "What is the weather in Paris?" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			tools,
			"required",
			undefined, // reasoning_effort
			true, // supportsReasoning
		) as Promise<any>;

	test.each([null, "singapore", "cn-beijing", "eu-frankfurt"])(
		"keeps thinking on for glm-5.3 in region %s",
		async (region) => {
			// glm-5.3 rejects enable_thinking: false outright, so the always-thinking
			// mapping must be resolved through region expansion too.
			const requestBody = await prepare("glm-5.3", region);

			expect(requestBody.enable_thinking).toBeUndefined();
			expect(requestBody.tool_choice).toBe("required");
		},
	);

	test.each([null, "singapore", "cn-beijing"])(
		"still disables thinking for a non-reasoning mapping in region %s",
		async (region) => {
			const requestBody = await prepare("qwen-max", region);

			expect(requestBody.enable_thinking).toBe(false);
		},
	);
});

describe("prepareRequestBody - empty text parts", () => {
	test.each([
		["baidu", "kimi-k3", "qianfan-vl-v1"],
		["moonshot", "kimi-k3.2-flash", "kimi-k3.2-flash"],
		["sakana", "sakana-namazu", "sakana-namazu-v1.0"],
	] as const)(
		"drops empty text parts for %s/%s",
		async (provider, model, externalId) => {
			const requestBody = (await prepareRequestBody(
				provider,
				model,
				null,
				externalId,
				[
					{
						role: "user",
						content: [
							{ type: "text", text: "describe this" },
							{ type: "text", text: "" },
						],
					},
				],
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
			)) as { messages: { content: unknown }[] };

			expect(requestBody.messages[0].content).toEqual([
				{ type: "text", text: "describe this" },
			]);
		},
	);
});

describe("prepareRequestBody - fal image generation", () => {
	async function prepareFalImageRequest(
		model: string,
		externalId: string,
		imageConfig?: {
			image_size?: string;
			aspect_ratio?: string;
			n?: number;
			seed?: number;
			output_format?: string;
		},
	) {
		return (await prepareRequestBody(
			"fal-ai",
			model,
			null,
			externalId,
			[
				{ role: "user", content: "An earlier prompt" },
				{ role: "assistant", content: "Image generated" },
				{
					role: "user",
					content: [{ type: "text", text: "A lighthouse at dusk" }],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			imageConfig,
			undefined,
			true,
		)) as any;
	}

	test("sends the prompt with an explicit size, count, format and seed", async () => {
		expect(
			await prepareFalImageRequest(
				"flux-2-klein-4b",
				"fal-ai/flux-2/klein/4b",
				{
					image_size: "1536x1024",
					n: 2,
					seed: 7,
					output_format: "webp",
				},
			),
		).toEqual({
			prompt: "A lighthouse at dusk",
			image_size: { width: 1536, height: 1024 },
			num_images: 2,
			output_format: "webp",
			seed: 7,
		});
	});

	test("defaults to the 1024x1024 tier the catalogue bills without a size", async () => {
		expect(
			await prepareFalImageRequest("z-image-turbo", "fal-ai/z-image/turbo"),
		).toEqual({
			prompt: "A lighthouse at dusk",
			image_size: { width: 1024, height: 1024 },
		});
	});

	test.each([
		["recraft-v4.1-flash", "recraft/v4.1/flash/text-to-image"],
		["recraft-v4.1-flash-v2", "recraft/v4.1/flash/v2/text-to-image"],
	])("omits parameters Recraft does not accept for %s", async (model, id) => {
		expect(
			await prepareFalImageRequest(model, id, {
				image_size: "1024x1536",
				n: 2,
				seed: 7,
				output_format: "png",
			}),
		).toEqual({
			prompt: "A lighthouse at dusk",
			image_size: { width: 1024, height: 1536 },
		});
	});

	test("rejects sizes without a catalogue price", async () => {
		await expect(
			prepareFalImageRequest(
				"flux-3-klein",
				"blackforestlabs/flux-3/klein/text-to-image",
				{
					image_size: "4096x4096",
				},
			),
		).rejects.toBeInstanceOf(RequestError);
	});

	test("sends FLUX 3.1 Image a resolution tier and aspect ratio", async () => {
		const externalId = "blackforestlabs/flux-3.1/text-to-image";
		expect(
			await prepareFalImageRequest("flux-3.1-image", externalId, {
				image_size: "2K",
				aspect_ratio: "16:9",
				n: 1,
				seed: 7,
				output_format: "png",
			}),
		).toEqual({
			prompt: "A lighthouse at dusk",
			resolution: "2k",
			aspect_ratio: "16:9",
			output_format: "png",
		});
		expect(await prepareFalImageRequest("flux-3.1-image", externalId)).toEqual({
			prompt: "A lighthouse at dusk",
			resolution: "1k",
		});
		expect(
			await prepareFalImageRequest("flux-3.1-image", externalId, {
				image_size: "auto",
			}),
		).toEqual({ prompt: "A lighthouse at dusk", resolution: "1k" });
		expect(
			await prepareFalImageRequest("flux-3.1-image", externalId, {
				image_size: "4096x4096",
				output_format: "webp",
			}),
		).toEqual({ prompt: "A lighthouse at dusk", resolution: "4k" });
		// The Images API derives "3840:2160" from a 3840x2160 size.
		expect(
			await prepareFalImageRequest("flux-3.1-image", externalId, {
				image_size: "3840x2160",
				aspect_ratio: "3840:2160",
			}),
		).toEqual({
			prompt: "A lighthouse at dusk",
			resolution: "2k",
			aspect_ratio: "16:9",
		});
	});

	test("rejects FLUX 3.1 Image sizes and ratios it does not accept", async () => {
		const externalId = "blackforestlabs/flux-3.1/text-to-image";
		await expect(
			prepareFalImageRequest("flux-3.1-image", externalId, {
				image_size: "8K",
			}),
		).rejects.toBeInstanceOf(RequestError);
		await expect(
			prepareFalImageRequest("flux-3.1-image", externalId, {
				aspect_ratio: "1:4",
			}),
		).rejects.toBeInstanceOf(RequestError);
		// One image per request: a larger n would be billed but not returned.
		await expect(
			prepareFalImageRequest("flux-3.1-image", externalId, { n: 2 }),
		).rejects.toBeInstanceOf(RequestError);
	});
});

describe("mapFalImageResolution", () => {
	test.each([
		["1k", "1K"],
		["4K", "4K"],
		["1024x1024", "1K"],
		["1536x1024", "1K"],
		["2048x2048", "2K"],
		["3840x2160", "2K"],
		["4096x4096", "4K"],
		["8K", undefined],
		["auto", undefined],
	])("maps %s to %s", (size, tier) => {
		expect(mapFalImageResolution(size)).toBe(tier);
	});
});

describe("prepareRequestBody - bytedance prompt caching", () => {
	async function prepare(provider: "bytedance" | "deepinfra", model: string) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "Hello!" }],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			false,
			20,
			null,
		)) as any;
	}

	test("opts in on a bytedance mapping that prices cached input", async () => {
		const requestBody = await prepare("bytedance", "seed-2-0-lite-260428");
		expect(requestBody.caching).toEqual({ type: "enabled" });
	});

	test("leaves other providers untouched", async () => {
		const requestBody = await prepare("deepinfra", "granite-4.2-8b");
		expect(requestBody.caching).toBeUndefined();
	});
});

describe("prepareRequestBody - parallel_tool_calls", () => {
	const weatherTool = {
		type: "function" as const,
		function: {
			name: "get_weather",
			description: "Get the weather",
			parameters: {
				type: "object",
				properties: { city: { type: "string" } },
				required: ["city"],
			},
		},
	};

	async function prepare(
		provider: Parameters<typeof prepareRequestBody>[0],
		model: string,
		opts: {
			parallel_tool_calls?: boolean;
			tools?: (typeof weatherTool)[];
			tool_choice?: Parameters<typeof prepareRequestBody>[13];
			useResponsesApi?: boolean;
		},
	) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "Weather in Paris and Rome?" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			opts.tools ?? [weatherTool],
			opts.tool_choice,
			undefined, // reasoning_effort
			false, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			false, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			opts.useResponsesApi ?? false,
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			undefined, // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			undefined, // resolvedProviderMapping
			undefined, // reasoning_mode
			undefined, // providerCacheAutoTtl
			opts.parallel_tool_calls,
		)) as unknown as Record<string, unknown>;
	}

	test("forwards parallel_tool_calls to OpenAI chat completions", async () => {
		const body = await prepare("openai", "gpt-4o-mini", {
			parallel_tool_calls: false,
		});
		expect(body.parallel_tool_calls).toBe(false);
	});

	test("forwards parallel_tool_calls to the OpenAI Responses API", async () => {
		const body = await prepare("openai", "gpt-5", {
			parallel_tool_calls: false,
			useResponsesApi: true,
		});
		expect(body.parallel_tool_calls).toBe(false);
	});

	test("omits parallel_tool_calls when no tools are sent", async () => {
		const body = await prepare("openai", "gpt-4o-mini", {
			parallel_tool_calls: false,
			tools: [],
		});
		expect(body).not.toHaveProperty("parallel_tool_calls");
	});

	test("maps false to disable_parallel_tool_use on Anthropic", async () => {
		const body = await prepare("anthropic", "claude-3-5-sonnet-20241022", {
			parallel_tool_calls: false,
		});
		expect(body.tool_choice).toEqual({
			type: "auto",
			disable_parallel_tool_use: true,
		});
		expect(body).not.toHaveProperty("parallel_tool_calls");
	});

	test("keeps a forced Anthropic tool choice when disabling parallel use", async () => {
		const body = await prepare("anthropic", "claude-3-5-sonnet-20241022", {
			parallel_tool_calls: false,
			tool_choice: "required",
		});
		expect(body.tool_choice).toEqual({
			type: "any",
			disable_parallel_tool_use: true,
		});
	});

	test("leaves Anthropic tool_choice alone for tool_choice none", async () => {
		const body = await prepare("anthropic", "claude-3-5-sonnet-20241022", {
			parallel_tool_calls: false,
			tool_choice: "none",
		});
		expect(body.tool_choice).toEqual({ type: "none" });
	});

	test("keeps a forced Anthropic tool when disabling parallel use", async () => {
		const body = await prepare("anthropic", "claude-3-5-sonnet-20241022", {
			parallel_tool_calls: false,
			tool_choice: { type: "function", function: { name: "get_weather" } },
		});
		expect(body.tool_choice).toEqual({
			type: "tool",
			name: "get_weather",
			disable_parallel_tool_use: true,
		});
	});

	test("leaves Anthropic untouched for parallel_tool_calls true", async () => {
		const body = await prepare("anthropic", "claude-3-5-sonnet-20241022", {
			parallel_tool_calls: true,
		});
		expect(body).not.toHaveProperty("tool_choice");
		expect(body).not.toHaveProperty("parallel_tool_calls");
	});

	test("does not send parallel_tool_calls to Google", async () => {
		const body = await prepare("google-ai-studio", "gemini-2.5-flash", {
			parallel_tool_calls: false,
		});
		expect(body).not.toHaveProperty("parallel_tool_calls");
	});

	test("forwards to an OpenAI-compatible mapping that declares it", async () => {
		const mapping = models
			.find((m) => m.id === "glm-4.6v-flash")
			?.providers.find((p) => p.providerId === "zai");
		expect(mapping?.supportedParameters).toContain("parallel_tool_calls");

		const body = await prepare("zai", "glm-4.6v-flash", {
			parallel_tool_calls: false,
		});
		expect(body.parallel_tool_calls).toBe(false);
	});

	test("drops it for an OpenAI-compatible mapping that does not declare it", async () => {
		const body = await prepare("xai", "grok-4", {
			parallel_tool_calls: false,
		});
		expect(body.tools).toBeDefined();
		expect(body).not.toHaveProperty("parallel_tool_calls");
	});
});

describe("prepareRequestBody - tool strict, allowed_callers and eager_input_streaming", () => {
	const strictTool = {
		type: "function" as const,
		function: {
			name: "get_weather",
			description: "Get the weather",
			parameters: {
				type: "object",
				properties: { city: { type: "string" } },
				required: ["city"],
			},
			strict: true,
		},
		allowed_callers: ["code_execution"],
		eager_input_streaming: true,
	};

	async function prepare(
		provider: Parameters<typeof prepareRequestBody>[0],
		model: string,
		useResponsesApi = false,
		stream = false,
		tool: Omit<typeof strictTool, "function"> & {
			function: Omit<typeof strictTool.function, "strict"> & {
				strict?: boolean;
			};
		} = strictTool,
		keepUnsetToolStrict = false,
		resolvedProviderMapping?: Parameters<typeof prepareRequestBody>[36],
	) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "Weather in Paris?" }],
			stream,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[tool],
			undefined,
			undefined,
			false,
			false,
			20,
			null,
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			useResponsesApi,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			resolvedProviderMapping,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			keepUnsetToolStrict,
		)) as unknown as Record<string, any>;
	}

	test("Anthropic takes strict, allowed_callers and eager_input_streaming on the tool", async () => {
		const body = await prepare("anthropic", "claude-sonnet-4-6");
		expect(body.tools[0]).toMatchObject({
			name: "get_weather",
			strict: true,
			allowed_callers: ["code_execution"],
			eager_input_streaming: true,
		});
	});

	test("OpenAI chat completions keeps function.strict and drops the Anthropic fields", async () => {
		const body = await prepare("openai", "gpt-4o-mini");
		expect(body.tools[0].function.strict).toBe(true);
		expect(body.tools[0]).not.toHaveProperty("allowed_callers");
		expect(body.tools[0]).not.toHaveProperty("eager_input_streaming");
	});

	test("OpenAI Responses API keeps strict on the flat tool", async () => {
		const body = await prepare("openai", "gpt-5", true);
		expect(body.tools[0]).toMatchObject({ name: "get_weather", strict: true });
		expect(body.tools[0]).not.toHaveProperty("allowed_callers");
		expect(body.tools[0]).not.toHaveProperty("eager_input_streaming");
	});

	const { strict: _strict, ...unsetStrictFunction } = strictTool.function;
	const unsetStrictTool = { ...strictTool, function: unsetStrictFunction };

	test.each(["openai", "azure"] as const)(
		"%s Responses API sends strict false when a chat tool omits it",
		async (provider) => {
			const body = await prepare(
				provider,
				"gpt-5",
				true,
				false,
				unsetStrictTool,
			);
			expect(body.tools[0].strict).toBe(false);
		},
	);

	test("OpenAI Responses API leaves strict unset for /v1/responses callers", async () => {
		const body = await prepare(
			"openai",
			"gpt-5",
			true,
			false,
			unsetStrictTool,
			true,
		);
		expect(body.tools[0]).not.toHaveProperty("strict");
	});

	test("a carrier on the OpenAI Responses transport leaves strict unset", async () => {
		const body = await prepare(
			"openai",
			"gpt-5",
			true,
			false,
			unsetStrictTool,
			false,
			{
				providerId: "deepseek",
				externalId: "gpt-5",
				apiFormat: "openai-responses",
			} as Parameters<typeof prepareRequestBody>[36],
		);
		expect(body.tools[0]).not.toHaveProperty("strict");
	});

	test("Bedrock Converse turns eager_input_streaming into the fine-grained tool streaming beta", async () => {
		const body = await prepare("aws-bedrock", "claude-sonnet-4-5", false, true);
		expect(body.toolConfig.tools[0].toolSpec).not.toHaveProperty(
			"eager_input_streaming",
		);
		expect(body.additionalModelRequestFields.anthropic_beta).toEqual([
			"fine-grained-tool-streaming-2025-05-14",
		]);

		const nonStreaming = await prepare("aws-bedrock", "claude-sonnet-4-5");
		expect(
			nonStreaming.additionalModelRequestFields?.anthropic_beta,
		).toBeUndefined();
	});

	test("Bedrock Converse keeps buffered streaming unless every tool opts in", async () => {
		const body = (await prepareRequestBody(
			"aws-bedrock",
			"claude-sonnet-4-5",
			null,
			"claude-sonnet-4-5",
			[{ role: "user", content: "Weather in Paris?" }],
			true,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				strictTool,
				{
					...strictTool,
					function: { ...strictTool.function, name: "get_time" },
					eager_input_streaming: false,
				},
			],
		)) as unknown as Record<string, any>;
		expect(body.toolConfig.tools).toHaveLength(2);
		expect(body.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	test("Google drops all of them", async () => {
		const body = await prepare("google-ai-studio", "gemini-2.5-flash");
		const declaration = body.tools[0].functionDeclarations[0];
		expect(declaration.name).toBe("get_weather");
		expect(declaration).not.toHaveProperty("strict");
		expect(declaration).not.toHaveProperty("allowed_callers");
		expect(declaration).not.toHaveProperty("eager_input_streaming");
	});
});

describe("prepareRequestBody - images inside tool results", () => {
	const png =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

	test("Anthropic receives the image as a tool_result image block", async () => {
		const body = (await prepareRequestBody(
			"anthropic",
			"claude-sonnet-4-6",
			null,
			"claude-sonnet-4-6",
			[
				{ role: "user", content: "Take a screenshot." },
				{
					role: "assistant",
					content: "",
					tool_calls: [
						{
							id: "toolu_01SHOT",
							type: "function",
							function: { name: "screenshot", arguments: "{}" },
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "toolu_01SHOT",
					content: [
						{ type: "text", text: "Captured:" },
						{
							type: "image_url",
							image_url: { url: `data:image/png;base64,${png}` },
						},
					],
				},
			],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					type: "function",
					function: {
						name: "screenshot",
						parameters: { type: "object", properties: {} },
					},
				},
			],
		)) as unknown as Record<string, any>;

		const toolResult = body.messages
			.flatMap((m: { content: unknown }) =>
				Array.isArray(m.content) ? m.content : [],
			)
			.find((block: { type: string }) => block.type === "tool_result");
		expect(toolResult.content).toEqual([
			{ type: "text", text: "Captured:" },
			{
				type: "image",
				source: { type: "base64", media_type: "image/png", data: png },
			},
		]);
	});
});

describe("prepareRequestBody - custom provider cache_control forwarding", () => {
	const messages: BaseMessage[] = [
		{
			role: "system",
			content: [
				{
					type: "text",
					text: "You are a coding agent.",
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			],
		},
		{ role: "user", content: "Read the file." },
		{
			role: "assistant",
			content: "",
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "read_file", arguments: "{}" },
				},
			],
		},
		{
			role: "tool",
			tool_call_id: "call_1",
			content: "file contents",
			tool_result_cache_control: { type: "ephemeral" },
		},
		{
			role: "user",
			content: [
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
					cache_control: { type: "ephemeral" },
				} as never,
				{
					type: "text",
					text: "Now fix it.",
					cache_control: { type: "ephemeral", ttl: "10m" } as never,
				},
			],
		},
	];

	async function prepareCustom(
		forwardCacheControl: boolean | undefined,
		mode: ProviderCacheControlMode = "auto",
	) {
		return (await prepareRequestBody(
			"custom",
			"claude-sonnet-router",
			null,
			"claude-sonnet-router",
			messages,
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			mode, // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			undefined, // resolvedProviderMapping
			undefined, // reasoning_mode
			undefined, // providerCacheAutoTtl
			undefined, // parallel_tool_calls
			undefined, // webSearchFormat
			forwardCacheControl,
		)) as OpenAIRequestBody;
	}

	// Text-part markers only: the pre-existing strip path leaves non-text parts
	// untouched for every provider that does not take markers.
	function markers(body: OpenAIRequestBody): unknown[] {
		return body.messages.flatMap((msg) =>
			Array.isArray(msg.content)
				? msg.content
						.filter((part) => part.type === "text")
						.map((part) => getCacheControl(part))
				: [],
		);
	}

	test("forwards caller markers when the key opts in", async () => {
		const body = await prepareCustom(true);

		expect(
			getCacheControl((body.messages[0]!.content as unknown[])[0]),
		).toEqual({ type: "ephemeral", ttl: "1h" });
		// The tool_result carrier becomes a marker on a text part.
		const toolMsg = body.messages[3]!;
		expect(toolMsg).not.toHaveProperty("tool_result_cache_control");
		expect(toolMsg.content).toEqual([
			{
				type: "text",
				text: "file contents",
				cache_control: { type: "ephemeral" },
			},
		]);
		// Non-text parts lose their marker; an unknown ttl is normalized away.
		const lastContent = body.messages[4]!.content as unknown[];
		expect(getCacheControl(lastContent[0])).toBeUndefined();
		expect(getCacheControl(lastContent[1])).toEqual({ type: "ephemeral" });
	});

	test("drops malformed markers", async () => {
		const body = (await prepareRequestBody(
			"custom",
			"claude-sonnet-router",
			null,
			"claude-sonnet-router",
			[
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "hi",
							cache_control: { ttl: "1h" } as never,
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: [
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
						},
					],
					tool_result_cache_control: { type: "ephemeral" },
				},
			],
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"auto", // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			undefined, // resolvedProviderMapping
			undefined, // reasoning_mode
			undefined, // providerCacheAutoTtl
			undefined, // parallel_tool_calls
			undefined, // webSearchFormat
			true, // forwardCacheControl
		)) as OpenAIRequestBody;

		expect(markers(body).every((marker) => marker === undefined)).toBe(true);
		// A tool result with no text part has nowhere to carry its marker.
		expect(body.messages[1]).not.toHaveProperty("tool_result_cache_control");
	});

	test("does not inject markers of its own", async () => {
		const body = await prepareCustom(true);
		expect(markers(body).filter(Boolean)).toHaveLength(3);
		expect(body.messages[1]!.content).toBe("Read the file.");
	});

	test.each([false, undefined])(
		"strips caller markers when the key has not opted in (%s)",
		async (forward) => {
			const body = await prepareCustom(forward);

			expect(markers(body).every((marker) => marker === undefined)).toBe(true);
			expect(body.messages[3]).not.toHaveProperty("tool_result_cache_control");
			expect(body.messages[3]!.content).toBe("file contents");
		},
	);

	test("strips everything when project cache writes are off", async () => {
		const body = await prepareCustom(true, "off");

		expect(markers(body).every((marker) => marker === undefined)).toBe(true);
		expect(body.messages[3]).not.toHaveProperty("tool_result_cache_control");
		expect(body.messages[3]!.content).toBe("file contents");
	});

	test("forwards in passthrough mode", async () => {
		const body = await prepareCustom(true, "passthrough");
		expect(markers(body).filter(Boolean)).toHaveLength(3);
	});

	test("ignores the flag for non-custom providers", async () => {
		const body = (await prepareRequestBody(
			"openai",
			"gpt-4o-mini",
			null,
			"gpt-4o-mini",
			messages,
			false, // stream
			undefined, // temperature
			1024, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			undefined, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			undefined, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"auto", // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			undefined, // resolvedProviderMapping
			undefined, // reasoning_mode
			undefined, // providerCacheAutoTtl
			undefined, // parallel_tool_calls
			undefined, // webSearchFormat
			true, // forwardCacheControl
		)) as OpenAIRequestBody;

		expect(markers(body).every((marker) => marker === undefined)).toBe(true);
	});
});

describe("prepareRequestBody - Alibaba input_audio", () => {
	async function prepare(data: string) {
		return (await prepareRequestBody(
			"alibaba",
			"qwen3.8-omni-flash",
			null,
			"qwen3.8-omni-flash",
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "What do you hear?" },
						{ type: "input_audio", input_audio: { data, format: "wav" } },
					],
				},
			],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			true, // supportsReasoning
			false, // isProd
		)) as {
			messages: { content: { input_audio?: { data: string } }[] }[];
		};
	}

	test("wraps bare base64 audio in a data URL", async () => {
		const requestBody = await prepare("UklGRg==");
		expect(requestBody.messages[0].content[1].input_audio).toEqual({
			data: "data:;base64,UklGRg==",
			format: "wav",
		});
	});

	test.each(["data:audio/wav;base64,UklGRg==", "https://example.com/a.wav"])(
		"forwards %s unchanged",
		async (data) => {
			const requestBody = await prepare(data);
			expect(requestBody.messages[0].content[1].input_audio?.data).toBe(data);
		},
	);
});

describe("prepareRequestBody - stop and seed forwarding", () => {
	async function buildBody(
		provider: Parameters<typeof prepareRequestBody>[0],
		model: string,
		opts: {
			stop?: string | string[];
			seed?: number;
			useResponsesApi?: boolean;
		} = {},
	) {
		return (await prepareRequestBody(
			provider,
			model,
			null,
			model,
			[{ role: "user", content: "hi" }],
			false, // stream
			undefined, // temperature
			undefined, // max_tokens
			undefined, // top_p
			undefined, // frequency_penalty
			undefined, // presence_penalty
			undefined, // response_format
			undefined, // tools
			undefined, // tool_choice
			undefined, // reasoning_effort
			false, // supportsReasoning
			false, // isProd
			20, // maxImageSizeMB
			null, // userPlan
			undefined, // sensitive_word_check
			undefined, // image_config
			undefined, // effort
			undefined, // imageGenerations
			undefined, // webSearchTool
			undefined, // reasoning_max_tokens
			opts.useResponsesApi, // useResponsesApi
			undefined, // prompt_cache_key
			undefined, // prompt_cache_retention
			"auto", // providerCacheControlMode
			undefined, // n
			undefined, // service_tier
			undefined, // verbosity
			undefined, // prompt_cache_options
			undefined, // session_id
			undefined, // reasoning_context
			undefined, // safety_identifier
			undefined, // resolvedProviderMapping
			undefined, // reasoning_mode
			undefined, // providerCacheAutoTtl
			undefined, // parallel_tool_calls
			undefined, // webSearchFormat
			undefined, // forwardCacheControl
			undefined, // keepUnsetToolStrict
			opts.stop,
			opts.seed,
		)) as Record<string, any>;
	}

	test("forwards stop and seed verbatim on the OpenAI chat completions path", async () => {
		const body = await buildBody("openai", "gpt-4o", {
			stop: ["END", "\n\n"],
			seed: 42,
			useResponsesApi: false,
		});
		expect(body.stop).toEqual(["END", "\n\n"]);
		expect(body.seed).toBe(42);
	});

	test("omits stop and seed when not provided", async () => {
		const body = await buildBody("openai", "gpt-4o", {
			useResponsesApi: false,
		});
		expect("stop" in body).toBe(false);
		expect("seed" in body).toBe(false);
	});

	test("omits stop and seed on the OpenAI Responses API path", async () => {
		const body = await buildBody("openai", "gpt-4o", {
			stop: ["END"],
			seed: 42,
			useResponsesApi: true,
		});
		expect("stop" in body).toBe(false);
		expect("seed" in body).toBe(false);
	});

	test("maps stop to stop_sequences for Anthropic and omits seed", async () => {
		const body = await buildBody("anthropic", "claude-3-5-sonnet-20241022", {
			stop: "END",
			seed: 42,
		});
		expect(body.stop_sequences).toEqual(["END"]);
		expect("stop" in body).toBe(false);
		expect("seed" in body).toBe(false);
	});

	test("keeps stop arrays intact for Anthropic stop_sequences", async () => {
		const body = await buildBody("anthropic", "claude-3-5-sonnet-20241022", {
			stop: ["END", "STOP"],
		});
		expect(body.stop_sequences).toEqual(["END", "STOP"]);
	});

	test("drops whitespace-only stop sequences for Anthropic", async () => {
		const body = await buildBody("anthropic", "claude-3-5-sonnet-20241022", {
			stop: ["\n", "END", "  "],
		});
		expect(body.stop_sequences).toEqual(["END"]);

		const onlyWhitespace = await buildBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			{ stop: "\n\n" },
		);
		expect("stop_sequences" in onlyWhitespace).toBe(false);
	});

	test("omits stop for OpenAI o-series models on chat completions", async () => {
		const body = await buildBody("openai", "o1", {
			stop: "END",
			seed: 42,
			useResponsesApi: false,
		});
		expect("stop" in body).toBe(false);
		expect(body.seed).toBe(42);
	});

	test("strips stop and seed when a non-empty supportedParameters omits them", async () => {
		const body = await buildBody("cerebras", "gpt-oss-120b", {
			stop: "END",
			seed: 42,
		});
		expect("stop" in body).toBe(false);
		expect("seed" in body).toBe(false);
	});

	test("forwards only the parameters a declared supportedParameters lists", async () => {
		const body = await buildBody("deepseek", "deepseek-v4-pro", {
			stop: "END",
			seed: 7,
		});
		expect(body.stop).toBe("END");
		expect("seed" in body).toBe(false);
	});

	test("forwards stop and seed when supportedParameters lists them", async () => {
		const body = await buildBody("minimax", "minimax-m3.1-flash", {
			stop: "END",
			seed: 42,
		});
		expect(body.stop).toBe("END");
		expect(body.seed).toBe(42);
	});

	test("maps stop and seed into Google generationConfig", async () => {
		const body = await buildBody("google-ai-studio", "gemini-2.5-flash", {
			stop: "END",
			seed: 42,
		});
		expect(body.generationConfig.stopSequences).toEqual(["END"]);
		expect(body.generationConfig.seed).toBe(42);
		expect("stop" in body).toBe(false);
	});
});
