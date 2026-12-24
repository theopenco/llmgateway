// Requests, answers and streams with function tools, and what TypeScript makes of them.
// Run: golden/generate.sh tools
import { writeFileSync } from "node:fs";

const J = JSON.stringify;
const schema = {
	type: "object",
	properties: { city: { type: "string", description: "Größe 😀" } },
	required: ["city"],
	additionalProperties: false,
};
const fn = (over = {}, outer = {}) => ({
	type: "function",
	function: {
		name: "get_weather",
		description: "Look it up",
		parameters: schema,
		...over,
	},
	...outer,
});
const user = { role: "user", content: "Weather in Paris?" };
const call = (id, over = {}, args = '{"city":"Paris"}') => ({
	id,
	type: "function",
	function: { name: "get_weather", arguments: args },
	...over,
});
const calls = (list, over = { content: null }) => ({
	role: "assistant",
	...over,
	tool_calls: list,
});
const result = (id, content = "18°C", over = {}) => ({
	role: "tool",
	tool_call_id: id,
	content,
	...over,
});
const ask = (over = {}) => ({ messages: [user], tools: [fn()], ...over });
const history = (...messages) => ask({ messages: [user, ...messages] });
const text = (...parts) => parts.map((part) => ({ type: "text", text: part }));
const { description: _description, ...undescribed } = fn().function;

/** [name, fields besides `model`]. */
const requests = [
	["one tool", ask()],
	["streamed", ask({ stream: true })],
	["two tools", ask({ tools: [fn(), fn({ name: "b", description: "" })] })],
	[
		"no description",
		ask({ tools: [{ type: "function", function: undescribed }] }),
	],
	["strict", ask({ tools: [fn({ strict: true })] })],
	["not strict", ask({ tools: [fn({ strict: false })] })],
	[
		"keys in another order",
		ask({
			tools: [
				{
					function: {
						strict: true,
						parameters: schema,
						name: "f",
						description: "d",
					},
					type: "function",
				},
			],
		}),
	],
	[
		"unknown keys",
		ask({
			tools: [fn({ extra: 1, returns: {} }, { id: "x", display: { a: 1 } })],
		}),
	],
	[
		"no parameters",
		ask({ tools: [{ type: "function", function: { name: "now" } }] }),
	],
	[
		"no parameters but strict",
		ask({
			tools: [{ type: "function", function: { name: "now", strict: true } }],
		}),
	],
	["empty parameters", ask({ tools: [fn({ parameters: {} })] })],
	[
		"null type",
		ask({ tools: [fn({ parameters: { a: 1, type: null, z: 2 } })] }),
	],
	[
		"no type",
		ask({
			tools: [
				fn({
					parameters: { properties: { a: { type: "string" } }, required: [] },
				}),
			],
		}),
	],
	[
		"null properties",
		ask({ tools: [fn({ parameters: { properties: null, title: "T" } })] }),
	],
	["a type alone", ask({ tools: [fn({ parameters: { type: "object" } })] })],
	[
		"one of two without type",
		ask({ tools: [fn(), fn({ name: "b", parameters: { $defs: {} } })] }),
	],
	[
		"another type",
		ask({ tools: [fn({ parameters: { type: ["object", "null"] } })] }),
	],
	[
		"index keys",
		ask({
			tools: [
				fn({
					parameters: {
						type: "object",
						properties: {
							b: {},
							10: {},
							2: { enum: [1.0, 1e3, -0, 1e-7, true, null] },
						},
					},
				}),
			],
		}),
	],
	[
		"deep schema",
		ask({
			tools: [
				fn({
					parameters: {
						type: "object",
						properties: {
							a: {
								anyOf: [
									{
										type: "array",
										items: {
											type: "object",
											properties: { b: { const: '\u2028"\\/\n' } },
										},
									},
									{ type: "null" },
								],
							},
						},
					},
				}),
			],
		}),
	],
	["choice auto", ask({ tool_choice: "auto" })],
	["choice none", ask({ tool_choice: "none" })],
	["choice required", ask({ tool_choice: "required" })],
	[
		"choice function",
		ask({
			tool_choice: { type: "function", function: { name: "get_weather" } },
		}),
	],
	[
		"choice function with more keys",
		ask({
			tool_choice: {
				function: { x: 1, name: "get_weather" },
				type: "function",
				y: 2,
			},
		}),
	],
	[
		"choice of an unknown function",
		ask({ tool_choice: { type: "function", function: { name: "ü" } } }),
	],
	["parallel", ask({ parallel_tool_calls: true })],
	[
		"not parallel",
		ask({ parallel_tool_calls: false, tool_choice: "auto", stream: true }),
	],
	["parallel null", ask({ parallel_tool_calls: null })],
	[
		"sampling",
		ask({ temperature: 0.5, max_tokens: 100, top_p: 0.9, stream: true }),
	],
	["one turn", history(calls([call("a")]), result("a"))],
	[
		"one turn streamed",
		{ ...history(calls([call("a")]), result("a")), stream: true },
	],
	["no content", history(calls([call("a")], {}), result("a"))],
	["empty content", history(calls([call("a")], { content: "" }), result("a"))],
	[
		"blank content",
		history(calls([call("a")], { content: " \n" }), result("a")),
	],
	[
		"text with calls",
		history(calls([call("a")], { content: "Let me look 😀" }), result("a"), {
			role: "user",
			content: "and?",
		}),
	],
	[
		"parts with calls",
		history(calls([call("a")], { content: text("one", "two") }), result("a")),
	],
	[
		"two calls",
		history(
			calls([call("a"), call("b", {}, "")]),
			result("a"),
			result("b", ""),
		),
	],
	[
		"result name",
		history(calls([call("a")]), result("a", "x", { name: "get_weather" })),
	],
	[
		"named caller",
		history(calls([call("a")], { content: null, name: "bot" }), result("a")),
	],
	[
		"result parts",
		history(calls([call("a")]), result("a", text("one", "two ü"))),
	],
	[
		"call with index",
		history(calls([call("a", { index: 0, extra: null })]), result("a")),
	],
	[
		"OpenAI's own answer",
		history(
			{
				role: "assistant",
				content: null,
				tool_calls: [call("a")],
				refusal: null,
				annotations: [],
				audio: null,
				function_call: null,
			},
			result("a"),
		),
	],
	[
		"OpenAI's text answer",
		history(
			{ role: "assistant", content: "Hi", refusal: null, annotations: [] },
			user,
		),
	],
	["empty id", history(calls([call("")]), result(""))],
	[
		"two turns",
		history(
			calls([call("a")]),
			result("a"),
			calls([call("b")], { content: "Again" }),
			result("b"),
			{ role: "assistant", content: "18" },
			user,
		),
	],
	[
		"history without tools",
		{ messages: [user, calls([call("a")]), result("a")] },
	],
	["a result alone", { messages: [user, result("zzz")] }],
	["result of another call", history(calls([call("a")]), result("b"))],
	[
		"odd arguments",
		history(calls([call("a", {}, 'not "json" \\ 😀\u0001')]), result("a")),
	],
];

const image = {
	type: "image_url",
	image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
};
/** Requests that must go to TypeScript, whatever it does with them. */
const refused = [
	["no tools in the list", ask({ tools: [] })],
	["null tools", ask({ tools: null })],
	["choice without tools", { messages: [user], tool_choice: "auto" }],
	["parallel without tools", { messages: [user], parallel_tool_calls: true }],
	["null choice", ask({ tool_choice: null })],
	["unknown choice", ask({ tool_choice: "any" })],
	["choice web search", ask({ tool_choice: { type: "web_search" } })],
	[
		"choice allowed tools",
		ask({ tool_choice: { type: "allowed_tools", tools: [] } }),
	],
	["web search", ask({ tools: [{ type: "web_search" }] })],
	["web search too", ask({ tools: [fn(), { type: "web_search" }] })],
	["custom tool", ask({ tools: [{ type: "custom", custom: { name: "a" } }] })],
	["no type", ask({ tools: [{ function: { name: "a" } }] })],
	["no name", ask({ tools: [{ type: "function", function: {} }] })],
	["null description", ask({ tools: [fn({ description: null })] })],
	["null parameters", ask({ tools: [fn({ parameters: null })] })],
	["parameters list", ask({ tools: [fn({ parameters: [] })] })],
	["null strict", ask({ tools: [fn({ strict: null })] })],
	[
		"cache control",
		ask({ tools: [fn({}, { cache_control: { type: "ephemeral" } })] }),
	],
	["defer loading", ask({ tools: [fn({}, { defer_loading: true })] })],
	["allowed callers", ask({ tools: [fn({}, { allowed_callers: ["a"] })] })],
	["eager input", ask({ tools: [fn({}, { eager_input_streaming: true })] })],
	["functions", { messages: [user], functions: [fn().function] }],
	["function call", ask({ function_call: "auto" })],
	["parallel text", ask({ parallel_tool_calls: "yes" })],
	[
		"unnamed call",
		history(
			calls([call("a", { function: { name: "", arguments: "" } })]),
			result("a"),
		),
	],
	[
		"blank name",
		history(
			calls([call("a"), call("b", { function: { name: " ", arguments: "" } })]),
			result("a"),
			result("b"),
		),
	],
	["no calls in the list", history(calls([], { content: "x" }), user)],
	["null calls", history(calls(null, { content: "x" }), user)],
	["empty turn", history({ role: "assistant", content: "" }, user)],
	["null turn", history({ role: "assistant", content: null }, user)],
	[
		"image result",
		history(calls([call("a")]), result("a", [...text("see"), image])),
	],
	["null result", history(calls([call("a")]), result("a", null))],
	[
		"result without id",
		history(calls([call("a")]), { role: "tool", content: "x" }),
	],
	[
		"function role",
		history(calls([call("a")]), {
			role: "function",
			name: "get_weather",
			content: "x",
		}),
	],
	[
		"arguments object",
		history(
			calls([call("a", { function: { name: "f", arguments: {} } })]),
			result("a"),
		),
	],
	[
		"call without id",
		history(
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ type: "function", function: { name: "f", arguments: "" } },
				],
			},
			result("a"),
		),
	],
	[
		"call signature",
		history(
			calls([
				call("a", { extra_content: { google: { thought_signature: "s" } } }),
			]),
			result("a"),
		),
	],
	[
		"calls of a user",
		history({ role: "user", content: "x", tool_calls: [call("a")] }),
	],
	["id of a user", history({ role: "user", content: "x", tool_call_id: "a" })],
	[
		"reasoning",
		history(
			calls([call("a")], { content: null, reasoning_content: "hm" }),
			result("a"),
		),
	],
	[
		"real refusal",
		history({ role: "assistant", content: null, refusal: "no" }, user),
	],
	["ends with calls", history(calls([call("a")]))],
	[
		"result cache control",
		history(
			calls([call("a")]),
			result("a", "x", { tool_result_cache_control: { type: "ephemeral" } }),
		),
	],
	[
		"prototype",
		'{"messages":[{"role":"user","content":"x"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","__proto__":{}}}}]}',
	],
];

const usage = {
	prompt_tokens: 60,
	completion_tokens: 17,
	total_tokens: 77,
	prompt_tokens_details: { cached_tokens: 0 },
};
const base = { id: "gen-0001", created: 1766500000, model: "upstream/model" };
const answer = (message, finish_reason = "tool_calls", over = {}) =>
	J({
		...base,
		object: "chat.completion",
		choices: [
			{ index: 0, message: { role: "assistant", ...message }, finish_reason },
		],
		usage,
		...over,
	});
const one = [call("call_1")];
const completions = [
	["one call", answer({ content: null, tool_calls: one })],
	["text too", answer({ content: "Let me look 😀", tool_calls: one })],
	["empty text", answer({ content: "", tool_calls: one })],
	["no content key", answer({ tool_calls: one })],
	[
		"two calls",
		answer({ content: null, tool_calls: [call("a"), call("b", {}, "{}")] }),
	],
	[
		"with index",
		answer({
			content: null,
			tool_calls: [call("a", { index: 0 }), call("b", { index: 1 })],
		}),
	],
	["stop", answer({ content: null, tool_calls: one }, "stop")],
	["tool_use", answer({ content: null, tool_calls: one }, "tool_use")],
	["end_turn", answer({ content: null, tool_calls: one }, "end_turn")],
	[
		"length",
		answer({ content: null, tool_calls: [call("a", {}, '{"ci')] }, "length"),
	],
	["no finish reason", answer({ content: null, tool_calls: one }, null)],
	["empty list", answer({ content: "Hi", tool_calls: [] }, "stop")],
	["null list", answer({ content: "Hi", tool_calls: null }, "stop")],
	["reason without calls", answer({ content: "Hi" })],
	["reason without anything", answer({ content: null, tool_calls: [] })],
	[
		"OpenAI's extras",
		answer(
			{ content: null, tool_calls: one, refusal: null, annotations: [] },
			"tool_calls",
			{ service_tier: "default", system_fingerprint: "fp" },
		),
	],
	[
		"thinks",
		answer({ content: null, reasoning_content: "Paris 😀", tool_calls: one }),
	],
	[
		"thinks as reasoning",
		answer({ content: "x", reasoning: "Paris", tool_calls: one }),
	],
	[
		"empty thought",
		answer({ content: null, reasoning_content: "", tool_calls: one }),
	],
	[
		"empty arguments",
		answer({ content: null, tool_calls: [call("a", {}, "")] }),
	],
	[
		"odd arguments",
		answer({
			content: null,
			tool_calls: [call("a", {}, 'x"\\\n\u2028😀\u0001')],
		}),
	],
	[
		"arguments object",
		answer({
			content: null,
			tool_calls: [
				call("a", { function: { name: "f", arguments: { b: 1, 1: 2 } } }),
			],
		}),
	],
	[
		"bare call",
		answer({ content: null, tool_calls: [{ function: { name: "f" } }] }),
	],
	[
		"odd keys",
		answer({
			content: null,
			tool_calls: [
				{
					z: 1.0,
					id: null,
					function: { arguments: "{}", name: "f", y: [] },
					type: "x",
					3: 1,
				},
			],
		}),
	],
	[
		"escapes",
		answer({ content: null, tool_calls: one }).replace(
			"Paris",
			"\\u0050aris\\u00fc\\/",
		),
	],
	[
		"cached and reasoned",
		answer({ content: null, tool_calls: one }, "tool_calls", {
			usage: {
				...usage,
				prompt_tokens_details: { cached_tokens: 32 },
				completion_tokens_details: { reasoning_tokens: 9 },
			},
		}),
	],
	[
		"no total",
		answer({ content: null, tool_calls: one }, "tool_calls", {
			usage: { prompt_tokens: 60, completion_tokens: 17 },
		}),
		(traits) => !traits.sumsTotalTokens,
	],
	[
		"no usage",
		answer({ content: null, tool_calls: one }, "tool_calls", {
			usage: undefined,
		}),
		() => true,
	],
	[
		"no output counted",
		answer({ content: null, tool_calls: one }, "tool_calls", {
			usage: { ...usage, completion_tokens: 0 },
		}),
		() => true,
	],
	["calls object", answer({ content: null, tool_calls: { a: 1 } }), () => true],
	[
		"two choices",
		J({
			...base,
			choices: [0, 1].map((index) => ({
				index,
				message: { role: "assistant", content: null, tool_calls: one },
				finish_reason: "tool_calls",
			})),
			usage,
		}),
		() => true,
	],
];

const chunk = (choices, extra = {}) => ({
	...base,
	object: "chat.completion.chunk",
	choices,
	...extra,
});
const delta = (value, finish_reason = null, extra = {}) =>
	chunk([{ index: 0, delta: value, finish_reason }], extra);
const role = delta({ role: "assistant", content: null });
const start = (index, id, name = "get_weather", args = "") => ({
	index,
	id,
	type: "function",
	function: { name, arguments: args },
});
const more = (index, args) => ({ index, function: { arguments: args } });
const piece = (...list) => delta({ tool_calls: list });
const sse = (...events) =>
	events
		.flat()
		.map((event) => `data: ${typeof event === "string" ? event : J(event)}\n\n`)
		.join("");
const counts = (value = usage) => chunk([], { usage: value });
const end = (reason = "tool_calls") => delta({}, reason);
const tail = [end(), counts(), "[DONE]"];
const args = ['{"ci', 'ty":', '"Par', 'is 😀"', "}"].map((part) =>
	piece(more(0, part)),
);
const first = piece(start(0, "call_1"));
const said = [
	delta({ content: "Let" }),
	delta({ content: " me" }),
	delta({ content: " look" }),
];
const free = (over) => sse(role, first, args, end(), counts(over), "[DONE]");
const streams = [
	["one call", sse(role, first, args, tail)],
	["all at once", sse(piece(start(0, "a", "f", "{}")), tail)],
	[
		"in the role event",
		sse(
			delta({ role: "assistant", content: null, tool_calls: [start(0, "a")] }),
			args,
			tail,
		),
	],
	["text first", sse(role, said, first, args, tail)],
	["text after", sse(role, first, args, said, tail)],
	[
		"two calls",
		sse(
			role,
			first,
			args,
			piece(start(1, "call_2", "b")),
			piece(more(1, "{")),
			piece(more(1, "}")),
			tail,
		),
	],
	[
		"interleaved",
		sse(
			role,
			piece(start(0, "a"), start(1, "b")),
			piece(more(1, "{}"), more(0, '{"')),
			piece(more(0, '"}')),
			tail,
		),
	],
	[
		"index gap",
		sse(
			role,
			piece(start(3, "a")),
			piece(more(3, "{")),
			piece(start(7, "b")),
			piece(more(3, "}")),
			piece(more(7, "x")),
			tail,
		),
	],
	[
		"unknown index",
		sse(role, first, piece(more(5, "lost")), piece(more(0, "{}")), tail),
	],
	[
		"index again",
		sse(
			role,
			piece(start(0, "a", "f", "1")),
			piece(start(0, "b", "g", "2")),
			piece(more(0, "3")),
			tail,
		),
	],
	[
		"id on every piece",
		sse(
			role,
			piece(start(0, "a", "f", "{")),
			piece({ index: 0, id: "a", function: { arguments: "}" } }),
			piece({ id: "a", function: { name: "f", arguments: "!" } }),
			tail,
		),
	],
	[
		"empty id on pieces",
		sse(
			role,
			first,
			piece({
				index: 0,
				id: "",
				type: "function",
				function: { name: "", arguments: "{}" },
			}),
			piece({ index: 0, id: null, function: { name: null, arguments: null } }),
			tail,
		),
	],
	[
		"no index",
		sse(
			role,
			piece({
				id: "a",
				type: "function",
				function: { name: "f", arguments: "" },
			}),
			piece({ function: { arguments: "{" } }),
			piece({ function: { arguments: "}" } }),
			tail,
		),
	],
	[
		"null index",
		sse(
			role,
			piece({ id: "a", index: null, function: { name: "f" } }),
			piece({ index: null, function: { arguments: "{}" } }),
			tail,
		),
	],
	[
		"name without id",
		sse(
			role,
			piece({ function: { name: "f", arguments: "1" } }),
			piece({ function: { name: "g", arguments: "2" } }),
			piece({ function: { arguments: "3" } }),
			tail,
		),
	],
	[
		"name with index, no id",
		sse(
			role,
			piece({ index: 0, function: { name: "f", arguments: "1" } }),
			piece({ index: 0, function: { name: "g", arguments: "2" } }),
			tail,
		),
	],
	[
		"no arguments key",
		sse(
			role,
			piece({ index: 0, id: "a", type: "function", function: { name: "f" } }),
			piece(more(0, "{")),
			piece(more(0, "}")),
			tail,
		),
	],
	[
		"function without keys",
		sse(
			role,
			piece({ index: 0, id: "a", function: {} }),
			piece(more(0, "{}")),
			tail,
		),
	],
	[
		"null arguments",
		sse(
			role,
			piece({
				index: 0,
				id: "a",
				type: null,
				function: { name: "f", arguments: null, z: 1 },
				y: 2,
			}),
			piece(more(0, "{}")),
			tail,
		),
	],
	[
		"null arguments alone",
		sse(
			role,
			piece({ index: 0, id: "a", function: { arguments: null, name: "f" } }),
			tail,
		),
	],
	[
		"never any arguments",
		sse(role, piece({ index: 0, id: "a", function: { name: "f" } }), tail),
	],
	["no function", sse(role, piece({ index: 0, id: "a" }), tail)],
	[
		"no function, then arguments",
		sse(role, piece({ index: 0, id: "a" }), piece(more(0, "{}")), tail),
		(traits) => !traits.readsServiceTier,
	],
	["pieces of nothing", sse(role, piece(more(0, "{}")), said, tail)],
	["nothing but bare pieces", sse(role, piece({ index: 0 }), said, tail)],
	[
		"empty lists",
		sse(
			role,
			delta({ tool_calls: [], content: "a" }),
			first,
			delta({ tool_calls: [] }),
			args,
			tail,
		),
	],
	[
		"null list",
		sse(role, delta({ tool_calls: null, content: "a" }), first, args, tail),
	],
	["stop", sse(role, first, args, end("stop"), counts(), "[DONE]")],
	[
		"stop with the call",
		sse(
			role,
			delta({ tool_calls: [start(0, "a", "f", "{}")] }, "stop"),
			counts(),
			"[DONE]",
		),
	],
	["tool_use", sse(role, first, args, end("tool_use"), counts(), "[DONE]")],
	[
		"length",
		sse(role, first, args.slice(0, 2), end("length"), counts(), "[DONE]"),
	],
	["no finish reason", sse(role, first, args, counts(), "[DONE]")],
	["no done", sse(role, first, args, end(), counts())],
	["no usage", sse(role, first, args, end(), "[DONE]")],
	["no usage but text", sse(role, said, first, args, end(), "[DONE]")],
	[
		"no usage, two calls",
		sse(
			role,
			piece(start(0, "a", "ü😀", "{}"), start(1, "b", "g", "1234567")),
			end(),
			"[DONE]",
		),
	],
	["no usage, no finish reason", sse(role, first, args, "[DONE]")],
	[
		"no usage, no finish reason, bare call",
		sse(
			role,
			piece({ index: 0, id: "b", function: { name: null, arguments: null } }),
			"[DONE]",
		),
	],
	[
		"nothing counted",
		free({ ...usage, completion_tokens: 0, total_tokens: 60 }),
	],
	["prompt counted", free({ prompt_tokens: 60 })],
	[
		"cached and reasoned",
		free({
			...usage,
			prompt_tokens_details: { cached_tokens: 32 },
			completion_tokens_details: { reasoning_tokens: 9 },
		}),
	],
	[
		"usage on the last call",
		sse(
			role,
			first,
			args,
			delta({ tool_calls: [more(0, " ")] }, "tool_calls", { usage }),
			"[DONE]",
		),
	],
	[
		"usage everywhere",
		sse(
			[role, first, ...args].map((event) => ({ ...event, usage })),
			tail,
		),
	],
	[
		"thinks",
		sse(
			role,
			delta({ reasoning_content: "Hm " }),
			delta({ reasoning_content: "ok" }),
			first,
			args,
			tail,
		),
	],
	[
		"thinks and calls at once",
		sse(
			delta({ reasoning: "Hm", tool_calls: [start(0, "a", "f", "{}")] }),
			tail,
		),
	],
	[
		"odd bytes",
		sse(
			role,
			piece(start(0, 'a"\\', "f", '\\"\n\u2028😀')),
			piece(more(0, "\u0001/")),
			tail,
		)
			.replaceAll("😀", "\\ud83d\\ude00")
			.replaceAll("/", "\\/"),
	],
	[
		"obfuscated",
		sse(
			[role, first, ...args, ...said].map((event, i) => ({
				...event,
				usage: null,
				obfuscation: "x".repeat(i),
			})),
			tail,
		),
	],
	["Windows line ends", sse(role, first, args, tail).replaceAll("\n", "\r\n")],
];
/** Streams TypeScript trips over, and shapes only it handles. */
const failures = [
	["calls object", sse(role, delta({ tool_calls: { a: 1 } }), tail)],
	["call text", sse(role, delta({ tool_calls: ["a"] }), tail)],
	[
		"arguments object",
		sse(
			role,
			piece({ index: 0, id: "a", function: { name: "f", arguments: {} } }),
			tail,
		),
	],
	[
		"number id",
		sse(
			role,
			piece({ index: 0, id: 5, function: { name: "f", arguments: "" } }),
			tail,
		),
	],
	["cut off", sse(role, first, args)],
];

/** Mapping sets that differ in how tools travel, and one label of each. */
const pick = (catalogue) => {
	const chosen = new Map();
	for (const model of catalogue.models) {
		for (const mapping of model.providers) {
			if (
				!mapping.native ||
				!mapping.toolUse ||
				(mapping.deactivatedAtMs ?? Infinity) < Date.now()
			) {
				continue;
			}
			const entry = { label: `${mapping.providerId}/${model.id}`, mapping };
			for (const key of [
				`${mapping.providerId} ${mapping.reasoning}`,
				J([mapping.toolUse, mapping.reasoning]),
			]) {
				if (!chosen.has(key)) {
					chosen.set(key, entry);
				}
			}
		}
	}
	return [...new Set(chosen.values())];
};

/** Every case once, taking turns among the providers that ran it, small enough to keep in the repo. */
const sample = ({ requests: all, refused: handed, answers }) => {
	const kept = [
		"openai/",
		"deepinfra/deepseek",
		"xiaomi/",
		"moonshot/",
		"novita/",
		"groq/",
	];
	const few = ["one tool", "two turns"];
	const used = new Map();
	const byCase = Map.groupBy(answers, ({ name, label }) =>
		name.slice(label.length + 1),
	);
	const chosen = [];
	for (const [name, runs] of byCase) {
		const rarest = runs.toSorted(
			({ label: a }, { label: b }) => (used.get(a) ?? 0) - (used.get(b) ?? 0),
		)[0];
		used.set(rarest.label, (used.get(rarest.label) ?? 0) + 1);
		chosen.push(rarest);
		if (["json stop", "stream stop"].includes(name)) {
			chosen.push(
				...runs
					.filter(
						(other) => other !== rarest && other.label.startsWith("novita/"),
					)
					.slice(0, 1),
			);
		}
	}
	const firstOf = new Map();
	for (const { label } of all) {
		const prefix = kept.find((start) => label.startsWith(start));
		if (prefix && !firstOf.has(prefix)) {
			firstOf.set(prefix, label);
		}
	}
	const labels = new Set(firstOf.values());
	return {
		requests: all.filter(
			({ name, label }) =>
				label.startsWith("openai/gpt-4o-mini") ||
				(labels.has(label) && few.includes(name)),
		),
		refused: handed,
		answers: chosen,
	};
};

export async function record({
	run,
	catalogue,
	ported,
	defaultJson,
	defaultStream,
}) {
	const out = { requests: [], refused: [], answers: [] };
	const main = "openai/gpt-4o-mini";
	const { encodeChatMessages } = await import(
		`${process.env.WT}/apps/gateway/dist/chat/tools/tokenizer.js`
	);
	const bodyOf = (label, fields) =>
		typeof fields === "string"
			? `{"model":${J(label)},${fields.slice(1)}`
			: J({ model: label, ...fields });
	const modeOf = (choice) => (typeof choice === "object" ? "function" : choice);
	const takes = ({ toolUse }, fields) =>
		(fields.tool_choice === undefined ||
			toolUse.choices.includes(modeOf(fields.tool_choice))) &&
		(toolUse.takesResultParts ||
			!J(fields).includes('"text":"one"') ||
			!J(fields.messages).includes('"tool","tool_call_id":"a","content":['));
	const strange = [];
	const ask = async (label, name, fields) => {
		const body = bodyOf(label, fields);
		const seen = await run(body, fields.stream ? defaultStream : defaultJson);
		if (seen.status !== 200 || !seen.log || seen.sent.length !== 1) {
			strange.push([label, name, seen.status, seen.body.slice(0, 200)]);
			return;
		}
		const { log } = seen;
		out.requests.push({
			name,
			label,
			body,
			upstream: seen.sent[0],
			messages: J(log.messages),
			tools: log.tools === undefined ? "" : J(log.tools),
			toolChoice: log.toolChoice === undefined ? "" : J(log.toolChoice),
			tokens: encodeChatMessages(log.messages),
			extraTokens: log.tools?.length ? Math.round(J(log.tools).length / 4) : 0,
			routing: Object.keys(log.routingMetadata).join(" "),
		});
	};
	for (const [name, fields] of requests) {
		await ask(main, name, fields);
	}
	const labels = pick(catalogue);
	const seldom = [
		"one tool",
		"no parameters",
		"choice none",
		"choice required",
		"choice function",
		"not parallel",
		"two turns",
		"result parts",
		"OpenAI's own answer",
	];
	for (const { label, mapping } of labels) {
		for (const [name, fields] of requests) {
			if (label !== main && seldom.includes(name)) {
				if (takes(mapping, fields)) {
					await ask(label, name, fields);
				} else {
					out.refused.push({
						name: `${label} ${name}`,
						label,
						body: bodyOf(label, fields),
					});
				}
			}
		}
	}
	for (const [name, fields] of refused) {
		const body = bodyOf(main, fields);
		const { status } = await run(body, defaultJson, false);
		out.refused.push({ name, label: main, body, status });
	}

	const asked = (ask_) => ({
		model: ask_,
		messages: [user],
		tools: [fn()],
		tool_choice: "auto",
	});
	const covered = new Set();
	for (const { label, mapping } of labels) {
		const provider = ported.find(({ id }) => id === mapping.providerId);
		const {
			chatPath: _path,
			sendsClientRequestId: _id,
			...traits
		} = provider.native;
		const kind = J([traits, mapping.reasoning]);
		const full = !covered.has(kind);
		covered.add(kind);
		const some = new Set([
			"one call",
			"text too",
			"stop",
			"two calls",
			"text first",
			"no usage",
			"thinks",
		]);
		for (const [list, stream] of [
			[completions, false],
			[streams, true],
			[failures, true],
		]) {
			for (const [name, upstream, defers] of list) {
				const every =
					label === main ||
					label === "groq/gpt-oss-120b" ||
					label.startsWith("novita/") ||
					label.startsWith("deepinfra/");
				if (!(full && every) && !some.has(name)) {
					continue;
				}
				const failing = list === failures;
				const deferred = failing || (defers?.(traits) ?? false);
				const body = J({ ...asked(label), ...(stream && { stream }) });
				const seen = await run(body, upstream, !deferred);
				if (!deferred && (seen.status !== 200 || !seen.log)) {
					strange.push([label, name, seen.status, seen.body.slice(0, 300)]);
					continue;
				}
				out.answers.push({
					name: `${label} ${stream ? "stream" : "json"} ${name}`,
					label,
					stream,
					deferred,
					body,
					upstream,
					requestId: seen.id,
					...(deferred
						? {
								status: seen.status,
								sawError: seen.body.includes("event: error"),
							}
						: {
								client: seen.body,
								row: seen.row,
							}),
				});
			}
		}
	}

	// Every active route sends tools as the catalogue says.
	let routes = 0;
	for (const model of catalogue.models) {
		for (const mapping of model.providers) {
			if (
				!mapping.native ||
				!mapping.toolUse ||
				(mapping.deactivatedAtMs ?? Infinity) < Date.now()
			) {
				continue;
			}
			const { choices, sendsParallelToolCalls, replayedReasoning } =
				mapping.toolUse;
			const messages = [user, calls([call("a")]), result("a")].map(
				(message) => {
					const { role: by, content, tool_call_id, tool_calls } = message;
					return { role: by, content, tool_call_id, tool_calls };
				},
			);
			const label = `${mapping.providerId}/${model.id}`;
			const tool_choice =
				{ function: { type: "function", function: { name: "get_weather" } } }[
					choices.at(-1)
				] ?? choices.at(-1);
			const { status, sent, log } = await run(
				J({
					model: label,
					messages,
					tools: [fn()],
					tool_choice,
					parallel_tool_calls: false,
					stream: true,
				}),
				defaultStream,
			);
			const { safeguards: _none, ...body } = JSON.parse(sent[0] ?? "{}");
			const want = {
				model: mapping.externalId,
				messages: messages.map((m) =>
					m.tool_calls && replayedReasoning !== undefined
						? { ...m, reasoning_content: replayedReasoning }
						: m,
				),
				stream: true,
				tools: [fn()],
				...(sendsParallelToolCalls && { parallel_tool_calls: false }),
				tool_choice,
				...(body.safety_identifier && {
					safety_identifier: body.safety_identifier,
				}),
				stream_options: { include_usage: true },
			};
			routes++;
			if (status !== 200 || !log || J(body) !== J(want)) {
				strange.push([
					label,
					"route",
					status,
					J(body).slice(-300),
					J(want).slice(-300),
				]);
			}
		}
	}
	writeFileSync(
		`${process.env.GOLDEN_OUT}/transform-tools.json`,
		`${J(sample(out)).replaceAll('{"name":', '\n{"name":')}\n`,
	);
	console.log(
		`${out.requests.length} requests, ${out.refused.length} refused, ${out.answers.length} answers, ${labels.length} labels, ${routes} routes`,
	);
	console.log(
		out.refused
			.filter((item) => item.status)
			.map((item) => `${item.status} ${item.name}`)
			.join(", "),
	);
	console.log(`${strange.length} strange`);
	for (const item of strange.slice(0, 25)) {
		console.log(J(item));
	}
}
