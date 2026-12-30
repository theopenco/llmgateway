import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { extractSseEventData } from "./chat/tools/extract-sse-event-data.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { buildAwsEventStreamMessage } from "./test-utils/mock-openai-server.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

const TOOLS = [
	{
		type: "function",
		function: {
			name: "get_weather",
			parameters: {
				type: "object",
				properties: { city: { type: "string" } },
			},
		},
	},
];

function combine(frames: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const buffer = new Uint8Array(
		frames.reduce((size, frame) => size + frame.length, 0),
	);
	let offset = 0;
	for (const frame of frames) {
		buffer.set(frame, offset);
		offset += frame.length;
	}
	return buffer;
}

function mockUpstream(contentType: string, body: () => BodyInit) {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		async () =>
			new Response(body(), { headers: { "content-type": contentType } }),
	);
}

function openAiSse(chunks: Record<string, unknown>[]): string {
	return (
		chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
		"data: [DONE]\n\n"
	);
}

function openAiChunk(delta: Record<string, unknown>, finishReason?: string) {
	return {
		id: "chatcmpl-tool",
		object: "chat.completion.chunk",
		created: 1_700_000_000,
		model: "gpt-4o-mini",
		choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
	};
}

const OPENAI_USAGE_CHUNK = {
	id: "chatcmpl-tool",
	object: "chat.completion.chunk",
	created: 1_700_000_000,
	model: "gpt-4o-mini",
	choices: [],
	usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
};

function anthropicSse(events: Record<string, unknown>[]): string {
	return events
		.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
}

function anthropicToolBlock(
	index: number | string,
	id: string,
	fragments: string[],
) {
	return [
		{
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", id, name: "get_weather", input: {} },
		},
		...fragments.map((partial_json) => ({
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json },
		})),
		{ type: "content_block_stop", index },
	];
}

function anthropicMessage(blocks: Record<string, unknown>[]) {
	return anthropicSse([
		{
			type: "message_start",
			message: {
				id: "msg_tool",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-6",
				content: [],
				usage: { input_tokens: 12, output_tokens: 1 },
			},
		},
		...blocks,
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 8 },
		},
		{ type: "message_stop" },
	]);
}

function bedrockToolBlock(index: number, id: string, fragments: string[]) {
	return [
		buildAwsEventStreamMessage("contentBlockStart", {
			contentBlockIndex: index,
			start: { toolUse: { toolUseId: id, name: "get_weather" } },
		}),
		...fragments.map((input) =>
			buildAwsEventStreamMessage("contentBlockDelta", {
				contentBlockIndex: index,
				delta: { toolUse: { input } },
			}),
		),
		buildAwsEventStreamMessage("contentBlockStop", {
			contentBlockIndex: index,
		}),
	];
}

function bedrockMessage(blocks: Uint8Array[]) {
	return combine([
		buildAwsEventStreamMessage("messageStart", { role: "assistant" }),
		...blocks,
		buildAwsEventStreamMessage("messageStop", { stopReason: "tool_use" }),
		buildAwsEventStreamMessage("metadata", {
			usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
		}),
	]);
}

interface ToolCallDelta {
	index: number;
	id?: string;
	type?: string;
	function: { name?: string; arguments?: string };
}

function toolCallDeltas(sse: string): ToolCallDelta[] {
	return extractSseEventData(sse)
		.filter((event) => event !== "[DONE]")
		.flatMap(
			(event) => JSON.parse(event).choices?.[0]?.delta?.tool_calls ?? [],
		);
}

/** The chunks OpenAI sends for one call. */
function openAiDeltas(
	index: number,
	id: string,
	fragments: string[],
): ToolCallDelta[] {
	return [
		{
			index,
			id,
			type: "function",
			function: { name: "get_weather", arguments: "" },
		},
		...fragments.map((args) => ({ index, function: { arguments: args } })),
	];
}

/** Appends every string field, as the openai Python package does. */
function appendDeltas(deltas: ToolCallDelta[]) {
	const calls = new Map<number, { id: string; name: string; args: string }>();
	for (const { index, id, function: fn } of deltas) {
		const call = calls.get(index) ?? { id: "", name: "", args: "" };
		calls.set(index, {
			id: call.id + (id ?? ""),
			name: call.name + (fn.name ?? ""),
			args: call.args + (fn.arguments ?? ""),
		});
	}
	return [...calls.values()];
}

async function streamChat(
	model: string,
	prompt = "Weather in Paris?",
): Promise<string> {
	const res = await app.request("/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer test-token",
			"x-no-fallback": "true",
		},
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content: prompt }],
			tools: TOOLS,
			stream: true,
		}),
	});
	expect(res.status).toBe(200);
	return await res.text();
}

async function loggedToolCalls() {
	const [log] = await waitForLogs(1);
	return log.toolResults as
		{ id?: string; function: { name?: string; arguments?: string } }[] | null;
}

describe("streaming tool-call accumulation", () => {
	createGatewayApiTestHarness();

	beforeEach(async () => {
		await db.insert(tables.apiKey).values({
			id: "token-id",
			...hashApiKeyForStorage("test-token"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function addProviderKey(provider: string) {
		await db.insert(tables.providerKey).values({
			id: `provider-key-${provider}`,
			...encryptProviderKeyForStorage(
				"test-provider-key",
				`provider-key-${provider}`,
				"org-id",
			),
			provider,
			organizationId: "org-id",
		});
	}

	it.each([
		["compact data fields", "data:", "\n"],
		["CR-only lines", "data: ", "\r"],
		["CRLF lines", "data: ", "\r\n"],
	])("delivers provider deltas with %s", async (_, prefix, newline) => {
		await addProviderKey("openai");
		const payloads = [
			openAiChunk({ content: "first-token" }),
			openAiChunk({ content: "second-token" }, "stop"),
			OPENAI_USAGE_CHUNK,
		].map((chunk) => JSON.stringify(chunk));
		mockUpstream("text/event-stream", () =>
			[...payloads, "[DONE]"]
				.map((data) => prefix + data + newline + newline)
				.join(""),
		);
		const sse = await streamChat("openai/gpt-4o-mini");
		const data = extractSseEventData(sse);
		expect(data.pop()).toBe("[DONE]");
		const tokens = data.map(
			(event) => JSON.parse(event).choices?.[0]?.delta?.content,
		);
		expect(tokens.filter(Boolean)).toEqual(["first-token", "second-token"]);
	});

	it.each(["multiline JSON", "comments after DONE"])(
		"keeps content and cost for %s",
		async (kind) => {
			await addProviderKey("openai");
			const chunk = openAiChunk({ content: "nested-token" }, "stop");
			const body = openAiSse([chunk, OPENAI_USAGE_CHUNK]);
			mockUpstream("text/event-stream", () =>
				kind === "multiline JSON"
					? body
							.replaceAll('"choices":', '"choices":\n: ping\ndata:')
							.replace('"usage":', '"usage":\ndata: ')
					: body.replace(
							"data: [DONE]\n\n",
							"data:[DONE]\n\n:ping\n\ndata:\n\n",
						),
			);
			const events = extractSseEventData(
				await streamChat("openai/gpt-4o-mini"),
			);
			expect(
				events.filter((event) => event.includes("nested-token")),
			).toHaveLength(1);
			expect(events.filter((event) => event === "[DONE]")).toHaveLength(1);
			const [log] = await waitForLogs(1);
			expect(log.hasError).toBe(false);
			expect(Number(log.completionTokens)).toBe(8);
			expect(Number(log.cost)).toBeGreaterThan(0);
		},
	);

	it("preserves content and usage when a read ends on a JSON-shaped comment", async () => {
		await addProviderKey("openai");
		const encoder = new TextEncoder();
		const body = openAiSse([
			openAiChunk({ content: "kept" }, "stop"),
			OPENAI_USAGE_CHUNK,
		]);
		const split = body.indexOf('"choices":') + '"choices"'.length;
		mockUpstream(
			"text/event-stream",
			() =>
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							encoder.encode(body.slice(0, split) + "\n: []}\n"),
						);
						controller.enqueue(encoder.encode("data:" + body.slice(split)));
						controller.close();
					},
				}),
		);
		const events = extractSseEventData(await streamChat("openai/gpt-4o-mini"));
		expect(events.filter((event) => event.includes("kept"))).toHaveLength(1);
		expect(events.at(-1)).toBe("[DONE]");
		const [log] = await waitForLogs(1);
		expect(log.hasError).toBe(false);
		expect(Number(log.completionTokens)).toBe(8);
		expect(Number(log.cost)).toBeGreaterThan(0);
	});

	it("delivers a complete raw multiline chunk at EOF without a blank separator", async () => {
		await addProviderKey("openai");
		const chunk = openAiChunk({ content: "last token" }, "stop");
		mockUpstream(
			"text/event-stream",
			() =>
				"data: " +
				JSON.stringify({ ...chunk, usage: OPENAI_USAGE_CHUNK.usage }, null, 2),
		);
		const events = extractSseEventData(await streamChat("openai/gpt-4o-mini"));
		expect(events.some((event) => event.includes("last token"))).toBe(true);
		expect(
			events.some((event) => event.includes('"finish_reason":"stop"')),
		).toBe(true);
		const [log] = await waitForLogs(1);
		expect(log.hasError).toBe(false);
		expect(Number(log.completionTokens)).toBe(8);
		expect(Number(log.cost)).toBeGreaterThan(0);
	});

	it("keeps usage billable when the provider sends an empty data keepalive", async () => {
		await addProviderKey("openai");
		mockUpstream(
			"text/event-stream",
			() =>
				"data:\n\n" +
				openAiSse([
					openAiChunk({ content: "hello" }, "stop"),
					OPENAI_USAGE_CHUNK,
				]),
		);
		const events = extractSseEventData(await streamChat("openai/gpt-4o-mini"));
		expect(events.at(-1)).toBe("[DONE]");
		const [log] = await waitForLogs(1);
		expect(log.hasError).toBe(false);
		expect(Number(log.cost)).toBeGreaterThan(0);
	});

	it("discards complete keepalive chunks before checking the next buffer size", async () => {
		await addProviderKey("openai");
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", "0.001");
		try {
			const encoder = new TextEncoder();
			mockUpstream(
				"text/event-stream",
				() =>
					new ReadableStream({
						start(controller) {
							const keepalive = encoder.encode("data:\n\n".repeat(80));
							for (let i = 0; i < 4; i++) {
								controller.enqueue(keepalive);
							}
							controller.enqueue(
								encoder.encode(
									openAiSse([
										openAiChunk({ content: "still here" }, "stop"),
										OPENAI_USAGE_CHUNK,
									]),
								),
							);
							controller.close();
						},
					}),
			);
			const events = extractSseEventData(
				await streamChat("openai/gpt-4o-mini"),
			);
			expect(events.some((event) => event.includes("still here"))).toBe(true);
			const [log] = await waitForLogs(1);
			expect(log.hasError).toBe(false);
			expect(Number(log.cost)).toBeGreaterThan(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("logs one OpenAI tool call with arguments joined across deltas", async () => {
		await addProviderKey("openai");
		mockUpstream("text/event-stream", () =>
			openAiSse([
				openAiChunk({
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_weather",
							type: "function",
							function: { name: "get_weather", arguments: "" },
						},
					],
				}),
				openAiChunk({
					tool_calls: [{ index: 0, function: { arguments: '{"city":' } }],
				}),
				openAiChunk({
					tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
				}),
				openAiChunk({}, "tool_calls"),
				OPENAI_USAGE_CHUNK,
			]),
		);

		await streamChat("openai/gpt-4o-mini");

		const toolCalls = await loggedToolCalls();
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls?.[0]?.id).toBe("call_weather");
		expect(toolCalls?.[0]?.function.name).toBe("get_weather");
		expect(toolCalls?.[0]?.function.arguments).toBe('{"city":"Paris"}');
	});

	it("appends a reused OpenAI index to the latest call and id-less, index-less deltas to the last call", async () => {
		await addProviderKey("openai");
		mockUpstream("text/event-stream", () =>
			openAiSse([
				openAiChunk({
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_first",
							type: "function",
							function: { name: "get_weather", arguments: '{"city":"Rome"}' },
						},
					],
				}),
				openAiChunk({
					tool_calls: [
						{
							index: 0,
							id: "call_second",
							type: "function",
							function: { name: "get_weather", arguments: "" },
						},
					],
				}),
				openAiChunk({
					tool_calls: [{ index: 0, function: { arguments: '{"city":' } }],
				}),
				openAiChunk({
					tool_calls: [{ function: { arguments: '"Oslo"}' } }],
				}),
				openAiChunk({}, "tool_calls"),
				OPENAI_USAGE_CHUNK,
			]),
		);

		await streamChat("openai/gpt-4o-mini");

		const toolCalls = await loggedToolCalls();
		expect(
			toolCalls?.map((call) => [call.id, call.function.arguments]),
		).toEqual([
			["call_first", '{"city":"Rome"}'],
			["call_second", '{"city":"Oslo"}'],
		]);
	});

	it("logs one Bedrock tool call with arguments joined across deltas", async () => {
		await addProviderKey("aws-bedrock");
		mockUpstream("application/vnd.amazon.eventstream", () =>
			combine([
				buildAwsEventStreamMessage("messageStart", { role: "assistant" }),
				buildAwsEventStreamMessage("contentBlockStart", {
					contentBlockIndex: 0,
					start: {
						toolUse: { toolUseId: "tooluse_weather", name: "get_weather" },
					},
				}),
				buildAwsEventStreamMessage("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input: '{"city":' } },
				}),
				buildAwsEventStreamMessage("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input: '"Paris"}' } },
				}),
				buildAwsEventStreamMessage("contentBlockStop", {
					contentBlockIndex: 0,
				}),
				buildAwsEventStreamMessage("messageStop", { stopReason: "tool_use" }),
				buildAwsEventStreamMessage("metadata", {
					usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
				}),
			]),
		);

		await streamChat("aws-bedrock/claude-sonnet-4-5");

		const toolCalls = await loggedToolCalls();
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls?.[0]?.id).toBe("tooluse_weather");
		expect(toolCalls?.[0]?.function.name).toBe("get_weather");
		expect(toolCalls?.[0]?.function.arguments).toBe('{"city":"Paris"}');
	});

	it.each([0, 1, 5000, "tool-block"])(
		"logs one Anthropic tool call for content block index %s",
		async (index) => {
			await addProviderKey("anthropic");
			mockUpstream("text/event-stream", () =>
				anthropicMessage(
					anthropicToolBlock(index, "toolu_weather", ['{"city":', '"Paris"}']),
				),
			);

			const events = extractSseEventData(
				await streamChat("anthropic/claude-sonnet-4-6"),
			);

			expect(events.at(-1)).toBe("[DONE]");
			expect(await loggedToolCalls()).toEqual([
				{
					id: "toolu_weather",
					type: "function",
					function: { name: "get_weather", arguments: '{"city":"Paris"}' },
				},
			]);
		},
	);

	it("keeps interleaved Anthropic tool calls apart", async () => {
		await addProviderKey("anthropic");
		const rome = anthropicToolBlock(1, "toolu_rome", ['{"city":', '"Rome"}']);
		const oslo = anthropicToolBlock(2, "toolu_oslo", ['{"city":', '"Oslo"}']);
		mockUpstream("text/event-stream", () =>
			anthropicMessage(rome.flatMap((event, i) => [event, oslo[i]])),
		);

		const deltas = toolCallDeltas(
			await streamChat("anthropic/claude-sonnet-4-6"),
		);

		expect(deltas).toHaveLength(6);
		expect(appendDeltas(deltas)).toEqual([
			{ id: "toolu_rome", name: "get_weather", args: '{"city":"Rome"}' },
			{ id: "toolu_oslo", name: "get_weather", args: '{"city":"Oslo"}' },
		]);
		const toolCalls = await loggedToolCalls();
		expect(
			toolCalls?.map((call) => [call?.id, call?.function.arguments]),
		).toEqual([
			["toolu_rome", '{"city":"Rome"}'],
			["toolu_oslo", '{"city":"Oslo"}'],
		]);
	});

	it("logs a repeated Anthropic block start once", async () => {
		await addProviderKey("anthropic");
		const block = anthropicToolBlock(0, "toolu_weather", ['{"city":"Paris"}']);
		mockUpstream("text/event-stream", () =>
			anthropicMessage([...block, ...block]),
		);

		await streamChat("anthropic/claude-sonnet-4-6");

		const toolCalls = await loggedToolCalls();
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls?.[0]?.function.arguments).toBe('{"city":"Paris"}');
	});

	const ROME = ["", '{"city":', '"Rome"}'];
	const OSLO = ["", '{"city":', '"Oslo"}'];
	const ROME_CALL = {
		id: "toolu_rome",
		name: "get_weather",
		args: '{"city":"Rome"}',
	};
	const OSLO_CALL = {
		id: "toolu_oslo",
		name: "get_weather",
		args: '{"city":"Oslo"}',
	};

	describe.each([
		{
			format: "Anthropic",
			provider: "anthropic",
			model: "anthropic/claude-sonnet-4-6",
			contentType: "text/event-stream",
			body: (blocks: [number, string, string[]][]) =>
				anthropicMessage(blocks.flatMap((b) => anthropicToolBlock(...b))),
		},
		{
			format: "Bedrock Messages",
			provider: "aws-bedrock",
			model: "aws-bedrock/claude-sonnet-4-6",
			contentType: "text/event-stream",
			body: (blocks: [number, string, string[]][]) =>
				anthropicMessage(blocks.flatMap((b) => anthropicToolBlock(...b))),
		},
		{
			format: "Bedrock Converse",
			provider: "aws-bedrock",
			model: "aws-bedrock/claude-sonnet-4-5",
			contentType: "application/vnd.amazon.eventstream",
			body: (blocks: [number, string, string[]][]) =>
				bedrockMessage(blocks.flatMap((b) => bedrockToolBlock(...b))),
		},
	])(
		"sends id, type and name once per call from $format",
		({ provider, model, contentType, body }) => {
			it.each<{
				name: string;
				blocks: [number, string, string[]][];
				calls: (typeof ROME_CALL)[];
			}>([
				{
					name: "one call",
					blocks: [[0, "toolu_rome", ROME]],
					calls: [ROME_CALL],
				},
				{
					name: "two parallel calls",
					blocks: [
						[0, "toolu_rome", ROME],
						[1, "toolu_oslo", OSLO],
					],
					calls: [ROME_CALL, OSLO_CALL],
				},
				{
					name: "calls without an opening empty delta",
					blocks: [
						[0, "toolu_rome", ROME.slice(1)],
						[1, "toolu_oslo", OSLO.slice(1)],
					],
					calls: [ROME_CALL, OSLO_CALL],
				},
				{
					name: "a call without arguments",
					blocks: [[0, "toolu_rome", []]],
					calls: [{ ...ROME_CALL, args: "" }],
				},
			])("$name", async ({ blocks, calls }) => {
				await addProviderKey(provider);
				mockUpstream(contentType, () => body(blocks));

				const deltas = toolCallDeltas(await streamChat(model));

				expect(deltas).toEqual(blocks.flatMap((b) => openAiDeltas(...b)));
				expect(appendDeltas(deltas)).toEqual(calls);
				expect(await loggedToolCalls()).toEqual(
					calls.map(({ id, name, args }) => ({
						id,
						type: "function",
						function: { name, arguments: args },
					})),
				);
			});

			it("a block start that comes twice", async () => {
				await addProviderKey(provider);
				// The second block repeats only the start of the first.
				mockUpstream(contentType, () =>
					body([
						[0, "toolu_rome", []],
						[0, "toolu_rome", ROME],
					]),
				);

				const deltas = toolCallDeltas(await streamChat(model));

				expect(deltas).toEqual(openAiDeltas(0, "toolu_rome", ["", ...ROME]));
				expect(appendDeltas(deltas)).toEqual([ROME_CALL]);
				expect(await loggedToolCalls()).toHaveLength(1);
			});
		},
	);

	it("replays a cached stream with id, type and name once per call", async () => {
		await addProviderKey("anthropic");
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		mockUpstream("text/event-stream", () =>
			anthropicMessage([
				...anthropicToolBlock(0, "toolu_rome", ROME),
				...anthropicToolBlock(1, "toolu_oslo", OSLO),
			]),
		);
		const prompt = `Weather? ${randomUUID()}`;
		// The response cache is off under NODE_ENV=test.
		vi.stubEnv("NODE_ENV", "development");
		try {
			await streamChat("anthropic/claude-sonnet-4-6", prompt);
			const replay = await streamChat("anthropic/claude-sonnet-4-6", prompt);

			expect(globalThis.fetch).toHaveBeenCalledTimes(1);
			expect(toolCallDeltas(replay)).toEqual([
				...openAiDeltas(0, "toolu_rome", ROME),
				...openAiDeltas(1, "toolu_oslo", OSLO),
			]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
