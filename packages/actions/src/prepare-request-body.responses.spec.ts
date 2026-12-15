import { describe, expect, test } from "vitest";

import { models } from "@llmgateway/models";

import { prepareRequestBody } from "./prepare-request-body.js";

import type {
	BaseMessage,
	ProviderId,
	ProviderModelMapping,
	ToolChoiceType,
	WebSearchTool,
	ReasoningEffort,
} from "@llmgateway/models";

interface ResponsesBody {
	input: Array<Record<string, unknown>>;
	reasoning?: { effort?: string; context?: string; mode?: string };
	tool_choice?: unknown;
}

const WEATHER_TOOL = {
	type: "function" as const,
	function: {
		name: "get_weather",
		description: "Get the current weather for a given city",
		parameters: {
			type: "object",
			properties: { city: { type: "string" } },
			required: ["city"],
		},
	},
};

// Tests for the OpenAI Responses API request transform: encrypted reasoning
// replay provenance and output-item ordering for tool-call turns.

async function buildOpenAIResponsesBody(
	messages: BaseMessage[],
	opts: {
		reasoning_effort?: ReasoningEffort;
		reasoning_context?: "auto" | "current_turn" | "all_turns";
		reasoning_mode?: "standard" | "pro";
		tool_choice?: ToolChoiceType;
		provider?: { id: ProviderId; model: string; region: string | null };
		webSearchTool?: WebSearchTool;
		resolvedProviderMapping?: ProviderModelMapping;
	} = {},
): Promise<ResponsesBody> {
	const provider = opts.provider ?? {
		id: "openai" as ProviderId,
		model: "gpt-4o",
		region: null,
	};
	return (await prepareRequestBody(
		provider.id,
		provider.model,
		provider.region,
		provider.model,
		messages,
		false, // stream
		undefined, // temperature
		undefined, // max_tokens
		undefined, // top_p
		undefined, // frequency_penalty
		undefined, // presence_penalty
		undefined, // response_format
		opts.tool_choice ? [WEATHER_TOOL] : undefined, // tools
		opts.tool_choice, // tool_choice
		opts.reasoning_effort,
		true, // supportsReasoning
		false, // isProd
		20, // maxImageSizeMB
		null, // userPlan
		undefined, // sensitive_word_check
		undefined, // image_config
		undefined, // effort
		undefined, // imageGenerations
		opts.webSearchTool, // webSearchTool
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
		opts.reasoning_context, // reasoning_context
		undefined, // safety_identifier
		opts.resolvedProviderMapping, // resolvedProviderMapping
		opts.reasoning_mode, // reasoning_mode
	)) as unknown as ResponsesBody;
}

describe("Responses reasoning defaults", () => {
	const messages: BaseMessage[] = [{ role: "user", content: "hi" }];

	test.each(["gpt-5.4-mini", "gpt-5.5"])(
		"leaves the effort up to OpenAI for %s",
		async (model) => {
			const body = await buildOpenAIResponsesBody(messages, {
				provider: { id: "openai", model, region: null },
			});
			expect(body.reasoning).not.toHaveProperty("effort");
			expect(body.reasoning).toMatchObject({ summary: "detailed" });
		},
	);

	test.each(["none", "medium", "high"] as const)(
		"preserves explicit %s effort",
		async (effort) => {
			const body = await buildOpenAIResponsesBody(messages, {
				provider: { id: "openai", model: "gpt-5.4-mini", region: null },
				reasoning_effort: effort,
			});
			expect(body.reasoning?.effort).toBe(effort);
		},
	);

	test.each([
		{ id: "azure", model: "gpt-5.4-mini", expected: "medium" },
		{ id: "openai", model: "gpt-5-pro", expected: "high" },
	] as const)(
		"keeps the existing default for $id/$model",
		async ({ id, model, expected }) => {
			const body = await buildOpenAIResponsesBody(messages, {
				provider: { id, model, region: null },
			});
			expect(body.reasoning?.effort).toBe(expected);
		},
	);
});

describe("transform to OpenAI Responses API", () => {
	test("replays only encrypted reasoning tagged openai-responses-v1 (untagged blobs are dropped)", async () => {
		const body = await buildOpenAIResponsesBody([
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: "hello",
				reasoning_details: [
					{ type: "reasoning.encrypted", data: "unlabelled-blob" },
					{
						type: "reasoning.encrypted",
						data: "tagged-blob",
						id: "rs_tagged",
						format: "openai-responses-v1",
					},
					{
						type: "reasoning.encrypted",
						data: "foreign-blob",
						format: "anthropic-claude-v1",
					},
				],
			},
			{ role: "user", content: "again" },
		]);

		const reasoningItems = body.input.filter(
			(item) => item.type === "reasoning",
		);
		expect(reasoningItems).toHaveLength(1);
		expect(reasoningItems[0]!.encrypted_content).toBe("tagged-blob");
		expect(reasoningItems[0]!.id).toBe("rs_tagged");
	});

	test("replays DeepSeek V4 reasoning as a reasoning_text item before its tool calls", async () => {
		const messages: BaseMessage[] = [
			{ role: "user", content: "weather?" },
			{
				role: "assistant",
				content: "",
				reasoning: "call the tool",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "get_weather", arguments: "{}" },
					},
				],
			},
			{ role: "tool", content: "sunny", tool_call_id: "call_1" },
		];
		const body = await buildOpenAIResponsesBody(messages, {
			provider: { id: "openai", model: "deepseek-v4-pro", region: null },
		});

		expect(body.input.map((item) => item.type ?? item.role)).toEqual([
			"user",
			"reasoning",
			"function_call",
			"assistant",
			"function_call_output",
		]);
		expect(body.input[1]!.content).toEqual([
			{ type: "reasoning_text", text: "call the tool" },
		]);

		const gpt = await buildOpenAIResponsesBody(messages);
		expect(gpt.input.some((item) => item.type === "reasoning")).toBe(false);
	});

	test("shapes a web search reroute with its own provider's mapping", async () => {
		const mapping = {
			providerId: "deepseek",
			externalId: "deepseek-v4-pro",
			webSearchApiFormat: "openai-responses",
			supportsDeveloperRole: false,
		} as ProviderModelMapping;
		const messages = [
			{ role: "developer", content: "be brief" },
			{ role: "user", content: "news?" },
		] as unknown as BaseMessage[];
		const body = await buildOpenAIResponsesBody(messages, {
			provider: { id: "openai", model: "deepseek-v4-pro", region: null },
			webSearchTool: { type: "web_search" },
			resolvedProviderMapping: mapping,
		});
		expect(body.input[0]!.role).toBe("system");

		const withoutSearch = await buildOpenAIResponsesBody(messages, {
			provider: { id: "openai", model: "deepseek-v4-pro", region: null },
			resolvedProviderMapping: mapping,
		});
		expect(withoutSearch.input[0]!.role).toBe("developer");
	});

	test("keeps tool_choice none on the DeepSeek web search reroute", async () => {
		const mapping = models
			.find((m) => m.id === "deepseek-v4-pro")!
			.providers.find(
				(p) => p.providerId === "deepseek",
			) as ProviderModelMapping;
		const body = await buildOpenAIResponsesBody(
			[{ role: "user", content: "news?" }],
			{
				provider: { id: "openai", model: "deepseek-v4-pro", region: null },
				webSearchTool: { type: "web_search" },
				resolvedProviderMapping: mapping,
				tool_choice: "none",
			},
		);
		expect(body.tool_choice).toBe("none");
	});

	test("emits function_call items before the assistant message by default", async () => {
		const body = await buildOpenAIResponsesBody([
			{ role: "user", content: "weather?" },
			{
				role: "assistant",
				content: "Done, it is sunny.",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "get_weather", arguments: "{}" },
					},
				],
			},
			{ role: "tool", content: "sunny", tool_call_id: "call_1" },
		]);

		const types = body.input.map((item) =>
			item.type === "function_call" || item.type === "function_call_output"
				? item.type
				: `message:${item.role}`,
		);
		expect(types).toEqual([
			"message:user",
			"function_call",
			"message:assistant",
			"function_call_output",
		]);
	});

	test("keeps pre-tool commentary before the function_call items when marked", async () => {
		const body = await buildOpenAIResponsesBody([
			{ role: "user", content: "weather?" },
			{
				role: "assistant",
				content: "Let me check the weather.",
				phase: "commentary",
				content_before_tool_calls: true,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "get_weather", arguments: "{}" },
					},
				],
			},
			{ role: "tool", content: "sunny", tool_call_id: "call_1" },
		]);

		const types = body.input.map((item) =>
			item.type === "function_call" || item.type === "function_call_output"
				? item.type
				: `message:${item.role}`,
		);
		expect(types).toEqual([
			"message:user",
			"message:assistant",
			"function_call",
			"function_call_output",
		]);
		const assistantMessage = body.input.find(
			(item) => item.role === "assistant",
		);
		expect(assistantMessage!.phase).toBe("commentary");
		expect(assistantMessage!.content_before_tool_calls).toBeUndefined();
	});

	test("flattens a named function tool_choice into the Responses shape", async () => {
		const body = await buildOpenAIResponsesBody(
			[{ role: "user", content: "weather in SF?" }],
			{ tool_choice: { type: "function", function: { name: "get_weather" } } },
		);
		expect(body.tool_choice).toEqual({
			type: "function",
			name: "get_weather",
		});
	});

	test("flattens a named function tool_choice on Bedrock Mantle", async () => {
		// Mantle is Responses-API-only and rejects the Chat Completions shape
		// with "Invalid 'tool_choice': value did not match any expected variant".
		const body = await buildOpenAIResponsesBody(
			[{ role: "user", content: "weather in SF?" }],
			{
				tool_choice: { type: "function", function: { name: "get_weather" } },
				provider: {
					id: "aws-mantle" as ProviderId,
					model: "gpt-5.6-sol",
					region: "us-east-2",
				},
			},
		);
		expect(body.tool_choice).toEqual({
			type: "function",
			name: "get_weather",
		});
	});

	test("passes the tool_choice string modes through unchanged", async () => {
		for (const mode of ["auto", "none", "required"] as const) {
			const body = await buildOpenAIResponsesBody(
				[{ role: "user", content: "weather in SF?" }],
				{ tool_choice: mode },
			);
			expect(body.tool_choice).toBe(mode);
		}
	});

	test("forwards reasoning.context (including auto) to OpenAI", async () => {
		const withContext = await buildOpenAIResponsesBody(
			[{ role: "user", content: "hi" }],
			{ reasoning_context: "current_turn" },
		);
		expect(withContext.reasoning?.context).toBe("current_turn");

		const withAuto = await buildOpenAIResponsesBody(
			[{ role: "user", content: "hi" }],
			{ reasoning_context: "auto" },
		);
		expect(withAuto.reasoning?.context).toBe("auto");

		const without = await buildOpenAIResponsesBody([
			{ role: "user", content: "hi" },
		]);
		expect(without.reasoning?.context).toBeUndefined();
	});

	test("forwards reasoning.mode only to mappings that declare it", async () => {
		const gpt56 = {
			id: "openai" as ProviderId,
			model: "gpt-5.6-sol",
			region: null,
		};
		const pro = await buildOpenAIResponsesBody(
			[{ role: "user", content: "hi" }],
			{ reasoning_mode: "pro", provider: gpt56 },
		);
		expect(pro.reasoning?.mode).toBe("pro");
		expect(pro.reasoning).not.toHaveProperty("effort");

		const unset = await buildOpenAIResponsesBody(
			[{ role: "user", content: "hi" }],
			{ provider: gpt56 },
		);
		expect(unset.reasoning?.mode).toBeUndefined();

		const undeclared = await buildOpenAIResponsesBody(
			[{ role: "user", content: "hi" }],
			{ reasoning_mode: "pro" },
		);
		expect(undeclared.reasoning?.mode).toBeUndefined();
	});

	test("carries image_url detail onto input_image", async () => {
		const url = "data:image/png;base64,iVBORw0KGgo=";
		const body = await buildOpenAIResponsesBody([
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url, detail: "low" } },
					{ type: "image_url", image_url: { url } },
				],
			},
		]);

		const user = body.input.find((item) => item.role === "user");
		expect(user?.content).toEqual([
			{ type: "input_image", image_url: url, detail: "low" },
			{ type: "input_image", image_url: url },
		]);
	});
});
