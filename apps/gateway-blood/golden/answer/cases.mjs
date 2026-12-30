// What providers answer, good and bad, each given to every way TypeScript has of reading one.
// A case is [name, body, options?]; options: `json` asks for JSON, `afterTool` ends the request with a
// tool's answer, `only` limits it to the providers whose traits have that flag.
const J = JSON.stringify;
const usage = {
	prompt_tokens: 27,
	completion_tokens: 16,
	total_tokens: 43,
	prompt_tokens_details: { cached_tokens: 0 },
	completion_tokens_details: { reasoning_tokens: 0 },
};
const base = { id: "gen-0001", created: 1766500000, model: "upstream/model" };
const thought = "Let me think 😀.\nDone";
const call = (over = {}) => ({
	id: "call_1",
	type: "function",
	function: { name: "add", arguments: '{"a":1}' },
	...over,
});
const typed = [
	{ type: "thinking", thinking: [{ type: "text", text: "hm " }, "ok"] },
	{ type: "thinking", thinking: " then" },
	{ type: "text", text: "Hello " },
	null,
	{ type: "reference", reference_ids: [1] },
	{ type: "text", text: "there" },
];
const cited = [
	{
		type: "url_citation",
		url_citation: { url: "https://a.b", title: "A", start_index: 0 },
	},
	{ type: "url_citation", url: "https://c.d", end_index: 4 },
	{ type: "file_citation", file: 1 },
];

// ---------------------------------------------------------------------------
// Whole answers
// ---------------------------------------------------------------------------

const whole = (message, over = {}, finish_reason = "stop") =>
	J({
		...base,
		object: "chat.completion",
		choices: [
			{
				index: 0,
				message: { role: "assistant", ...message },
				logprobs: null,
				finish_reason,
			},
		],
		usage,
		...over,
	});
const hello = { content: "Hello there" };
const using = (over) => ({ usage: over });
const details = (over) =>
	using({ ...usage, prompt_tokens_details: { cached_tokens: 5, ...over } });

export const answers = [
	["plain", whole(hello)],
	["reasoning", whole({ ...hello, reasoning: thought })],
	["reasoning content", whole({ ...hello, reasoning_content: thought })],
	["both names", whole({ ...hello, reasoning_content: "b", reasoning: "a" })],
	["empty hides", whole({ ...hello, reasoning: "", reasoning_content: "b" })],
	["only reasoning", whole({ content: null, reasoning_content: thought })],
	["only reasoning 2", whole({ content: "", reasoning: thought })],
	["no content key", whole({ reasoning_content: thought })],
	[
		"details text",
		whole({
			...hello,
			reasoning_details: [
				{ type: "reasoning.text", text: "one " },
				"two",
				{ type: "reasoning.encrypted", data: "x" },
			],
		}),
	],
	["details string", whole({ ...hello, reasoning_details: "why" })],
	["details only", whole({ content: null, reasoning_details: "why" })],
	["odd reasoning", whole({ ...hello, reasoning: null, reasoning_details: 4 })],
	["refusal", whole({ content: null, refusal: "I cannot do that." })],
	[
		"refusal and text",
		whole({ content: "Well.", refusal: "I cannot." }, using(null)),
	],
	["empty refusal", whole({ ...hello, refusal: "" })],
	["refusal flag", whole({ ...hello, refusal_before_content: true })],
	["annotations", whole({ ...hello, annotations: cited })],
	["other annotations", whole({ ...hello, annotations: [{ type: "x" }] })],
	["no annotations", whole({ ...hello, annotations: [] })],
	["typed", whole({ content: typed })],
	["typed only thinking", whole({ content: typed.slice(0, 2) })],
	["typed empty", whole({ content: [] })],
	[
		"content is a number",
		whole({ content: 4 }),
		{ except: "readsFirstChoice" },
	],

	// Fences and JSON.
	["fenced", whole({ content: '```json\n{"a": 1,\n "b": [1.0]}\n```' })],
	["fenced spaces", whole({ content: ' \n```json{"a": 1}```\n' })],
	["fenced broken", whole({ content: '```json\n{"a": 1,}\n```' })],
	["fenced twice", whole({ content: "```json\n1\n``` or ```json\n2\n```" })],
	["fenced empty", whole({ content: "```json\n\n```" })],
	["fence in prose", whole({ content: 'Sure:\n```json\n{"a": 1}\n``` ok' })],
	...[
		["json good", '{"a": 1}'],
		["json fence in prose", 'Sure:\n```json\n{"a": 1}\n``` ok'],
		["json fenced broken", '```json\n{"a": 1,}\n```'],
		["json trailing comma", '{"a": 1, }'],
		["json cut", '{"a": [1, "b'],
		["json prose", 'The answer is {"a": "}"} and that is it'],
		["json quotes", "{a: 'it\\'s \"b\"', c: 2,}"],
		["json hopeless", "no JSON at all"],
		["json blank", " "],
		["json tagged", '<think>hm</think>{"a": 1,}'],
	].map(([name, content]) => [name, whole({ content }), { json: true }]),
	["json refused", whole({ content: null, refusal: "no" }), { json: true }],

	// Thinking in tags.
	["tagged", whole({ content: "<think> a\nb </think>\n\nHello" })],
	[
		"tagged twice",
		whole({ content: "x<think>1</think>y<thinking>2</thinking> z " }),
	],
	["tagged only", whole({ content: "<think>all of it</think>" })],
	["tagged open", whole({ content: "Hi <think>never closed" })],
	["tagged empty", whole({ content: "<think></think>Hi" })],
	["tagged and named", whole({ content: "<think>a</think>b", reasoning: "r" })],

	// Finish reasons.
	...[
		"length",
		"content_filter",
		"end_turn",
		"tool_use",
		"model_length",
		"sensitive",
		"abort",
		"error",
		"timeout",
		"network_error",
		"upstream_error",
		"gateway_error",
		"client_error",
		"canceled",
		"refusal",
		"incomplete",
		"max_tokens",
		"STOP",
		"",
		null,
	].flatMap((reason) => [
		[`finish ${reason}`, whole(hello, {}, reason)],
		[
			`finish ${reason} empty`,
			whole({ content: null }, using({ prompt_tokens: 9 }), reason),
		],
	]),
	[
		"no finish key",
		J({ ...base, choices: [{ index: 0, message: hello }], usage }),
	],
	["blank without finish", whole({ content: " \n" }, {}, null)],
	["blank", whole({ content: " \n" })],
	["empty", whole({ content: "" })],
	["empty uncounted", whole({ content: "" }, using(undefined))],
	["null uncounted", whole({ content: null }, using(null))],

	// Tool calls.
	["calls", whole({ content: null, tool_calls: [call()] }, {}, "tool_calls")],
	["calls stop", whole({ content: null, tool_calls: [call()] })],
	["calls end turn", whole({ tool_calls: [call()] }, {}, "end_turn")],
	["calls uncounted", whole({ ...hello, tool_calls: [call()] }, using(null))],
	["calls none", whole({ ...hello, tool_calls: [] })],
	["calls null", whole({ ...hello, tool_calls: null })],
	[
		"calls again",
		whole({ content: null, tool_calls: [call()] }, {}, "tool_calls"),
		{ afterTool: true },
	],
	[
		"calls again with text",
		whole({ ...hello, tool_calls: [call()] }, {}, "tool_calls"),
		{ afterTool: true },
	],
	["calls no more", whole(hello), { afterTool: true }],
	// Only taken out where the answer names the very model.
	[
		"calls again by the model",
		whole({ content: null, tool_calls: [call()] }, {}, "tool_calls"),
		{ afterTool: true, only: "takesBackCalls" },
	],
	["half a character", whole({ content: "a\ud83d", reasoning: "\ude00b" })],
	["no id, refusal", whole({ ...hello, refusal: "no" }, { id: undefined })],
	["no id, halves", whole({ content: "\udbff." }, { id: undefined })],

	// Counts.
	["no usage", whole(hello, using(undefined))],
	["null usage", whole(hello, using(null))],
	["empty usage", whole(hello, using({}))],
	[
		"zero usage",
		whole(hello, using({ prompt_tokens: 0, completion_tokens: 0 })),
	],
	["no completion", whole(hello, using({ prompt_tokens: 27 }))],
	[
		"no prompt",
		whole(hello, using({ completion_tokens: 16, total_tokens: 40 })),
	],
	[
		"no total",
		whole(hello, using({ prompt_tokens: 27, completion_tokens: 16 })),
	],
	[
		"usage null counts",
		whole(hello, using({ ...usage, completion_tokens: null })),
	],
	["cached", whole(hello, details({}))],
	["cache write", whole(hello, details({ cache_write_tokens: 7 }))],
	["cache write zero", whole(hello, details({ cache_write_tokens: 0 }))],
	["cache creation", whole(hello, details({ cache_creation_input_tokens: 7 }))],
	["cache creation old", whole(hello, details({ cache_creation_tokens: 7 }))],
	[
		"cache creation ages",
		whole(
			hello,
			details({
				cache_creation_input_tokens: 7,
				cache_creation: { ephemeral_5m_input_tokens: 7 },
				cache_type: "ephemeral",
			}),
		),
	],
	[
		"cache write ages",
		whole(
			hello,
			details({
				cache_write_tokens: 7,
				cache_creation: { ephemeral_1h_input_tokens: 2 },
			}),
		),
	],
	[
		"details null",
		whole(hello, using({ ...usage, prompt_tokens_details: null })),
	],
	[
		"details of nulls",
		whole(
			hello,
			using({
				...usage,
				prompt_tokens_details: {
					cached_tokens: null,
					audio_tokens: null,
					x: 1,
				},
				completion_tokens_details: { reasoning_tokens: null, y: 2 },
			}),
		),
	],
	["reasoning on top", whole(hello, using({ ...usage, reasoning_tokens: 9 }))],
	[
		"reasoning zero on top",
		whole(
			{ ...hello, reasoning: thought },
			using({
				...usage,
				reasoning_tokens: 0,
				completion_tokens_details: undefined,
			}),
		),
	],
	[
		"reasoning beside",
		whole(
			hello,
			using({
				...usage,
				total_tokens: 52,
				completion_tokens_details: { reasoning_tokens: 9 },
			}),
		),
	],
	[
		"cost of its own",
		whole(hello, using({ cost: 4, cost_details: { a: 1 }, ...usage })),
	],
	[
		"float counts",
		whole(hello, using({ prompt_tokens: 27.0, completion_tokens: 1.6e1 })),
	],

	// Tiers, ids and shapes.
	["priority", whole(hello, { service_tier: "priority" })],
	["fast", whole(hello, { service_tier: "Fast" })],
	["flex", whole(hello, { service_tier: "flex" })],
	["default tier", whole(hello, { service_tier: "default" })],
	["null tier", whole(hello, { service_tier: null })],
	["no id", whole({ ...hello, reasoning: "r" }, { id: undefined })],
	["empty id", whole({ content: null }, { id: "" }, "length")],
	[
		"no id with calls",
		whole({ tool_calls: [call()] }, { id: null }, "tool_calls"),
	],
	["no id tagged", whole({ content: "<think>a</think>b" }, { id: null })],
	[
		"two choices",
		J({
			...base,
			choices: [
				{
					index: 0,
					message: { content: "one", reasoning: "a" },
					finish_reason: "stop",
				},
				{
					index: 1,
					message: { reasoning_content: "b", refusal: "r" },
					finish_reason: "length",
				},
				{ index: 2, message: { content: "three" }, finish_reason: "stop" },
			],
			usage,
		}),
	],
	[
		"second choice fails",
		J({
			...base,
			choices: [
				{ index: 0, message: { content: "one" }, finish_reason: "end_turn" },
				{ index: 1, message: { content: "two" }, finish_reason: "error" },
			],
			usage,
		}),
	],
	["no choices", J({ ...base, usage })],
	["null choices", J({ ...base, choices: null, usage })],
	["empty choices", J({ ...base, choices: [], usage })],
	[
		"choice without message",
		J({ ...base, choices: [{ finish_reason: "stop" }], usage }),
	],
	[
		"null message",
		J({
			...base,
			choices: [{ message: null, finish_reason: "length" }],
			usage,
		}),
	],
	["status envelope", J({ code: 0, msg: "", data: null, success: true })],
	["empty object", "{}"],
	[
		"odd keys",
		`{"b":1,"2":0,"id":"x","1":[{"9":1,"8":2}],"choices":[{"message":{"7":1,"content":"a","content":"Hi"},"finish_reason":"stop"}],"b":2,"usage":{"completion_tokens":3,"prompt_tokens":4}}`,
	],
	[
		"numbers",
		`{"id":"x","choices":[{"message":{"content":"Hi"},"finish_reason":"stop"}],"n":[1.50,1e21,1e-7,-0,1E400,12345678901234567890]}`,
	],
	["byte order mark", `\ufeff${whole(hello)}`],
	[
		"broken text",
		Buffer.concat([
			Buffer.from('{"id":"x","choices":[{"message":{"content":"a'),
			Buffer.from([0xff, 0xe2, 0x82]),
			Buffer.from('b"},"finish_reason":"stop"}]}'),
		]),
	],
	[
		"white space",
		`\n ${JSON.stringify(JSON.parse(whole(hello)), null, "\t")} \n`,
	],

	// No answers at all.
	["error", J({ error: { message: "boom", type: "server_error", code: 500 } })],
	["error text", J({ error: "The model is overloaded" })],
	[
		"error quota",
		J({ error: { message: "Rate limit reached", type: "rate_limit_error" } }),
	],
	[
		"error with choices",
		whole(hello, {
			error: { message: "bad request", type: "invalid_request_error" },
		}),
	],
	[
		"error key",
		J({
			error: { message: "Incorrect API key provided", code: "invalid_api_key" },
		}),
	],
	["error falsy", whole(hello, { error: null })],
	["error empty text", whole(hello, { error: "" })],
	[
		"error filter",
		J({ id: "e1", error: { message: "blocked", code: "content_filter" } }),
	],
	[
		"error filter type",
		J({ error: { message: "blocked", type: "content_filter" }, usage }),
	],
	[
		"error filter words",
		J({
			error: {
				message:
					"The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
				status: 400,
			},
		}),
	],
	["array", "[1,2]"],
	["null", "null"],
	["number", "5"],
	["nothing", ""],
	["page", "<html><body>502 Bad Gateway</body></html>"],
	["cut", whole(hello).slice(0, 90)],
	["stream", `data: ${whole(hello)}\n\ndata: [DONE]\n\n`],
];

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

const chunk = (delta, over = {}, finish_reason = null) =>
	J({
		...base,
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta, logprobs: null, finish_reason }],
		...over,
	});
const sse = (...events) => events.map((data) => `data: ${data}\n\n`).join("");
const role = chunk({ role: "assistant", content: "" });
const text = (content) => chunk({ content });
const stop = chunk({}, {}, "stop");
const count = (over = usage) => J({ ...base, choices: [], usage: over });
const DONE = "[DONE]";
const good = (...deltas) =>
	sse(role, ...deltas.map((delta) => chunk(delta)), stop, count(), DONE);
const many = (choices, over = {}) => J({ ...base, choices, ...over });
const piece = (index, over) => ({ index, ...over });

export const streams = [
	["plain", good({ content: "Hello" }, { content: " there" })],
	[
		"words",
		sse(role, ...["a", "b\n", '"c"', "😀", ""].map(text), stop, count(), DONE),
	],
	[
		"reasoning",
		good({ reasoning: "hm " }, { reasoning: "ok" }, { content: "Hi" }),
	],
	[
		"reasoning content",
		good(
			{ reasoning_content: "hm " },
			{ reasoning_content: "ok", content: "" },
			{ content: "Hi" },
		),
	],
	["reasoning with text", good({ reasoning_content: "hm", content: "Hi" })],
	[
		"reasoning null",
		good({ reasoning: null, reasoning_content: null, content: "Hi" }),
	],
	[
		"reasoning empty hides",
		good({ reasoning: "", reasoning_content: "b", content: "Hi" }),
	],
	["only reasoning", good({ reasoning_content: "hm" }, { reasoning: "ok" })],
	[
		"details",
		good(
			{ reasoning_details: [{ type: "reasoning.text", text: "hm" }] },
			{ content: "Hi" },
		),
	],
	[
		"details mixed",
		good(
			{
				reasoning_details: [
					{ type: "reasoning.text", text: "hm" },
					{ type: "reasoning.encrypted", data: "x" },
					4,
					"ab",
				],
			},
			{ content: "Hi" },
		),
	],
	[
		"details with reasoning",
		good(
			{
				reasoning: "hm",
				reasoning_details: [{ type: "reasoning.encrypted", data: "x" }],
				content: null,
			},
			{ content: "Hi" },
		),
	],
	[
		"details opaque",
		good({
			reasoning_details: [{ type: "reasoning.encrypted", data: "x" }],
			content: "Hi",
		}),
	],
	["details string", good({ reasoning_details: "hm", content: "Hi" })],
	[
		"typed",
		good({ content: typed.slice(0, 1) }, { content: typed }, { content: "!" }),
	],
	["typed text only", good({ content: [{ type: "text", text: "Hi" }] })],
	["refusal", good({ refusal: "I " }, { refusal: "cannot." })],
	["refusal after text", good({ content: "Well" }, { refusal: "no" })],
	[
		"annotations",
		good({
			content: "Hi",
			annotations: [
				cited[0],
				cited[2],
				{
					type: "url_citation",
					url_citation: { title: null, url: "u", end_index: 3 },
				},
			],
		}),
	],
	["empty annotations", good({ content: "Hi", annotations: [] })],

	[
		"tagged",
		good(
			{ content: "<think>a" },
			{ content: "b</thi" },
			{ content: "nk>He" },
			{ content: "llo" },
		),
	],
	[
		"tagged pieces",
		good(
			...[..."x<think>1</think>y<thinking>2</thinking>z"].map((c) => ({
				content: c,
			})),
		),
	],
	["tagged false start", good({ content: "a <thi" }, { content: "s is" })],
	["tagged left over", good({ content: "Hello <th" })],
	["tagged left over inside", good({ content: "Hi<think>abc</t" })],
	["tagged left over, no done", sse(role, text("Hello <th"), stop)],
	[
		"tagged with reasoning",
		good({ content: "<think>a</think>b", reasoning: "r" }),
	],

	[
		"calls",
		good(
			{ tool_calls: [call({ index: 0 })] },
			{ tool_calls: [{ index: 0, function: { arguments: "2" } }] },
		),
	],
	[
		"calls stop",
		sse(role, chunk({ tool_calls: [call({ index: 0 })] }), stop, count(), DONE),
	],
	[
		"calls in the last event",
		sse(role, chunk({ tool_calls: [call({ index: 0 })] }, {}, "stop"), DONE),
	],
	[
		"calls bare",
		good(
			{ tool_calls: [{ index: 0, id: "c1", type: null, function: null }] },
			{ tool_calls: [{ index: 1, id: "c2", function: { name: "f" } }] },
			{ tool_calls: [{ index: 1, function: { arguments: "{}" } }] },
		),
	],
	["calls empty list", good({ content: "Hi", tool_calls: [] })],
	["calls null", good({ content: "Hi", tool_calls: null })],
	[
		"calls unnamed",
		good({
			content: "Hi",
			tool_calls: [{ index: 0, function: { arguments: "x" } }],
		}),
	],
	[
		"calls no done",
		sse(
			role,
			chunk({ tool_calls: [call({ index: 0 })] }),
			chunk({}, {}, "tool_calls"),
		),
	],
	[
		"calls no finish",
		sse(role, chunk({ tool_calls: [call({ index: 0 })] }), DONE),
	],

	...[
		"length",
		"content_filter",
		"end_turn",
		"tool_use",
		"model_length",
		"sensitive",
		"abort",
		"error",
		"timeout",
		"network_error",
		"upstream_error",
		"gateway_error",
		"client_error",
		"refusal",
		"incomplete",
		"max_tokens",
		"",
	].flatMap((reason) => [
		[
			`finish ${reason}`,
			sse(role, text("Hi"), chunk({}, {}, reason), count(), DONE),
		],
		[`finish ${reason} empty`, sse(role, chunk({}, {}, reason), DONE)],
		[`finish ${reason} no done`, sse(role, text("Hi"), chunk({}, {}, reason))],
	]),
	[
		"finish twice",
		sse(role, text("Hi"), chunk({}, {}, "length"), stop, count(), DONE),
	],

	["no finish", sse(role, text("Hi"), DONE)],
	["no finish counted", sse(role, text("Hi"), count(), DONE)],
	["no usage", sse(role, text("Hi there you"), stop, DONE)],
	["no done", sse(role, text("Hi"), stop, count())],
	["no done, no usage", sse(role, text("Hi"), stop)],
	["no done or newline", sse(role, text("Hi"), stop).trimEnd()],
	["empty stop", sse(role, stop, DONE)],
	["empty stop counted", sse(role, stop, count(), DONE)],
	["empty no finish", sse(role, DONE)],
	["empty counted no finish", sse(role, count(), DONE)],
	["blank", sse(role, text(" \n"), stop, count({ prompt_tokens: 3 }), DONE)],
	["nothing", ""],
	["only done", sse(DONE)],
	["only comments", ": hi\n\n: there\n\n"],
	["cut off", sse(role, text("Hi"))],
	["cut mid event", `${sse(role, text("Hi"))}data: {"id":"x","cho`],
	[
		"cut by an error",
		`${sse(role, text("Hi"))}{"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}`,
	],
	[
		"cut by an error with code",
		`${sse(role, text("Hi"))}{"error":{"code":"overloaded","message":"rate limit"}}\n`,
	],
	["cut by words", `${sse(role, text("Hi"))}upstream connect error`],
	["json instead", whole(hello)],
	["page instead", "<html>\n<body>\n\nBad gateway</body></html>"],

	[
		"usage zero",
		sse(
			role,
			text("Hi there"),
			stop,
			count({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
			DONE,
		),
	],
	[
		"usage null",
		sse(role, text("Hi"), chunk({}, { usage: null }, "stop"), count(), DONE),
	],
	[
		"usage partial",
		sse(
			role,
			text("Hi"),
			chunk(
				{},
				{ usage: { prompt_tokens_details: { cached_tokens: 4 } } },
				"stop",
			),
			count(),
			DONE,
		),
	],
	[
		"usage without total",
		sse(
			role,
			text("Hi"),
			stop,
			count({ prompt_tokens: 9, completion_tokens: 2 }),
			DONE,
		),
	],
	[
		"usage with every event",
		sse(
			chunk(
				{ role: "assistant", content: "" },
				{ usage: { prompt_tokens: 9, completion_tokens: 0, total_tokens: 9 } },
			),
			chunk(
				{ content: "Hi" },
				{ usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 } },
			),
			chunk(
				{ content: " you" },
				{ usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } },
				"stop",
			),
			DONE,
		),
	],
	[
		"usage without choices",
		sse(role, text("Hi"), stop, J({ ...base, usage }), DONE),
	],
	[
		"usage reasoning null",
		sse(
			role,
			chunk({ content: "Hi" }, { usage: { ...usage, reasoning_tokens: 4 } }),
			stop,
			count({ ...usage, reasoning_tokens: null }),
			DONE,
		),
	],
	[
		"usage reasoning beside",
		sse(
			role,
			text("Hi"),
			stop,
			count({
				...usage,
				total_tokens: 52,
				completion_tokens_details: { reasoning_tokens: 9 },
			}),
			DONE,
		),
	],
	[
		"usage cached",
		sse(
			role,
			text("Hi"),
			stop,
			count({ ...usage, prompt_tokens_details: { cached_tokens: 5, x: null } }),
			DONE,
		),
	],
	[
		"usage cache write",
		sse(
			role,
			text("Hi"),
			stop,
			count({
				...usage,
				prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 7 },
			}),
			DONE,
		),
	],
	[
		"usage cache creation",
		sse(
			role,
			text("Hi"),
			stop,
			count({
				...usage,
				prompt_tokens_details: {
					cache_creation_input_tokens: 7,
					cached_tokens: 5,
				},
			}),
			DONE,
		),
	],
	[
		"usage cache write no done",
		sse(
			role,
			text("Hi"),
			stop,
			count({
				...usage,
				prompt_tokens_details: {
					cache_write_tokens: 7,
					cache_creation_input_tokens: 7,
				},
			}),
		),
	],
	[
		"usage of a pool",
		sse(
			role,
			text("Hi"),
			stop,
			count({
				prompt_tokens: 9,
				completion_tokens: 2,
				total_tokens: 111,
				prompt_tokens_details: {
					cached_tokens: 1,
					orchestration_input_tokens: 80,
					orchestration_input_cached_tokens: 30,
				},
				completion_tokens_details: {
					reasoning_tokens: 3,
					orchestration_output_tokens: 20,
				},
			}),
			DONE,
		),
	],
	["completion zero, no finish", sse(role, text("Hi"), DONE)],

	[
		"tier",
		sse(
			chunk({ role: "assistant", content: "Hi" }, { service_tier: "priority" }),
			chunk({}, { service_tier: "priority" }, "stop"),
			count(),
			DONE,
		),
	],
	[
		"tier downgraded",
		sse(
			chunk({ content: "Hi" }, { service_tier: "flex" }),
			chunk({}, { service_tier: "default" }, "stop"),
			count(),
			DONE,
		),
	],

	[
		"bare text",
		sse(
			role,
			J({ content: "Hi" }),
			J({ content: " you", finish_reason: "end_turn" }),
			DONE,
		),
	],
	[
		"bare delta",
		sse(
			role,
			J({
				id: "z",
				delta: { content: "Hi", reasoning_content: "r" },
				index: 1,
			}),
			J({ delta: {}, finish_reason: "stop", usage }),
			DONE,
		),
	],
	[
		"bare abort",
		sse(role, J({ content: "Hi" }), J({ finish_reason: "abort" }), DONE),
	],
	[
		"bare error reason",
		sse(role, J({ content: "Hi" }), J({ finish_reason: "error" }), DONE),
	],
	[
		"bare calls",
		sse(
			role,
			J({ tool_calls: [call({ index: 0 })] }),
			J({ finish_reason: "stop" }),
			DONE,
		),
	],
	["empty objects", sse("{}", text("Hi"), "{}", stop, DONE)],
	["empty choices", sse(J({ ...base, choices: [] }), text("Hi"), stop, DONE)],
	[
		"null choices",
		sse(role, J({ ...base, choices: null }), text("Hi"), stop, DONE),
	],
	[
		"null delta",
		sse(
			many([{ index: 0, delta: null, finish_reason: null }]),
			text("Hi"),
			many([{ index: 0, finish_reason: "stop" }]),
			DONE,
		),
	],
	[
		"azure greeting",
		sse(
			J({
				id: "",
				object: "",
				model: "",
				choices: [],
				prompt_filter_results: [{}],
			}),
			role,
			text("Hi"),
			stop,
			DONE,
		),
	],
	[
		"no ids",
		sse(
			J({ choices: [{ index: 0, delta: { content: "Hi" } }] }),
			J({
				id: null,
				created: null,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			}),
			DONE,
		),
	],
	["bare values", sse(role, "7", '"x"', "true", text("Hi"), stop, DONE)],

	[
		"two choices",
		sse(
			many([
				piece(0, { delta: { content: "a" } }),
				piece(1, { delta: { content: "b", reasoning: "r" } }),
			]),
			many([piece(1, { delta: {}, finish_reason: "end_turn" })]),
			many([
				piece(0, { delta: {}, finish_reason: "stop" }),
				piece(1, { delta: { refusal: "x" } }),
			]),
			count(),
			DONE,
		),
	],
	[
		"two choices, one fails",
		sse(
			many([
				piece(0, { delta: { content: "a" } }),
				piece(1, { delta: { content: "b" } }),
			]),
			many([piece(1, { delta: { content: "c" }, finish_reason: "error" })]),
			many([
				piece(0, { delta: { content: "d" } }),
				piece(1, { delta: { content: "e" } }),
			]),
			many([piece(1, { delta: { content: "f" } })]),
			stop,
			count(),
			DONE,
		),
	],
	[
		"two choices with calls",
		sse(
			many([
				piece(0, { delta: { content: "a" } }),
				piece(1, { delta: { tool_calls: [call({ index: 0 })] } }),
			]),
			many([
				piece(0, { delta: {}, finish_reason: "stop" }),
				piece(1, { delta: {}, finish_reason: "stop" }),
			]),
			DONE,
		),
	],
	[
		"fails, then an error",
		sse(
			role,
			text("Hi"),
			chunk({}, {}, "error"),
			J({ error: { message: "blocked", code: "content_filter" } }),
			DONE,
		),
	],
	[
		"fails with usage",
		sse(role, text("Hi"), chunk({}, { usage }, "error"), DONE),
	],

	[
		"error first",
		sse(
			J({
				error: {
					message: "Rate limit reached",
					type: "rate_limit_error",
					code: "rate_limit_exceeded",
				},
			}),
		),
	],
	[
		"error first, bare",
		sse(J({ error: { message: "nope", type: "invalid_request_error" } }), DONE),
	],
	[
		"error first, unfinished",
		`data: ${J({ error: { message: "boom", code: 503 } })}`,
	],
	[
		"error first, one newline",
		`data: ${J({ error: { message: "boom", type: "server_error" } })}\n`,
	],
	[
		"error first, filter",
		sse(J({ error: { message: "blocked", code: "content_filter" } })),
	],
	[
		"error later",
		sse(
			role,
			text("Hi"),
			J({ error: { message: "boom", type: "server_error", param: "p" } }),
			text("no"),
			DONE,
		),
	],
	["error later, odd", sse(role, J({ error: { code: 429, x: 1 } }))],
	[
		"error later, caller's",
		sse(
			role,
			text("Hi"),
			J({
				error: { message: "bad", type: "invalid_request_error", code: "bad" },
			}),
		),
	],
	[
		"error later, filter",
		sse(
			role,
			text("Hi"),
			J({ error: { message: "blocked", code: "content_filter" } }),
			text("no"),
		),
	],
	[
		"error text",
		sse(
			role,
			J({ ...base, error: "boom", choices: [] }),
			text("Hi"),
			stop,
			DONE,
		),
	],

	["malformed", sse(role, text("Hi"), "{oops}", text(" you"), stop, DONE)],
	["malformed twice", sse(role, "{oops}", '{"a":1', text("Hi"), stop)],
	["malformed word", sse("ok", role, text("Hi"), stop, DONE)],
	["malformed cut", sse(role, text("Hi"), "{oops}")],
	[
		"split characters",
		good(
			{ content: "a\ud83d" },
			{ content: "\ude00b" },
			{ content: "\ud83d\ude00" },
			{ content: "c\udbff" },
			{ content: "\udfff" },
		),
	],
	[
		"split thoughts",
		good({ reasoning: "a\ud83d" }, { reasoning: "\ude00" }, { content: "b" }),
	],
	[
		"split arguments",
		good(
			{
				tool_calls: [
					call({
						index: 0,
						function: { name: "add", arguments: '{"a":"\ud83d' },
					}),
				],
			},
			{ tool_calls: [{ index: 0, function: { arguments: '\ude00"}' } }] },
		),
	],
	[
		"half a character left",
		good({ content: "a\ud83d" }, { content: "b\ude00" }),
	],
	[
		"half a character, no done",
		sse(role, text("a\ud83d"), text("\ude00"), stop),
	],
	[
		"json split characters",
		good({ content: '{"a":"\ud83d' }, { content: '\ude00",}' }),
		{ json: true },
	],
	[
		"event lines",
		`event: x\nid: 1\ndata: ${text("Hi")}\n\nevent: y\ndata: ${stop}\nretry: 5\n\n${sse(DONE)}`,
	],
	[
		"carriage returns",
		sse(role, text("Hi"), stop, DONE).replaceAll("\n", "\r\n"),
	],
	[
		"single newlines",
		[role, text("Hi"), stop, DONE].map((data) => `data: ${data}\n`).join(""),
	],
	[
		"several lines",
		`data: {"id":"x",\ndata: "choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n${sse(DONE)}`,
	],
	[
		"printed",
		`data: ${JSON.stringify(JSON.parse(chunk({ content: "Hi" }, {}, "stop")), null, 1)}\n\n${sse(DONE)}`,
	],
	["byte order mark", `\ufeff${sse(role, text("Hi"), stop, DONE)}`],
	[
		"broken text",
		Buffer.concat([
			Buffer.from(
				`data: {"id":"x","choices":[{"index":0,"delta":{"content":"a`,
			),
			Buffer.from([0xff, 0xe2, 0x82]),
			Buffer.from(`b"},"finish_reason":"stop"}]}\n\n${sse(DONE)}`),
		]),
	],
	[
		"odd keys",
		sse(
			role,
			'{"b":1,"2":0,"id":"x","choices":[{"9":1,"delta":{"7":1,"content":"a","content":"Hi"},"finish_reason":null}],"b":2}',
			stop,
			DONE,
		),
	],

	...[
		["json good", ['{"a"', ": 1}"]],
		["json broken", ["```json\n", '{"a": 1,}', "\n```"]],
		["json tagged", ["<think>hm</think>", "{a: 'b'", "}"]],
		["json hopeless", ["no ", "JSON"]],
	].flatMap(([name, parts]) => [
		[name, good(...parts.map((content) => ({ content }))), { json: true }],
		[`${name}, no done`, sse(role, ...parts.map(text), stop), { json: true }],
	]),
	[
		"json with calls",
		good(
			{ content: "{" },
			{ tool_calls: [call({ index: 0 })] },
			{ content: "}" },
		),
		{ json: true },
	],
	[
		"json no text",
		sse(
			role,
			chunk({ tool_calls: [call({ index: 0 })] }, {}, "tool_calls"),
			DONE,
		),
		{ json: true },
	],
	[
		"json error",
		sse(
			role,
			text("{"),
			J({ error: { message: "boom", type: "server_error" } }),
		),
		{ json: true },
	],
	[
		"json reasoning",
		good(
			{ reasoning_content: "hm" },
			{ content: '{"a":1,}', reasoning_content: "x" },
		),
		{ json: true },
	],
];
