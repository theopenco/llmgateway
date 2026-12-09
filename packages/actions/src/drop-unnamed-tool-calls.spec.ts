import { describe, expect, test } from "vitest";

import { dropUnnamedToolCalls } from "./drop-unnamed-tool-calls.js";
import { prepareRequestBody } from "./prepare-request-body.js";

import type {
	AnthropicRequestBody,
	BaseMessage,
	OpenAIRequestBody,
	ToolCall,
} from "@llmgateway/models";

function call(id: string, name: string, args = "{}"): ToolCall {
	return { id, type: "function", function: { name, arguments: args } };
}

const user: BaseMessage = { role: "user", content: "List the files." };

describe("dropUnnamedToolCalls", () => {
	test("leaves a valid history untouched", () => {
		const messages: BaseMessage[] = [
			user,
			{ role: "assistant", content: "", tool_calls: [call("call_1", "ls")] },
			{ role: "tool", tool_call_id: "call_1", content: "a.ts" },
		];

		const result = dropUnnamedToolCalls(messages);

		expect(result.droppedToolCalls).toBe(0);
		expect(result.messages).toEqual(messages);
	});

	test("drops an assistant turn holding only an empty tool call, and its result", () => {
		const next: BaseMessage = { role: "user", content: "Try again." };
		const result = dropUnnamedToolCalls([
			user,
			{ role: "assistant", content: "", tool_calls: [call("", "")] },
			{ role: "tool", tool_call_id: "", content: "Tool  not found" },
			next,
		]);

		expect(result.droppedToolCalls).toBe(1);
		expect(result.messages).toEqual([user, next]);
	});

	test("keeps assistant text when its only tool call is unnamed", () => {
		const result = dropUnnamedToolCalls([
			user,
			{
				role: "assistant",
				content: "Let me check.",
				reasoning: "thinking",
				tool_calls: [call("call_x", " ")],
			},
			{ role: "tool", tool_call_id: "call_x", content: "Tool not found" },
		]);

		expect(result.messages).toEqual([
			user,
			{ role: "assistant", content: "Let me check.", reasoning: "thinking" },
		]);
	});

	test("keeps named calls and their results beside an unnamed one", () => {
		const result = dropUnnamedToolCalls([
			user,
			{
				role: "assistant",
				content: null as unknown as string,
				tool_calls: [call("call_1", "ls"), call("", "")],
			},
			{ role: "tool", tool_call_id: "call_1", content: "a.ts" },
			{ role: "tool", tool_call_id: "", content: "Tool  not found" },
		]);

		expect(result.droppedToolCalls).toBe(1);
		expect(result.messages).toEqual([
			user,
			{
				role: "assistant",
				content: null,
				tool_calls: [call("call_1", "ls")],
			},
			{ role: "tool", tool_call_id: "call_1", content: "a.ts" },
		]);
	});

	test("keeps a reasoning-only turn when its only tool call is unnamed", () => {
		const reasoning_details = [{ type: "reasoning.encrypted", data: "opaque" }];
		const result = dropUnnamedToolCalls([
			user,
			{
				role: "assistant",
				content: null as unknown as string,
				reasoning_details,
				tool_calls: [call("", "")],
			},
		]);

		expect(result.messages).toEqual([
			user,
			{ role: "assistant", content: null, reasoning_details },
		]);
	});

	test("recounts phased message positions over the surviving calls", () => {
		const result = dropUnnamedToolCalls([
			user,
			{
				role: "assistant",
				content: "",
				tool_calls: [call("", ""), call("call_1", "ls")],
				message_items: [
					{ text: "Listing.", phase: "commentary", preceding_tool_calls: 1 },
					{ text: "Done.", phase: "final_answer" },
				],
			},
		]);

		expect(result.messages[1]?.tool_calls).toEqual([call("call_1", "ls")]);
		expect(result.messages[1]?.message_items).toEqual([
			{ text: "Listing.", phase: "commentary", preceding_tool_calls: 0 },
			{ text: "Done.", phase: "final_answer" },
		]);
	});

	test("matches legacy function-role results by name", () => {
		const functionResult = (name: string, content: string) =>
			({ role: "function", name, content }) as unknown as BaseMessage;
		const result = dropUnnamedToolCalls([
			user,
			{
				role: "assistant",
				content: "",
				tool_calls: [call("call_1", "ls"), call("", "")],
			},
			functionResult("ls", "a.ts"),
			functionResult("", "Tool  not found"),
		]);

		expect(result.messages).toEqual([
			user,
			{ role: "assistant", content: "", tool_calls: [call("call_1", "ls")] },
			functionResult("ls", "a.ts"),
		]);

		const onlyUnnamed = dropUnnamedToolCalls([
			user,
			{ role: "assistant", content: "", tool_calls: [call("", "")] },
			functionResult("", "Tool  not found"),
		]);
		expect(onlyUnnamed.messages).toEqual([user]);
	});

	test("only matches results directly after the turn", () => {
		const laterResult: BaseMessage = {
			role: "tool",
			tool_call_id: "",
			content: "unrelated",
		};
		const result = dropUnnamedToolCalls([
			user,
			{ role: "assistant", content: "", tool_calls: [call("", "")] },
			user,
			laterResult,
		]);

		expect(result.messages).toEqual([user, user, laterResult]);
	});
});

describe("prepareRequestBody with an unnamed tool call in history", () => {
	const history: BaseMessage[] = [
		user,
		{ role: "assistant", content: "", tool_calls: [call("", "")] },
		{ role: "tool", tool_call_id: "", content: "Tool  not found" },
	];

	test("sends OpenAI-compatible upstreams the history without it", async () => {
		const body = (await prepareRequestBody(
			"openai",
			"gpt-4o-mini",
			null,
			"gpt-4o-mini",
			history,
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as OpenAIRequestBody;

		expect(body.messages).toEqual([user]);
	});

	test("does not fail Anthropic requests on the empty arguments", async () => {
		const body = (await prepareRequestBody(
			"anthropic",
			"claude-3-5-sonnet-20241022",
			null,
			"claude-3-5-sonnet-20241022",
			[
				user,
				{ role: "assistant", content: "", tool_calls: [call("", "", "")] },
				{ role: "tool", tool_call_id: "", content: "Tool  not found" },
			],
			false,
			undefined,
			1024,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as AnthropicRequestBody;

		expect(body.messages).toHaveLength(1);
		expect(body.messages[0]?.role).toBe("user");
	});
});
