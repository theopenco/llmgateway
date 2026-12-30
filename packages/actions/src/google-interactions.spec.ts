import { describe, expect, it } from "vitest";

import {
	createGoogleInteractionStreamConverter,
	fromGoogleInteraction,
	isGoogleInteractionsRequest,
	toGoogleInteractionsUrl,
} from "./google-interactions.js";
import { prepareRequestBody } from "./prepare-request-body.js";

import type {
	BaseMessage,
	OpenAIToolInput,
	ToolChoiceType,
} from "@llmgateway/models";

const tool = (name: string): OpenAIToolInput => ({
	type: "function",
	function: { name, parameters: { type: "object", properties: {} } },
});

async function prepare(
	messages: unknown[],
	{
		model = "gemini-4-neon",
		toolChoice,
		n,
		optIn = true,
	}: {
		model?: string;
		toolChoice?: ToolChoiceType;
		n?: number;
		optIn?: boolean;
	} = {},
): Promise<any> {
	const args = [
		"google-ai-studio",
		model,
		null,
		model,
		messages as BaseMessage[],
		true,
	] as unknown as Parameters<typeof prepareRequestBody>;
	args[7] = 100;
	args[12] = [tool("load_skill"), tool("lookup")];
	args[13] = toolChoice;
	args[14] = "low";
	args[15] = true;
	args[29] = n;
	args[45] = optIn;
	return await prepareRequestBody(...args);
}

const call = (id: string, name: string, signature?: string) => ({
	id,
	type: "function",
	function: { name, arguments: '{"q":1}' },
	...(signature && {
		extra_content: { google: { thought_signature: signature } },
	}),
});
const declaration = (name: string) =>
	expect.objectContaining({ type: "function", name });

describe("Google Interactions requests", () => {
	it("replays a conversation and declares a new tool in the tool result", async () => {
		const body = await prepare([
			{ role: "user", content: "Load it." },
			{
				role: "assistant",
				content: "Loading.",
				tool_calls: [call("a", "load_skill", "sig"), call("b", "load_skill")],
			},
			{ role: "tool", tool_call_id: "a", content: "one" },
			{
				role: "tool",
				tool_call_id: "b",
				content: "two",
				loads_tools: ["lookup"],
			},
		]);

		expect(body).toMatchObject({
			model: "gemini-4-neon",
			store: false,
			stream: true,
			generation_config: {
				max_output_tokens: 100,
				thinking_level: "low",
				thinking_summaries: "auto",
			},
		});
		expect(body.tools).toEqual([declaration("load_skill")]);
		expect(body.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "Load it." }] },
			{ type: "model_output", content: [{ type: "text", text: "Loading." }] },
			{ type: "thought", signature: "sig" },
			{
				type: "function_call",
				id: "call_0",
				name: "load_skill",
				arguments: { q: 1 },
			},
			{
				type: "function_call",
				id: "call_1",
				name: "load_skill",
				arguments: { q: 1 },
			},
			{
				type: "function_result",
				name: "load_skill",
				call_id: "call_0",
				result: [{ type: "text", text: "one" }],
			},
			{
				type: "function_result",
				name: "load_skill",
				call_id: "call_1",
				result: [{ type: "text", text: "two" }, declaration("lookup")],
			},
		]);
	});

	it("adds a tool between turns with a system_input step", async () => {
		const body = await prepare([
			{ role: "user", content: "Hi" },
			{ role: "assistant", content: "Hello", loads_tools: ["lookup"] },
			{ role: "user", content: "Find Bob" },
		]);
		expect(body.input.map((step: any) => step.type)).toEqual([
			"user_input",
			"model_output",
			"system_input",
			"user_input",
		]);
		expect(body.input[2].added_tools).toEqual([declaration("lookup")]);
	});

	it("adds every tool of a turn in one step", async () => {
		const body = await prepare([
			{ role: "assistant", content: "Hello", loads_tools: ["lookup"] },
			{ role: "user", content: "a", loads_tools: ["load_skill"] },
			{ role: "user", content: "b" },
		]);
		expect(body.input.map((step: any) => step.type)).toEqual([
			"model_output",
			"system_input",
			"user_input",
			"user_input",
		]);
		expect(body.input[1].added_tools).toEqual([
			declaration("lookup"),
			declaration("load_skill"),
		]);
		expect(body.tools).toBeUndefined();
	});

	it("uses the tool result of a turn that has one", async () => {
		const body = await prepare([
			{ role: "user", content: "Load it." },
			{
				role: "assistant",
				content: null,
				tool_calls: [call("a", "load_skill")],
			},
			{ role: "tool", tool_call_id: "a", content: "ok" },
			{ role: "user", content: "a" },
			{ role: "user", content: "b", loads_tools: ["lookup"] },
		]);
		expect(body.input.some((step: any) => step.type === "system_input")).toBe(
			false,
		);
		expect(
			body.input.find((step: any) => step.type === "function_result").result,
		).toEqual([{ type: "text", text: "ok" }, declaration("lookup")]);
	});

	it("pairs results with calls of the same tool by id", async () => {
		const body = await prepare([
			{ role: "user", content: "Go" },
			{
				role: "assistant",
				content: null,
				tool_calls: [call("a", "lookup"), call("b", "lookup")],
			},
			{ role: "tool", tool_call_id: "b", content: "B" },
			{ role: "tool", tool_call_id: "a", content: "A" },
		]);
		expect(
			body.input
				.filter((step: any) => step.type === "function_result")
				.map((step: any) => [step.call_id, step.result[0].text]),
		).toEqual([
			["call_1", "B"],
			["call_0", "A"],
		]);
	});

	it("declares a tool up front when it has no place", async () => {
		const body = await prepare([
			{ role: "user", content: "Hi" },
			{ role: "assistant", content: "Hello", loads_tools: ["lookup"] },
		]);
		expect(body.input).toHaveLength(2);
		expect(body.tools).toEqual([
			declaration("load_skill"),
			declaration("lookup"),
		]);
	});

	it("declares every tool up front for a forced choice", async () => {
		const body = await prepare(
			[
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: "Hello", loads_tools: ["lookup"] },
				{ role: "user", content: "Find Bob" },
			],
			{ toolChoice: { type: "function", function: { name: "lookup" } } },
		);
		expect(body.tools).toHaveLength(2);
		expect(body.generation_config.tool_choice).toEqual({
			allowed_tools: { mode: "any", tools: ["lookup"] },
		});
	});

	it.each([
		["without the opt-in", { optIn: false }],
		["on a model that cannot add tools", { model: "gemini-3.6-flash" }],
		["with several choices", { n: 2 }],
	])("stays on generateContent %s", async (_name, options) => {
		const body = await prepare(
			[
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: "Hello", loads_tools: ["lookup"] },
				{ role: "user", content: "Find Bob" },
			],
			options,
		);
		expect(isGoogleInteractionsRequest("google-ai-studio", body)).toBe(false);
		expect(body.contents).toHaveLength(3);
		expect(JSON.stringify(body)).not.toContain("loadsTools");
	});

	it("derives the endpoint and keeps the key", () => {
		expect(
			toGoogleInteractionsUrl(
				"https://example.com/v1beta/models/gemini-4-neon:streamGenerateContent?key=k&alt=sse",
			),
		).toBe("https://example.com/v1beta/interactions?key=k");
	});
});

describe("Google Interactions answers", () => {
	const usage = {
		total_input_tokens: 10,
		total_output_tokens: 5,
		total_thought_tokens: 3,
		total_tool_use_tokens: 0,
		total_cached_tokens: 4,
		total_tokens: 18,
		input_tokens_by_modality: [{ modality: "text", tokens: 10 }],
	};
	const usageMetadata = {
		promptTokenCount: 10,
		candidatesTokenCount: 5,
		thoughtsTokenCount: 3,
		cachedContentTokenCount: 4,
		totalTokenCount: 18,
		promptTokensDetails: [{ modality: "TEXT", tokenCount: 10 }],
		serviceTier: "priority",
	};
	const signedCall = {
		functionCall: { name: "lookup", args: { q: "Bob" } },
		thoughtSignature: "sig",
	};

	it("translates a finished interaction", () => {
		expect(
			fromGoogleInteraction({
				status: "requires_action",
				model: "gemini-4-neon",
				service_tier: "priority",
				usage,
				steps: [
					{
						type: "thought",
						signature: "sig",
						summary: [{ type: "text", text: "Hm" }],
					},
					{ type: "function_call", name: "lookup", arguments: { q: "Bob" } },
				],
			}),
		).toMatchObject({
			candidates: [
				{
					content: { parts: [{ text: "Hm", thought: true }, signedCall] },
					finishReason: "STOP",
				},
			],
			usageMetadata,
		});
	});

	it("reports a cut-off answer without steps", () => {
		expect(fromGoogleInteraction({ status: "incomplete" })).toMatchObject({
			candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }],
		});
	});

	it("does not report a failed interaction as an answer", () => {
		expect(
			fromGoogleInteraction({
				status: "failed",
				steps: [{ type: "model_output", content: [{ text: "par" }] }],
			}),
		).toEqual({ candidates: [] });
		expect(
			createGoogleInteractionStreamConverter("resp")({
				event_type: "interaction.completed",
				interaction: { status: "failed" },
			}),
		).toEqual([
			{
				error: {
					message: "The interaction ended as failed",
					code: "upstream_error",
				},
			},
		]);
	});

	it("translates a stream", () => {
		const convert = createGoogleInteractionStreamConverter("resp");
		const events = [
			{ event_type: "interaction.created", interaction: {} },
			{ event_type: "step.start", step: { type: "thought" } },
			{
				event_type: "step.delta",
				delta: { type: "thought_signature", signature: "sig" },
			},
			{ event_type: "step.stop" },
			{
				event_type: "step.start",
				step: { type: "function_call", name: "lookup", arguments: {} },
			},
			{
				event_type: "step.delta",
				delta: { type: "arguments_delta", arguments: '{"q":' },
			},
			{
				event_type: "step.delta",
				delta: { type: "arguments_delta", arguments: '"Bob"}' },
			},
			{ event_type: "step.stop" },
			{
				event_type: "interaction.completed",
				interaction: {
					status: "requires_action",
					usage,
					service_tier: "priority",
				},
			},
		];
		expect(events.flatMap(convert)).toMatchObject([
			{
				candidates: [{ content: { parts: [signedCall] } }],
				responseId: "resp",
			},
			{
				candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
				usageMetadata,
			},
		]);
	});

	it("passes a stream error on", () => {
		const error = { message: "Deadline expired", code: "gateway_timeout" };
		expect(
			createGoogleInteractionStreamConverter("resp")({
				event_type: "error",
				error,
			}),
		).toEqual([{ error }]);
	});
});
