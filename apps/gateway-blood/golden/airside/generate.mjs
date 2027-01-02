// Writes the schema of /v1/internal/airside/inference for gateway.zod, then records what the compiled TypeScript makes of many answers,
// events, requests and envelopes.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

import { exportSchemas } from "../zod/export.mjs";

process.env.NODE_ENV = "production";
process.env.LOG_LEVEL = "fatal";
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden";
const NOW = 1_700_000_123_456;
Date.now = () => NOW;

const root = process.env.WT
	? pathToFileURL(`${process.env.WT}/`)
	: new URL("../../../../", import.meta.url);
const SHOWN = [
	...["payloadSchema", "redactUpstream", "requestTextForEstimate"],
	"nativeInputAccounting",
];
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		if (url.endsWith("/apps/gateway/dist/internal/airside-inference.js")) {
			return {
				...loaded,
				source: `${String(loaded.source)}\nexport { ${SHOWN.join(", ")} };\n`,
			};
		}
		// The ids of Google's calls are random.
		return url.endsWith("/chat/tools/transform-streaming-to-openai.js")
			? {
					...loaded,
					source: String(loaded.source).replaceAll("shortid(24)", '"x"'),
				}
			: loaded;
	},
});
const load = async (path) => await import(new URL(path, root).href);
const kept = await load("apps/gateway/dist/internal/airside-inference.js");
const { transformStreamingToOpenai } = await load(
	"apps/gateway/dist/chat/tools/transform-streaming-to-openai.js",
);
const { createToolCallNumbering, numberToolCalls } = await load(
	"apps/gateway/dist/chat/tools/number-tool-calls.js",
);
const actions = await load("packages/actions/dist/index.js");

writeFileSync(
	new URL("../../src/airside_rules.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.airside_rules",
		by: "golden/airside/generate.mjs",
		schemas: { PAYLOAD: kept.payloadSchema },
		functions: { finite: (source) => source.includes("Number.isFinite") },
	}),
);

// GOLDEN_SCALE plays more cases, GOLDEN_SEED others.
const SCALE = Number(process.env.GOLDEN_SCALE ?? 1);
let state = Number(process.env.GOLDEN_SEED ?? 11);
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];
const some = (object, drop = 5) =>
	Object.fromEntries(Object.entries(object).filter(() => random(drop) > 0));

// Pieces of answers -----------------------------------------------------------------------------

const ODD = 'a \u{1f6f9}\n"q" \ud83d <b>';
// Counts that are texts are left out: JavaScript puts them one behind the other.
const NUMBERS = [0, 1, 7, 12.5, -3, null, 1e21];
const n = () => (random(6) === 0 ? pick(NUMBERS) : random(5000));
const usages = {
	openai: () =>
		some({
			prompt_tokens: n(),
			completion_tokens: n(),
			total_tokens: n(),
			reasoning_tokens: pick([undefined, undefined, n()]),
			prompt_tokens_details: some({
				...{ cached_tokens: n(), cache_write_tokens: n() },
				...{ cache_creation_input_tokens: n(), audio_tokens: n() },
				...{ image_tokens: n(), orchestration_input_tokens: n() },
				...{ orchestration_input_cached_tokens: n() },
				cached_tokens_details: { audio_tokens: n() },
			}),
			completion_tokens_details: some({
				...{ reasoning_tokens: n(), orchestration_output_tokens: n() },
			}),
			server_tool_use: pick([
				undefined,
				some({ web_search_requests: n(), tool_search: n(), tool_fetch: -1 }),
			]),
			num_search_queries: pick([undefined, n()]),
		}),
	separate: () => ({
		...{ prompt_tokens: 10, completion_tokens: 5, reasoning_tokens: 7 },
		total_tokens: 22,
	}),
	responses: () =>
		some({
			...{ input_tokens: n(), output_tokens: n(), total_tokens: n() },
			output_tokens_details: some({ reasoning_tokens: n() }),
			input_tokens_details: some({
				...{ cached_tokens: n(), cache_write_tokens: n() },
				...{ cache_creation_input_tokens: n(), audio_tokens: n() },
			}),
		}),
	anthropic: () =>
		some({
			...{ input_tokens: n(), output_tokens: n() },
			...{ cache_creation_input_tokens: n(), cache_read_input_tokens: n() },
			cache_creation: some({
				...{ ephemeral_5m_input_tokens: n(), ephemeral_1h_input_tokens: n() },
			}),
			output_tokens_details: some({ thinking_tokens: n() }),
			reasoning_output_tokens: pick([undefined, n()]),
			server_tool_use: some({ web_search_requests: random(4) }),
		}),
	bedrock: () =>
		some({
			...{ inputTokens: n(), outputTokens: n(), totalTokens: n() },
			...{ cacheReadInputTokens: n(), cacheWriteInputTokens: n() },
			cacheDetails: pick([
				undefined,
				[{ ttl: "1h", inputTokens: 5 }],
				[
					{ ttl: "5m", inputTokens: 3 },
					{ ttl: "1h", inputTokens: 5 },
					{ ttl: "5m", inputTokens: 4 },
				],
			]),
		}),
	google: () =>
		some({
			...{ promptTokenCount: n(), candidatesTokenCount: n() },
			...{ thoughtsTokenCount: n(), totalTokenCount: n() },
			...{ cachedContentTokenCount: n(), toolUsePromptTokenCount: n() },
			promptTokensDetails: [
				{ modality: "AUDIO", tokenCount: 5 },
				{ modality: "IMAGE", tokenCount: 0 },
				null,
				{ modality: "IMAGE", tokenCount: 9 },
			],
			cacheTokensDetails: pick([
				undefined,
				[{ modality: "AUDIO", tokenCount: 2 }],
			]),
		}),
	included: () => ({
		...{ promptTokenCount: 10, candidatesTokenCount: 9, thoughtsTokenCount: 4 },
		...{ totalTokenCount: 21, toolUsePromptTokenCount: 2 },
	}),
};
const CITATION = {
	type: "url_citation",
	url_citation: { url: "https://a.example/", title: "A" },
};
const call = (more = {}) => ({
	...{ index: 0, id: "call_1", type: "function" },
	function: { name: "f", arguments: '{"a":1}' },
	...more,
});

// Whole answers ---------------------------------------------------------------------------------

const PROVIDERS = [
	...["openai", "azure", "custom", "acme", "alibaba", "sakana", "mistral"],
	...["anthropic", "vertex-anthropic", "google-ai-studio", "google-vertex"],
	...["aws-bedrock", "zai", "novita", "quiver", "perplexity"],
];
const wholes = () => [
	{
		choices: [
			{
				message: some({
					content: pick([
						ODD,
						null,
						" x ",
						[{ text: "a" }, { output_text: "b" }, 5],
					]),
					reasoning_content: pick([undefined, null, "why"]),
					reasoning: pick([undefined, "because", 5]),
					tool_calls: pick([
						undefined,
						[call(), null, call({ function: null })],
					]),
					annotations: pick([undefined, [CITATION]]),
				}),
				token_ids: pick([undefined, [1, 2, 3], [], [1, -1], [4294967296]]),
			},
			...pick([[], [null, { message: { content: "second" } }]]),
		],
		usage: pick(
			["openai", "separate", "anthropic", "responses"].map((name) =>
				usages[name](),
			),
		),
	},
	{
		content: [
			{ type: "thinking", thinking: "hm" },
			{ type: "text", text: ODD },
			{ type: "tool_use", input: { b: 1, 2: "x" } },
			{ type: "web_search_tool_result", content: [] },
			{ type: "web_search_tool_result", content: { error: 1 } },
		],
		usage: usages.anthropic(),
	},
	{
		output: [
			{ type: "web_search_call" },
			{ type: "reasoning", content: [] },
			{ type: "message", content: [{ text: " hello " }] },
			{ type: "function_call", arguments: '{"x":1}' },
			null,
		],
		usage: usages.responses(),
	},
	{
		candidates: [
			{
				content: { parts: [{ text: "hi" }, { thought: true, text: "t" }] },
				groundingMetadata: pick([
					{ webSearchQueries: ["a", "b"] },
					{ groundingChunks: [{}] },
					{ groundingChunks: [] },
				]),
			},
		],
		usageMetadata: pick([usages.google(), usages.included()]),
	},
	{
		output: { message: { content: [{ text: "converse" }] } },
		usage: usages.bedrock(),
	},
	{ error: { message: pick(["bad", "", 5]) } },
	{ type: "response.failed", response: { usage: usages.responses() } },
	...["text", null, 5, [], [{ error: { message: "x" } }], {}],
];
const usage = [];
/** Answers TypeScript trips over are left out: Blood reads on. */
const count = (text, provider, type, probe) => {
	try {
		const found = kept.airsideInferenceUsage(text, provider, type, probe);
		usage.push([text, provider, type, probe, found]);
	} catch {}
};
for (const provider of PROVIDERS) {
	for (let round = 0; round < SCALE; round++) {
		for (const whole of wholes()) {
			if (random(3) > 0) {
				count(
					JSON.stringify(whole),
					provider,
					"application/json",
					pick([null, null, 6]),
				);
			}
		}
	}
}
count("no json", "openai", "application/json", null);

// Events ----------------------------------------------------------------------------------------

const signed = () => pick([undefined, "sig", ""]);
const openaiEvents = () => [
	{
		id: "c",
		object: "chat.completion.chunk",
		created: 5,
		model: "theirs",
		choices: [
			{
				index: 0,
				delta: { role: "assistant", content: "" },
				finish_reason: null,
			},
		],
	},
	{
		choices: [{ index: 0, delta: { content: ODD } }],
		system_fingerprint: "f",
		3: 1,
	},
	{
		id: null,
		choices: [
			{ delta: { reasoning_content: "hm", content: pick(["", "x", null]) } },
		],
	},
	{
		choices: [
			{
				index: 1,
				delta: {
					reasoning: "r",
					reasoning_details: [
						{ text: "r" },
						{ type: "reasoning.encrypted", data: "d" },
						"s",
						null,
						5,
					],
				},
			},
		],
	},
	{
		choices: [
			{
				index: 0,
				delta: {
					reasoning_details: pick([
						"words",
						[{ text: "a" }, "b"],
						[{ data: "x" }],
					]),
				},
			},
		],
	},
	{
		choices: [
			{
				index: pick([0, 1]),
				delta: {
					tool_calls: [
						call(),
						call({ type: null, function: null }),
						call({ index: 1, id: undefined }),
					],
				},
				finish_reason: pick([null, "stop"]),
			},
		],
	},
	{
		choices: [
			{ index: 0, delta: { tool_calls: [] } },
			{ index: 1, delta: null },
		],
	},
	{
		choices: [
			{
				index: 0,
				delta: {
					content: "c",
					annotations: [
						CITATION,
						{
							type: "url_citation",
							url_citation: { url: "u", start_index: 3 },
						},
						{ type: "file" },
					],
				},
			},
		],
	},
	{
		choices: [
			{
				index: 0,
				delta: {
					content: [
						{ type: "thinking", thinking: [{ text: "a" }, "b", null] },
						{ type: "text", text: "t" },
						{ type: "thinking", thinking: "c" },
						null,
					],
				},
			},
		],
	},
	{
		choices: [{ index: 0, delta: { content: "z" } }],
		web_search: [{ link: "https://b.example", title: "B" }, { link: 5 }],
	},
	{ web_search: [{ link: "https://b.example" }], usage: null },
	...[
		"stop",
		"end_turn",
		"abort",
		"tool_use",
		"model_length",
		"sensitive",
		"length",
	].map((reason) => ({
		choices: [
			{ index: 0, delta: {}, finish_reason: reason },
			{ index: 1, delta: {}, finish_reason: reason },
		],
	})),
	{ choices: [], usage: usages.openai() },
	{ usage: usages.openai() },
	{
		usage: {
			...usages.separate(),
			prompt_tokens_details: { cache_creation_input_tokens: 4 },
		},
	},
	{ choices: [], usage: { prompt_tokens_details: {} } },
	{ choices: [], delta: { content: "flat" }, index: 2, finish_reason: "stop" },
	{ content: "flat", tool_calls: [call()] },
	{ choices: [null] },
	{ choices: [{ delta: { tool_calls: [null] } }] },
	{ id: "", object: "", choices: [], model: "" },
	{ error: { message: "bad" } },
	{},
	[],
];
const anthropicEvents = () => [
	{
		type: "message_start",
		message: { id: "msg_1", usage: usages.anthropic() },
	},
	{ type: "message_start", id: "x", created: 7 },
	{ type: "ping" },
	{
		type: "content_block_start",
		index: 0,
		content_block: { type: "thinking", thinking: "" },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "thinking_delta", thinking: "hm " },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "thinking_delta", thinking: "so" },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "signature_delta", signature: "s1" },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "signature_delta", signature: "s2" },
	},
	{ type: "content_block_stop", index: 0 },
	{
		type: "content_block_start",
		index: 1,
		content_block: { type: "redacted_thinking", data: "d" },
	},
	{
		type: "content_block_start",
		index: 2,
		content_block: { type: "text", text: "" },
	},
	{
		type: "content_block_delta",
		index: 2,
		delta: { type: "text_delta", text: ODD },
	},
	{
		type: "content_block_start",
		index: 3,
		content_block: {
			type: "server_tool_use",
			id: "srv_1",
			name: pick(["web_search", "tool_search_tool_regex", "code"]),
			input: {},
		},
	},
	{
		type: "content_block_delta",
		index: 3,
		delta: { type: "input_json_delta", partial_json: "" },
	},
	{
		type: "content_block_delta",
		index: 3,
		delta: { type: "input_json_delta", partial_json: '{"query":"a"' },
	},
	...pick([
		[],
		[{ type: "content_block_delta", index: 3, delta: { partial_json: "}" } }],
	]),
	...pick([[], [{ type: "content_block_stop", index: 3 }]]),
	{
		type: "content_block_start",
		index: 4,
		content_block: {
			type: "web_search_tool_result",
			tool_use_id: "srv_1",
			content: pick([
				[
					{
						type: "web_search_result",
						url: "u",
						title: "T",
						encrypted_content: "e",
					},
					{ type: "web_search_result" },
					{ type: "x" },
				],
				{ type: "error" },
			]),
		},
	},
	{
		type: "content_block_start",
		index: 4,
		content_block: { type: "web_fetch_tool_result", tool_use_id: "nobody" },
	},
	{ type: "content_block_start", index: 5, content_block: { type: "text" } },
	{
		type: "content_block_delta",
		index: 5,
		delta: { type: "citations_delta", citation: { url: "u" } },
	},
	{
		type: "content_block_start",
		index: 6,
		content_block: { type: "tool_use", id: "t", name: "f", input: {} },
	},
	{
		type: "content_block_delta",
		index: 6,
		delta: { type: "input_json_delta", partial_json: '{"a"' },
	},
	{ type: "content_block_delta", delta: { type: "input_json_delta" } },
	{
		type: "message_delta",
		delta: {
			stop_reason: pick([
				"end_turn",
				"max_tokens",
				"tool_use",
				"refusal",
				"pause_turn",
				"stop_sequence",
			]),
		},
		usage: usages.anthropic(),
	},
	{ type: "message_delta", delta: { safeguard_results: [{ a: 1 }] } },
	{ type: "message_delta", delta: {}, usage: usages.anthropic() },
	{ type: "message_stop" },
	{ stop_reason: "end_turn" },
	{ delta: { text: "bare" } },
	{ type: "error", error: { message: "x" } },
	{
		type: "content_block_start",
		content_block: { type: "web_search_tool_result", content: [null] },
	},
	{},
];
const googleEvents = () => [
	{
		responseId: "r",
		candidates: [
			{
				content: {
					parts: [
						{ text: "hm", thought: true, thoughtSignature: signed() },
						{ text: ODD },
					],
				},
			},
		],
		usageMetadata: usages.google(),
	},
	{
		candidates: [
			{
				content: {
					parts: [
						{ text: "more", thought_signature: "s" },
						{ text: "", thoughtSignature: "t" },
					],
				},
				index: 0,
			},
		],
	},
	{
		candidates: [
			{
				content: {
					parts: [
						{
							functionCall: { name: "f", args: { b: 1, 2: 1 } },
							thoughtSignature: signed(),
						},
						{ functionCall: { name: "g" } },
					],
				},
				finishReason: "STOP",
			},
		],
		usageMetadata: usages.included(),
	},
	{
		candidates: [
			{ content: { parts: [{ functionCall: { name: "h", args: null } }] } },
			{ index: 5, content: { parts: [{ text: "other" }] } },
			{},
		],
	},
	{
		candidates: [
			{
				content: {
					parts: [
						{ inlineData: { mimeType: "image/png", data: "AAAA" } },
						{ inlineData: {}, thought: true },
					],
				},
			},
		],
	},
	{
		candidates: [
			{
				content: { parts: [{ text: "see" }] },
				groundingMetadata: {
					groundingChunks: [{ web: { uri: "u", title: "T" } }, { web: {} }, {}],
				},
			},
		],
	},
	{
		candidates: [
			{ groundingMetadata: { groundingChunks: [{ web: { uri: "u" } }] } },
			{ content: { parts: [{ text: "x" }] } },
		],
	},
	{ candidates: [{ finishReason: "STOP" }] },
	...[
		"STOP",
		"MAX_TOKENS",
		"SAFETY",
		"MALFORMED_FUNCTION_CALL",
		"NO_IMAGE",
		"NEW",
		null,
		"",
	].map((finishReason) => ({ candidates: [{ index: 1, finishReason }] })),
	{ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: null }] },
	{ promptFeedback: { blockReason: "SAFETY" } },
	{
		promptFeedback: { blockReason: "SAFETY" },
		candidates: [{ content: { parts: [{ text: "x" }] } }],
	},
	{ usageMetadata: usages.google(), modelVersion: "g" },
	{ candidates: [], usageMetadata: {} },
	{ candidates: [{ content: {} }] },
	{ candidates: [{ index: "x" }] },
	{ candidates: [null] },
	{ candidates: [{ content: { parts: [null] } }] },
	{},
];
const text = {
	type: "message",
	id: "m",
	content: [{ text: "```svg\n<svg><a/></svg>\n```" }],
	phase: "commentary",
};
const responseEvents = () => [
	...[
		"response.created",
		"response.in_progress",
		"keepalive",
		"response.reasoning.search_queries",
	].map((type) => ({ type, response: { id: "resp_1", created_at: 9 } })),
	{
		type: "response.output_item.added",
		output_index: 1,
		item: { type: "function_call", call_id: "c", name: "f" },
	},
	{ type: "response.output_item.added", item: { type: "function_call" } },
	{
		type: "response.output_item.added",
		item: { type: "message", phase: pick([undefined, "final_answer"]) },
	},
	{ type: "response.output_item.added", item: { type: "reasoning" } },
	{ type: "response.output_item.done", item: text },
	{ type: "response.output_item.done", item: { type: "message", content: [] } },
	{
		type: "response.output_item.done",
		output_index: 2,
		item: {
			type: "reasoning",
			id: pick([undefined, "rs"]),
			encrypted_content: pick(["enc", ""]),
		},
	},
	{
		type: "response.output_item.done",
		item: {
			type: "search_results",
			results: [
				{
					url: "u",
					title: "T",
					snippet: "s",
					date: "d",
					last_updated: "l",
					source: "w",
				},
				{ url: "v", title: "" },
				{ url: 5 },
			],
		},
	},
	{
		type: "response.output_item.done",
		item: {
			type: "web_search_call",
			action: {
				sources: [{ type: "url", url: "u" }, { type: "x", url: "v" }, null],
			},
		},
	},
	{ type: "response.output_text.done", item: text },
	{ type: "response.reasoning_summary_part.added", part: { text: "p" } },
	{ type: "response.reasoning_summary_text.delta", delta: "d" },
	{ type: "response.reasoning_text.delta" },
	{ type: "response.refusal.delta", delta: pick(["no", 5]) },
	{
		type: "response.content_part.added",
		part: { type: "refusal", refusal: pick(["no", ""]) },
	},
	{
		type: "response.content_part.added",
		part: { type: "output_text", text: "x" },
	},
	{
		type: "response.output_text.delta",
		delta: ODD,
		response: { id: "resp_1" },
	},
	{
		type: "response.function_call_arguments.delta",
		delta: '{"a"',
		output_index: 3,
	},
	{ type: "response.function_call_arguments.done", arguments: "{}" },
	{
		type: "response.output_text.annotation.added",
		annotation: {
			type: "url_citation",
			url: "u",
			title: "t",
			start_index: 1,
			end_index: 2,
		},
	},
	{
		type: "response.output_text.annotation.added",
		annotations: [{ type: "file" }, CITATION, { type: "url_citation" }],
	},
	{
		type: "response.content_part.annotations.added",
		part: { annotations: [CITATION] },
	},
	{
		type: "response.completed",
		response: {
			id: "resp_1",
			output: pick([
				undefined,
				[{ type: "function_call" }],
				[{ type: "message" }],
			]),
			usage: usages.responses(),
			service_tier: "default",
			reasoning: { context: "c" },
		},
	},
	{
		type: "response.incomplete",
		response: {
			incomplete_details: {
				reason: pick(["content_filter", "max_output_tokens"]),
			},
			usage: usages.responses(),
		},
	},
	{ type: "response.failed", response: { error: { message: "x" } } },
	{ type: 5 },
	{ type: "", object: "x", choices: [] },
];
const bedrockEvents = () =>
	[
		["messageStart", { role: "assistant" }],
		["contentBlockDelta", { delta: { text: ODD } }],
		[
			"contentBlockDelta",
			{ contentBlockIndex: 1, delta: { reasoningContent: { text: "hm" } } },
		],
		[
			"contentBlockDelta",
			{ contentBlockIndex: 1, delta: { reasoningContent: { signature: "s" } } },
		],
		[
			"contentBlockDelta",
			{ delta: { reasoningContent: { redactedContent: "r" } } },
		],
		["contentBlockDelta", { delta: { citation: {} } }],
		[
			"contentBlockStart",
			{
				contentBlockIndex: 2,
				start: { toolUse: { toolUseId: "t", name: "f" } },
			},
		],
		[
			"contentBlockDelta",
			{
				contentBlockIndex: 2,
				delta: { toolUse: { input: pick(['{"a"', { a: 1 }, undefined]) } },
			},
		],
		["contentBlockStop", {}],
		...["end_turn", "max_tokens", "tool_use", "refusal", undefined].map(
			(stopReason) => [
				"messageStop",
				{
					stopReason,
					additionalModelResponseFields: pick([
						undefined,
						{ safeguard_results: [1] },
						{ delta: { safeguard_results: [2] } },
					]),
				},
			],
		),
		["metadata", { usage: usages.bedrock() }],
		["metadata", {}],
		["other", {}],
	].map(([__aws_event_type, more]) => ({ __aws_event_type, ...more }));
const eventsOf = (provider) =>
	provider.includes("anthropic")
		? anthropicEvents()
		: provider.startsWith("google")
			? googleEvents()
			: provider === "aws-bedrock"
				? bedrockEvents()
				: provider === "openai"
					? [...responseEvents(), ...openaiEvents()]
					: ["azure", "quiver", "perplexity"].includes(provider)
						? [...responseEvents(), ...openaiEvents().slice(-3)]
						: openaiEvents();
const KNOWN = new Set(PROVIDERS.filter((name) => name !== "acme"));
const streams = [];
for (const provider of PROVIDERS) {
	const both = ["acme", "sakana", "openai"].includes(provider)
		? [true, false]
		: [true];
	for (const reasons of Array.from({ length: SCALE }, () => both).flat()) {
		const memory = [new Set(), new Map(), new Set()];
		const numbering = createToolCallNumbering();
		const options = {
			cacheThoughtSignatures: false,
			googleToolCallIndices: new Map(),
			googleThoughtSignatureState: new Map(),
			anthropicThinkingText: new Map(),
		};
		const events = JSON.parse(JSON.stringify(eventsOf(provider))).map(
			(event) => {
				const given = structuredClone(event);
				let made;
				try {
					made =
						transformStreamingToOpenai(
							...[provider, "our-model", event, [], memory[0], reasons],
							...[memory[1], memory[2], options],
						) ?? null;
					numberToolCalls(
						provider,
						made?.choices?.[0]?.delta?.tool_calls,
						numbering,
					);
				} catch {
					made = "odd";
				}
				const frame = `data: ${JSON.stringify(given)}`;
				if (random(3) === 0) {
					count(frame, provider, "text/event-stream", null);
				}
				return [given, made];
			},
		);
		streams.push([provider, KNOWN.has(provider), reasons, events]);
	}
}
for (const frame of [
	...[
		"event: error\ndata: {}",
		"event:response.failed \ndata: {}",
		"event: errors\ndata: {}",
	],
	...[
		": ping",
		"",
		'data: {"choices":\ndata: []}',
		'data: {"a":1}\ndata: {"error":{"message":"x"}}',
	],
	...[
		"data: [DONE]",
		'id: 1\r\ndata: {"usage":{"prompt_tokens":3}}\r\n',
		"event:\nerror\ndata: 1",
	],
]) {
	count(frame, "openai", "text/event-stream; charset=utf-8", null);
}

// Requests --------------------------------------------------------------------------------------

const PICTURE = { inlineData: { mimeType: "image/png", data: "A" } };
const requests = [
	{
		messages: [
			{ content: "a" },
			{
				content: [
					{ type: "text", text: "b", cache_control: { type: "ephemeral" } },
					{ type: "image_url", image_url: { url: "u" } },
				],
			},
		],
		system: "sys",
	},
	{
		contents: [
			{
				parts: [
					{ text: "g" },
					PICTURE,
					{ inlineData: { mimeType: "audio/wav", data: "A" } },
				],
			},
		],
		systemInstruction: { parts: [{ text: "s" }] },
		cachedContent: "c",
	},
	{
		input: [
			{
				content: [
					{ type: "input_image", file_id: "f" },
					{ type: "input_text", text: "t" },
				],
			},
			{ output: "o" },
		],
		instructions: "i",
	},
	{ input: "whole", prompt: [1, 2, 3] },
	{ prompt: [1, "2"] },
	{ prompt: [], messages: null, input: 5 },
	{
		messages: [
			{
				content: [
					{ type: "image", source: {} },
					{ type: "image" },
					{ type: "image_url", image_url: "x" },
					{ cachePoint: {} },
				],
			},
			null,
			"x",
		],
	},
	{ system: [{ text: " a " }, { text: "b" }], cachedContent: "" },
	...["x", 5, null, []],
].map((body) => {
	const sent = JSON.stringify(body);
	return [
		sent,
		kept.nativeInputAccounting(sent),
		kept.requestTextForEstimate(sent),
	];
});

const redacted = [];
const KEY = 'sk-1/"\u{1f6f9}+=';
for (const headers of [
	{ Authorization: `Bearer ${KEY}` },
	{ authorization: `bearer  ${KEY}` },
	{ "x-api-key": KEY, accept: "json" },
	{ "X-Auth-Token": KEY },
	{ api_key: "" },
	{ Authorization: "Bearer" },
	{ accept: "nothing" },
]) {
	for (const endpoint of [
		"https://a.example/v1?key=qk%2B1&x=2",
		"https://a.example/",
	]) {
		const said = `${KEY} ${JSON.stringify(KEY)} ${encodeURIComponent(KEY)} Bearer ${KEY} qk+1 qk%2B1 json nothing Bearer`;
		redacted.push([
			said,
			endpoint,
			headers,
			kept.redactUpstream(said, endpoint, headers),
		]);
	}
}

// Envelopes -------------------------------------------------------------------------------------

const TOKEN = "llmgtwy_operator";
const envelopes = [];
const tried = (value, token = TOKEN, secrets = "golden") => {
	process.env.GATEWAY_API_KEY_HASH_SECRET = secrets;
	let result = "invalid";
	try {
		const { envelope, payload } = actions.openAirsideInference(value, token);
		result = `${actions.signAirsideInferenceResponse(envelope, 200)} ${actions.signAirsideInferenceResponse(envelope, 502)} ${JSON.stringify(payload)}`;
	} catch {}
	envelopes.push([value, token, secrets.split(","), result]);
	process.env.GATEWAY_API_KEY_HASH_SECRET = "golden";
};
const payload = { runId: "run \u{1f6f9}", target: { a: 1 }, body: "{}" };
const good = actions.sealAirsideInference(payload, TOKEN);
tried(good);
tried(good, TOKEN, "newer,golden");
tried(good, TOKEN, "other");
tried(good, "another-token");
tried({ ...good, more: 1 });
for (const [key, values] of Object.entries({
	runId: ["", "other", "r".repeat(201), 5, undefined],
	nonce: ["", good.nonce.toUpperCase(), 5],
	expiresAt: [
		NOW,
		NOW - 1,
		NOW + 330_001,
		NOW + 0.5,
		"5",
		null,
		good.expiresAt + 1,
	],
	keyHash: ["", "abc", 5],
	ciphertext: ["", "llmgw:v2:a:b:c:d", 5],
	signature: ["", "0".repeat(64), good.signature.toUpperCase(), 5],
})) {
	for (const value of values) {
		tried({ ...good, [key]: value });
	}
}
for (const value of [null, 5, "x", [], {}]) {
	tried(value);
}
const windows = [
	0,
	NOW,
	1_700_001_000_000,
	1_700_100_000_000,
	1_700_123_400_000,
].map((at) => {
	const { size, startsAt, endsAt } = actions.airsideProofWindow(at);
	return [at, [size, startsAt, endsAt]];
});

writeFileSync(
	`${process.env.TESTDATA}/airside.json`,
	`${JSON.stringify({ usage, streams, requests, redacted, envelopes, windows })}\n`,
);
process.exit(0);
