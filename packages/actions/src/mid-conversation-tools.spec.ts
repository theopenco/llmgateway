import { describe, expect, it } from "vitest";

import { dropEmptyAssistantTurns } from "./drop-empty-assistant-turns.js";
import {
	filterToolLoads,
	placeAnthropicToolAdditions,
	requestLoadsTools,
} from "./mid-conversation-tools.js";
import { prepareRequestBody } from "./prepare-request-body.js";

import type {
	BaseMessage,
	OpenAIToolInput,
	ProviderId,
	ToolChoiceType,
} from "@llmgateway/models";

const tool = (name: string): OpenAIToolInput => ({
	type: "function",
	function: { name, parameters: { type: "object", properties: {} } },
});

const conversation = [
	{ role: "system", content: "Be brief." },
	{ role: "user", content: "Load the skill." },
	{
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: "load_skill", arguments: "{}" },
			},
		],
	},
	{
		role: "tool",
		tool_call_id: "call_1",
		content: "loaded",
		loads_tools: ["lookup"],
	},
	{
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_2",
				type: "function",
				function: { name: "lookup", arguments: "{}" },
			},
		],
	},
	{ role: "tool", tool_call_id: "call_2", content: "Bob" },
] as unknown as BaseMessage[];

async function prepare(
	provider: ProviderId,
	model: string,
	options: {
		toolChoice?: ToolChoiceType;
		useResponsesApi?: boolean;
		tools?: OpenAIToolInput[];
		parallelToolCalls?: boolean;
	} = {},
): Promise<any> {
	return await prepareRequestBody(
		provider,
		model,
		null,
		model,
		conversation,
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		options.tools ?? [tool("load_skill"), tool("lookup")],
		options.toolChoice,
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
		options.useResponsesApi,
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
		undefined,
		undefined,
		undefined,
		options.parallelToolCalls,
	);
}

const names = (tools: any[] | undefined) =>
	tools?.map((entry) => entry.name ?? entry.function?.name);

describe("tools added mid-conversation", () => {
	it("adds them in place on OpenAI's Responses API", async () => {
		const body = await prepare("openai", "gpt-5.4", { useResponsesApi: true });

		expect(names(body.tools)).toEqual(["load_skill"]);
		const index = body.input.findIndex(
			(item: any) => item.type === "additional_tools",
		);
		expect(body.input[index]).toMatchObject({
			role: "developer",
			tools: [{ type: "function", name: "lookup" }],
		});
		expect(body.input[index - 1]).toMatchObject({
			type: "function_call_output",
			call_id: "call_1",
		});
		expect(body.input[index + 1]).toMatchObject({
			type: "function_call",
			name: "lookup",
			namespace: "lookup",
		});
	});

	it("adds them in place on Claude", async () => {
		const body = await prepare("anthropic", "claude-opus-4-8");

		expect(names(body.tools)).toEqual(["load_skill"]);
		expect(body.messages.map((message: any) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"system",
			"assistant",
			"user",
		]);
		expect(body.messages[3].content).toEqual([
			{
				type: "tool_addition",
				tool: {
					type: "tool_definition",
					definition: expect.objectContaining({ name: "lookup" }),
				},
			},
		]);
	});

	it("keeps parallel_tool_calls when no tool is left up front", async () => {
		const options = {
			tools: [tool("lookup")],
			parallelToolCalls: false,
			useResponsesApi: true,
		};
		const openai = await prepare("openai", "gpt-5.4", options);
		expect(openai).toMatchObject({ parallel_tool_calls: false });
		expect(openai.tools).toBeUndefined();

		const claude = await prepare("anthropic", "claude-opus-4-8", options);
		expect(claude.tool_choice).toEqual({
			type: "auto",
			disable_parallel_tool_use: true,
		});
		expect(claude.tools).toBeUndefined();
	});

	it.each([
		["anthropic", "claude-sonnet-4-6", {}],
		// Takes mid-conversation system messages, but no tools.
		["anthropic", "claude-sonnet-5", {}],
		["vertex-anthropic", "claude-opus-4-8", {}],
		["openai", "gpt-4o-mini", { useResponsesApi: false }],
		["mistral", "mistral-large-latest", {}],
		[
			"openai",
			"gpt-5.4",
			{
				useResponsesApi: true,
				toolChoice: { type: "function", function: { name: "lookup" } },
			},
		],
	] as const)(
		"declares them up front on %s/%s",
		async (provider, model, options) => {
			const body = await prepare(provider, model, options);

			expect(names(body.tools)).toEqual(["load_skill", "lookup"]);
			expect(JSON.stringify(body)).not.toMatch(
				/loads_tools|additional_tools|tool_addition/,
			);
		},
	);
});

describe("tool load markers", () => {
	it("ignores a tool the conversation already called", () => {
		const messages = conversation.map((message, index) =>
			index === conversation.length - 1
				? { ...message, loads_tools: ["lookup", "other"] }
				: message,
		);
		expect(filterToolLoads(messages, () => true).at(-1)?.loads_tools).toEqual([
			"other",
		]);
	});

	it("constrain routing only when a tool can be added", () => {
		const tools = [tool("load_skill"), tool("lookup")];
		expect(requestLoadsTools(conversation, tools, undefined)).toBe(true);
		expect(requestLoadsTools(conversation, [tool("other")], undefined)).toBe(
			false,
		);
		expect(
			requestLoadsTools(conversation, tools, {
				type: "function",
				function: { name: "lookup" },
			}),
		).toBe(false);
		expect(requestLoadsTools(conversation.slice(0, 3), tools, "auto")).toBe(
			false,
		);
	});

	it("move off a dropped empty turn", () => {
		const { messages } = dropEmptyAssistantTurns([
			{ role: "user", content: "a", loads_tools: ["x"] },
			{ role: "assistant", content: "", loads_tools: ["y"] },
			{ role: "user", content: "b" },
		]);
		expect(messages).toEqual([
			{ role: "user", content: "a", loads_tools: ["x", "y"] },
			{ role: "user", content: "b" },
		]);
	});
});

describe("placeAnthropicToolAdditions", () => {
	const definitions = new Map([["a", { name: "a" }]]);
	const text = (role: "user" | "assistant", loads?: string[]) => ({
		role,
		content: [{ type: "text" as const, text: "x" }],
		...(loads && { loads_tools: loads }),
	});
	const place = (
		messages: Parameters<typeof placeAnthropicToolAdditions>[0],
	) => {
		const result = placeAnthropicToolAdditions(messages, definitions);
		return {
			roles: result.messages.map((message) => message.role),
			placed: [...result.placed],
		};
	};

	it("waits for the next user turn", () => {
		expect(
			place([text("user"), text("assistant", ["a"]), text("user")]),
		).toEqual({
			roles: ["user", "assistant", "user", "system"],
			placed: ["a"],
		});
	});

	it("leaves a tool unplaced after a trailing assistant turn", () => {
		expect(place([text("user"), text("assistant", ["a"])])).toEqual({
			roles: ["user", "assistant"],
			placed: [],
		});
	});

	it("ignores a name without a definition", () => {
		expect(place([text("user", ["gone"])])).toEqual({
			roles: ["user"],
			placed: [],
		});
	});
});
