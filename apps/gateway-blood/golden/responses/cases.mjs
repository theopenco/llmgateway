// Requests, answers and streams for providers spoken to over OpenAI's Responses API.
import { named as loads, random as randomLoads } from "../tool-loads.mjs";

export const user = (content = "Say hello in one sentence 😀.") => ({
	role: "user",
	content,
});
const parts = (...texts) => texts.map((text) => ({ type: "text", text }));
const call = (id, name = "get_weather", args = '{"city":"Oslo \\"N\\""}') => ({
	id,
	type: "function",
	function: { name, arguments: args },
});
const result = (id, content = "4 °C", more = {}) => ({
	role: "tool",
	content,
	...(id !== undefined && { tool_call_id: id }),
	...more,
});
const sealed = (data, more = {}) => ({
	type: "reasoning.encrypted",
	data,
	format: "openai-responses-v1",
	index: 0,
	...more,
});
const TOOLS = [
	{
		type: "function",
		function: {
			name: "get_weather",
			description: 'The weather in a "city"\n',
			parameters: {
				type: "object",
				properties: { city: { type: "string" }, 7: { type: "number" } },
				required: ["city"],
				additionalProperties: false,
			},
			strict: true,
		},
	},
	{ type: "function", function: { name: "now" } },
	{
		type: "function",
		function: {
			name: "loose",
			parameters: { properties: { a: {} }, description: "no type" },
			strict: false,
		},
	},
];
const SCHEMA = {
	type: "object",
	properties: { greeting: { type: "string", default: "hi" } },
	required: ["greeting"],
};
const format = (more = {}) => ({
	type: "json_schema",
	json_schema: { name: "greeting", schema: SCHEMA, ...more },
});
const weather = [user("Weather in Oslo?")];

/** Bodies without a `model`; every one goes to every mapping under test. */
export const requests = [
	["plain", { messages: [user()] }],
	["stream", { messages: [user()], stream: true }],
	[
		"roles",
		{
			messages: [
				{ role: "developer", content: "Be brief." },
				{ role: "system", content: parts("Be", "kind.") },
				{ role: "system", content: "", name: "s" },
				user(parts("one", "", 'two "quoted"\u2028\n')),
				{ role: "assistant", content: "Hello", name: "bot" },
				{ role: "assistant", content: parts("Hello", " again") },
				{ ...user("Bye\u0007"), name: "ann" },
			],
		},
	],
	[
		"sampling",
		{
			messages: [user()],
			temperature: 0.7,
			top_p: 0.9,
			max_tokens: 100,
			frequency_penalty: 0.1,
			presence_penalty: 0.2,
			seed: 7,
			stop: ["END"],
		},
	],
	["low limits", { messages: [user()], temperature: 0, max_tokens: 1 }],
	["high temperature", { messages: [user()], temperature: 1.9 }],
	["caller's limit is the least", { messages: [user()], max_tokens: 16 }],
	...["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(
		(reasoning_effort) => [
			`effort ${reasoning_effort}`,
			{ messages: [user()], reasoning_effort },
		],
	),
	[
		"effort in the object",
		{ messages: [user()], reasoning: { effort: "high" } },
	],
	[
		"reasoning context",
		{ messages: [user()], reasoning: { context: "all_turns" } },
	],
	["tools", { messages: weather, tools: TOOLS }],
	...["auto", "none", "required"].map((tool_choice) => [
		`tool choice ${tool_choice}`,
		{ messages: weather, tools: TOOLS, tool_choice },
	]),
	[
		"tool choice by name",
		{
			messages: weather,
			tools: TOOLS,
			tool_choice: { type: "function", function: { name: "now" } },
			parallel_tool_calls: true,
		},
	],
	[
		"no parallel calls",
		{
			messages: weather,
			tools: TOOLS,
			parallel_tool_calls: false,
			stream: true,
		},
	],
	[
		"tool results",
		{
			messages: [
				...weather,
				{ role: "assistant", content: null, tool_calls: [call("c1")] },
				result("c1"),
				{
					role: "assistant",
					content: "Two more.",
					tool_calls: [call("c2"), call("c3", "now", "")],
				},
				result("c3", parts("12:00", 'UTC "Z"')),
				result("c2", ""),
				{ role: "assistant", content: "", tool_calls: [call("c4")] },
				result("c4"),
			],
			tools: TOOLS,
		},
	],
	[
		"replayed answer",
		{
			messages: [
				...weather,
				{
					role: "assistant",
					content: "Let me look.",
					reasoning: "Need the weather.",
					reasoning_details: [
						sealed("gAAA1", { id: "rs_1" }),
						sealed("gAAA2", { index: 2 }),
						{ type: "reasoning.text", text: "plain", format: "other" },
						{ type: "reasoning.encrypted", data: "foreign" },
						sealed(""),
					],
					tool_calls: [call("c1"), call("c2", "now", "{}")],
				},
				result("c1"),
				result("c2"),
				{ role: "assistant", content: "It is cold.", refusal: null },
				user("Thanks"),
			],
			tools: TOOLS,
		},
	],
	[
		"replayed texts",
		{
			messages: [
				...weather,
				{
					role: "assistant",
					content: "Before",
					phase: "commentary",
					content_before_tool_calls: true,
					tool_calls: [call("c1")],
				},
				result("c1"),
				{
					role: "assistant",
					content: "One\n\nTwo\n\nThree",
					message_items: [
						{ text: "One", phase: "commentary", preceding_tool_calls: 0 },
						{ text: "Two", preceding_tool_calls: 1 },
						{ text: "Three", phase: "final_answer" },
					],
					tool_calls: [call("c2"), call("c3", "now")],
				},
				result("c2"),
				result("c3"),
				{
					role: "assistant",
					content: "A\n\nB",
					message_items: [{ text: "A", phase: "commentary" }, { text: "B" }],
				},
				{ role: "assistant", content: "Done", phase: "final_answer" },
				user("Thanks"),
			],
			tools: TOOLS,
		},
	],
	[
		"turns that say nothing",
		{
			messages: [
				user(),
				{ role: "assistant", content: " \n" },
				{ role: "assistant", content: null, reasoning_content: "hm" },
				{ role: "assistant", content: null, reasoning_details: [sealed("g1")] },
				{ role: "assistant", content: " ", reasoning_details: [sealed("g2")] },
				user("Again"),
			],
		},
	],
	[
		"json object",
		{ messages: [user()], response_format: { type: "json_object" } },
	],
	["json schema", { messages: [user()], response_format: format() }],
	[
		"strict json schema",
		{
			messages: [user()],
			response_format: format({ strict: true, description: "d" }),
			verbosity: "low",
		},
	],
	["text format", { messages: [user()], response_format: { type: "text" } }],
	["verbosity", { messages: [user()], verbosity: "high" }],
	[
		"cache key",
		{ messages: [user()], prompt_cache_key: "tenant 1", user: "u" },
	],
	["user", { messages: [user()], user: "user-7" }],
	["cache for a day", { messages: [user()], prompt_cache_retention: "24h" }],
	[
		"cache in memory",
		{ messages: [user()], prompt_cache_retention: "in_memory" },
	],
	[
		"automatic context",
		{
			messages: [user()],
			reasoning: { effort: "low", context: "auto", summary: "none" },
		},
	],
	[
		"other providers' extensions",
		{
			messages: [
				{
					role: "system",
					content: [
						{
							type: "text",
							text: "Be kind.",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
				...weather,
				{
					role: "assistant",
					tool_calls: [
						{
							...call("c1"),
							extra_content: { google: { thought_signature: "s" } },
						},
					],
				},
				result("c1", [
					{
						type: "text",
						text: "4",
						cache_control: { type: "ephemeral" },
					},
				]),
				{ role: "assistant", content: "Cold", tool_calls: [] },
				user("Thanks"),
			],
			tools: [{ ...TOOLS[0], cache_control: { type: "ephemeral" } }],
		},
	],
	["no tools", { messages: [user()], tools: [] }],
	[
		"an answer to continue",
		{ messages: [user(), { role: "assistant", content: "Hel" }] },
	],
	// Refused before anything is sent.
	["a budget", { messages: [user()], reasoning: { max_tokens: 2000 } }],
	["Anthropic's effort", { messages: [user()], effort: "low" }],
	[
		"result of no call",
		{
			messages: [
				...weather,
				{ role: "assistant", content: null, tool_calls: [call("c1")] },
				result("c9"),
			],
			tools: TOOLS,
		},
	],
	[
		"loads after reasoning",
		{
			messages: [
				...weather,
				{
					role: "assistant",
					content: null,
					reasoning_details: [sealed("one")],
					loads_tools: ["now"],
				},
				{
					role: "assistant",
					content: "Wait",
					phase: "commentary",
					content_before_tool_calls: true,
					tool_calls: [call("c1", "now"), call("c2")],
					loads_tools: ["loose", "get_weather"],
				},
				result("c1"),
				result("c2", "5 °C", { loads_tools: ["now"] }),
			],
			tools: TOOLS,
		},
	],
];

/** Those that add tools on the way, for the first mapping of these providers alone. */
export const loadRequests = [
	...loads,
	...Array.from({ length: 40 }, (_, index) => [
		`random loads ${index}`,
		randomLoads(9000 + index),
	]),
];
export const loadProviders = ["openai", "azure"];

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const said = (text, more = {}) => ({
	id: "msg_1",
	type: "message",
	status: "completed",
	role: "assistant",
	content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
	...more,
});
const refused = (refusal) => ({ type: "refusal", refusal });
const thought = (id, summary, more = {}) => ({
	id,
	type: "reasoning",
	summary: summary.map((text) => ({ type: "summary_text", text })),
	...more,
});
const called = (id, name = "get_weather", args = '{"city":"Oslo"}') => ({
	id: `fc_${id}`,
	type: "function_call",
	status: "completed",
	call_id: id,
	name,
	arguments: args,
});
const USAGE = {
	input_tokens: 31,
	input_tokens_details: { cached_tokens: 0 },
	output_tokens: 52,
	output_tokens_details: { reasoning_tokens: 40 },
	total_tokens: 83,
};
const answer = (output, more = {}) => ({
	id: "resp_1",
	object: "response",
	created_at: 1766500000,
	status: "completed",
	error: null,
	incomplete_details: null,
	model: "upstream-name",
	output,
	reasoning: { effort: "medium", summary: "detailed" },
	service_tier: "default",
	usage: USAGE,
	...more,
});
const tokens = (input, output, total, more = {}) => ({
	usage: {
		input_tokens: input,
		output_tokens: output,
		total_tokens: total,
		...more,
	},
});

export const answers = [
	["text", answer([said("Hello 😀")])],
	[
		"reasoning",
		answer([
			thought("rs_1", ["First", "", "second"], { encrypted_content: "gAAA1" }),
			said("Hello", { phase: "final_answer" }),
		]),
	],
	[
		"raw reasoning",
		answer([
			thought("rs_1", [], {
				content: [
					{ type: "reasoning_text", text: "raw" },
					{ type: "other", text: "x" },
				],
			}),
			said("Hello"),
		]),
	],
	[
		"calls",
		answer([
			thought("rs_1", ["Look"], { encrypted_content: "gAAA1" }),
			said("One moment.", { phase: "commentary" }),
			called("c1"),
			thought("rs_2", ["And the time"], { encrypted_content: "gAAA2" }),
			called("c2", "now", ""),
		]),
	],
	["one call", answer([called("c1")])],
	["text after a call", answer([called("c1"), said("Done")])],
	["call without a call id", answer([{ ...called("c1"), call_id: undefined }])],
	[
		"several texts",
		answer([
			said("One", { phase: "commentary" }),
			said(" "),
			said("", { phase: "final_answer" }),
			said("Two", { phase: "final_answer" }),
		]),
	],
	[
		"a text in parts",
		answer([
			said("", {
				content: [
					{ type: "output_text", text: "a" },
					{ type: "output_text", text: "b" },
				],
			}),
		]),
	],
	["refusal", answer([said("", { content: [refused("I can't.")] })])],
	[
		"refusal before text",
		answer([
			said("", {
				content: [refused("No."), { type: "output_text", text: "But" }],
			}),
		]),
	],
	[
		"refusal after text",
		answer([
			said("", {
				content: [{ type: "output_text", text: "Yes" }, refused("No.")],
			}),
		]),
	],
	[
		"cut off",
		answer([said("Hel")], {
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
		}),
	],
	[
		"cut off while thinking",
		answer([thought("rs_1", [])], {
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
		}),
	],
	[
		"filtered",
		answer([said("Hel")], {
			status: "incomplete",
			incomplete_details: { reason: "content_filter" },
		}),
	],
	[
		"citations",
		answer([
			said("", {
				content: [
					{
						type: "output_text",
						text: "See",
						annotations: [
							{
								type: "url_citation",
								url: "https://a.example",
								title: "A",
								start_index: 0,
								end_index: 3,
							},
							{ type: "file_citation", file_id: "f" },
							{ type: "url_citation", url: "https://b.example" },
						],
					},
				],
			}),
		]),
	],
	[
		"cached and written tokens",
		answer([said("Hello")], {
			usage: {
				...USAGE,
				input_tokens: 3000,
				total_tokens: 3052,
				input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 1500 },
			},
		}),
	],
	[
		"reasoning beside the answer",
		answer(
			[said("Hello")],
			tokens(10, 5, 35, { output_tokens_details: { reasoning_tokens: 20 } }),
		),
	],
	["counts without details", answer([said("Hello")], tokens(10, 5, 15))],
	["no total", answer([said("Hello")], tokens(10, 5, undefined))],
	["no usage", answer([said("Hello, how are you?")], { usage: undefined })],
	["zero usage", answer([said("Hello there")], tokens(0, 0, 0))],
	[
		"no reasoning count",
		answer(
			[thought("rs_1", ["Think about it"]), said("Hi")],
			tokens(10, 5, 15),
		),
	],
	["priority", answer([said("Hello")], { service_tier: "priority" })],
	["no tier", answer([said("Hello")], { service_tier: null })],
	[
		"context",
		answer([said("Hello")], { reasoning: { context: "current_turn" } }),
	],
	[
		"automatic context",
		answer([said("Hello")], { reasoning: { context: "auto" } }),
	],
	["bare", { output: [said("Hello")], status: "completed" }],
	["no status", answer([said("Hello")], { status: undefined })],
	["still running", answer([said("Hello")], { status: "in_progress" })],
	["empty", answer([], tokens(10, 0, 10))],
	["empty but billed", answer([])],
	["blank text", answer([said("\n")], tokens(10, 0, 10))],
];

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

const event = (type, fields = {}) => ({ type, ...fields });
/** Server-sent events the way OpenAI writes them. */
export const wire = (events) =>
	events
		.map((data, sequence_number) =>
			typeof data === "string"
				? data
				: `event: ${data.type}\ndata: ${JSON.stringify({ ...data, sequence_number })}\n\n`,
		)
		.join("");
const running = answer([], {
	status: "in_progress",
	usage: null,
	service_tier: "auto",
});
const opening = [
	event("response.created", { response: running }),
	event("response.in_progress", { response: running }),
];
const textItem = (index, texts, item = said("")) => [
	event("response.output_item.added", {
		output_index: index,
		item: { ...item, status: "in_progress", content: [] },
	}),
	event("response.content_part.added", {
		item_id: item.id,
		output_index: index,
		content_index: 0,
		part: { type: "output_text", text: "", annotations: [] },
	}),
	...texts.map((delta) =>
		event("response.output_text.delta", {
			item_id: item.id,
			output_index: index,
			content_index: 0,
			delta,
			obfuscation: "xY",
		}),
	),
	event("response.output_text.done", {
		item_id: item.id,
		output_index: index,
		content_index: 0,
		text: texts.join(""),
	}),
	event("response.content_part.done", {
		output_index: index,
		part: { type: "output_text", text: texts.join("") },
	}),
	event("response.output_item.done", {
		output_index: index,
		item: {
			...item,
			content: [{ type: "output_text", text: texts.join(""), annotations: [] }],
		},
	}),
];
const thoughtItem = (index, texts, item) => [
	event("response.output_item.added", {
		output_index: index,
		item: { ...item, encrypted_content: "early" },
	}),
	event("response.reasoning_summary_part.added", {
		output_index: index,
		summary_index: 0,
		part: { type: "summary_text", text: "" },
	}),
	...texts.map((delta) =>
		event("response.reasoning_summary_text.delta", {
			output_index: index,
			summary_index: 0,
			delta,
		}),
	),
	event("response.reasoning_summary_text.done", {
		output_index: index,
		text: texts.join(""),
	}),
	event("response.reasoning_summary_part.done", {
		output_index: index,
		part: { type: "summary_text", text: texts.join("") },
	}),
	event("response.output_item.done", { output_index: index, item }),
];
const callItem = (index, item, pieces) => [
	event("response.output_item.added", {
		output_index: index,
		item: { ...item, arguments: "", status: "in_progress" },
	}),
	...pieces.map((delta) =>
		event("response.function_call_arguments.delta", {
			item_id: item.id,
			output_index: index,
			delta,
		}),
	),
	event("response.function_call_arguments.done", {
		output_index: index,
		arguments: pieces.join(""),
	}),
	event("response.output_item.done", { output_index: index, item }),
];
const completed = (output = [], more = {}) =>
	event("response.completed", { response: answer(output, more) });
const hello = textItem(0, ["Hel", "lo", ' "😀"\n']);

export const streams = [
	["text", [...opening, ...hello, completed([said("Hello")])]],
	[
		"reasoning",
		[
			...opening,
			...thoughtItem(
				0,
				["Think", " hard"],
				thought("rs_1", ["Think hard"], { encrypted_content: "gAAA1" }),
			),
			...textItem(1, ["Hi"], said("", { phase: "final_answer" })),
			completed([said("Hi")]),
		],
	],
	[
		"raw reasoning",
		[
			...opening,
			event("response.reasoning_text.delta", { delta: "raw" }),
			event("response.reasoning_text.done", { text: "raw" }),
			...hello,
			completed([]),
		],
	],
	[
		"calls",
		[
			...opening,
			...thoughtItem(
				0,
				["Look"],
				thought("rs_1", ["Look"], { encrypted_content: "gAAA1" }),
			),
			...textItem(1, ["Wait."], said("", { phase: "commentary" })),
			...callItem(2, called("c1"), ['{"ci', 'ty":"O\\"s', 'lo"}']),
			...callItem(3, called("c2", "now", ""), []),
			completed([called("c1"), called("c2", "now", "")]),
		],
	],
	[
		"calls the end does not list",
		[...opening, ...callItem(0, called("c1"), ["{}"]), completed([])],
	],
	[
		"sparse call",
		[
			...opening,
			event("response.output_item.added", {
				item: { type: "function_call" },
			}),
			event("response.function_call_arguments.delta", {}),
			completed([called("c1")]),
		],
	],
	[
		"refusal",
		[
			...opening,
			event("response.content_part.added", {
				part: { type: "refusal", refusal: "" },
			}),
			event("response.refusal.delta", { delta: "I " }),
			event("response.refusal.delta", { delta: "can't." }),
			event("response.refusal.done", { refusal: "I can't." }),
			completed([]),
		],
	],
	[
		"refusal in the part",
		[
			...opening,
			event("response.content_part.added", {
				part: { type: "refusal", refusal: "No." },
			}),
			...hello,
			completed([]),
		],
	],
	[
		"citations",
		[
			...opening,
			...hello,
			event("response.output_text.annotation.added", {
				annotation: {
					type: "url_citation",
					url: "https://a.example",
					title: "A",
					start_index: 0,
					end_index: 2,
				},
			}),
			event("response.output_text.annotation.added", {
				annotation: { type: "file_citation" },
			}),
			event("response.output_item.annotations.added", {
				annotations: [{ type: "url_citation", url_citation: { url: "b" } }],
			}),
			completed([]),
		],
	],
	[
		"cut off",
		[
			...opening,
			...hello,
			event("response.incomplete", {
				response: answer([], {
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				}),
			}),
		],
	],
	[
		"filtered",
		[
			...opening,
			...hello,
			event("response.incomplete", {
				response: answer([], {
					status: "incomplete",
					incomplete_details: { reason: "content_filter" },
				}),
			}),
		],
	],
	[
		"cached and written tokens",
		[
			...opening,
			...hello,
			completed([], {
				usage: {
					...USAGE,
					input_tokens: 3000,
					total_tokens: 3052,
					input_tokens_details: {
						cached_tokens: 1000,
						cache_write_tokens: 1500,
					},
				},
			}),
		],
	],
	[
		"reasoning beside the answer",
		[
			...opening,
			...hello,
			completed(
				[],
				tokens(10, 5, 35, { output_tokens_details: { reasoning_tokens: 20 } }),
			),
		],
	],
	["no usage", [...opening, ...hello, completed([], { usage: null })]],
	["zero usage", [...opening, ...hello, completed([], tokens(0, 0, 0))]],
	[
		"tier and context",
		[
			...opening,
			...hello,
			completed([], {
				service_tier: "priority",
				reasoning: { context: "all_turns" },
			}),
		],
	],
	[
		"unknown events",
		[
			...opening,
			event("keepalive"),
			event("response.brand_new", { delta: "x" }),
			...hello,
			completed([]),
			event("response.late"),
		],
	],
	[
		"filter results first",
		[
			'data: {"choices":[],"prompt_filter_results":[]}\n\n',
			...opening,
			...hello,
			completed([]),
		],
		["azure"],
	],
	["a last marker", [...opening, ...hello, completed([]), "data: [DONE]\n\n"]],
	["nothing said", [...opening, completed([], tokens(10, 0, 10))]],
	["cut short", [...opening, ...hello.slice(0, 4)]],
	[
		"failed",
		[
			...opening,
			...hello.slice(0, 4),
			event("response.failed", {
				response: answer([], {
					status: "failed",
					error: { code: "server_error", message: "It broke" },
				}),
			}),
		],
	],
	[
		"an error",
		[
			...opening,
			...hello.slice(0, 4),
			event("error", { code: "server_error", message: "Down", param: null }),
		],
	],
	[
		"ends without its last event",
		[
			...opening,
			...hello,
			event("response.done", { response: { status: "completed" } }),
		],
	],
];
