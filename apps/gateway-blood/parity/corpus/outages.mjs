// shape/*: answers in which one field holds what its API never puts there. TypeScript does something with every one of them.
import { events, reply, stream } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { awsMessage } from "../lib/formats.mjs";
/** The first live route of a provider that can reason and call tools and speaks the API asked for. */
function routeOf(provider, matches = () => true) {
	const { model } = textRoutes.find(
		(route) =>
			route.provider === provider &&
			route.mapping.reasoning &&
			route.mapping.tools &&
			matches(route.mapping),
	);
	return `${provider}/${model.id}`;
}

import { textRoutes } from "../lib/providers.mjs";
import {
	brotliCompressSync,
	deflateRawSync,
	deflateSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

/** `PARITY_SHAPES=all` has more values, more providers and what is known to differ: 25 minutes on a free machine. */
const isThorough = process.env.PARITY_SHAPES === "all";
const VALUES = {
	null: null,
	five: 5,
	nulls: [null],
	...(isThorough && { empty: "", object: {} }),
};

/**
 * Where TypeScript hands a wrong type on as it is. Blood makes a text of it or leaves it out, and counts in whole numbers
 * (README, "What differs").
 */
const HANDED_ON =
	/(^|-)?usage|(text|thinking|reasoning|reasoning_content|stop_reason|finish_reason|finishReason|status|id|name|toolUseId|index|thoughtSignature|functionCall|inlineData|partial_json|tool_calls|function|annotations|anthropic_native_blocks)$/;
const isKnownToDiffer = (path, name) =>
	!isThorough &&
	HANDED_ON.test(path) &&
	(name !== "null" || /content_block\.(id|name)|functionCall\.name/.test(path));

/** `json` with `value` at `path`; a path that is not there is made. */
function changed(json, path, value) {
	const copy = structuredClone(json);
	const keys = path.split(".");
	const last = keys.pop();
	let at = copy;
	for (const key of keys) {
		at = at[key] ??= {};
	}
	at[last] = value;
	return copy;
}

const CALL = {
	id: "call_1",
	type: "function",
	function: { name: "get_time", arguments: '{"a":1}' },
};

const CHAT = {
	id: "chatcmpl-1",
	object: "chat.completion",
	created: 1_700_000_000,
	model: "upstream/model",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "Hello.", tool_calls: [CALL] },
			finish_reason: "stop",
		},
	],
	usage: {
		prompt_tokens: 11,
		completion_tokens: 7,
		total_tokens: 18,
		prompt_tokens_details: { cached_tokens: 3 },
		completion_tokens_details: { reasoning_tokens: 2 },
	},
};
const MESSAGE = "choices.0.message";

const WHOLE = {
	chat: {
		models: ["openai/gpt-4o-mini", routeOf("novita"), routeOf("groq")],
		answer: CHAT,
		paths: [
			"id",
			"object",
			"created",
			"model",
			"error",
			"output",
			"data",
			"response",
			"service_tier",
			"usageMetadata",
			"web_search",
			"choices",
			"choices.0",
			"choices.1",
			"choices.0.finish_reason",
			MESSAGE,
			...[
				"content",
				"reasoning",
				"reasoning_content",
				"reasoning_details",
				"refusal",
				"images",
				"annotations",
				"tool_calls",
				"tool_calls.0.id",
				"tool_calls.0.function",
				"tool_calls.0.function.arguments",
			].map((key) => `${MESSAGE}.${key}`),
			"usage",
			"usage.prompt_tokens",
			"usage.completion_tokens",
			"usage.total_tokens",
			"usage.reasoning_tokens",
			"usage.prompt_tokens_details",
			"usage.prompt_tokens_details.cached_tokens",
			"usage.completion_tokens_details",
		],
	},
	anthropic: {
		models: [routeOf("anthropic")],
		answer: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "claude",
			content: [
				{ type: "thinking", thinking: "Let me", signature: "c2ln" },
				{ type: "text", text: "Hello." },
				{ type: "tool_use", id: "toolu_1", name: "get_time", input: { a: 1 } },
			],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: {
				input_tokens: 11,
				output_tokens: 7,
				cache_read_input_tokens: 3,
				cache_creation_input_tokens: 5,
				cache_creation: { ephemeral_5m_input_tokens: 5 },
			},
		},
		paths: [
			"id",
			"model",
			"error",
			"choices",
			"usageMetadata",
			"content",
			"content.0",
			"content.0.type",
			"content.0.thinking",
			"content.0.signature",
			"content.1",
			"content.1.text",
			"content.1.citations",
			"content.2.id",
			"content.2.name",
			"content.2.input",
			"content.3",
			"stop_reason",
			"usage",
			"usage.input_tokens",
			"usage.output_tokens",
			"usage.cache_read_input_tokens",
			"usage.cache_creation",
			"usage.output_tokens_details",
		],
	},
	responses: {
		models: [routeOf("openai", (mapping) => mapping.supportsResponsesApi)],
		answer: {
			id: "resp_1",
			object: "response",
			created_at: 1_700_000_000,
			model: "gpt",
			status: "completed",
			output: [
				{
					type: "reasoning",
					id: "rs_1",
					summary: [{ type: "summary_text", text: "Let me" }],
					encrypted_content: "c2ln",
				},
				{
					type: "message",
					id: "msg_1",
					role: "assistant",
					content: [{ type: "output_text", text: "Hello.", annotations: [] }],
				},
				{
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "get_time",
					arguments: '{"a":1}',
				},
			],
			usage: {
				input_tokens: 11,
				output_tokens: 7,
				total_tokens: 18,
				input_tokens_details: { cached_tokens: 3 },
				output_tokens_details: { reasoning_tokens: 2 },
			},
		},
		paths: [
			"id",
			"model",
			"created_at",
			"error",
			"status",
			"choices",
			"data",
			"incomplete_details",
			"service_tier",
			"output",
			"output.0",
			"output.0.type",
			"output.0.id",
			"output.0.summary",
			"output.0.encrypted_content",
			"output.1",
			"output.1.content",
			"output.1.content.0",
			"output.1.content.0.text",
			"output.1.content.0.annotations",
			"output.2.call_id",
			"output.2.name",
			"output.2.arguments",
			"output.3",
			"usage",
			"usage.input_tokens",
			"usage.output_tokens",
			"usage.input_tokens_details",
			"usage.output_tokens_details",
		],
	},
	google: {
		models: [routeOf("google-ai-studio")],
		answer: {
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{ text: "Let me", thought: true },
							{ text: "Hello." },
							{ functionCall: { name: "get_time", args: { a: 1 } } },
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 11,
				candidatesTokenCount: 7,
				thoughtsTokenCount: 2,
				totalTokenCount: 20,
			},
			modelVersion: "gemini",
			responseId: "r1",
		},
		paths: [
			"error",
			"choices",
			"promptFeedback",
			"responseId",
			"candidates",
			"candidates.0",
			"candidates.1",
			"candidates.0.finishReason",
			"candidates.0.groundingMetadata",
			"candidates.0.content",
			"candidates.0.content.parts",
			"candidates.0.content.parts.0",
			"candidates.0.content.parts.0.thought",
			"candidates.0.content.parts.1.text",
			"candidates.0.content.parts.1.inlineData",
			"candidates.0.content.parts.2.functionCall",
			"candidates.0.content.parts.2.functionCall.name",
			"candidates.0.content.parts.2.functionCall.args",
			"candidates.0.content.parts.2.thoughtSignature",
			"usageMetadata",
			"usageMetadata.promptTokenCount",
			"usageMetadata.candidatesTokenCount",
			"usageMetadata.promptTokensDetails",
		],
	},
	converse: {
		models: [routeOf("aws-bedrock", (mapping) => !mapping.apiFormat)],
		answer: {
			metrics: { latencyMs: 5 },
			output: {
				message: {
					role: "assistant",
					content: [
						{
							reasoningContent: {
								reasoningText: { text: "Let me", signature: "c2ln" },
							},
						},
						{ text: "Hello." },
						{ toolUse: { toolUseId: "t1", name: "get_time", input: { a: 1 } } },
					],
				},
			},
			stopReason: "end_turn",
			usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
		},
		paths: [
			"error",
			"choices",
			"output",
			"output.message",
			"output.message.content",
			"output.message.content.0",
			"output.message.content.0.reasoningContent",
			"output.message.content.0.reasoningContent.reasoningText",
			"output.message.content.1",
			"output.message.content.1.text",
			"output.message.content.2.toolUse",
			"output.message.content.2.toolUse.toolUseId",
			"output.message.content.2.toolUse.name",
			"output.message.content.2.toolUse.input",
			"stopReason",
			"additionalModelResponseFields",
			"usage",
			"usage.inputTokens",
			"usage.outputTokens",
			"usage.cacheReadInputTokens",
		],
	},
};

const { chat } = casesWith({ env: "all", coldOnly: true });

// candidates/*: several answers of Google's to one question. No model that takes `n` is left in the catalogue ----

const part = (text, more = {}) => ({ text, ...more });
const says = (index, parts, finishReason) => ({
	content: { role: "model", parts },
	...(index !== undefined && { index }),
	...(finishReason && { finishReason }),
});
const COUNTS = {
	promptTokenCount: 11,
	candidatesTokenCount: 14,
	totalTokenCount: 25,
};
const google = (candidates, more = {}) => ({
	candidates,
	modelVersion: "gemini",
	responseId: "r1",
	...more,
});
const HELLO_THERE = [part("Hello "), part("there.")];
const GOOD_DAY = [part("Good day.")];
const SEARCHED = {
	groundingMetadata: {
		webSearchQueries: ["a", "b"],
		groundingChunks: [{ web: { uri: "https://example.com", title: "E" } }],
	},
};
const signed = { thoughtSignature: "c2lnbmF0dXJl" };
const adds = (a) => ({ functionCall: { name: "get_time", args: { a } } });
const CANDIDATES = {
	two: [says(0, HELLO_THERE, "STOP"), says(1, GOOD_DAY, "MAX_TOKENS")],
	doubled: [
		says(0, [...HELLO_THERE, ...GOOD_DAY], "STOP"),
		says(1, GOOD_DAY, "STOP"),
	],
	alike: [says(0, GOOD_DAY, "STOP"), says(1, GOOD_DAY, "STOP")],
	"without-places": [
		says(undefined, HELLO_THERE, "STOP"),
		says(undefined, GOOD_DAY),
	],
	thoughts: [
		says(0, [part("Hm", { thought: true }), ...HELLO_THERE], "STOP"),
		says(1, [part("So", { thought: true }), part("Yes.", signed)], "STOP"),
	],
	"one-blocked": [says(0, HELLO_THERE, "STOP"), says(1, [], "SAFETY")],
	"first-blocked": [says(0, [], "SAFETY"), says(1, GOOD_DAY, "STOP")],
	cited: [
		{ ...says(0, HELLO_THERE, "STOP"), ...SEARCHED },
		{ ...says(1, GOOD_DAY, "STOP"), ...SEARCHED },
	],
	calls: [
		says(0, [{ ...adds(1), ...signed }], "STOP"),
		says(1, [{ ...adds(2), ...signed }, adds(3)], "STOP"),
	],
};

// shape/<api>-stream/*: the same for the events of a stream -----------------------------------------

const CHUNK = {
	id: "chatcmpl-1",
	object: "chat.completion.chunk",
	created: 1_700_000_000,
	model: "upstream/model",
};
const chunk = (delta, finish_reason = null) => ({
	...CHUNK,
	choices: [{ index: 0, delta, finish_reason }],
});
const inResponse = (type, more) => ({
	type,
	sequence_number: 1,
	output_index: 0,
	...more,
});
const converse = (list) =>
	Buffer.concat(
		list.map(([type, payload]) =>
			awsMessage(
				{
					":event-type": type,
					":content-type": "application/json",
					":message-type": "event",
				},
				payload,
			),
		),
	);
const lines = (list) =>
	list
		.map((event) => `event: ${event?.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");

/** Which event of a good stream changes, and where in it; `""` is the event itself. */
const STREAMED = {
	chat: {
		models: WHOLE.chat.models,
		write: events,
		list: [
			chunk({ role: "assistant", content: "Hello" }),
			chunk({ content: " there." }),
			chunk({ tool_calls: [{ index: 0, ...CALL }] }),
			chunk({}, "tool_calls"),
			{ ...CHUNK, choices: [], usage: CHAT.usage },
		],
		paths: [
			[1, ""],
			...[
				"id",
				"created",
				"object",
				"type",
				"response",
				"usage",
				"error",
				"output",
				"choices",
				"choices.0",
				"choices.1",
				"choices.0.index",
				"choices.0.finish_reason",
				"choices.0.delta",
				"choices.0.delta.role",
				"choices.0.delta.content",
				"choices.0.delta.reasoning",
				"choices.0.delta.reasoning_details",
				"choices.0.delta.refusal",
				"choices.0.delta.images",
				"choices.0.delta.annotations",
				"choices.0.delta.anthropic_native_blocks",
				"choices.0.delta.anthropic_citation",
			].map((path) => [1, path]),
			...[
				"choices.0.delta.tool_calls",
				"choices.0.delta.tool_calls.0",
				"choices.0.delta.tool_calls.0.id",
				"choices.0.delta.tool_calls.0.index",
				"choices.0.delta.tool_calls.0.type",
				"choices.0.delta.tool_calls.0.function",
				"choices.0.delta.tool_calls.0.function.name",
				"choices.0.delta.tool_calls.0.function.arguments",
			].map((path) => [2, path]),
			[4, "usage"],
			[4, "usage.prompt_tokens_details"],
		],
	},
	anthropic: {
		models: WHOLE.anthropic.models,
		write: lines,
		list: [
			{
				type: "message_start",
				message: { id: "msg_1", usage: { input_tokens: 11 } },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hello." },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "tool_use",
					id: "toolu_1",
					name: "get_time",
					input: {},
				},
			},
			{
				type: "content_block_delta",
				index: 1,
				delta: { type: "input_json_delta", partial_json: '{"a":1}' },
			},
			{ type: "content_block_stop", index: 1 },
			{
				type: "message_delta",
				delta: { stop_reason: "tool_use" },
				usage: { output_tokens: 7 },
			},
			{ type: "message_stop" },
		],
		paths: [
			[0, "message"],
			[0, "message.id"],
			[0, "message.usage"],
			[1, "content_block"],
			[2, ""],
			[2, "type"],
			[2, "index"],
			[2, "choices"],
			[2, "usage"],
			[2, "stop_reason"],
			[2, "delta"],
			[2, "delta.type"],
			[2, "delta.text"],
			[4, "index"],
			[4, "content_block.id"],
			[4, "content_block.name"],
			[5, "index"],
			[5, "delta.partial_json"],
			[7, "delta"],
			[7, "delta.stop_reason"],
			[7, "usage"],
		],
	},
	responses: {
		models: WHOLE.responses.models,
		write: lines,
		list: [
			inResponse("response.created", {
				response: { id: "resp_1", created_at: 1_700_000_000 },
			}),
			inResponse("response.output_item.added", {
				item: { type: "message", id: "msg_1" },
			}),
			inResponse("response.output_text.delta", { delta: "Hello." }),
			inResponse("response.output_item.added", {
				output_index: 1,
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "get_time",
				},
			}),
			inResponse("response.function_call_arguments.delta", {
				output_index: 1,
				delta: '{"a":1}',
			}),
			inResponse("response.completed", {
				response: {
					id: "resp_1",
					status: "completed",
					output: [{ type: "function_call" }],
					usage: WHOLE.responses.answer.usage,
				},
			}),
		],
		paths: [
			[0, "response"],
			[1, "item"],
			[2, ""],
			[2, "type"],
			[2, "choices"],
			[2, "usage"],
			[2, "delta"],
			[2, "part"],
			[3, "item"],
			[3, "item.call_id"],
			[3, "item.name"],
			[3, "output_index"],
			[4, "delta"],
			[4, "output_index"],
			[5, "response"],
			[5, "response.output"],
			[5, "response.usage"],
		],
	},
	google: {
		models: WHOLE.google.models,
		write: events,
		list: [
			google([says(0, [part("Hm", { thought: true })])]),
			google([says(0, [part("Hello.")])]),
			google([
				says(0, [{ functionCall: { name: "get_time", args: {} } }], "STOP"),
			]),
			google([], { usageMetadata: COUNTS }),
		],
		paths: [
			[1, ""],
			[1, "responseId"],
			[1, "candidates"],
			[1, "candidates.0"],
			[1, "candidates.0.index"],
			[1, "candidates.0.content"],
			[1, "candidates.0.content.parts"],
			[1, "candidates.0.content.parts.0"],
			[1, "candidates.0.content.parts.0.text"],
			[1, "candidates.0.content.parts.0.thought"],
			[1, "candidates.0.content.parts.0.thoughtSignature"],
			[1, "candidates.0.finishReason"],
			[1, "candidates.0.groundingMetadata"],
			[2, "candidates.0.content.parts.0.functionCall"],
			[2, "candidates.0.finishReason"],
			[3, "usageMetadata"],
			[3, "promptFeedback"],
		],
	},
	converse: {
		models: WHOLE.converse.models,
		type: "application/vnd.amazon.eventstream",
		write: (list) =>
			converse(
				list.map((payload, index) => [
					[
						"messageStart",
						"contentBlockDelta",
						"contentBlockStop",
						"contentBlockStart",
						"contentBlockDelta",
						"messageStop",
						"metadata",
					][index],
					payload,
				]),
			),
		list: [
			{ role: "assistant" },
			{ contentBlockIndex: 0, delta: { text: "Hello." } },
			{ contentBlockIndex: 0 },
			{
				contentBlockIndex: 1,
				start: { toolUse: { toolUseId: "t1", name: "get_time" } },
			},
			{ contentBlockIndex: 1, delta: { toolUse: { input: '{"a":1}' } } },
			{ stopReason: "tool_use" },
			{ usage: WHOLE.converse.answer.usage },
		],
		paths: [
			[1, ""],
			[1, "choices"],
			[1, "contentBlockIndex"],
			[1, "delta"],
			[1, "delta.text"],
			[1, "delta.reasoningContent"],
			[3, "start"],
			[3, "start.toolUse"],
			[3, "start.toolUse.toolUseId"],
			[3, "start.toolUse.name"],
			[4, "delta.toolUse"],
			[4, "delta.toolUse.input"],
			[5, "stopReason"],
			[6, "usage"],
		],
	},
};

// packed/*: answers that are compressed although nobody asked for it ---------------------------------

const PACKERS = {
	gzip: gzipSync,
	deflate: deflateSync,
	"bare-deflate": deflateRawSync,
	br: brotliCompressSync,
	zstd: zstdCompressSync,
};
const codingOf = (name) => (name === "bare-deflate" ? "deflate" : name);
const packed = casesWith({ env: "openai", model: "gpt-4o-mini" });
const EVENTS = STREAMED.chat.write(STREAMED.chat.list);
for (const [name, pack] of Object.entries(PACKERS)) {
	const headers = { "content-encoding": codingOf(name) };
	packed.chat(
		`packed/${name}`,
		{},
		{ upstream: reply(pack(Buffer.from(JSON.stringify(CHAT))), { headers }) },
	);
	packed.chat(
		`packed/${name}-stream`,
		{ stream: true },
		{ upstream: stream(pack(Buffer.from(EVENTS)), { headers, size: 60 }) },
	);
	packed.chat(
		`packed/${name}-error`,
		{},
		{
			upstream: reply(
				pack(Buffer.from('{"error":{"message":"No such model"}}')),
				{ status: 404, headers },
			),
		},
	);
}

// A chat answered the way the provider's image API would. TypeScript goes by the provider and the body alone.
const DOT =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const LINK = `data:image/png;base64,${DOT}`;
const STRAY = {
	bytes: {
		created: 1_700_000_000,
		data: [{ b64_json: DOT }, { url: LINK }],
		usage: { input_tokens: 5, output_tokens: 9 },
	},
	url: { data: [{ url: LINK }], usage: { input_tokens: 5, output_tokens: 9 } },
	"with-choices": { ...CHAT, data: [{ url: LINK }] },
	"choices-only": { ...CHAT, data: [{ id: "x" }] },
	empty: { ...CHAT, data: [] },
	null: { data: [{ url: LINK }, null] },
	chunk: {
		object: "image.chat.completion.chunk",
		choices: [{ delta: { image: { url: LINK } } }],
		tokenhub_usage: { total_tokens: 9 },
	},
};
for (const model of [
	"openai/gpt-4o-mini",
	...["groq", "xai", "zai", "minimax", "bytedance", "tencent"].map((provider) =>
		routeOf(provider),
	),
]) {
	for (const [name, body] of Object.entries(STRAY)) {
		if (model.startsWith("openai/") && name === "with-choices") {
			// Known to differ, and sent by no provider: pictures beside choices. TypeScript passes that body on with the text put
			// over that of the first choice, Blood writes a completion with the picture.
			continue;
		}
		chat(
			`stray/${model.split("/")[0]}/${name}`,
			{ model },
			{ upstream: reply(body) },
		);
	}
}
for (const [name, message] of Object.entries({
	text: { role: "assistant", content: "Hello." },
	thought: { role: "assistant", content: "Hello.", reasoning: "Let me" },
	call: { role: "assistant", content: null, tool_calls: [CALL] },
	refusal: { role: "assistant", content: "Well.", refusal: "No." },
})) {
	chat(
		`stray/aws-bedrock/${name}`,
		{ model: routeOf("aws-bedrock") },
		{
			upstream: reply({
				...CHAT,
				choices: [{ index: 0, message, finish_reason: "stop" }],
			}),
		},
	);
}

for (const [name, coding] of Object.entries({
	twice: "deflate, gzip",
	unknown: "compress",
	identity: "identity",
	broken: "gzip",
	"broken-zstd": "zstd",
})) {
	const write = (text) =>
		name === "twice"
			? gzipSync(deflateSync(Buffer.from(text)))
			: Buffer.from(text);
	const headers = { "content-encoding": coding };
	packed.chat(
		`packed/${name}`,
		{},
		{ upstream: reply(write(JSON.stringify(CHAT)), { headers }) },
	);
	packed.chat(
		`packed/${name}-stream`,
		{ stream: true },
		{ upstream: stream(write(EVENTS), { headers }) },
	);
}

for (const [api, { models, write, list, paths, type }] of Object.entries(
	STREAMED,
)) {
	for (const model of isThorough ? models : models.slice(0, 1)) {
		const [provider] = model.split("/");
		for (const [position, path] of paths) {
			for (const [name, value] of Object.entries(VALUES)) {
				if (isKnownToDiffer(path, name)) {
					continue;
				}
				const odd = path ? changed(list[position], path, value) : value;
				chat(
					`shape/${api}-stream/${provider}/${position}-${path}/${name}`,
					{ model, stream: true },
					{
						upstream: stream(write(list.with(position, odd)), {
							...(type && { headers: { "content-type": type } }),
						}),
					},
				);
			}
		}
	}
}

for (const provider of ["google-ai-studio", "google-vertex"]) {
	const { chat } = casesWith({
		env: "all",
		coldOnly: true,
		model: routeOf(provider),
	});
	for (const [name, candidates] of Object.entries(CANDIDATES)) {
		chat(
			`candidates/${provider}/${name}`,
			{},
			{ upstream: reply(google(candidates, { usageMetadata: COUNTS })) },
		);
		// All in one event, as nobody sends them, and one an event.
		const ending = google([], { usageMetadata: COUNTS });
		if (name === "calls") {
			// TypeScript logs two calls of one millisecond as one.
			continue;
		}
		for (const [kind, list] of [
			["together", [google(candidates), ending]],
			[
				"apart",
				[
					...candidates.map(({ finishReason: _, ...one }) => google([one])),
					...candidates.map(({ index, finishReason }) =>
						google([{ index, finishReason }]),
					),
					ending,
				],
			],
		]) {
			chat(
				`candidates/${provider}/${name}-${kind}`,
				{ stream: true },
				{ upstream: stream(events(list)) },
			);
		}
	}
	chat(
		`candidates/${provider}/json`,
		{ response_format: { type: "json_object" } },
		{
			upstream: reply(
				google([
					says(0, [part('{"a":1}}')], "STOP"),
					says(1, [part('{"a":2}}')], "STOP"),
				]),
			),
		},
	);
}

for (const [api, { models, answer, paths }] of Object.entries(WHOLE)) {
	for (const model of isThorough ? models : models.slice(0, 1)) {
		const [provider] = model.split("/");
		for (const path of paths) {
			for (const [name, value] of Object.entries(VALUES)) {
				if (isKnownToDiffer(path, name)) {
					continue;
				}
				chat(
					`shape/${api}/${provider}/${path}/${name}`,
					{ model },
					{ upstream: reply(changed(answer, path, value)) },
				);
			}
		}
	}
}
