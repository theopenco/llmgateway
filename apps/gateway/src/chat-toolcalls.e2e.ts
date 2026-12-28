import "dotenv/config";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/app.js";
import {
	beforeAllHook,
	beforeEachHook,
	generateTestRequestId,
	getConcurrentTestOptions,
	getTestOptions,
	logMode,
	streamingToolCallModels,
	thinkingDisabledForcedToolChoiceModels,
	toolCallModels,
	validateLogByRequestId,
} from "@/chat-helpers.e2e.js";
import { readAll } from "@/test-utils/test-helpers.js";

import { createToolVerificationRequest } from "@llmgateway/actions";

describe("e2e", getConcurrentTestOptions(), () => {
	beforeAll(beforeAllHook);

	beforeEach(beforeEachHook);

	test("empty", () => {
		expect(true).toBe(true);
	});

	test.each(toolCallModels)(
		"tool calls $model",
		getTestOptions(),
		async ({ model }) => {
			const requestId = generateTestRequestId();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-request-id": requestId,
					"x-no-fallback": "true",
					Authorization: `Bearer real-token`,
				},
				body: JSON.stringify(createToolVerificationRequest(model)),
			});

			const json = await res.json();
			if (logMode) {
				console.log("tool calls response:", JSON.stringify(json, null, 2));
			}

			expect(res.status).toBe(200);
			expect(json).toHaveProperty("choices");
			expect(json.choices).toHaveLength(1);
			expect(json.choices[0]).toHaveProperty("message");

			const message = json.choices[0].message;
			expect(message).toHaveProperty("role", "assistant");

			// Should have tool calls since we're asking about weather
			expect(message).toHaveProperty("tool_calls");
			expect(Array.isArray(message.tool_calls)).toBe(true);
			expect(message.tool_calls.length).toBeGreaterThan(0);

			// Validate tool call structure
			const toolCall = message.tool_calls[0];
			expect(toolCall).toHaveProperty("id");
			expect(toolCall).toHaveProperty("type", "function");
			expect(toolCall).toHaveProperty("function");
			expect(toolCall.function).toHaveProperty("name", "get_weather");
			expect(toolCall.function).toHaveProperty("arguments");

			// Parse and validate arguments
			const args = JSON.parse(toolCall.function.arguments);
			expect(args).toHaveProperty("city");
			expect(typeof args.city).toBe("string");
			expect(args.city.toLowerCase()).toContain("san francisco");

			// Check finish reason
			expect(json.choices[0]).toHaveProperty("finish_reason", "tool_calls");

			// Validate logs
			const log = await validateLogByRequestId(requestId);
			expect(log.streamed).toBe(false);

			// Validate usage
			expect(json).toHaveProperty("usage");
			expect(json.usage).toHaveProperty("prompt_tokens");
			expect(json.usage).toHaveProperty("completion_tokens");
			expect(json.usage).toHaveProperty("total_tokens");
			expect(typeof json.usage.prompt_tokens).toBe("number");
			expect(typeof json.usage.completion_tokens).toBe("number");
			expect(typeof json.usage.total_tokens).toBe("number");
			expect(json.usage.prompt_tokens).toBeGreaterThan(0);
			expect(json.usage.completion_tokens).toBeGreaterThan(0);
			expect(json.usage.total_tokens).toBeGreaterThan(0);
		},
	);

	test.each(
		thinkingDisabledForcedToolChoiceModels.flatMap(({ model }) => [
			{
				model,
				toolChoice: "required" as const,
				toolChoiceLabel: "required",
			},
			{
				model,
				toolChoice: {
					type: "function" as const,
					function: { name: "get_weather" },
				},
				toolChoiceLabel: "named function",
			},
		]),
	)(
		"thinking disabled supports $toolChoiceLabel tool choice $model",
		getTestOptions(),
		async ({ model, toolChoice }) => {
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-no-fallback": "true",
					Authorization: `Bearer real-token`,
				},
				body: JSON.stringify({
					model,
					messages: [
						{
							role: "user",
							content: "What's the weather like in San Francisco?",
						},
					],
					tools: [
						{
							type: "function",
							function: {
								name: "get_weather",
								description: "Get the current weather for a given city",
								parameters: {
									type: "object",
									properties: {
										city: { type: "string" },
									},
									required: ["city"],
								},
							},
						},
					],
					tool_choice: toolChoice,
					reasoning_effort: "none",
				}),
			});

			const json = await res.json();
			if (logMode || res.status !== 200) {
				console.log(
					"thinking-disabled tool choice response:",
					JSON.stringify(json, null, 2),
				);
			}

			expect(res.status).toBe(200);
			expect(json.choices[0].message.tool_calls[0]).toMatchObject({
				type: "function",
				function: { name: "get_weather" },
			});
			expect(json.choices[0].finish_reason).toBe("tool_calls");
		},
	);

	test.each(streamingToolCallModels)(
		"streaming tool calls $model",
		getTestOptions(),
		async ({ model }) => {
			const requestId = generateTestRequestId();
			const res = await app.request("/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-request-id": requestId,
					"x-no-fallback": "true",
					Authorization: `Bearer real-token`,
				},
				body: JSON.stringify({
					model: model,
					stream: true,
					messages: [
						{
							role: "system",
							content:
								"You are a weather assistant that can get weather information for cities.",
						},
						{
							role: "user",
							content: "What's the weather like in San Francisco?",
						},
					],
					tools: [
						{
							type: "function",
							function: {
								name: "get_weather",
								description: "Get the current weather for a given city",
								parameters: {
									type: "object",
									properties: {
										city: {
											type: "string",
											description: "The city name to get weather for",
										},
										unit: {
											type: "string",
											enum: ["celsius", "fahrenheit"],
											description: "Temperature unit",
											default: "fahrenheit",
										},
									},
									required: ["city"],
								},
							},
						},
					],
					tool_choice: "required",
				}),
			});

			if (res.status !== 200) {
				console.log("response:", await res.text());
				throw new Error(`Request failed with status ${res.status}`);
			}

			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/event-stream");

			const streamResult = await readAll(res.body);
			if (logMode) {
				console.log(
					"streaming tool calls response:",
					JSON.stringify(streamResult, null, 2),
				);
			}

			expect(streamResult.hasValidSSE).toBe(true);
			expect(streamResult.eventCount).toBeGreaterThan(0);

			// Verify that all streaming responses are transformed to OpenAI format
			expect(streamResult.hasOpenAIFormat).toBe(true);

			// Find chunks with tool calls
			const toolCallChunks = streamResult.chunks.filter(
				(chunk) => chunk.choices?.[0]?.delta?.tool_calls,
			);

			// Should have at least one tool call chunk
			expect(toolCallChunks.length).toBeGreaterThan(0);

			// The first chunk with tool_calls should have id, type, and function.name
			const firstToolCallChunk = toolCallChunks[0];
			const firstToolCall = firstToolCallChunk.choices[0].delta.tool_calls[0];
			expect(firstToolCall).toHaveProperty("id");
			expect(firstToolCall).toHaveProperty("type", "function");
			expect(firstToolCall).toHaveProperty("function");
			expect(firstToolCall.function).toHaveProperty("name", "get_weather");

			// All tool_call delta chunks should have an index for matching
			for (const chunk of toolCallChunks) {
				const toolCall = chunk.choices[0].delta.tool_calls[0];
				// All chunks should have an index
				expect(toolCall).toHaveProperty("index");
				expect(typeof toolCall.index).toBe("number");
				// All chunks should have a function object with arguments
				expect(toolCall).toHaveProperty("function");
			}

			// As with OpenAI, only a call's first chunk carries id, type and name;
			// the rest match by index. Clients append what repeats. Checked for
			// Claude, whose chunks the gateway builds itself; other upstreams'
			// chunks are passed through.
			if (model.includes("claude")) {
				const startedIndexes = new Set<number>();
				for (const chunk of toolCallChunks) {
					const toolCall = chunk.choices[0].delta.tool_calls[0];
					if (startedIndexes.has(toolCall.index)) {
						expect(toolCall).not.toHaveProperty("id");
						expect(toolCall).not.toHaveProperty("type");
						expect(toolCall.function).not.toHaveProperty("name");
					} else {
						startedIndexes.add(toolCall.index);
						expect(toolCall.id).toBeTruthy();
						expect(toolCall.type).toBe("function");
						expect(toolCall.function.name).toBe("get_weather");
					}
				}
			}

			// Accumulate arguments per tool call: a model may emit several
			// parallel calls, and their deltas interleave under separate indexes.
			const argumentsByIndex = new Map<number, string>();
			for (const chunk of toolCallChunks) {
				const toolCall = chunk.choices[0].delta.tool_calls[0];
				const args = toolCall.function.arguments;
				if (args) {
					argumentsByIndex.set(
						toolCall.index,
						(argumentsByIndex.get(toolCall.index) ?? "") + args,
					);
				}
			}

			// Parse and validate the first call's arguments. Extra parallel calls
			// only have to be well-formed JSON — a model that splits one request
			// into several calls may put only some arguments in each.
			const [firstArguments, ...otherArguments] = [
				...argumentsByIndex.values(),
			];
			if (firstArguments) {
				const args = JSON.parse(firstArguments);
				expect(args).toHaveProperty("city");
				expect(typeof args.city).toBe("string");
				expect(args.city.toLowerCase()).toContain("san francisco");
			}
			for (const fullArguments of otherArguments) {
				expect(() => JSON.parse(fullArguments)).not.toThrow();
			}

			// Validate logs
			const log = await validateLogByRequestId(requestId);
			expect(log.streamed).toBe(true);
		},
	);
});
