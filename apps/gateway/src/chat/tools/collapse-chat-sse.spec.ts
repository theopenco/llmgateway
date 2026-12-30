import { expect, it } from "vitest";

import { collapseChatSse } from "./collapse-chat-sse.js";

it("retains indexed choices, failed finishes and trailing usage on a buffered stream", () => {
	const events = [
		{
			choices: [
				{ index: 1, delta: { content: "one" }, finish_reason: "abort" },
			],
		},
		{
			choices: [
				{ index: 0, delta: { content: "zero" }, finish_reason: "stop" },
				{ index: 1, delta: {}, finish_reason: "stop" },
			],
		},
		{ choices: [], usage: { completion_tokens: 5 } },
	];
	const response = collapseChatSse(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
	);
	expect(response).toMatchObject({
		choices: [
			{ index: 0, message: { content: "zero" }, finish_reason: "stop" },
			{ index: 1, message: { content: "one" }, finish_reason: "abort" },
		],
		usage: { completion_tokens: 5 },
	});
});

it("does not infer a stop from usage without output", () => {
	const response = collapseChatSse(
		'data: {"choices":[{"index":0,"delta":{"role":"assistant"}}],"usage":{"completion_tokens":5}}\n\ndata: [DONE]\n\n',
	);
	expect(response.choices[0].finish_reason).toBeNull();
});

it.each([
	"{invalid",
	'{"type":"error","code":"server_error","message":"failed"}',
])("keeps a buffered stream failure before a later stop: %s", (payload) => {
	const response = collapseChatSse(
		`data: {"error":false,"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\ndata: ${payload}\n\ndata: {"choices":[{"index":0,"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
	);
	expect(response.error).toBeTruthy();
});

it("preserves a flat failure carrying usage in a buffered stream", () => {
	const response = collapseChatSse(
		'data: {"delta":{"content":"partial"}}\n\ndata: {"finish_reason":"error","usage":{"prompt_tokens":7,"completion_tokens":12,"total_tokens":19}}\n\ndata: {"finish_reason":"stop"}\n\ndata: [DONE]\n\n',
	);
	expect(response).toMatchObject({
		choices: [
			{ index: 0, message: { content: "partial" }, finish_reason: "error" },
		],
		usage: { completion_tokens: 12, total_tokens: 19 },
	});
});

it("collects streamed refusals into message.refusal", () => {
	const events = [
		{
			choices: [
				{ index: 0, delta: { role: "assistant", refusal: "I can't " } },
			],
		},
		{ choices: [{ index: 0, delta: { refusal: "help." } }] },
		{ choices: [{ index: 0, delta: {} }] },
	];
	const response = collapseChatSse(
		events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
	);
	expect(response.choices[0]).toMatchObject({
		message: { content: null, refusal: "I can't help." },
		finish_reason: "stop",
	});
});
