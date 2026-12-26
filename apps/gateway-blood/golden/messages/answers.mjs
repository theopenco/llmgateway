// Whole answers of /v1/chat/completions as /v1/messages may get them, those no gateway should send included.
import { dice, MORE } from "./route.mjs";

const answer = (message, more = {}, finish = "stop") => ({
	id: "chatcmpl-abc",
	object: "chat.completion",
	created: 1,
	model: "anthropic/claude",
	choices: [
		{
			index: 0,
			message: { role: "assistant", ...message },
			finish_reason: finish,
		},
	],
	usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
	...more,
});
const signed = (
	text,
	signature,
	index = 0,
	format = "anthropic-claude-v1",
) => ({
	type: "reasoning.text",
	text,
	signature,
	format,
	block_index: index,
});
const sealed = (data, index = 1) => ({
	type: "reasoning.encrypted",
	data,
	format: "anthropic-claude-v1",
	block_index: index,
});
const cite = (url, title) => ({
	type: "url_citation",
	url_citation: { url, title },
});
const call = (id, name, args) => ({
	id,
	type: "function",
	function: { name, arguments: args },
});
const found = (content, type = "web_search_tool_result") => ({
	type,
	tool_use_id: "s1",
	content,
});
const search = {
	type: "server_tool_use",
	id: "s1",
	name: "web_search",
	input: {},
};

const MESSAGES = {
	text: { content: "Hello" },
	nothing: { content: null },
	"empty text": { content: "" },
	"text of parts": { content: [{ type: "text", text: "a", 2: 1, 1: 2 }] },
	"halves of characters": { content: "a\ud83d", reasoning: "\ude00" },
	reasoning: { content: "Hello", reasoning: "Hm" },
	"older reasoning": { content: "Hello", reasoning_content: "Hm" },
	"empty reasoning": {
		reasoning: "",
		reasoning_content: "ignored",
		content: "a",
	},
	"null reasoning": {
		reasoning: null,
		reasoning_content: "used",
		content: "a",
	},
	"reasoning of a number": { reasoning: 5, content: "a" },
	signed: {
		content: "a",
		reasoning: "Hm",
		reasoning_details: [signed("Hm", "anthropic:EqQB"), sealed("anthropic:E")],
	},
	"signed elsewhere": {
		content: "a",
		reasoning: "Hm",
		reasoning_details: [signed("Hm", "aws-bedrock:EqQB"), sealed("google:E")],
	},
	"signed later": {
		content: "a",
		reasoning: "Hm",
		reasoning_details: [signed("Hm", "anthropic:EqQB", 1)],
	},
	"signed among others": {
		content: "a",
		reasoning: "Hm",
		reasoning_details: [
			signed("Hm", "x", 0, "openai-responses-v1"),
			signed(undefined, "anthropic:EqQB", 0),
			signed("x", 5, 0),
			{ type: "reasoning.summary", format: "anthropic-claude-v1" },
			sealed("anthropic:", 1),
		],
	},
	"no details": { content: "a", reasoning: "Hm", reasoning_details: [] },
	citations: {
		content: "a",
		annotations: [
			cite("https://a.com", "A"),
			cite("https://a.com", "A"),
			cite("https://a.com", ""),
			cite("https://b.com"),
			cite(5, "x"),
			{ type: "file" },
			null,
		],
	},
	"useless citations": {
		content: "a",
		annotations: [{ type: "url_citation" }],
	},
	"citations of text": { content: "a", annotations: "x" },
	"native blocks": {
		content: "a",
		annotations: [cite("https://a.com", "A")],
		anthropic_native_blocks: [
			search,
			found([{ type: "web_search_result", 1: 2 }]),
			found({ error_code: "x" }),
			found({ type: "web_fetch_result" }, "web_fetch_tool_result"),
			found({ type: "web_fetch_tool_error" }, "web_fetch_tool_result"),
			found(undefined, "web_fetch_tool_result"),
		],
	},
	"no native blocks": {
		content: "a",
		annotations: [cite("https://a.com", "A")],
		anthropic_native_blocks: [],
	},
	"native content": {
		content: "ignored",
		reasoning: "Hm",
		anthropic_content: [
			{ type: "thinking", thinking: "Hm", signature: "anthropic:EqQB" },
			{ thinking: "Hm", type: "thinking", signature: "bedrock:EqQB" },
			{ type: "thinking", thinking: "Hm" },
			{ type: "redacted_thinking", data: "anthropic:E" },
			{ type: "redacted_thinking", data: 5 },
			{ type: "text", text: "a", citations: [{ 3: 1, 2: 1 }] },
			search,
			found([]),
			found({ type: "web_fetch_result" }, "web_fetch_tool_result"),
			{ type: "tool_use", id: "t", name: "n", input: {} },
		],
	},
	"native content beside a broken call": {
		anthropic_content: [],
		tool_calls: [call("t", "n", "{")],
	},
	"native content that is no list": { content: "a", anthropic_content: {} },
	refusal: { content: null, refusal: "I cannot" },
	"refusal beside text": { content: "a", refusal: "b" },
	"refusal before text": {
		content: "a",
		refusal: "b",
		refusal_before_content: true,
	},
	"blank refusal": { content: "a", refusal: " \n\u00a0" },
	calls: {
		content: "a",
		tool_calls: [
			call("t1", "read", '{"b": 1, "2": 1.0, "1": null}'),
			call("t2", "list", "[1, 2]"),
			call("t3", "text", '"x"'),
			{ id: "t4", function: { name: "none" } },
			{ function: { name: "none", arguments: null } },
		],
	},
	"no calls": { content: "a", tool_calls: [] },
	"broken arguments": { content: "a", tool_calls: [call("t1", "read", "{")] },
	"empty arguments": { content: "a", tool_calls: [call("t1", "read", "")] },
	safeguards: { content: "a", anthropic_safeguard_results: [{ type: "x" }] },
	"safeguards of nothing": { content: "a", anthropic_safeguard_results: null },
};
const DETAILS = [
	undefined,
	null,
	{},
	{ cached_tokens: 30 },
	{ cached_tokens: 300 },
	{
		cached_tokens: 30,
		cache_write_tokens: 20,
		cache_creation_tokens: 7,
		cache_creation: {
			ephemeral_5m_input_tokens: 5,
			ephemeral_1h_input_tokens: 15,
		},
	},
	{ cache_creation_tokens: 7, cache_creation: {} },
	{ cache_write_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 5 } },
];
const COSTS = [
	{},
	{ cost: 0.000123, cost_details: { total_cost: 0.000123, 2: 1, 1: 1 } },
	{ cost: 0, cost_details: null },
	{ cost: null },
	{ cost: "5", cost_details: [] },
];
const FINISHES = ["stop", "length", "tool_calls", "content_filter", "x", null];

export function cases() {
	const list = Object.entries(MESSAGES).map(([name, message]) => ({
		name,
		body: answer(message),
	}));
	for (const finish of FINISHES) {
		for (const refusal of [undefined, "no"]) {
			list.push({
				name: `finish ${finish} ${refusal ? "refused" : ""}`,
				body: answer({ content: "a", refusal }, {}, finish),
			});
		}
	}
	DETAILS.forEach((details, at) => {
		list.push({
			name: `usage ${at}`,
			body: answer(
				{ content: "a" },
				{
					usage: {
						prompt_tokens: 100,
						completion_tokens: 5,
						prompt_tokens_details: details,
						...COSTS[at % COSTS.length],
					},
				},
			),
		});
	});
	COSTS.forEach((costs, at) => {
		list.push({
			name: `cost ${at}`,
			body: answer(
				{ content: "a" },
				{ usage: { ...costs }, metadata: { a: 1 } },
			),
		});
	});
	for (const [name, more] of Object.entries({
		"no usage": { usage: undefined },
		"no id": { id: undefined },
		"empty id": { id: "" },
		"id of a number": { id: 5 },
		"own id": { id: "msg_5" },
		"other id": { id: "gen-1" },
		"no model": { model: undefined },
		"model null": { model: null },
		"no choices": { choices: [] },
		"choices missing": { choices: undefined },
		"no message": { choices: [{ finish_reason: "stop" }] },
		"metadata of text": { metadata: "x" },
		"metadata of a list": { metadata: [1] },
		"metadata null": { metadata: null },
	})) {
		list.push({ name, body: answer({ content: "a" }, more) });
	}
	const { one, chance } = dice(3);
	for (let i = 0; i < 120 * MORE; i++) {
		const message = {};
		for (let n = 0; n < 3; n++) {
			Object.assign(message, one(Object.values(MESSAGES)));
		}
		list.push({
			name: `mixture ${i}`,
			body: answer(
				message,
				{
					usage: {
						prompt_tokens: 90,
						completion_tokens: 4,
						prompt_tokens_details: one(DETAILS),
						...one(COSTS),
					},
					...(chance(0.5) && { metadata: { used_provider: "x", 1: 2 } }),
				},
				one(FINISHES),
			),
		});
	}
	for (const [name, body] of Object.entries({
		"not json": "<html>",
		"torn json": '{"id":"x"',
		"an empty answer": "",
		"an empty object": "{}",
		"a list": "[]",
		"a number": "5",
	})) {
		list.push({ name, body });
	}
	const error = (inner, more) => ({ error: inner, ...more });
	for (const status of [
		400, 401, 402, 403, 404, 408, 413, 415, 422, 429, 499, 500, 502, 503, 504,
		529,
	]) {
		list.push({
			name: `refused with ${status}`,
			status,
			body: error({
				message: `no ${status}`,
				type: "x",
				param: null,
				code: null,
			}),
			headers: {
				"retry-after": "7",
				"ratelimit-limit": "5",
				"x-ratelimit-remaining": "0",
				"x-llmgateway-cache": "HIT",
				"x-other": "no",
			},
		});
	}
	for (const [name, body] of Object.entries({
		"details kept": error({
			message: "m",
			details: { error_code: "e", 2: 1, 1: 1 },
		}),
		"details of a list": error({ message: "m", details: [1] }),
		"message of a number": error({ message: 5 }),
		"error of text": error("m"),
		"error of null": error(null),
		"empty message": error({ message: "" }),
		"own shape": error(
			{ type: "overloaded_error", message: "m" },
			{ type: "error" },
		),
		"plain text": "upstream said no",
		"no text": "",
		"a text in json": '"x"',
		halves: error({ message: "a\ud83d" }),
	})) {
		list.push({ name: `refusal: ${name}`, status: 422, body });
	}
	list.push({
		name: "answer from the cache",
		body: answer({ content: "a" }),
		headers: {
			"x-llmgateway-cache": "HIT",
			"x-llmgateway-shared-sessions": "1",
		},
	});
	return list;
}
