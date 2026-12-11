import { describe, expect, test } from "vitest";

import { dropEmptyAssistantTurns } from "./drop-empty-assistant-turns.js";
import { prepareRequestBody } from "./prepare-request-body.js";

import type {
	BaseMessage,
	OpenAIRequestBody,
	ProviderId,
} from "@llmgateway/models";

describe("dropEmptyAssistantTurns", () => {
	test.each([
		["an empty string", { role: "assistant", content: "" }],
		["whitespace", { role: "assistant", content: " \n" }],
		["null content", { role: "assistant", content: null }],
		["an empty array", { role: "assistant", content: [] }],
		[
			"only blank text parts",
			{ role: "assistant", content: [{ type: "text", text: "" }] },
		],
		[
			"only reasoning",
			{
				role: "assistant",
				content: "",
				reasoning_content: "thinking about it",
				reasoning_details: [{ type: "reasoning.text", text: "thinking" }],
			},
		],
	])("drops an assistant turn with %s", (_, turn) => {
		const messages = [
			{ role: "user", content: "Hi" },
			turn,
			{ role: "user", content: "Continue" },
		] as BaseMessage[];
		expect(dropEmptyAssistantTurns(messages)).toEqual({
			messages: [messages[0], messages[2]],
			droppedTurns: 1,
		});
	});

	test.each([
		["text", { role: "assistant", content: "Hello" }],
		[
			"tool calls",
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "read", arguments: "{}" },
					},
				],
			},
		],
		[
			"a non-text part",
			{
				role: "assistant",
				content: [
					{ type: "text", text: "" },
					{ type: "image_url", image_url: { url: "https://x.test/a.png" } },
				],
			},
		],
		[
			"encrypted reasoning",
			{
				role: "assistant",
				content: null,
				reasoning_details: [
					{
						type: "reasoning.encrypted",
						data: "enc",
						format: "openai-responses-v1",
					},
				],
			},
		],
		[
			"a reasoning signature",
			{
				role: "assistant",
				content: "",
				reasoning_details: [
					{ type: "reasoning.text", text: "", signature: "sig" },
				],
			},
		],
		[
			"message items",
			{
				role: "assistant",
				content: "",
				message_items: [{ content: "Hello", phase: "final_answer" }],
			},
		],
	])("keeps an assistant turn with %s", (_, turn) => {
		const messages = [{ role: "user", content: "Hi" }, turn] as BaseMessage[];
		expect(dropEmptyAssistantTurns(messages)).toEqual({
			messages,
			droppedTurns: 0,
		});
	});

	test("keeps empty user, system and tool messages", () => {
		const messages = [
			{ role: "system", content: "" },
			{ role: "user", content: "" },
			{ role: "tool", content: "", tool_call_id: "call_1" },
		] as BaseMessage[];
		expect(dropEmptyAssistantTurns(messages).droppedTurns).toBe(0);
	});
});

describe("prepareRequestBody with a replayed empty assistant turn", () => {
	test.each([
		["moonshot", "kimi-k3"],
		["openai", "gpt-4o-mini"],
	] as const)(
		"drops a signed turn with blank content once %s/%s strips its signature",
		async (provider, model) => {
			const messages = [
				{ role: "user", content: "Say hi." },
				{
					role: "assistant",
					content: "",
					reasoning_details: [
						{ type: "reasoning.text", text: "", signature: "sig" },
					],
				},
				{ role: "user", content: "Continue." },
			] as BaseMessage[];
			const body = (await prepareRequestBody(
				provider as ProviderId,
				model,
				null,
				model,
				messages,
				false,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			)) as OpenAIRequestBody;
			expect(body.messages.map((message) => message.role)).toEqual([
				"user",
				"user",
			]);
		},
	);

	test.each([
		["moonshot", "kimi-k3"],
		["alibaba", "kimi-k3"],
		["openai", "gpt-4o-mini"],
	] as const)("does not forward it to %s/%s", async (provider, model) => {
		// The history OpenCode sends after a reasoning-only turn that hit the
		// output limit, or after an aborted turn.
		const messages = [
			{ role: "user", content: "Say hi." },
			{
				role: "assistant",
				content: "",
				reasoning_content: "thinking about it",
			},
			{ role: "user", content: "Break the remaining work into pieces." },
		] as BaseMessage[];
		const body = (await prepareRequestBody(
			provider as ProviderId,
			model,
			null,
			model,
			messages,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as OpenAIRequestBody;
		expect(body.messages.map((message) => message.role)).toEqual([
			"user",
			"user",
		]);
	});
});
