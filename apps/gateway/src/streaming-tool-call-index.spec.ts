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

type Block = "text" | "thinking" | "search" | { id: string; city: string };

const ROME = { id: "toolu_rome", city: "Rome" };
const OSLO = { id: "toolu_oslo", city: "Oslo" };

const LAYOUTS: { name: string; blocks: Block[] }[] = [
	{ name: "calls only", blocks: [ROME, OSLO] },
	{ name: "text before", blocks: ["text", ROME, OSLO] },
	{ name: "thinking before", blocks: ["thinking", ROME, OSLO] },
	{ name: "thinking and text before", blocks: ["thinking", "text", ROME] },
	{
		name: "text and thinking between",
		blocks: ["thinking", "text", ROME, "thinking", "text", OSLO],
	},
];

const PARAMETERS = {
	type: "object",
	properties: { city: { type: "string" } },
};

const argumentFragments = (city: string) => ['{"city":', `"${city}"}`];

function anthropicBlock(block: Block, index: number) {
	const start = (content_block: Record<string, unknown>) => ({
		type: "content_block_start",
		index,
		content_block,
	});
	const delta = (value: Record<string, unknown>) => ({
		type: "content_block_delta",
		index,
		delta: value,
	});
	const stop = { type: "content_block_stop", index };
	switch (block) {
		case "text":
			return [
				start({ type: "text", text: "" }),
				delta({ type: "text_delta", text: "Let me look." }),
				stop,
			];
		case "thinking":
			return [
				start({ type: "thinking", thinking: "" }),
				delta({ type: "thinking_delta", thinking: "Two cities." }),
				delta({ type: "signature_delta", signature: "signature" }),
				stop,
			];
		case "search":
			return [
				start({
					type: "server_tool_use",
					id: "srvtoolu_search",
					name: "web_search",
					input: {},
				}),
				delta({ type: "input_json_delta", partial_json: '{"query":"x"}' }),
				stop,
			];
		default:
			return [
				start({
					type: "tool_use",
					id: block.id,
					name: "get_weather",
					input: {},
				}),
				...["", ...argumentFragments(block.city)].map((partial_json) =>
					delta({ type: "input_json_delta", partial_json }),
				),
				stop,
			];
	}
}

function anthropicEvents(events: { type: string }[]) {
	return [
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
		...events,
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 8 },
		},
		{ type: "message_stop" },
	]
		.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
}

function converseBlock(block: Block, contentBlockIndex: number): Uint8Array[] {
	const delta = (value: Record<string, unknown>) =>
		buildAwsEventStreamMessage("contentBlockDelta", {
			contentBlockIndex,
			delta: value,
		});
	const stop = buildAwsEventStreamMessage("contentBlockStop", {
		contentBlockIndex,
	});
	switch (block) {
		case "text":
			return [delta({ text: "Let me look." }), stop];
		case "thinking":
			return [
				delta({ reasoningContent: { text: "Two cities." } }),
				delta({ reasoningContent: { signature: "signature" } }),
				stop,
			];
		case "search":
			throw new Error("Converse has no server tools");
		default:
			return [
				buildAwsEventStreamMessage("contentBlockStart", {
					contentBlockIndex,
					start: { toolUse: { toolUseId: block.id, name: "get_weather" } },
				}),
				...argumentFragments(block.city).map((input) =>
					delta({ toolUse: { input } }),
				),
				stop,
			];
	}
}

const anthropicStream = {
	contentType: "text/event-stream",
	body: (blocks: Block[]): BodyInit =>
		anthropicEvents(blocks.flatMap(anthropicBlock)),
};

const FORMATS = [
	{
		format: "Anthropic",
		model: "anthropic/claude-sonnet-4-6",
		...anthropicStream,
	},
	{
		format: "Bedrock Messages",
		model: "aws-bedrock/claude-sonnet-4-6",
		...anthropicStream,
	},
	{
		format: "Bedrock Converse",
		model: "aws-bedrock/claude-sonnet-4-5",
		contentType: "application/vnd.amazon.eventstream",
		body: (blocks: Block[]): BodyInit =>
			Buffer.concat([
				buildAwsEventStreamMessage("messageStart", { role: "assistant" }),
				...blocks.flatMap(converseBlock),
				buildAwsEventStreamMessage("messageStop", { stopReason: "tool_use" }),
				buildAwsEventStreamMessage("metadata", {
					usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
				}),
			]),
	},
];

interface ToolCallDelta {
	index: number;
	id?: string;
	function: { name?: string; arguments?: string };
}

function jsonEvents(sse: string) {
	return extractSseEventData(sse)
		.filter((event) => event !== "[DONE]")
		.map((event) => JSON.parse(event));
}

function toolCallDeltas(sse: string): ToolCallDelta[] {
	return jsonEvents(sse).flatMap(
		(chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [],
	);
}

/**
 * Collects calls the way OpenAI's Python and Node helpers do: `index` is the
 * position in the list, so a call may only be added at its end.
 */
function collectByPosition(deltas: ToolCallDelta[]) {
	const calls: { id?: string; args: string }[] = [];
	for (const { index, id, function: fn } of deltas) {
		if (index === calls.length) {
			calls.push({ id, args: "" });
		}
		if (!calls[index]) {
			throw new RangeError(`No tool call at index ${index}`);
		}
		calls[index].args += fn.arguments ?? "";
	}
	return calls;
}

const isCall = (block: Block) => typeof block === "object";

const expectedCalls = (blocks: Block[]) =>
	blocks.filter(isCall).map(({ id, city }) => ({
		id,
		args: argumentFragments(city).join(""),
	}));

describe("streamed tool-call index", () => {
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

	async function mockProvider(
		model: string,
		contentType: string,
		body: () => BodyInit,
	) {
		const provider = model.split("/")[0];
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
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(body(), { headers: { "content-type": contentType } }),
		);
	}

	async function post(path: string, body: Record<string, unknown>) {
		const res = await app.request(path, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
				"x-no-fallback": "true",
			},
			body: JSON.stringify({ stream: true, ...body }),
		});
		expect(res.status).toBe(200);
		return await res.text();
	}

	const streamChat = async (model: string, extra = {}) =>
		await post("/v1/chat/completions", {
			model,
			messages: [{ role: "user", content: "Weather in Rome and Oslo?" }],
			tools: [
				{
					type: "function",
					function: { name: "get_weather", parameters: PARAMETERS },
				},
			],
			...extra,
		});

	describe.each(FORMATS)("$format", ({ model, contentType, body }) => {
		it.each(LAYOUTS)("counts from 0 with $name", async ({ blocks }) => {
			await mockProvider(model, contentType, () => body(blocks));

			const deltas = toolCallDeltas(await streamChat(model));

			const calls = expectedCalls(blocks);
			expect([...new Set(deltas.map(({ index }) => index))]).toEqual(
				calls.map((_, position) => position),
			);
			expect(collectByPosition(deltas)).toEqual(calls);

			const [log] = await waitForLogs(1);
			expect(log.toolResults).toEqual(
				calls.map(({ id, args }) => ({
					id,
					type: "function",
					function: { name: "get_weather", arguments: args },
				})),
			);
		});

		it("keeps the block order in /v1/messages", async () => {
			const blocks: Block[] = ["text", ROME, "text", OSLO];
			await mockProvider(model, contentType, () => body(blocks));

			const events = jsonEvents(
				await post("/v1/messages", {
					model,
					max_tokens: 100,
					messages: [{ role: "user", content: "Weather in Rome and Oslo?" }],
					tools: [{ name: "get_weather", input_schema: PARAMETERS }],
				}),
			);

			const starts = events.filter(
				(event) =>
					event.type === "content_block_start" &&
					event.content_block.type === "tool_use",
			);
			expect(
				starts.map((start) => ({
					id: start.content_block.id,
					args: events
						.filter(
							(event) =>
								event.type === "content_block_delta" &&
								event.index === start.index,
						)
						.map((event) => event.delta.partial_json)
						.join(""),
				})),
			).toEqual(expectedCalls(blocks));
		});

		it("keeps the calls apart in /v1/responses", async () => {
			const blocks: Block[] = ["text", ROME, "text", OSLO];
			await mockProvider(model, contentType, () => body(blocks));

			const events = jsonEvents(
				await post("/v1/responses", {
					model,
					input: "Weather in Rome and Oslo?",
					tools: [
						{ type: "function", name: "get_weather", parameters: PARAMETERS },
					],
				}),
			);

			expect(
				events
					.filter(
						(event) =>
							event.type === "response.output_item.done" &&
							event.item.type === "function_call",
					)
					.map(({ item }) => ({ id: item.call_id, args: item.arguments })),
			).toEqual(expectedCalls(blocks));
		});
	});

	it("leaves no gap for a server tool call", async () => {
		await mockProvider("anthropic/claude-sonnet-4-6", "text/event-stream", () =>
			anthropicStream.body(["search", ROME, "search", OSLO]),
		);

		const deltas = toolCallDeltas(
			await streamChat("anthropic/claude-sonnet-4-6"),
		);

		expect(collectByPosition(deltas)).toEqual(expectedCalls([ROME, OSLO]));
	});

	it("numbers interleaved calls by their start", async () => {
		await mockProvider(
			"anthropic/claude-sonnet-4-6",
			"text/event-stream",
			() => {
				const oslo = anthropicBlock(OSLO, 2);
				return anthropicEvents([
					...anthropicBlock("text", 0),
					...anthropicBlock(ROME, 1).flatMap((event, i) => [event, oslo[i]]),
				]);
			},
		);

		const deltas = toolCallDeltas(
			await streamChat("anthropic/claude-sonnet-4-6"),
		);

		expect(collectByPosition(deltas)).toEqual(expectedCalls([ROME, OSLO]));
	});

	it.each([
		{ name: "the same call", second: ROME, calls: [ROME] },
		{ name: "another call", second: OSLO, calls: [ROME, OSLO] },
	])(
		"handles a block index started twice by $name",
		async ({ second, calls }) => {
			await mockProvider(
				"anthropic/claude-sonnet-4-6",
				"text/event-stream",
				() => {
					const first = anthropicBlock(ROME, 1);
					return anthropicEvents([
						...anthropicBlock("text", 0),
						// The same call repeats only its start.
						...(second === ROME ? first.slice(0, 1) : first),
						...anthropicBlock(second, 1),
					]);
				},
			);

			const deltas = toolCallDeltas(
				await streamChat("anthropic/claude-sonnet-4-6"),
			);

			expect(collectByPosition(deltas)).toEqual(expectedCalls(calls));
		},
	);

	it("counts from 0 while text is held back for JSON healing", async () => {
		await mockProvider("anthropic/claude-haiku-4-5", "text/event-stream", () =>
			anthropicStream.body(["text", ROME, OSLO]),
		);

		const sse = await streamChat("anthropic/claude-haiku-4-5", {
			messages: [{ role: "user", content: "Weather in Rome? Answer in JSON." }],
			response_format: { type: "json_object" },
			plugins: [{ id: "response-healing" }],
		});

		// Held-back text goes out after the calls.
		const kinds = jsonEvents(sse).flatMap(({ choices }) => {
			const delta = choices?.[0]?.delta;
			return delta?.tool_calls ? ["call"] : delta?.content ? ["text"] : [];
		});
		expect(kinds.indexOf("text")).toBeGreaterThan(kinds.lastIndexOf("call"));

		expect(collectByPosition(toolCallDeltas(sse))).toEqual(
			expectedCalls([ROME, OSLO]),
		);
	});

	it("replays a cached stream with the same indexes", async () => {
		await mockProvider("anthropic/claude-sonnet-4-6", "text/event-stream", () =>
			anthropicStream.body(["text", ROME, "text", OSLO]),
		);
		await db
			.update(tables.project)
			.set({ cachingEnabled: true })
			.where(eq(tables.project.id, "project-id"));
		const messages = [{ role: "user", content: `Weather? ${randomUUID()}` }];
		// The response cache is off under NODE_ENV=test.
		vi.stubEnv("NODE_ENV", "development");
		try {
			await streamChat("anthropic/claude-sonnet-4-6", { messages });
			const replay = await streamChat("anthropic/claude-sonnet-4-6", {
				messages,
			});

			expect(globalThis.fetch).toHaveBeenCalledTimes(1);
			expect(collectByPosition(toolCallDeltas(replay))).toEqual(
				expectedCalls([ROME, OSLO]),
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
