// Streams of /v1/chat/completions as /v1/messages may get them, those no gateway should send included.
import { dice, MORE } from "./route.mjs";

const event = (data) =>
	`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const failure = (data) => `event: error\n${event(data)}`;
const done = event("[DONE]");
const chunk = (delta, more = {}, finish = null) => ({
	id: "chatcmpl-abc",
	object: "chat.completion.chunk",
	created: 1,
	model: "anthropic/claude",
	choices: [{ index: 0, delta, finish_reason: finish }],
	...more,
});
const say = (delta) => event(chunk(delta));
const stop = (reason = "stop") => event(chunk({}, {}, reason));
const usage = (counts = {}, more = {}) =>
	event({
		...chunk({}),
		choices: [],
		usage: {
			prompt_tokens: 100,
			completion_tokens: 20,
			total_tokens: 120,
			...counts,
		},
		...more,
	});
const metadata = {
	requested_model: "x",
	used_provider: "anthropic",
	routing: [{ provider: "anthropic", 2: "b", 1: "a" }],
};
const signed = (text, signature, format = "anthropic-claude-v1") => ({
	type: "reasoning.text",
	text,
	signature,
	format,
	block_index: 0,
});
const sealed = (data) => ({
	type: "reasoning.encrypted",
	data,
	format: "anthropic-claude-v1",
	block_index: 1,
});
const cite = (url, title) => ({
	type: "url_citation",
	url_citation: { url, title },
});
const call = (index, id, name, args) => ({
	index,
	...(id !== undefined && { id }),
	type: "function",
	function: {
		...(name !== undefined && { name }),
		...(args !== undefined && { arguments: args }),
	},
});
const search = {
	type: "server_tool_use",
	id: "s1",
	name: "web_search",
	input: {},
};
const found = (content) => ({
	type: "web_search_tool_result",
	tool_use_id: "s1",
	content,
});

/** What the pieces of a delta may be: how they come and how they should not. */
const DELTAS = [
	{ content: "Hello" },
	{ content: " world\n" },
	{ content: "" },
	{ content: null },
	{ content: "\ud83d" },
	{ content: '\ude00 "q" \u2028 \\ \t' },
	{ content: 5 },
	{ role: "assistant", content: "" },
	{ role: "assistant", content: "x", reasoning: "y" },
	{ reasoning: "Hm" },
	{ reasoning: "", reasoning_content: "ignored" },
	{ reasoning: null, reasoning_content: "Older name" },
	{ reasoning_content: "Older name" },
	{ reasoning_details: [signed("Hm", "anthropic:EqQB")] },
	{ reasoning_details: [signed("Hm", "aws-bedrock:EqQB")] },
	{ reasoning_details: [signed("", "anthropic:")] },
	{ reasoning_details: [signed(undefined, "x")] },
	{ reasoning_details: [signed(null, "x"), sealed("anthropic:Emw")] },
	{ reasoning_details: [sealed("vertex-anthropic:Emw")] },
	{ reasoning_details: [sealed(5), signed("x", 5)] },
	{ reasoning_details: [signed("x", "y", "openai-responses-v1")] },
	{ reasoning_details: [] },
	{ reasoning_details: null },
	{ annotations: [cite("https://a.com", "A"), cite("https://a.com", "A")] },
	{ annotations: [cite("https://b.com"), cite("https://c.com", "")] },
	{
		annotations: [cite(5), { type: "other" }, null, cite("https://a.com", "A")],
	},
	{
		annotations: [
			{ type: "url_citation" },
			{ type: "url_citation", url_citation: null },
		],
	},
	{ annotations: [] },
	{ annotations: "x" },
	{ content: "cited", annotations: [cite("https://d.com", 5)] },
	{ anthropic_native_blocks: [search, found([{ type: "web_search_result" }])] },
	{ anthropic_native_blocks: [found({ error_code: "x" })] },
	{
		anthropic_native_blocks: [
			{
				type: "web_fetch_tool_result",
				tool_use_id: "s1",
				content: { type: "web_fetch_result" },
			},
		],
		annotations: [cite("https://e.com", "E")],
		content: "after",
	},
	{ anthropic_native_blocks: [] },
	{ anthropic_native_blocks: "x" },
	{ anthropic_text_block_start: true },
	{ anthropic_text_block_start: true, content: "New block" },
	{ anthropic_text_block_start: "true" },
	{ anthropic_citation: { type: "web_search_result_location", url: "u" } },
	{ anthropic_citation: ["x"] },
	{ anthropic_citation: "x" },
	{ anthropic_citation: null },
	{ refusal: "I cannot" },
	{ refusal: "" },
	{ content: "a", refusal: "b" },
	{ anthropic_safeguard_results: [{ type: "x", ok: true }] },
	{ anthropic_safeguard_results: null },
	{ tool_calls: [call(0, "t0", "read", "")] },
	{ tool_calls: [call(0, undefined, undefined, '{"a"')] },
	{ tool_calls: [call(0, undefined, undefined, ":1}")] },
	{ tool_calls: [call(0, "t1", "write", "{}")] },
	{ tool_calls: [call(1, "t2", "list", '{"b":2}')] },
	{ tool_calls: [call(1, "t2", undefined, "{")] },
	{ tool_calls: [call(1, undefined, "na", "x")] },
	{ tool_calls: [call(2, undefined, "nameless", "{}")] },
	{ tool_calls: [call(2, "", "", undefined)] },
	{ tool_calls: [call(3, "late", undefined, '{"c"')] },
	{ tool_calls: [call(3, "later", "finally", ":3}")] },
	{ tool_calls: [call(undefined, "t9", "x", "{}")] },
	{
		tool_calls: [
			{ index: 4 },
			{ index: 4, id: "f4" },
			{ index: 4, function: null },
		],
	},
	{ tool_calls: [call(0, "t0", "read", "{}"), call(1, "t2", "list", "{}")] },
	{ tool_calls: [] },
	{ tool_calls: null },
	{ tool_calls: [call(null, "nil", "x", "{}")] },
];
const FINISHES = [
	"stop",
	"length",
	"tool_calls",
	"content_filter",
	"other",
	"",
	"stop_sequence",
];
const USAGES = [
	{},
	{ prompt_tokens: null, completion_tokens: null },
	{ prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 10 } },
	{
		prompt_tokens_details: {
			cached_tokens: 30,
			cache_write_tokens: 20,
			cache_creation_tokens: 7,
			cache_creation: { ephemeral_5m_input_tokens: 20 },
		},
	},
	{
		prompt_tokens_details: {
			cache_creation_tokens: 7,
			cache_creation: {
				ephemeral_1h_input_tokens: 7,
				ephemeral_5m_input_tokens: null,
			},
		},
	},
	{
		prompt_tokens_details: {
			cache_write_tokens: 0,
			cache_creation: { ephemeral_5m_input_tokens: 1 },
		},
	},
	{ cost: 0.00012345, cost_details: { total_cost: 1e-7, upstream: null } },
	{ cost: 0, cost_details: null },
	{ cost: "1", cost_details: {} },
	{ completion_tokens: 1.5, prompt_tokens: 10.25 },
	{ prompt_tokens: "7", completion_tokens: "8" },
	{ prompt_tokens_details: null },
];

const all = {
	text:
		say({ role: "assistant", content: "" }) +
		say({ content: "Hello" }) +
		say({ content: " world" }) +
		stop() +
		usage({ cost: 0.5 }, { metadata }) +
		done,
	nothing: "",
	"only done": done,
	"no done": say({ content: "Hello" }) + stop() + usage(),
	"no end": say({ content: "Hello" }),
	"no finish but done": say({ content: "Hello" }) + usage() + done,
	"torn event": `${say({ content: "Hello" })}data: {"id":"x"`,
	"torn after the finish": `${say({ content: "a" })}${stop()}data: [DONE]`,
	"after done": say({ content: "a" }) + stop() + done + say({ content: "b" }),
	"text after the finish":
		say({ content: "a" }) + stop() + say({ content: "b" }) + usage() + done,
	"two finishes": say({ content: "a" }) + stop("length") + stop() + done,
	comments: `: ping\n\n${say({ content: "a" })}: ping\n\n: x\n${stop()}${done}`,
	"windows lines": (say({ content: "a" }) + stop() + done).replaceAll(
		"\n",
		"\r\n",
	),
	"no spaces": (say({ content: "a" }) + stop() + done).replaceAll(
		"data: ",
		"data:",
	),
	"more spaces": (say({ content: "a" }) + stop() + done)
		.replaceAll("data: ", "data:  \t")
		.replaceAll("\n\n", " \u00a0\n\n"),
	"broken events": `${say({ content: "a" })}${event("{x")}data: \n\ndata:\n\n${event("nope")}${stop()}${done}`,
	"no ids": (say({ content: "a" }) + stop() + done).replaceAll(
		'"id":"chatcmpl-abc",',
		"",
	),
	"an id later":
		event({ choices: [{ delta: { content: "a" } }] }) +
		say({ content: "b" }) +
		stop() +
		done,
	"other ids":
		event(chunk({ content: "a" }, { id: "msg_1", model: null })) + done,
	"id with an underscore": event(chunk({}, { id: "chatcmpl_9" })) + done,
	"id of a number": event(chunk({ content: "a" }, { id: 5 })) + stop() + done,
	"no choices":
		event({ id: "x", choices: [] }) + event({ id: "x" }) + stop() + done,
	"no delta":
		event({ id: "x", choices: [{ finish_reason: "stop" }] }) +
		event({ id: "x", choices: [null] }) +
		done,
	"metadata of odd kinds":
		event(chunk({ content: "a" }, { metadata: "x" })) +
		event(chunk({}, { metadata: ["x"] }, "stop")) +
		done,
	"safeguard results":
		say({ content: "a" }) +
		say({ anthropic_safeguard_results: [] }) +
		stop() +
		done,
	"error first": failure({
		error: { message: "bad", type: "upstream_error", code: "x" },
	}),
	"error later":
		say({ content: "a" }) +
		failure({
			error: { message: "bad", type: "client_error", details: { a: 1 } },
			llmgateway_http_status: 400,
		}) +
		done,
	"error in an event": event({
		error: { message: "x", type: "rate_limit_error" },
	}),
	"error beside choices":
		event({ ...chunk({ content: "a" }), error: { message: "x" } }) + done,
	"error with an id": event({ id: "x", error: { message: "x" } }) + done,
	"error of text": event({ id: "x", error: "text" }) + done,
	"null event": say({ content: "a" }) + event("null") + done,
	"number event":
		event("5") + event("true") + event('"text"') + event("[]") + done,
	"error of null": failure("null"),
	"error of a list": failure("[1,2]"),
	"error of a text": failure('"text"'),
	"an event name of its own": `event: other\n${event({ error: { message: "x" } })}`,
	"an event name then nothing": `event: error\n\n${say({ content: "a" })}${done}`,
	"event name without a space": `event:error\n${say({ content: "a" })}${done}`,
	"calls that are no list":
		say({ content: "a" }) + say({ tool_calls: 5 }) + done,
	"calls in an object":
		say({ tool_calls: { 0: call(0, "a", "b", "") } }) + done,
	"a call of null": say({ tool_calls: [null] }) + done,
	"native block of null": say({ anthropic_native_blocks: [null] }) + done,
	"details that are no list": say({ reasoning_details: "x" }) + done,
	"a detail of null": say({ reasoning_details: [null] }) + done,
	"choices of text": event({ id: "x", choices: "text" }) + done,
	"arguments of a number":
		say({ tool_calls: [call(0, "a", "b", 5)] }) + stop("tool_calls") + done,
	"name of a number":
		say({ tool_calls: [call(0, "a", 5, "{}")] }) + stop("tool_calls") + done,
	"id of a call that is a number":
		say({ tool_calls: [call(0, 7, "a", "{}")] }) + stop("tool_calls") + done,
};
for (const [name, payload] of Object.entries({
	"status 400": {
		llmgateway_http_status: 400,
		error: { message: "m", type: "x" },
	},
	"status 404 in its own words": {
		type: "error",
		error: {
			type: "not_found_error",
			message: "m",
			details: { error_code: "e" },
		},
		llmgateway_http_status: 404,
	},
	"status 413": { error: { message: 5 }, llmgateway_http_status: 413 },
	"status 429 without an error": { llmgateway_http_status: 429, 5: 1, a: "b" },
	"status 499": { error: { message: "m" }, llmgateway_http_status: 499 },
	"status 500": { error: { message: "m" }, llmgateway_http_status: 500 },
	"status 400.5": { error: { message: "m" }, llmgateway_http_status: 400.5 },
	"status of text": { error: { message: "m" }, llmgateway_http_status: "400" },
	"status 399": { error: { message: "m" }, llmgateway_http_status: 399 },
})) {
	all[`leading ${name}`] = `: ping\n\n${failure(payload)}${done}`;
	all[`leading ${name} without a space`] =
		`event:error\r\ndata:${JSON.stringify(payload)}\r\n\r\n${done}`;
	all[`late ${name}`] = say({ content: "a" }) + failure(payload) + done;
}
for (const [name, error] of Object.entries({
	"own shape": { type: "error", error: { type: "new_error", message: "m" } },
	"own shape without a type": { type: "error", error: { message: "m" } },
	"own shape with an empty type": { type: "error", error: { type: "", x: 1 } },
	"own shape of text": { type: "error", error: "m" },
	"own shape of a list": { type: "error", error: ["m"] },
	"code only": { error: { code: "upstream_timeout", message: "m" } },
	"type of null": { error: { type: null, code: "billing_error", message: "" } },
	"type of a number": {
		error: { type: 5, code: "billing_error", message: "m" },
	},
	"gateway error": { error: { type: "gateway_error", message: "m" } },
	"own word": { error: { type: "overloaded_error", message: "m" } },
	"details of a list": { error: { message: "m", details: [1] } },
	"details of null": { error: { message: "m", details: null } },
	"no message": { error: { type: "upstream_error", 2: "b", 1: "a" } },
	"nothing known": { a: 1 },
	"error null": { error: null, type: "error" },
})) {
	all[`error ${name}`] = failure(error) + done;
}
for (const reason of FINISHES) {
	all[`finish ${reason || "empty"}`] =
		say({ content: "a" }) + stop(reason) + done;
	all[`finish ${reason || "empty"} refused`] =
		say({ refusal: "no" }) + stop(reason) + done;
}
USAGES.forEach((counts, at) => {
	all[`usage ${at}`] = say({ content: "a" }) + stop() + usage(counts) + done;
	all[`usage ${at} with the finish`] =
		event({
			...chunk({ content: "a" }, {}, "stop"),
			usage: { prompt_tokens: 50, completion_tokens: 3, ...counts },
			metadata,
		}) + done;
});
DELTAS.forEach((delta, at) => {
	all[`delta ${at}`] = say(delta) + stop() + done;
	all[`delta ${at} between texts`] =
		say({ reasoning: "r" }) +
		say({ content: "one" }) +
		say(delta) +
		say({ content: "two" }) +
		stop() +
		usage() +
		done;
	all[`delta ${at} twice`] =
		say(delta) + say(delta) + stop("tool_calls") + done;
});

export function cases() {
	const { one, below, chance } = dice(11);
	const mixed = {};
	for (let i = 0; i < 120 * MORE; i++) {
		let text = "";
		for (let n = 1 + below(9); n > 0; n--) {
			text += chance(0.1) ? ": ping\n\n" : say(one(DELTAS));
		}
		if (chance(0.9)) {
			text += stop(one(FINISHES));
		}
		if (chance(0.7)) {
			text += usage(one(USAGES), chance(0.5) ? { metadata } : {});
		}
		mixed[`mixture ${i}`] = chance(0.9) ? text + done : text;
	}
	const items = Object.entries({ ...all, ...mixed }).map(([name, text]) => ({
		name,
		text,
	}));
	const refused = [
		400, 401, 402, 403, 404, 408, 413, 429, 451, 499, 500, 502, 503, 504, 529,
	].map((status) => ({
		name: `refused with ${status}`,
		status,
		text: JSON.stringify({
			error: { message: `no ${status}`, type: "x", details: { a: status } },
		}),
		headers: { "retry-after": "7" },
	}));
	return [
		...items,
		...refused,
		{ name: "failed with text", status: 500, text: "<html>" },
		{ name: "failed with nothing", status: 502, text: "" },
		{
			name: "headers",
			text: all.text,
			headers: {
				"x-llmgateway-cache": "HIT",
				"x-llmgateway-shared-sessions": "true",
				ratelimit: "a",
				"ratelimit-policy": "b",
				"x-ratelimit-reset": "9",
				"x-ratelimit-reset-tokens": "no",
				"retry-after": "3",
				"x-other": "no",
			},
		},
	];
}
