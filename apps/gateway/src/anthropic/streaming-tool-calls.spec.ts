import { describe, expect, it, vi } from "vitest";

import { app } from "@/app.js";

import { anthropic } from "./anthropic.js";

vi.mock("@/app.js", () => ({ app: { request: vi.fn() } }));

function chunk(delta: object, finishReason: string | null = null) {
	return `data: ${JSON.stringify({
		id: "chatcmpl-tool",
		model: "gpt-4o-mini",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

function toolCall(id: string, args: string) {
	return {
		tool_calls: [
			{
				index: 0,
				id,
				type: "function",
				function: { name: "get_weather", arguments: args },
			},
		],
	};
}

async function streamedEvents(upstream: string) {
	vi.mocked(app.request).mockResolvedValue(
		new Response(upstream + chunk({}, "tool_calls") + "data: [DONE]\n\n", {
			headers: { "content-type": "text/event-stream" },
		}),
	);

	const response = await anthropic.request("/", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			max_tokens: 100,
			stream: true,
			messages: [{ role: "user", content: "Weather?" }],
		}),
	});
	return (await response.text())
		.split("\n")
		.filter((line) => line.startsWith("data: {"))
		.map((line) => JSON.parse(line.slice(6)));
}

async function streamedCalls(upstream: string) {
	const events = await streamedEvents(upstream);
	return events
		.filter((event) => event.type === "content_block_start")
		.map((start) => [
			start.content_block.id,
			events
				.filter(
					(event) =>
						event.type === "content_block_delta" && event.index === start.index,
				)
				.map((event) => event.delta.partial_json)
				.join(""),
		]);
}

describe("/v1/messages streaming tool calls", () => {
	it("opens a new tool_use block when a new call reuses an index", async () => {
		const calls = await streamedCalls(
			chunk(toolCall("call_first", '{"city":"Rome"}')) +
				chunk(toolCall("call_second", "")) +
				chunk({
					tool_calls: [{ index: 0, function: { arguments: '{"city":' } }],
				}) +
				chunk({
					tool_calls: [{ index: 0, function: { arguments: '"Oslo"}' } }],
				}),
		);

		expect(calls).toEqual([
			["call_first", '{"city":"Rome"}'],
			["call_second", '{"city":"Oslo"}'],
		]);
	});

	it("splits a reused index after the first call waited for its name", async () => {
		const calls = await streamedCalls(
			chunk({
				tool_calls: [
					{ index: 0, id: "call_first", function: { arguments: '{"city":' } },
				],
			}) +
				chunk({
					tool_calls: [
						{
							index: 0,
							function: { name: "get_weather", arguments: '"Rome"}' },
						},
					],
				}) +
				chunk(toolCall("call_second", '{"city":"Oslo"}')),
		);

		expect(calls).toEqual([
			["call_first", '{"city":"Rome"}'],
			["call_second", '{"city":"Oslo"}'],
		]);
	});

	it("keeps the buffer when a call changes its id before its name", async () => {
		const calls = await streamedCalls(
			chunk({
				tool_calls: [
					{ index: 0, id: "call_a", function: { arguments: '{"city":' } },
				],
			}) +
				chunk({
					tool_calls: [
						{ index: 0, id: "call_b", function: { arguments: '"Rome"' } },
					],
				}) +
				chunk({
					tool_calls: [
						{
							index: 0,
							id: "call_b",
							function: { name: "get_weather", arguments: "}" },
						},
					],
				}),
		);

		expect(calls).toEqual([["call_b", '{"city":"Rome"}']]);
	});

	it("stops the previous block before a reused index starts the next", async () => {
		const events = await streamedEvents(
			chunk(toolCall("call_first", '{"city":"Rome"}')) +
				chunk(toolCall("call_second", '{"city":"Oslo"}')),
		);

		expect(
			events
				.filter((event) => event.type.startsWith("content_block_"))
				.filter((event) => event.type !== "content_block_delta")
				.map((event) => `${event.type}:${event.index}`),
		).toEqual([
			"content_block_start:0",
			"content_block_stop:0",
			"content_block_start:1",
			"content_block_stop:1",
		]);
	});

	it("splits a reused index when the first call's id arrived late", async () => {
		const calls = await streamedCalls(
			chunk({
				tool_calls: [
					{ index: 0, function: { name: "get_weather", arguments: "{" } },
				],
			}) +
				chunk({
					tool_calls: [
						{ index: 0, id: "call_a", function: { arguments: "}" } },
					],
				}) +
				chunk(toolCall("call_b", "{}")),
		);

		expect(calls).toEqual([
			["tool_0", "{}"],
			["call_b", "{}"],
		]);
	});

	it("stops a block that starts after finish_reason exactly once", async () => {
		const events = await streamedEvents(
			chunk(toolCall("call_first", '{"city":"Rome"}'), "tool_calls") +
				chunk(toolCall("call_second", '{"city":"Oslo"}')),
		);

		expect(
			events
				.filter((event) => event.type.startsWith("content_block_"))
				.filter((event) => event.type !== "content_block_delta")
				.map((event) => `${event.type}:${event.index}`),
		).toEqual([
			"content_block_start:0",
			"content_block_stop:0",
			"content_block_start:1",
			"content_block_stop:1",
		]);
	});
});
