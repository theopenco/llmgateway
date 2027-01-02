import { describe, expect, it, vi } from "vitest";

import { anthropicThinkingBlocksFor } from "@llmgateway/actions";

import { extractReasoning } from "./extract-reasoning.js";
import { transformStreamingToOpenai } from "./transform-streaming-to-openai.js";

import type { Provider } from "@llmgateway/models";

const { warn, error, setexMock } = vi.hoisted(() => ({
	warn: vi.fn(),
	error: vi.fn(),
	setexMock: vi.fn(() => Promise.resolve("OK")),
}));

vi.mock("@llmgateway/cache", () => ({
	setSwrSchemaVersion: vi.fn(),
	redisClient: {
		get: vi.fn(),
		// The caller chains .catch() on this, so it must be thenable.
		setex: setexMock,
	},
}));

vi.mock("@llmgateway/logger", () => ({
	logger: {
		warn,
		error,
		debug: vi.fn(),
		info: vi.fn(),
	},
}));

describe("transformStreamingToOpenai", () => {
	it("treats Airside carriers as OpenAI-compatible without warning", () => {
		warn.mockClear();
		const result = transformStreamingToOpenai(
			"carrier-only-provider" as Provider,
			"carrier-only-provider/some-model",
			{
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 1234567890,
				choices: [{ index: 0, delta: {}, finish_reason: "tool_use" }],
			},
			[],
		);

		expect(result.choices[0].finish_reason).toBe("tool_calls");
		expect(warn).not.toHaveBeenCalled();
	});

	it("replaces upstream model ids with the canonical mapping", () => {
		const result = transformStreamingToOpenai(
			"deepinfra",
			"deepinfra/deepseek-v4-flash",
			{
				id: "chatcmpl-123",
				object: "chat.completion.chunk",
				created: 1234567890,
				model: "deepseek-ai/DeepSeek-V4-Flash-0731",
				choices: [
					{
						index: 0,
						delta: { content: "Hello" },
						finish_reason: null,
					},
				],
			},
			[],
		);

		expect(result.model).toBe("deepinfra/deepseek-v4-flash");
	});

	it("maps Mistral's model_length finish reason to length", () => {
		const result = transformStreamingToOpenai(
			"mistral",
			"mistral/mistral-large-latest",
			{
				id: "chatcmpl-123",
				object: "chat.completion.chunk",
				created: 1234567890,
				choices: [{ index: 0, delta: {}, finish_reason: "model_length" }],
			},
			[],
		);

		expect(result.choices[0].finish_reason).toBe("length");
	});

	it("maps Z.ai's sensitive finish reason to content_filter", () => {
		const result = transformStreamingToOpenai(
			"zai",
			"zai/glm-5.2",
			{
				id: "chatcmpl-123",
				object: "chat.completion.chunk",
				created: 1234567890,
				choices: [{ index: 0, delta: {}, finish_reason: "sensitive" }],
			},
			[],
		);

		expect(result.choices[0].finish_reason).toBe("content_filter");
	});

	it("treats Tencent Cloud as OpenAI-compatible without warning", () => {
		warn.mockClear();
		const result = transformStreamingToOpenai(
			"tencent",
			"tencent/hy4",
			{
				id: "chatcmpl-123",
				object: "chat.completion.chunk",
				created: 1234567890,
				choices: [{ index: 0, delta: {}, finish_reason: "sensitive" }],
			},
			[],
		);

		expect(result.choices[0].finish_reason).toBe("content_filter");
		expect(warn).not.toHaveBeenCalled();
	});

	it("normalizes Novita tool-call finishes across streaming chunks", () => {
		const toolCallChoiceIndices = new Set<number>();

		transformStreamingToOpenai(
			"novita",
			"novita/glm-5.3",
			{
				id: "chatcmpl-123",
				choices: [
					{
						index: 1,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_123",
									function: { name: "get_weather", arguments: "" },
								},
							],
						},
						finish_reason: null,
					},
				],
			},
			[],
			undefined,
			true,
			undefined,
			toolCallChoiceIndices,
		);

		const result = transformStreamingToOpenai(
			"novita",
			"novita/glm-5.3",
			{
				id: "chatcmpl-123",
				choices: [
					{ index: 0, delta: {}, finish_reason: "stop" },
					{ index: 1, delta: {}, finish_reason: "stop" },
				],
			},
			[],
			undefined,
			true,
			undefined,
			toolCallChoiceIndices,
		);

		expect(result.choices).toMatchObject([
			{ index: 0, finish_reason: "stop" },
			{ index: 1, finish_reason: "tool_calls" },
		]);
	});

	it("streams only the final Google image, not Vertex thought images", () => {
		const chunk = (part: Record<string, unknown>) => ({
			candidates: [{ content: { role: "model", parts: [part] } }],
		});
		const thought = transformStreamingToOpenai(
			"google-vertex",
			"gemini-3-pro-image-preview",
			chunk({
				inlineData: { mimeType: "image/png", data: "aW50ZXJpbQ==" },
				thought: true,
			}),
			[],
		) as any;
		const final = transformStreamingToOpenai(
			"google-vertex",
			"gemini-3-pro-image-preview",
			chunk({
				inlineData: { mimeType: "image/png", data: "ZmluYWw=" },
				thoughtSignature: "sig",
			}),
			[],
		) as any;

		expect(thought?.choices?.[0]?.delta?.images).toBeUndefined();
		expect(final.choices[0].delta.images).toEqual([
			{
				type: "image_url",
				image_url: { url: "data:image/png;base64,ZmluYWw=" },
			},
		]);
	});

	it("generates a unique id per streamed google tool call", () => {
		// The id is the `thought_signature:<id>` Redis key. A name+timestamp id
		// collided whenever two callers invoked the same tool within the same
		// millisecond, so one conversation could be served another's signature
		// and Gemini rejected the turn ("Corrupted thought signature").
		const chunk = () => ({
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								functionCall: { name: "read_file", args: { path: "a.txt" } },
								thoughtSignature: "sig-a",
							},
						],
					},
				},
			],
		});

		const ids = Array.from({ length: 3 }, () => {
			const result = transformStreamingToOpenai(
				"google-ai-studio",
				"gemini-3.5-flash",
				chunk(),
				[],
			) as any;
			return result.choices[0].delta.tool_calls[0].id as string;
		});

		expect(new Set(ids).size).toBe(3);
		for (const id of ids) {
			expect(id.startsWith("read_file_")).toBe(true);
		}
	});

	it("keeps Google tool indices distinct across chunks and candidates", () => {
		const googleToolCallIndices = new Map<number, number>();
		const transform = (indices: number[]) =>
			transformStreamingToOpenai(
				"google-ai-studio",
				"gemini-3.8-flash",
				{
					candidates: indices.map((index) => ({
						index,
						content: {
							parts: [
								{ text: "Looking up files." },
								{
									functionCall: { name: "read_file", args: { path: "a.txt" } },
									thoughtSignature: `signature-${index}`,
								},
								{
									functionCall: { name: "read_file", args: { path: "b.txt" } },
								},
							],
						},
					})),
				},
				[],
				undefined,
				true,
				undefined,
				undefined,
				{ googleToolCallIndices },
			);

		const first = transform([0, 1]);
		const second = transform([1, 0]);
		for (const choice of first.choices) {
			expect(choice.delta.tool_calls).toMatchObject([
				{
					index: 0,
					extra_content: {
						google: { thought_signature: `signature-${choice.index}` },
					},
				},
				{ index: 1 },
			]);
		}
		for (const choice of second.choices) {
			expect(choice.delta.tool_calls).toMatchObject([
				{ index: 2 },
				{ index: 3 },
			]);
		}
	});

	it.each([
		["empty text", { content: { parts: [{ text: "" }] } }],
		["no content", {}],
	])(
		"reports earlier Google tool calls when the last chunk has %s",
		(_name, last) => {
			const googleToolCallIndices = new Map<number, number>();
			const finishReasons = (candidates: unknown[]) =>
				transformStreamingToOpenai(
					"google-ai-studio",
					"gemini-3.8-flash",
					{ candidates },
					[],
					undefined,
					true,
					undefined,
					undefined,
					{ googleToolCallIndices },
				).choices.map(
					(choice: { finish_reason: string | null }) => choice.finish_reason,
				);
			const call = { functionCall: { name: "read_file", args: {} } };

			expect(
				finishReasons([
					{ index: 0, content: { parts: [{ text: "Hello" }] } },
					{ index: 1, content: { parts: [call] } },
					{ index: 2, content: { parts: [call] } },
				]),
			).toEqual([null, null, null]);
			expect(
				finishReasons([
					{ ...last, index: 0, finishReason: "STOP" },
					{ ...last, index: 1, finishReason: "STOP" },
					{ ...last, index: 2, finishReason: "MAX_TOKENS" },
				]),
			).toEqual(["stop", "tool_calls", "length"]);
		},
	);

	it("keeps streamed thought signatures inline without caching them", () => {
		setexMock.mockClear();
		const result = transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-3.5-flash",
			{
				candidates: [
					{
						content: {
							parts: [
								{
									functionCall: { name: "read_file", args: {} },
									thoughtSignature: "sig-private",
								},
							],
						},
					},
				],
			},
			[],
			undefined,
			true,
			undefined,
			undefined,
			{ cacheThoughtSignatures: false },
		);

		expect(result.choices[0].delta.tool_calls[0].provider_extra).toEqual({
			google: { thought_signature: "sig-private" },
		});
		expect(setexMock).not.toHaveBeenCalled();
	});

	it("transforms azure-anthropic streaming events like anthropic", () => {
		const start = transformStreamingToOpenai(
			"azure-anthropic",
			"claude-opus-4-8",
			{
				type: "message_start",
				message: {
					id: "msg_azure_1",
					model: "claude-opus-4-8",
					usage: { input_tokens: 8, output_tokens: 1 },
				},
			},
			[],
		);

		expect(start).toMatchObject({
			id: "msg_azure_1",
			object: "chat.completion.chunk",
			model: "claude-opus-4-8",
			choices: [{ index: 0, delta: { role: "assistant" } }],
		});

		const delta = transformStreamingToOpenai(
			"azure-anthropic",
			"claude-opus-4-8",
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "ok" },
			},
			[],
		);

		expect(delta).toMatchObject({
			choices: [{ index: 0, delta: { content: "ok" } }],
		});
	});

	it("tolerates an Anthropic web search error result", () => {
		const result = transformStreamingToOpenai(
			"anthropic",
			"claude-sonnet-5",
			{
				type: "content_block_start",
				index: 6,
				content_block: {
					type: "web_search_tool_result",
					tool_use_id: "srvtoolu_1",
					content: {
						type: "web_search_tool_result_error",
						error_code: "max_uses_exceeded",
					},
				},
			},
			[],
		);

		expect(result.choices[0].delta).toEqual({ role: "assistant" });
	});

	it("forwards Anthropic server tool pairs, citations and text block starts", () => {
		const serverToolUseIndices = new Set<number>();
		const toolSearchState = new Map();
		const transform = (data: unknown) =>
			transformStreamingToOpenai(
				"anthropic",
				"claude-sonnet-5",
				data,
				[],
				serverToolUseIndices,
				true,
				toolSearchState,
			);

		transform({
			type: "content_block_start",
			index: 1,
			content_block: {
				type: "server_tool_use",
				id: "srvtoolu_01abc",
				name: "web_fetch",
				input: {},
			},
		});
		transform({
			type: "content_block_delta",
			index: 1,
			delta: {
				type: "input_json_delta",
				partial_json: '{"url":"https://example.com"}',
			},
		});
		// The call goes out when its input is complete, before the result.
		expect(
			transform({ type: "content_block_stop", index: 1 }).choices[0].delta
				.anthropic_native_blocks,
		).toEqual([
			{
				type: "server_tool_use",
				id: "srvtoolu_01abc",
				name: "web_fetch",
				input: { url: "https://example.com" },
			},
		]);
		const result = transform({
			type: "content_block_start",
			index: 2,
			content_block: {
				type: "web_fetch_tool_result",
				tool_use_id: "srvtoolu_01abc",
				content: { type: "web_fetch_result", url: "https://example.com" },
			},
		});
		expect(result.choices[0].delta.anthropic_native_blocks).toEqual([
			{
				type: "web_fetch_tool_result",
				tool_use_id: "srvtoolu_01abc",
				content: { type: "web_fetch_result", url: "https://example.com" },
			},
		]);
		expect(transform({ type: "content_block_stop", index: 2 })).toBeNull();

		expect(
			transform({
				type: "content_block_start",
				index: 3,
				content_block: { type: "text", text: "" },
			}).choices[0].delta,
		).toEqual({ role: "assistant", anthropic_text_block_start: true });

		const citation = {
			type: "web_search_result_location",
			url: "https://example.com",
			title: "Example",
			encrypted_index: "abc",
			cited_text: "Example text",
		};
		expect(
			transform({
				type: "content_block_delta",
				index: 3,
				delta: { type: "citations_delta", citation },
			}).choices[0].delta,
		).toEqual({ role: "assistant", anthropic_citation: citation });
	});

	it("drops server tool blocks of tools the gateway does not forward", () => {
		const serverToolUseIndices = new Set<number>();
		const toolSearchState = new Map();
		const transform = (data: unknown) =>
			transformStreamingToOpenai(
				"anthropic",
				"claude-sonnet-5",
				data,
				[],
				serverToolUseIndices,
				true,
				toolSearchState,
			);

		transform({
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "server_tool_use",
				id: "srvtoolu_01code",
				name: "code_execution",
				input: {},
			},
		});
		expect(transform({ type: "content_block_stop", index: 0 })).toBeNull();
		expect(
			transform({
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "code_execution_tool_result",
					tool_use_id: "srvtoolu_01code",
					content: { type: "code_execution_result", stdout: "" },
				},
			}).choices[0].delta,
		).toEqual({ role: "assistant" });
	});

	it("maps Anthropic message_start usage with cache creation details", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"anthropic",
			"claude-sonnet-4-5",
			{
				type: "message_start",
				message: {
					id: "msg_123",
					model: "claude-sonnet-4-5",
					usage: {
						input_tokens: 10,
						cache_creation_input_tokens: 1000,
						cache_read_input_tokens: 0,
						output_tokens: 1,
					},
				},
			},
			[],
		);

		expect(result).toMatchObject({
			id: "msg_123",
			object: "chat.completion.chunk",
			model: "claude-sonnet-4-5",
			choices: [
				{
					index: 0,
					delta: { role: "assistant" },
					finish_reason: null,
				},
			],
			usage: {
				prompt_tokens: 1010,
				completion_tokens: 1,
				total_tokens: 1011,
				prompt_tokens_details: {
					cached_tokens: 0,
					cache_write_tokens: 1000,
					cache_creation_tokens: 1000,
				},
			},
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it.each([
		{ type: "content_block_start", content_block: { type: "text", text: "" } },
		{
			type: "content_block_start",
			content_block: { type: "thinking", thinking: "" },
		},
		{ type: "content_block_stop" },
	])("drops Anthropic %s without warning", (chunk) => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"anthropic",
			"claude-opus-4-8",
			{ index: 0, ...chunk },
			[],
		);

		expect(result).toBeNull();
		expect(warn).not.toHaveBeenCalled();
	});

	it.each([{ partial_json: "" }, { partial_json: '{"foo":' }])(
		"maps Anthropic input_json_delta (%o) to tool_call arguments without warning",
		({ partial_json }) => {
			warn.mockClear();

			const result = transformStreamingToOpenai(
				"anthropic",
				"claude-opus-4-8",
				{
					type: "content_block_delta",
					index: 1,
					delta: { type: "input_json_delta", partial_json },
				},
				[],
			);

			expect(result).toMatchObject({
				object: "chat.completion.chunk",
				model: "claude-opus-4-8",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 1,
									function: { arguments: partial_json },
								},
							],
							role: "assistant",
						},
						finish_reason: null,
					},
				],
			});
			expect(warn).not.toHaveBeenCalled();
		},
	);

	it("ignores OpenAI keepalive events without warning", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"openai",
			"gpt-5-mini",
			{
				type: "keepalive",
			},
			[],
		);

		expect(result).toBeNull();
		expect(warn).not.toHaveBeenCalled();
	});

	it.each(["response.content_part.done", "response.output_text.done"])(
		"treats %s as a handled OpenAI Responses terminal event",
		(eventType) => {
			warn.mockClear();

			const result = transformStreamingToOpenai(
				"openai",
				"gpt-5-mini",
				{
					type: eventType,
					response: {
						id: "resp_123",
						created_at: 1234567890,
						model: "gpt-5-mini",
					},
				},
				[],
			);

			expect(result).toMatchObject({
				id: "resp_123",
				object: "chat.completion.chunk",
				created: 1234567890,
				model: "gpt-5-mini",
				choices: [
					{
						index: 0,
						delta: { role: "assistant" },
						finish_reason: null,
					},
				],
				usage: null,
			});
			expect(warn).not.toHaveBeenCalled();
		},
	);

	it("maps AWS Bedrock reasoning deltas to OpenAI reasoning chunks", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-sonnet-4-6",
			{
				__aws_event_type: "contentBlockDelta",
				contentBlockIndex: 0,
				delta: {
					reasoningContent: {
						text: "Need to compare the constraints first.",
					},
				},
			},
			[],
		);

		expect(result).toMatchObject({
			object: "chat.completion.chunk",
			model: "anthropic.claude-sonnet-4-6",
			choices: [
				{
					index: 0,
					delta: {
						reasoning: "Need to compare the constraints first.",
						role: "assistant",
					},
					finish_reason: null,
				},
			],
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it("emits AWS Bedrock thinking as a replayable signed detail", () => {
		const anthropicThinkingText = new Map<number, string>();
		const chunks = [
			{ text: "Compare the " },
			{ text: "constraints." },
			{ signature: "upstream-signature" },
			{ redactedContent: "upstream-redacted-payload" },
		].map((reasoningContent) =>
			transformStreamingToOpenai(
				"aws-bedrock",
				"anthropic.claude-sonnet-4-6",
				{
					__aws_event_type: "contentBlockDelta",
					contentBlockIndex: "redactedContent" in reasoningContent ? 1 : 0,
					delta: { reasoningContent },
				},
				[],
				undefined,
				true,
				undefined,
				undefined,
				{ anthropicThinkingText },
			),
		);
		const details = chunks.flatMap(
			(chunk) => chunk.choices[0].delta.reasoning_details ?? [],
		);

		expect(
			chunks.map((chunk) => extractReasoning(chunk, "aws-bedrock")).join(""),
		).toBe("Compare the constraints.");
		expect(anthropicThinkingBlocksFor("aws-bedrock", details)).toEqual([
			{
				type: "thinking",
				thinking: "Compare the constraints.",
				signature: "upstream-signature",
			},
			{ type: "redacted_thinking", data: "upstream-redacted-payload" },
		]);
		expect(anthropicThinkingBlocksFor("anthropic", details)).toEqual([]);
	});

	it("maps AWS Bedrock messageStop refusal to content_filter", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-fable-5",
			{
				__aws_event_type: "messageStop",
				stopReason: "refusal",
			},
			[],
		);

		expect(result).toMatchObject({
			object: "chat.completion.chunk",
			choices: [
				{
					index: 0,
					delta: {},
					finish_reason: "content_filter",
				},
			],
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it("maps AWS Bedrock metadata cache creation details", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
			{
				__aws_event_type: "metadata",
				usage: {
					inputTokens: 10,
					cacheReadInputTokens: 0,
					cacheWriteInputTokens: 1000,
					cacheDetails: [
						{ ttl: "1h", inputTokens: 700 },
						{ ttl: "5m", inputTokens: 300 },
					],
					outputTokens: 1,
					totalTokens: 1011,
				},
			},
			[],
		);

		expect(result).toMatchObject({
			object: "chat.completion.chunk",
			model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
			usage: {
				prompt_tokens: 1010,
				completion_tokens: 1,
				total_tokens: 1011,
				prompt_tokens_details: {
					cached_tokens: 0,
					cache_write_tokens: 1000,
					cache_creation_tokens: 1000,
					cache_creation: {
						ephemeral_5m_input_tokens: 300,
						ephemeral_1h_input_tokens: 700,
					},
				},
			},
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it("treats known AWS Bedrock citation deltas as handled", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-sonnet-4-6",
			{
				__aws_event_type: "contentBlockDelta",
				contentBlockIndex: 0,
				delta: {
					citation: {
						title: "Example citation",
					},
				},
			},
			[],
		);

		expect(result).toBeNull();
		expect(warn).not.toHaveBeenCalled();
	});

	it("warns on unknown AWS Bedrock contentBlockDelta members", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-sonnet-4-6",
			{
				__aws_event_type: "contentBlockDelta",
				contentBlockIndex: 0,
				delta: {
					SDK_UNKNOWN_MEMBER: {
						name: "futureDelta",
					},
				},
			},
			[],
		);

		expect(result).toBeNull();
		expect(warn).toHaveBeenCalledWith(
			"[streaming] Unrecognized AWS Bedrock event type",
			expect.objectContaining({
				provider: "aws-bedrock",
				model: "anthropic.claude-sonnet-4-6",
				eventType: "contentBlockDelta",
			}),
		);
	});

	it("treats AWS Bedrock contentBlockStop as handled", () => {
		warn.mockClear();

		const result = transformStreamingToOpenai(
			"aws-bedrock",
			"anthropic.claude-sonnet-4-6",
			{
				__aws_event_type: "contentBlockStop",
				contentBlockIndex: 0,
			},
			[],
		);

		expect(result).toBeNull();
		expect(warn).not.toHaveBeenCalled();
	});

	it("drops Azure prompt-filter-only leading chunk", () => {
		const result = transformStreamingToOpenai(
			"azure",
			"gpt-5.5",
			{
				id: "",
				object: "",
				created: 0,
				model: "",
				choices: [],
				prompt_filter_results: [
					{ prompt_index: 0, content_filter_results: {} },
				],
			},
			[],
		);

		expect(result).toBeNull();
	});

	it("preserves Azure Responses API output_text deltas", () => {
		const result = transformStreamingToOpenai(
			"azure",
			"gpt-5.5",
			{
				type: "response.output_text.delta",
				content_index: 0,
				delta: "Hi",
				item_id: "msg_123",
				output_index: 1,
				sequence_number: 6,
			},
			[],
		);

		expect(result?.choices?.[0]?.delta?.content).toBe("Hi");
	});

	describe("Responses API refusals", () => {
		const transform = (data: Record<string, unknown>) =>
			transformStreamingToOpenai("openai", "gpt-5-mini", data, []);

		it("maps response.refusal.delta to delta.refusal", () => {
			const result = transform({
				type: "response.refusal.delta",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				delta: "I can't",
			});
			expect(result?.choices?.[0]?.delta).toEqual({
				role: "assistant",
				refusal: "I can't",
			});
		});

		it("emits nothing for response.refusal.done and does not warn", () => {
			warn.mockClear();
			const result = transform({
				type: "response.refusal.done",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				refusal: "I can't help.",
			});
			expect(result?.choices?.[0]?.delta).toEqual({ role: "assistant" });
			expect(warn).not.toHaveBeenCalled();
		});

		it("emits no content for a refusal content_part.added", () => {
			const result = transform({
				type: "response.content_part.added",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				part: { type: "refusal", refusal: "" },
			});
			expect(result?.choices?.[0]?.delta).toEqual({ role: "assistant" });
		});
	});

	it("surfaces encrypted reasoning from output_item.done as reasoning_details", () => {
		const result = transformStreamingToOpenai(
			"openai",
			"gpt-5.5",
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_upstream",
					summary: [{ type: "summary_text", text: "thinking..." }],
					encrypted_content: "gAAAA-encrypted-blob",
				},
				sequence_number: 5,
			},
			[],
		);

		expect(result?.choices?.[0]?.delta?.reasoning_details).toEqual([
			{
				type: "reasoning.encrypted",
				data: "gAAAA-encrypted-blob",
				id: "rs_upstream",
				format: "openai-responses-v1",
				index: 0,
			},
		]);
	});

	it("separates Arrow commentary from the SVG answer that follows it", () => {
		const commentaryDone = {
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				role: "assistant",
				phase: "commentary",
				content: [{ type: "output_text", text: "Drawing the icon." }],
			},
		};
		const contentFor = (provider: Provider, data: object) =>
			transformStreamingToOpenai(provider, "arrow-2.5", data, []).choices[0]
				.delta.content;

		expect(contentFor("quiver", commentaryDone)).toBe("\n\n");
		expect(
			contentFor("quiver", {
				...commentaryDone,
				item: { ...commentaryDone.item, phase: "final_answer" },
			}),
		).toBeUndefined();
		expect(contentFor("openai", commentaryDone)).toBeUndefined();
	});

	it("streams the finished Arrow drawing as an image as well", () => {
		const svg = "<svg></svg>";
		const imagesFor = (provider: Provider) =>
			transformStreamingToOpenai(
				provider,
				"arrow-2.5",
				{
					type: "response.output_item.done",
					output_index: 1,
					item: {
						type: "message",
						role: "assistant",
						phase: "final_answer",
						content: [
							{ type: "output_text", text: `\`\`\`svg\n${svg}\n\`\`\`` },
						],
					},
				},
				[],
			).choices[0].delta.images;

		expect(imagesFor("quiver")).toEqual([
			{
				type: "image_url",
				image_url: {
					url: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
				},
			},
		]);
		expect(imagesFor("openai")).toBeUndefined();
	});

	it("emits a plain delta for output_item.done without encrypted reasoning", () => {
		const result = transformStreamingToOpenai(
			"openai",
			"gpt-5.5",
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_upstream",
					summary: [{ type: "summary_text", text: "thinking..." }],
				},
				sequence_number: 5,
			},
			[],
		);

		expect(result?.choices?.[0]?.delta).toEqual({ role: "assistant" });
	});

	it("preserves Azure Responses API response.completed usage", () => {
		const result = transformStreamingToOpenai(
			"azure",
			"gpt-5.5",
			{
				type: "response.completed",
				response: {
					id: "resp_123",
					created_at: 1234567890,
					model: "gpt-5.5",
					usage: {
						input_tokens: 8,
						output_tokens: 17,
						total_tokens: 25,
						output_tokens_details: { reasoning_tokens: 9 },
					},
				},
				sequence_number: 11,
			},
			[],
		);

		expect(result?.usage).toMatchObject({
			prompt_tokens: 8,
			completion_tokens: 17,
			total_tokens: 25,
			reasoning_tokens: 9,
		});
		expect(result?.choices?.[0]?.finish_reason).toBe("stop");
	});

	it("preserves Google finishReason on a final chunk that also has text", () => {
		const result = transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-2.5-pro",
			{
				candidates: [
					{
						content: {
							role: "model",
							parts: [{ text: "Done." }],
						},
						finishReason: "STOP",
						index: 0,
					},
				],
				modelVersion: "gemini-2.5-pro",
				responseId: "resp_final",
			},
			[],
		);

		expect(result).toMatchObject({
			id: "resp_final",
			choices: [
				{
					index: 0,
					delta: { role: "assistant", content: "Done." },
					finish_reason: "stop",
				},
			],
		});
	});

	it("maps Google MAX_TOKENS on a final chunk that also has text", () => {
		const result = transformStreamingToOpenai(
			"google-vertex",
			"gemini-2.5-pro",
			{
				candidates: [
					{
						content: {
							role: "model",
							parts: [{ text: "Partial answer" }],
						},
						finishReason: "MAX_TOKENS",
						index: 0,
					},
				],
			},
			[],
		);

		expect(result?.choices?.[0]).toMatchObject({
			delta: { role: "assistant", content: "Partial answer" },
			finish_reason: "length",
		});
	});

	it("keeps Google finish_reason null when a content chunk has no finishReason", () => {
		const result = transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-2.5-flash",
			{
				candidates: [
					{
						content: {
							role: "model",
							parts: [{ text: "Still streaming" }],
						},
						index: 0,
					},
				],
			},
			[],
		);

		expect(result?.choices?.[0]).toMatchObject({
			delta: { role: "assistant", content: "Still streaming" },
			finish_reason: null,
		});
	});

	it("maps Google STOP to tool_calls on a final function-call chunk", () => {
		const result = transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-2.5-pro",
			{
				candidates: [
					{
						content: {
							role: "model",
							parts: [
								{
									functionCall: {
										name: "get_weather",
										args: { city: "Paris" },
									},
								},
							],
						},
						finishReason: "STOP",
						index: 0,
					},
				],
			},
			[],
		);

		expect(result?.choices?.[0]).toMatchObject({
			delta: {
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						type: "function",
						function: {
							name: "get_weather",
							arguments: JSON.stringify({ city: "Paris" }),
						},
					},
				],
			},
			finish_reason: "tool_calls",
		});
	});

	it("maps Google usage-only trailing chunk without logging", () => {
		warn.mockClear();
		error.mockClear();

		const result = transformStreamingToOpenai(
			"google-vertex",
			"gemini-2.5-pro",
			{
				usageMetadata: {
					promptTokenCount: 12,
					candidatesTokenCount: 34,
					totalTokenCount: 46,
				},
				modelVersion: "gemini-2.5-pro",
				createTime: "2026-07-22T04:37:29.687Z",
				responseId: "resp_abc",
			},
			[],
		);

		expect(result).toMatchObject({
			id: "resp_abc",
			object: "chat.completion.chunk",
			model: "gemini-2.5-pro",
			choices: [
				{
					index: 0,
					delta: { role: "assistant" },
					finish_reason: null,
				},
			],
			usage: {
				prompt_tokens: 12,
				completion_tokens: 34,
				total_tokens: 46,
			},
		});
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	it("does not double-count Gemini thoughts already included in candidates when tool use is present", () => {
		const result = transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-2.5-flash",
			{
				usageMetadata: {
					promptTokenCount: 100,
					candidatesTokenCount: 150,
					thoughtsTokenCount: 50,
					toolUsePromptTokenCount: 25,
					totalTokenCount: 275,
				},
				modelVersion: "gemini-2.5-flash",
				responseId: "resp_thoughts_tool",
			},
			[],
		);

		expect(result?.usage).toMatchObject({
			prompt_tokens: 100,
			completion_tokens: 150,
			total_tokens: 275,
			reasoning_tokens: 50,
		});
	});

	it("logs error for Google chunk with no candidates and no usage", () => {
		warn.mockClear();
		error.mockClear();

		transformStreamingToOpenai(
			"google-ai-studio",
			"gemini-2.5-pro",
			{
				modelVersion: "gemini-2.5-pro",
				responseId: "resp_def",
			},
			[],
		);

		expect(error).toHaveBeenCalledWith(
			"[transform-streaming-to-openai] Google streaming chunk missing candidates",
			expect.objectContaining({ hasCandidates: false }),
		);
	});
	it("tracks signed text offsets separately for streamed candidates", () => {
		const googleThoughtSignatureState = new Map<
			number,
			{ textOffset: number; index: number }
		>();
		const transform = (candidates: unknown[]) =>
			transformStreamingToOpenai(
				"google-vertex",
				"gemini-3.5-flash",
				{ candidates },
				[],
				undefined,
				true,
				undefined,
				undefined,
				{ googleThoughtSignatureState },
			);
		transform([
			{ index: 0, content: { parts: [{ text: "First" }] } },
			{ index: 1, content: { parts: [{ text: "Second" }] } },
		]);
		const result = transform([
			{
				index: 1,
				content: {
					parts: [{ text: "", thoughtSignature: "second-signature" }],
				},
			},
			{
				index: 0,
				content: { parts: [{ text: "", thoughtSignature: "first-signature" }] },
			},
		]);
		expect(result.choices[0].delta.reasoning_details).toMatchObject([
			{
				signature: "second-signature",
				index: 0,
				google_part: { text_offset: 6 },
			},
		]);
		expect(result.choices[1].delta.reasoning_details).toMatchObject([
			{
				signature: "first-signature",
				index: 0,
				google_part: { text_offset: 5 },
			},
		]);
	});
});

describe("perplexity agent api streaming", () => {
	it("emits sources with dates on the search_results item", () => {
		const result = transformStreamingToOpenai(
			"perplexity",
			"perplexity/sonar",
			{
				type: "response.output_item.done",
				output_index: 0,
				response: { id: "resp_1", created_at: 1789819970 },
				item: {
					type: "search_results",
					queries: ["artemis"],
					results: [
						{
							id: 1,
							url: "https://www.nasa.gov/artemis",
							title: "Artemis News",
							snippet: "Artemis II flew.",
							date: "2026-09-16",
							last_updated: "2026-09-17",
							source: "web",
						},
					],
				},
			},
			[],
		);

		expect(result.search_results).toEqual([
			{
				url: "https://www.nasa.gov/artemis",
				title: "Artemis News",
				snippet: "Artemis II flew.",
				date: "2026-09-16",
				last_updated: "2026-09-17",
				source: "web",
			},
		]);
		expect(result.citations).toEqual(["https://www.nasa.gov/artemis"]);
		expect(result.choices[0].delta.annotations).toEqual([
			{
				type: "url_citation",
				url_citation: {
					url: "https://www.nasa.gov/artemis",
					title: "Artemis News",
					start_index: 0,
					end_index: 0,
					date: "2026-09-16",
					last_updated: "2026-09-17",
				},
			},
		]);
	});

	it("maps output_text deltas to content", () => {
		const result = transformStreamingToOpenai(
			"perplexity",
			"perplexity/sonar",
			{
				type: "response.output_text.delta",
				delta: "Artemis",
				response: { id: "resp_1", created_at: 1789819970 },
			},
			[],
		);

		expect(result.choices[0].delta.content).toBe("Artemis");
	});

	it("drops Perplexity's search progress events", () => {
		expect(
			transformStreamingToOpenai(
				"perplexity",
				"perplexity/sonar",
				{ type: "response.reasoning.search_queries", queries: ["artemis"] },
				[],
			),
		).toBeNull();
	});

	it("still handles Sonar chat/completions chunks", () => {
		const result = transformStreamingToOpenai(
			"perplexity",
			"perplexity/sonar-pro",
			{
				id: "chunk-1",
				object: "chat.completion.chunk",
				created: 1234567890,
				model: "sonar-pro",
				choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
				search_results: [{ url: "https://example.com", date: "2026-09-01" }],
			},
			[],
		);

		expect(result.choices[0].delta.content).toBe("hi");
		// Top-level passthrough is how Sonar callers already receive sources.
		expect(result.search_results).toEqual([
			{ url: "https://example.com", date: "2026-09-01" },
		]);
	});
});

describe("web search sources", () => {
	it("emits the sources of a finished OpenAI web_search_call", () => {
		const result = transformStreamingToOpenai(
			"openai",
			"openai/gpt-5",
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "web_search_call",
					status: "completed",
					action: {
						type: "search",
						sources: [
							{ type: "url", url: "https://example.com/a" },
							{ type: "api", name: "oai-sports" },
						],
					},
				},
			},
			[],
		);

		expect(result.choices[0].delta.annotations).toEqual([
			{
				type: "url_citation",
				url_citation: {
					url: "https://example.com/a",
					title: "https://example.com/a",
					start_index: 0,
					end_index: 0,
				},
			},
		]);
	});

	it("emits ZAI's top-level web_search results", () => {
		const result = transformStreamingToOpenai(
			"zai",
			"zai/glm-5",
			{
				id: "chunk-1",
				object: "chat.completion.chunk",
				created: 1234567890,
				model: "glm-5",
				choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
				web_search: [{ title: "A", link: "https://example.com/a" }],
			},
			[],
		);

		expect(result.choices[0].delta.content).toBe("hi");
		expect(result.choices[0].delta.annotations).toEqual([
			{
				type: "url_citation",
				url_citation: {
					url: "https://example.com/a",
					title: "A",
					start_index: 0,
					end_index: 0,
				},
			},
		]);
	});
});
