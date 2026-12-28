// What the golden files for Bedrock's Converse API are made from: requests, schemas, answers and streams.
import { crc32 } from "node:zlib";

const user = (content) => ({ role: "user", content });
const system = (content) => ({ role: "system", content });
const text = (value, extra) => ({ type: "text", text: value, ...extra });
const MARK = { cache_control: { type: "ephemeral" } };
const HOUR = { cache_control: { type: "ephemeral", ttl: "1h" } };
const MINUTES = { cache_control: { type: "ephemeral", ttl: "5m" } };
const call = (id, name, args, extra) => ({
	id,
	type: "function",
	function: { name, arguments: args },
	...extra,
});
const calls = (content, ...tool_calls) => ({
	role: "assistant",
	content,
	tool_calls,
});
const result = (tool_call_id, content) => ({
	role: "tool",
	tool_call_id,
	content,
});
const thought = (signature, value, block_index, extra) => ({
	type: "reasoning.text",
	text: value,
	signature,
	format: "anthropic-claude-v1",
	block_index,
	...extra,
});
const sealed = (data, block_index) => ({
	type: "reasoning.encrypted",
	data,
	format: "anthropic-claude-v1",
	block_index,
});
const thinking = (content, ...reasoning_details) => ({
	role: "assistant",
	content,
	reasoning_details,
});

const weather = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Weather of a city",
		parameters: {
			type: "object",
			properties: {
				city: { type: "string", minLength: 1, description: " " },
				unit: { type: "string", enum: ["c", "f"], default: "c" },
			},
			required: ["city", "gone"],
			additionalProperties: false,
		},
		strict: true,
	},
};
const clock = { type: "function", function: { name: "clock" } };
const eager = { ...clock, eager_input_streaming: true };
const u = [user("u")];
const long = "word ".repeat(900);
const longest = "talk ".repeat(3500);
/** What the golden files write in place of the long texts. */
export const shorten = (json) =>
	json.replaceAll(long, "<long>").replaceAll(longest, "<longest>");
const answerSchema = {
	type: "object",
	description: "all",
	properties: {
		a: { type: "integer", minimum: 1, maximum: 5, description: "count" },
		b: { type: "array", items: { type: "number", multipleOf: 2 }, minItems: 3 },
	},
	required: ["a"],
};
const format = {
	type: "json_schema",
	json_schema: { name: "n", schema: answerSchema },
};

/** `[name, request without its model]` */
export const requests = [
	["plain", { messages: [user('Hello 😀 "quoted" \\ \u2028 \n')] }],
	["stream", { messages: u, stream: true }],
	[
		"system prompts",
		{
			messages: [
				system("one"),
				system("  "),
				system([text("two"), text(""), text("three")]),
				user([text("a"), text(" "), text("b")]),
			],
		},
	],
	[
		"late system messages",
		{
			messages: [
				user("a"),
				system("between"),
				user("b"),
				system([text("x"), text(""), text(" ")]),
				user("c"),
			],
		},
	],
	["developer", { messages: [{ role: "developer", content: "d" }, ...u] }],
	[
		"turns",
		{
			messages: [
				system("s"),
				user("a"),
				{ role: "assistant", content: "b" },
				user("c"),
				user("d"),
			],
		},
	],
	[
		"blank turns",
		{
			messages: [
				user("a"),
				{ role: "assistant", content: " " },
				user([text("b"), text("\n")]),
				{ role: "assistant", content: "" },
				user("c"),
			],
		},
	],
	[
		"sampling",
		{ messages: u, temperature: 0.3, max_tokens: 50, frequency_penalty: 0.1 },
	],
	["both samplings", { messages: u, temperature: 0.3, top_p: 0.5 }],
	["top p", { messages: u, top_p: 0.5 }],
	["hot", { messages: u, temperature: 1.7 }],
	["stop", { messages: u, stop: "END", seed: 4 }],
	["stops", { messages: u, stop: ["a", " ", '"b"'] }],
	["blank stop", { messages: u, stop: " " }],
	["no stops", { messages: u, stop: [] }],
	...["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(
		(effort) => [
			`effort ${effort}`,
			{ messages: u, reasoning_effort: effort, max_tokens: 1500 },
		],
	),
	[
		"thinking and sampling",
		{ messages: u, reasoning_effort: "low", temperature: 0.2 },
	],
	[
		"thinking, top p and stop",
		{ messages: u, reasoning_effort: "low", top_p: 0.5, stop: "x" },
	],
	[
		"thinking and a high top p",
		{ messages: u, reasoning_effort: "low", top_p: 0.97 },
	],
	["budget", { messages: u, reasoning: { max_tokens: 3000 } }],
	["small budget", { messages: u, reasoning: { max_tokens: 5 } }],
	["large budget", { messages: u, reasoning: { max_tokens: 500000 } }],
	["tools", { messages: u, tools: [weather, clock], tool_choice: "auto" }],
	["tools forced", { messages: u, tools: [clock], tool_choice: "required" }],
	["tools forbidden", { messages: u, tools: [clock], tool_choice: "none" }],
	[
		"one tool forced",
		{
			messages: u,
			tools: [weather, clock],
			tool_choice: { type: "function", function: { name: "clock" } },
		},
	],
	[
		"a forced tool and thinking",
		{
			messages: u,
			tools: [clock],
			tool_choice: "required",
			reasoning_effort: "low",
		},
	],
	[
		"one tool at a time",
		{ messages: u, tools: [clock], parallel_tool_calls: false },
	],
	["eager tools", { messages: u, tools: [eager], stream: true }],
	["eager tools at once", { messages: u, tools: [eager] }],
	["one eager tool", { messages: u, tools: [eager, weather], stream: true }],
	["no tools", { messages: u, tools: [] }],
	["schema", { messages: u, response_format: format }],
	[
		"schema, thinking and eager tools",
		{
			messages: u,
			response_format: format,
			reasoning_effort: "medium",
			tools: [eager],
			stream: true,
		},
	],
	["text format", { messages: u, response_format: { type: "text" } }],
	[
		"tool results",
		{
			messages: [
				user("a"),
				calls("I look", call("1", "clock", '{"b":1,"2":[1.50]}')),
				result("1", "noon"),
				user("and now?"),
			],
			tools: [clock],
		},
	],
	[
		"results out of order",
		{
			messages: [
				user("a"),
				calls(null, call("1", "clock", "{}"), call("2", "get_weather", "")),
				result("2", [text("two", MARK), text("more")]),
				result("1", " "),
			],
		},
	],
	[
		"a reminder among results",
		{
			messages: [
				user("a"),
				calls(" ", call("1", "clock", "{}"), call("2", "clock", "{}")),
				result("1", "one"),
				system("mind"),
				result("2", "two"),
				user("go on"),
			],
		},
	],
	[
		"a reminder before a missing result",
		{
			messages: [
				user("a"),
				calls("", call("1", "clock", "{}"), call("2", "clock", "{}")),
				system("mind"),
				result("1", "one"),
				user("go on"),
			],
		},
	],
	[
		"ids used twice",
		{
			messages: [
				user("a"),
				calls("x", call("1", "clock", "{}")),
				result("1", "one"),
				calls([text("y"), text("")], call("1", "clock", "{}")),
				result("1", "two"),
			],
		},
	],
	[
		"thinking sent back",
		{
			messages: [
				user("a"),
				thinking(
					"b",
					thought("aws-bedrock:S1", "hm", 0),
					sealed("aws-bedrock:D1", 1),
				),
				user("c"),
				{
					...calls("d", call("1", "clock", "{}")),
					reasoning_details: [thought("aws-bedrock:S2", "", 0)],
				},
				result("1", "r"),
			],
			reasoning_effort: "low",
		},
	],
	[
		"thinking that is not taken back",
		{
			messages: [
				user("a"),
				thinking("b", thought("anthropic:S1", "hm", 0)),
				user("c"),
				thinking("d", thought("aws-bedrock:S2", "hm", 1)),
				user("e"),
				thinking(
					"f",
					thought("aws-bedrock:S3", "x", 0),
					thought("aws-bedrock:S4", "y", 5),
				),
				user("g"),
				thinking("", thought("aws-bedrock:S5", "x", 0)),
				user("h"),
			],
		},
	],
	[
		"everything at once",
		{
			messages: [
				user("a"),
				thinking("b", thought("aws-bedrock:S1", "hm", 0)),
				user("c"),
			],
			response_format: format,
			reasoning_effort: "medium",
			tools: [eager],
			stream: true,
		},
	],
	["long texts", { messages: [system(long), user(long)] }],
	["longest texts", { messages: [system(longest), user(longest)] }],
	[
		"long texts in a conversation",
		{
			messages: [
				system(long),
				system(long),
				user(long),
				{ role: "assistant", content: long },
				user("c"),
			],
		},
	],
	[
		"own marks",
		{
			messages: [
				system([text("s", MARK), text("t")]),
				user([text("a", MINUTES), text("b")]),
			],
		},
	],
	[
		"own marks for an hour",
		{
			messages: [
				system([text("s", HOUR)]),
				user([text(long, HOUR), text(long)]),
				{ role: "assistant", content: "b" },
				user("c"),
			],
		},
	],
	[
		"more marks than there may be",
		{
			messages: [
				system([text("1", MARK), text("2", MARK)]),
				user([text("3", MARK), text("4", MARK), text("5", MARK)]),
				{ role: "assistant", content: "b" },
				user([text(long), text("c", MARK)]),
			],
		},
	],
	[
		"a mark on a result",
		{
			messages: [
				user("a"),
				calls("x", call("1", "clock", "{}")),
				result("1", [text(long, MARK)]),
				user(long),
			],
		},
	],
	[
		"a marked tool",
		{ messages: [system(longest), ...u], tools: [{ ...clock, ...MARK }] },
	],
];

export const modes = [
	["auto", "5m"],
	["auto", "1h"],
	["passthrough", "5m"],
	["off", "5m"],
];
const usage = { inputTokens: 12, outputTokens: 5, totalTokens: 17 };
const answer = (content, over = {}) => ({
	metrics: { latencyMs: 551 },
	output: { message: { content, role: "assistant" } },
	stopReason: "end_turn",
	usage,
	...over,
});
const use = (toolUseId, name, input) => ({
	toolUse: { input, name, toolUseId },
});
const reasoned = (value, signature) => ({
	reasoningContent: { reasoningText: { signature, text: value } },
});

/** `[name, answer]` */
export const answers = [
	["text", answer([{ text: 'Hi there 😀 "q" \u2028' }])],
	["several blocks", answer([{ text: "a" }, { text: "" }, { text: "b" }])],
	[
		"thinking",
		answer([
			reasoned("hm, let me see", "S1"),
			{ reasoningContent: { redactedContent: "D1" } },
			{ text: "yes" },
		]),
	],
	["unsigned thinking", answer([reasoned("hm", undefined), { text: "yes" }])],
	[
		"calls",
		answer(
			[
				{ text: "I look" },
				use("t1", "clock", {}),
				use("t2", "get_weather", { city: "Bern", 2: 1.5, 1: null }),
			],
			{ stopReason: "tool_use" },
		),
	],
	[
		"a call alone",
		answer([use("t1", "clock", {})], { stopReason: "tool_use" }),
	],
	["cut off", answer([{ text: "a" }], { stopReason: "max_tokens" })],
	[
		"window full",
		answer([{ text: "a" }], { stopReason: "model_context_window_exceeded" }),
	],
	["stop sequence", answer([{ text: "a" }], { stopReason: "stop_sequence" })],
	["filtered", answer([{ text: "a" }], { stopReason: "content_filtered" })],
	["refused", answer([{ text: "no" }], { stopReason: "refusal" })],
	["refused silently", answer([], { stopReason: "refusal" })],
	["another reason", answer([{ text: "a" }], { stopReason: "odd" })],
	["no reason", answer([{ text: "a" }], { stopReason: undefined })],
	[
		"no reason but a call",
		answer([use("t", "clock", {})], { stopReason: null }),
	],
	["no usage", answer([{ text: "a" }], { usage: undefined })],
	[
		"zero tokens",
		answer([{ text: "abcdefgh" }], {
			usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
		}),
	],
	[
		"cached",
		answer([{ text: "a" }], {
			usage: { ...usage, cacheReadInputTokens: 100, totalTokens: 117 },
		}),
	],
	[
		"written",
		answer([{ text: "a" }], {
			usage: {
				...usage,
				cacheReadInputTokens: 0,
				cacheWriteInputTokens: 300,
				cacheDetails: [
					{ inputTokens: 100, ttl: "5m" },
					{ inputTokens: 200, ttl: "1h" },
				],
				totalTokens: 317,
			},
		}),
	],
	["nothing", answer([])],
	["no message", { output: {}, stopReason: "end_turn", usage }],
];

const string = (name, value) => {
	const key = Buffer.from(name);
	const data = Buffer.from(value);
	const size = Buffer.alloc(2);
	size.writeUInt16BE(data.length);
	return Buffer.concat([
		Buffer.from([key.length]),
		key,
		Buffer.from([7]),
		size,
		data,
	]);
};
const frame = (headers, payload) => {
	const prelude = Buffer.alloc(12);
	prelude.writeUInt32BE(16 + headers.length + payload.length, 0);
	prelude.writeUInt32BE(headers.length, 4);
	prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
	const whole = Buffer.concat([prelude, headers, payload]);
	const end = Buffer.alloc(4);
	end.writeUInt32BE(crc32(whole));
	return Buffer.concat([whole, end]);
};
const event = (kind, payload) =>
	frame(
		Buffer.concat([
			string(":event-type", kind),
			string(":content-type", "application/json"),
			string(":message-type", "event"),
		]),
		Buffer.from(
			typeof payload === "string" ? payload : JSON.stringify(payload),
		),
	);
const start = event("messageStart", { p: "abc", role: "assistant" });
const delta = (contentBlockIndex, value) =>
	event("contentBlockDelta", { contentBlockIndex, delta: value, p: "ab" });
const open = (contentBlockIndex, toolUseId, name) =>
	event("contentBlockStart", {
		contentBlockIndex,
		start: { toolUse: { name, toolUseId } },
	});
const close = (contentBlockIndex) =>
	event("contentBlockStop", { contentBlockIndex });
const stop = (stopReason) => event("messageStop", { stopReason });
const metadata = (counts = usage) =>
	event("metadata", { metrics: { latencyMs: 9 }, usage: counts });
const end = (reason = "end_turn") => [stop(reason), metadata()];

/** `[name, frames]` */
export const streams = [
	[
		"text",
		[
			start,
			delta(0, { text: "Hi" }),
			delta(0, { text: ' 😀 "q"\n' }),
			close(0),
			...end(),
		],
	],
	[
		"thinking",
		[
			start,
			delta(0, { reasoningContent: { text: "h" } }),
			delta(0, { reasoningContent: { text: "m" } }),
			delta(0, { reasoningContent: { signature: "S1" } }),
			close(0),
			delta(1, { reasoningContent: { redactedContent: "D1" } }),
			close(1),
			delta(2, { text: "yes" }),
			close(2),
			...end(),
		],
	],
	[
		"calls",
		[
			start,
			delta(0, { text: "I look" }),
			close(0),
			open(1, "t1", "clock"),
			delta(1, { toolUse: { input: '{"a"' } }),
			delta(1, { toolUse: { input: ":1}" } }),
			close(1),
			open(2, "t2", "get_weather"),
			delta(2, { toolUse: { input: "" } }),
			delta(2, { toolUse: { input: '{"b":2}' } }),
			close(2),
			...end("tool_use"),
		],
	],
	[
		"arguments as a value",
		[
			start,
			open(0, "t1", "clock"),
			delta(0, { toolUse: { input: { b: 1, 1: 2 } } }),
			...end("tool_use"),
		],
	],
	[
		"arguments of no call",
		[
			start,
			open(0, "t1", "clock"),
			delta(3, { toolUse: { input: "x" } }),
			...end("tool_use"),
		],
	],
	[
		"a call told twice",
		[
			start,
			open(0, "t1", "clock"),
			delta(0, { toolUse: { input: "a" } }),
			open(1, "t1", "clock"),
			delta(1, { toolUse: { input: "b" } }),
			delta(0, { toolUse: { input: "c" } }),
			...end("tool_use"),
		],
	],
	[
		"a start that comes again",
		[
			start,
			open(0, "t1", "clock"),
			open(0, "t1", "clock"),
			delta(0, { toolUse: { input: "a" } }),
			open(0, "t1", "clock"),
			delta(0, { toolUse: { input: "b" } }),
			open(0, "t2", "clock"),
			delta(0, { toolUse: { input: "c" } }),
			open(1, "t1", "clock"),
			open(undefined, "t3", "clock"),
			open(undefined, "t3", "clock"),
			delta(undefined, { toolUse: { input: "d" } }),
			...end("tool_use"),
		],
	],
	[
		"a start behind its arguments",
		[
			start,
			delta(2, { toolUse: { input: "a" } }),
			open(2, "t1", "clock"),
			open(2, "t2", "clock"),
			open(4, "t3", "clock"),
			open(4, "t4", "clock"),
			delta(4, { toolUse: { input: "b" } }),
			...end("tool_use"),
		],
	],
	["cut off", [start, delta(0, { text: "a" }), ...end("max_tokens")]],
	["filtered", [start, delta(0, { text: "a" }), ...end("content_filtered")]],
	["refused", [start, delta(0, { text: "no" }), ...end("refusal")]],
	["refused silently", [start, ...end("refusal")]],
	["stop sequence", [start, delta(0, { text: "a" }), ...end("stop_sequence")]],
	[
		"no reason",
		[start, delta(0, { text: "a" }), event("messageStop", {}), metadata()],
	],
	["nothing", [start, event("messageStop", {}), metadata()]],
	["nothing but a reason", [start, ...end()]],
	["no usage", [start, delta(0, { text: "abcdefghij" }), stop("end_turn")]],
	[
		"zero tokens",
		[
			start,
			delta(0, { text: "abcdefghij" }),
			stop("end_turn"),
			metadata({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
		],
	],
	[
		"cached and written",
		[
			start,
			delta(0, { text: "a" }),
			stop("end_turn"),
			metadata({
				...usage,
				cacheReadInputTokens: 40,
				cacheWriteInputTokens: 300,
				cacheDetails: [{ inputTokens: 200, ttl: "1h" }],
				totalTokens: 357,
			}),
		],
	],
	[
		"written for five minutes",
		[
			start,
			delta(0, { text: "a" }),
			stop("end_turn"),
			metadata({ ...usage, cacheWriteInputTokens: 300, totalTokens: 317 }),
		],
	],
	[
		"told twice, for how long only once",
		[
			start,
			delta(0, { text: "a" }),
			stop("end_turn"),
			metadata({
				...usage,
				cacheWriteInputTokens: 300,
				cacheDetails: [{ inputTokens: 200, ttl: "1h" }],
				totalTokens: 317,
			}),
			metadata({ ...usage, cacheWriteInputTokens: 300, totalTokens: 317 }),
		],
	],
	[
		"unknown events",
		[
			start,
			event("odd", { a: 1 }),
			delta(0, { odd: 1 }),
			delta(0, { text: "a" }),
			event("messageStart", "null"),
			...end(),
		],
	],
	[
		"an exception at the start",
		[event("throttlingException", { message: "Too many requests" })],
	],
	[
		"an exception in the middle",
		[
			start,
			delta(0, { text: "a" }),
			event("modelStreamErrorException", {
				originalMessage: "broke",
				originalStatusCode: 500,
			}),
			delta(0, { text: "b" }),
		],
	],
	["cut short", [start, delta(0, { text: "a" })]],
	["empty", []],
	["damaged JSON", [start, delta(0, { text: "a" }), event("metadata", "{")]],
	[
		"half a frame",
		[start, delta(0, { text: "a" }), ...end(), Buffer.from([0, 0, 0, 99, 0])],
	],
	[
		"no frame",
		[start, delta(0, { text: "a" }), Buffer.from("data: {}\n\n, not a frame")],
	],
	[
		"headers that do not fit",
		[start, frame(Buffer.from([200, 1, 2]), Buffer.from("{}"))],
	],
	[
		"a header that is no text",
		[
			start,
			delta(0, { text: "a" }),
			frame(
				Buffer.concat([
					string(":event-type", "contentBlockDelta"),
					Buffer.from([1, 65, 0]),
				]),
				Buffer.from('{ "delta":\n{"text":"b"} }'),
			),
			...end(),
		],
	],
];

export const definitions = {
	text: { type: "string", description: "a text" },
	node: {
		type: "object",
		properties: { next: { $ref: "#/$defs/node", description: "more" } },
		required: ["next", "gone"],
	},
	list: [{ type: "string" }],
};

export const schemas = [
	{ $ref: "#/$defs/text" },
	{ $ref: "#/$defs/text", description: "mine", default: { a: 1 } },
	{ $ref: "#/$defs/node" },
	{ $ref: "#/$defs/list" },
	{ $ref: "#/$defs/none", type: "string" },
	{ $ref: "#" },
	{ $ref: "", type: "string" },
	{ type: "object" },
	{ type: "object", properties: null },
	{ type: ["string", "null"], pattern: "x", format: "date" },
	{ type: "array", items: [{ type: "string", title: "t" }, { const: 1 }] },
	{ anyOf: [{ type: "string", minLength: 1 }, { type: "null" }, null, true] },
	{
		enum: ["a", 1, null, { type: "object" }],
		default: { type: "object", x: 1 },
	},
	{ properties: { type: { type: "string" }, a: true }, required: ["type", 1] },
	{ type: "object", properties: { 2: {}, 1: {} }, required: [] },
	{ description: "", type: "string" },
	{ description: 3, required: "a", properties: { a: {} } },
];
