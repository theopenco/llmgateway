/** Chat completions bodies: what callers send, in every shape the port reads itself. */
const user = { role: "user", content: "Say hello." };
const text = (...parts) => parts.map((part) => ({ type: "text", text: part }));
const call = (id, name = "get_weather", args = '{"city":"Köln"}') => ({
	id,
	type: "function",
	function: { name, arguments: args },
});

export const SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	title: "Forecast",
	default: { days: 1 },
	properties: {
		default: { type: "string", default: "x", format: "date", pattern: "^a" },
		type: { type: "string", minLength: 1, maxLength: 9, enum: ["a", "b"] },
		10: { type: "integer", minimum: 0, default: 3 },
		2: { type: ["string", "null"], format: "email", default: null },
		tags: {
			type: "array",
			items: { type: "string", format: "uri" },
			uniqueItems: true,
			minItems: 1,
			description: "Some tags",
		},
		grid: {
			type: "array",
			prefixItems: [{ type: "number" }, { type: "object", properties: {} }],
			contains: { type: "number", default: 1 },
			minContains: 1,
			maxContains: 2.5,
			description: "",
		},
		either: {
			anyOf: [
				{ type: "object", properties: { a: { type: "string", format: "x" } } },
				{ type: "null" },
			],
			oneOf: [{ $ref: "#/$defs/node" }],
			allOf: [{ type: "object", additionalProperties: { type: "string" } }],
		},
		'we"ird\n': { type: "boolean" },
	},
	required: ["type"],
	additionalProperties: { type: "array", uniqueItems: false },
	$defs: {
		node: {
			type: "object",
			properties: {
				next: { $ref: "#/$defs/node" },
				format: { type: "string" },
			},
		},
	},
	definitions: {
		list: { type: "array", items: [{ type: "string" }], uniqueItems: true },
	},
};
const TOOL = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Weather now",
		parameters: SCHEMA,
	},
};
const TOOLS = [
	TOOL,
	{ type: "function", function: { name: "now" } },
	{
		type: "function",
		function: {
			name: "find",
			parameters: { properties: { q: { type: "string", default: "" } } },
			strict: false,
		},
	},
];
const FORMATS = {
	text: { type: "text" },
	"JSON object": { type: "json_object" },
	"JSON schema": {
		type: "json_schema",
		json_schema: { name: "forecast", schema: SCHEMA },
	},
	"strict JSON schema": {
		type: "json_schema",
		json_schema: {
			strict: true,
			schema: { type: "object", properties: { a: { type: "string" } } },
			description: "One field",
			name: "short",
		},
	},
	"loose JSON schema": {
		type: "json_schema",
		json_schema: { name: "loose", schema: {}, strict: false },
	},
};
const CALLS = [
	user,
	{ role: "assistant", content: null, tool_calls: [call("call_1")] },
	{ role: "tool", content: "Rain", tool_call_id: "call_1" },
	{
		role: "assistant",
		tool_calls: [{ ...call("call_2"), index: 0 }, call("call_3", "now", "")],
		reasoning: "Both at once.",
		reasoning_details: [{ type: "reasoning.text", text: "Both at once." }],
	},
	{ role: "tool", content: text("Sun", "", "Wind"), tool_call_id: "call_2" },
	{ role: "tool", content: "", name: "now", tool_call_id: "call_3" },
	{
		role: "assistant",
		content: "Done.",
		tool_calls: [call("call_4")],
		reasoning_content: "Thought before.",
		annotations: [],
		refusal: null,
	},
	{ role: "tool", content: text(""), tool_call_id: "call_4" },
	user,
];
const THOUGHTS = [
	{ role: "developer", content: "Be brief." },
	{ role: "system", content: text("Speak", "", "German") },
	{ role: "user", content: "", name: "ada" },
	{ role: "assistant", content: "One", reasoning: "r", reasoning_content: "c" },
	{ role: "user", content: "Two" },
	{ role: "assistant", content: "Three", reasoning: "r" },
	{ role: "developer", content: text("Now French") },
	{ role: "assistant", content: "Four", reasoning_content: "" },
	{ role: "user", content: text("") },
	{
		role: "assistant",
		content: text("Five"),
		tool_calls: [],
		reasoning: "",
		reasoning_content: "c",
	},
	user,
];
const LOST_TURNS = [
	{ role: "assistant", content: "  \n" },
	{ role: "system", content: "Be brief." },
	{ role: "assistant", content: null, reasoning: "Only thought." },
	user,
	{ role: "assistant" },
	{ role: "assistant", content: [], tool_calls: [] },
	{ role: "assistant", content: text(" ", "\u00a0") },
	{ role: "assistant", content: null, tool_calls: [call("call_9")] },
	{ role: "tool", content: "ok", tool_call_id: "call_9" },
	{
		role: "assistant",
		content: "",
		reasoning_details: [{ type: "reasoning.text", text: "no signature" }],
	},
	{ role: "assistant", content: "" },
];
const MARKED = [
	{
		role: "system",
		content: [
			{
				type: "text",
				text: "Long rules",
				cache_control: { type: "ephemeral" },
			},
		],
	},
	{
		role: "user",
		content: [
			{
				text: "Hi",
				cache_control: { ttl: "1h", type: "ephemeral", scope: "x" },
				type: "text",
				citations: true,
			},
			{
				type: "text",
				text: "there",
				extra_content: { google: { thought_signature: "c2ln" }, other: 1 },
			},
		],
	},
	{
		role: "assistant",
		content: "",
		tool_calls: [
			{
				...call("call_5"),
				extra_content: { google: { thought_signature: "s" } },
			},
			{ ...call("call_6"), extra_content: {} },
		],
	},
	{ role: "tool", content: "a", tool_call_id: "call_5" },
	{
		role: "tool",
		content: [
			{
				type: "text",
				text: "b",
				cache_control: { type: "ephemeral", ttl: "5m" },
			},
		],
		tool_call_id: "call_6",
	},
];
const REFUSED_TURNS = [
	user,
	{ role: "assistant", refusal: "I cannot." },
	{ role: "user", content: "Why?", refusal: "not an answer" },
	{ role: "assistant", content: null, refusal: "Still no.", name: "bot" },
	{ role: "assistant", content: "Listen:", refusal: "No.", reasoning: "hm" },
	{ role: "assistant", content: " ", refusal: "No!" },
	{ role: "assistant", content: text("Parts"), refusal: "and no" },
	{ role: "assistant", content: [], refusal: "nothing else" },
	{ role: "assistant", content: "Fine.", refusal: "  " },
	{ role: "assistant", refusal: "Calling", tool_calls: [call("call_7")] },
	{ role: "tool", content: "r", tool_call_id: "call_7" },
];
const ITEMS = [
	{ role: "user", content: "Go" },
	{
		role: "assistant",
		content: "Looking. Found.",
		phase: "final_answer",
		content_before_tool_calls: true,
		message_items: [
			{ text: "Looking.", phase: "commentary", preceding_tool_calls: 0 },
			{ preceding_tool_calls: 1, text: "Found.", id: "msg_1" },
		],
		tool_calls: [call("call_8")],
	},
	{ role: "tool", content: "r", tool_call_id: "call_8" },
	{ role: "assistant", content: "", message_items: [{ text: "" }] },
	{
		role: "assistant",
		content: "",
		reasoning_details: [
			{
				id: "rs_1",
				data: "gAAA",
				format: "openai-responses-v1",
				type: "reasoning.encrypted",
				index: 0,
				summary: [{ b: 1, 2: 1, 1: 2 }],
			},
		],
	},
	{
		role: "assistant",
		content: null,
		reasoning: "signed",
		reasoning_details: [{ signature: "c2ln", text: "t" }],
	},
	user,
];
const SAMPLED = {
	temperature: 0.7,
	max_tokens: 300,
	top_p: 0.95,
	frequency_penalty: 0.25,
	presence_penalty: -0.5,
};
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const ask = (fields, messages = [user]) => ({
	model: "m",
	messages,
	...fields,
});

/** Requests TypeScript takes: name and body. */
export const requests = [
	["plain", ask({})],
	["plain stream", ask({ stream: true })],
	["all sampling", ask({ ...SAMPLED, stream: true })],
	["bounds", ask({ temperature: 2, max_tokens: 1, top_p: 0, seed: -0 })],
	["zeros", ask({ temperature: 0, frequency_penalty: 0, max_tokens: 15.5 })],
	[
		"nulls",
		ask({
			...{ temperature: null, max_tokens: null, top_p: null, stop: null },
			...{ frequency_penalty: null, presence_penalty: null, seed: null },
			...{ n: null, user: null, prompt_cache_key: null, verbosity: null },
			...{ reasoning_effort: null, effort: null, safety_identifier: null },
			...{ parallel_tool_calls: null, prompt_cache_options: null },
			prompt_cache_retention: null,
		}),
	],
	[
		"fields nobody knows",
		ask({
			...{ logprobs: true, top_logprobs: 3, top_k: 40, min_p: 0.1 },
			...{ max_completion_tokens: 50, logit_bias: { 50256: -100 } },
			...{ metadata: { a: 1 }, store: false, stream_options: null },
			...{ modalities: ["text"], functions: [{ name: "x" }], n: 1 },
			...{ service_tier: "auto", onboarding: true, web_search: false },
			...{ free_models_only: false, no_reasoning: false },
			repetition_penalty: { nested: [1, { 1: 2 }] },
		}),
	],
	["one stop", ask({ stop: "\n\n", seed: 42 })],
	["four stops", ask({ stop: ["a", 'b"', "", "ü"], seed: 9007199254740991 })],
	["no stops", ask({ stop: [], stream: true, service_tier: "default" })],
	["user", ask({ user: "user-123" })],
	["empty user", ask({ user: "", prompt_cache_key: "" })],
	[
		"cache key",
		ask({
			user: "user-123",
			prompt_cache_key: "tenant-1",
			prompt_cache_retention: "24h",
			stream: true,
		}),
	],
	[
		"cache in memory",
		ask({ prompt_cache_retention: "in_memory", safety_identifier: "ada" }),
	],
	["long user", ask({ user: "😀".repeat(129), safety_identifier: null })],
	["empty tools", ask({ tools: [], parallel_tool_calls: true })],
	["tools", ask({ tools: TOOLS })],
	["tools in a stream", ask({ tools: TOOLS, stream: true, ...SAMPLED })],
	...[
		"auto",
		"none",
		"required",
		{ type: "function", function: { name: "now" } },
	].map((tool_choice) => [
		`tool choice ${tool_choice.type ?? tool_choice}`,
		ask({ tools: TOOLS, tool_choice, parallel_tool_calls: false }),
	]),
	[
		"forced tool without thinking",
		ask({
			tools: [TOOL],
			tool_choice: "required",
			parallel_tool_calls: true,
			reasoning_effort: "none",
		}),
	],
	[
		"tools with extensions",
		ask({
			tools: [
				{ ...TOOL, cache_control: { type: "ephemeral", ttl: "1h" }, x: 1 },
				{
					defer_loading: true,
					type: "function",
					eager_input_streaming: false,
					allowed_callers: ["direct"],
					function: { name: "now", parameters: { type: null }, strict: true },
				},
			],
		}),
	],
	["earlier calls", ask({ tools: TOOLS, stream: true }, CALLS)],
	["earlier calls without tools", ask({ ...SAMPLED }, CALLS)],
	[
		"plain earlier calls",
		ask({ tools: [TOOL] }, [CALLS[0], CALLS[1], CALLS[2]]),
	],
	["earlier thoughts", ask({}, THOUGHTS)],
	["earlier thoughts and calls", ask({}, [...THOUGHTS, ...CALLS])],
	["lost turns", ask({}, LOST_TURNS)],
	[
		"ends with an answer",
		ask({}, [user, { role: "assistant", content: "Well" }]),
	],
	["marked for the cache", ask({ tools: TOOLS }, MARKED)],
	["refusals", ask({}, REFUSED_TURNS)],
	["message items", ask({ stream: true }, ITEMS)],
	[
		"calls answered first",
		ask({}, [{ role: "assistant", tool_calls: [call("call_0")] }, CALLS[2]]),
	],
	["only instructions", ask({ user: "u" }, [{ role: "system", content: "x" }])],
	...Object.entries(FORMATS).flatMap(([name, response_format]) => [
		[name, ask({ response_format })],
		[
			`${name} with tools`,
			ask({ response_format, tools: [TOOL], stream: true, ...SAMPLED }),
		],
	]),
	...EFFORTS.flatMap((effort) => [
		[`effort ${effort}`, ask({ reasoning_effort: effort })],
		[
			`effort ${effort} with everything`,
			ask(
				{
					reasoning: { effort, context: "auto" },
					...SAMPLED,
					stream: true,
					tools: TOOLS,
					tool_choice: "auto",
					stop: ["x"],
					seed: 1,
				},
				CALLS,
			),
		],
	]),
	[
		"effort for JSON",
		ask({ reasoning_effort: "low", response_format: FORMATS["JSON object"] }),
	],
	[
		"no effort for JSON",
		ask({ reasoning_effort: "none", response_format: FORMATS["JSON object"] }),
	],
	["empty reasoning", ask({ reasoning: { summary: "auto" } })],
	["budget", ask({ reasoning: { max_tokens: 2000 } })],
	[
		"budget over the limit",
		ask({ reasoning: { max_tokens: 2000 }, max_tokens: 500 }),
	],
	[
		"budget with effort",
		ask({ reasoning: { max_tokens: 100, effort: "none" }, tools: TOOLS }),
	],
	["effort over the limit", ask({ reasoning_effort: "max", max_tokens: 1 })],
	["verbosity", ask({ verbosity: "low" })],
	["effort of another kind", ask({ effort: "high" })],
	[
		"wishes for the route",
		ask({
			routing: "price",
			preferred_max_latency: 2,
			preferred_min_throughput: 40.5,
		}),
	],
].map(([name, body]) => [name, JSON.stringify(body)]);

const part = (value) => [{ role: "user", content: [value] }];
/** Bodies only TypeScript handles: those its schema refuses and those that ask for something else. */
export const handedOver = [
	...["temperature", "max_tokens", "seed", "n", "stop", "user", "stream"].map(
		(name) => [
			`${name} of the wrong type`,
			ask({ [name]: name === "user" || name === "stop" ? 1 : "1" }),
		],
	),
	["stream null", ask({ stream: null })],
	["five stops", ask({ stop: ["1", "2", "3", "4", "5"] })],
	["a stop that is no text", ask({ stop: ["1", 2] })],
	["half a seed", ask({ seed: 1.5 })],
	["a huge seed", ask({ seed: 1e16 })],
	["two answers", ask({ n: 2 })],
	["no answer", ask({ n: 0 })],
	["an unknown effort", ask({ reasoning_effort: "extreme" })],
	[
		"effort twice",
		ask({ reasoning_effort: "low", reasoning: { effort: "low" } }),
	],
	["a null effort", ask({ reasoning: { effort: null } })],
	["reasoning null", ask({ reasoning: null })],
	["no budget", ask({ reasoning: { max_tokens: 0 } })],
	["half a budget", ask({ reasoning: { max_tokens: 1.5 } })],
	["an unknown context", ask({ reasoning: { context: "none" } })],
	["reasoning mode", ask({ reasoning: { mode: "pro" } })],
	["an unknown verbosity", ask({ verbosity: "max" })],
	["an unknown other effort", ask({ effort: "max" })],
	["format null", ask({ response_format: null })],
	["an unknown format", ask({ response_format: { type: "xml" } })],
	[
		"a schema without a name",
		ask({
			response_format: { type: "json_schema", json_schema: { schema: {} } },
		}),
	],
	[
		"a schema that is a list",
		ask({
			response_format: {
				type: "json_schema",
				json_schema: { name: "n", schema: [] },
			},
		}),
	],
	["no schema", ask({ response_format: { type: "json_schema" } })],
	["a premium tier", ask({ service_tier: "flex" })],
	["tier null", ask({ service_tier: null })],
	["web search", ask({ web_search: true })],
	["web search options", ask({ web_search_options: {} })],
	["free models", ask({ free_models_only: true })],
	["no reasoning models", ask({ no_reasoning: true })],
	["plugins", ask({ plugins: [{ id: "response-healing" }] })],
	["a model chain", ask({ models: ["a", "b"] })],
	["a managed prompt", ask({ prompt: { id: "p" } })],
	["a highest price", ask({ max_price: { input: 1 } })],
	["image settings", ask({ image_config: {} })],
	["a word check", ask({ sensitive_word_check: { status: "DISABLE" } })],
	["cache options", ask({ prompt_cache_options: { mode: "explicit" } })],
	["an unknown retention", ask({ prompt_cache_retention: "1h" })],
	["an unknown routing", ask({ routing: "random" })],
	["routing null", ask({ routing: null })],
	["no latency", ask({ preferred_max_latency: 0 })],
	["a long identifier", ask({ safety_identifier: "x".repeat(129) })],
	["a choice without tools", ask({ tool_choice: "auto" })],
	["a searching tool", ask({ tools: [{ type: "web_search" }] })],
	["an unknown choice", ask({ tools: [TOOL], tool_choice: "any" })],
	[
		"parallel of the wrong type",
		ask({ tools: [TOOL], parallel_tool_calls: "no" }),
	],
	[
		"a wrong tool marker",
		ask({ tools: [{ ...TOOL, cache_control: { type: "x" } }] }),
	],
	["a wrong caller list", ask({ tools: [{ ...TOOL, allowed_callers: [1] }] })],
	["no messages", ask({}, [])],
	["an unknown role", ask({}, [{ role: "bot", content: "x" }])],
	[
		"the function role",
		ask({}, [user, { role: "function", name: "f", content: "x" }]),
	],
	[
		"reasoning null in a message",
		ask({}, [user, { role: "assistant", content: "a", reasoning: null }, user]),
	],
	["a refusal that is no text", ask({}, [{ ...user, refusal: 1 }])],
	["a wrong phase", ask({}, [{ ...user, phase: "middle" }])],
	["details that are no list", ask({}, [{ ...user, reasoning_details: {} }])],
	[
		"a detail that is no object",
		ask({}, [{ ...user, reasoning_details: ["x"] }]),
	],
	[
		"a detail with a wrong text",
		ask({}, [{ ...user, reasoning_details: [{ text: 1 }] }]),
	],
	[
		"a negative position",
		ask({}, [
			{ ...user, message_items: [{ text: "", preceding_tool_calls: -1 }] },
		]),
	],
	["Anthropic blocks", ask({}, [{ ...user, anthropic_native_blocks: [] }])],
	[
		"a marked result",
		ask({}, [{ ...user, tool_result_cache_control: { type: "ephemeral" } }]),
	],
	[
		"a call without a name",
		ask({}, [
			user,
			{ role: "assistant", content: "a", tool_calls: [call("1", " ")] },
			user,
		]),
	],
	[
		"an image",
		ask({}, part({ type: "image_url", image_url: { url: "data:," } })),
	],
	[
		"a breakpoint",
		ask({}, part({ type: "text", text: "x", prompt_cache_breakpoint: {} })),
	],
	[
		"a wrong marker",
		ask(
			{},
			part({
				type: "text",
				text: "x",
				cache_control: { type: "ephemeral", ttl: "2h" },
			}),
		),
	],
	[
		"a wrong signature",
		ask(
			{},
			part({
				type: "text",
				text: "x",
				extra_content: { google: { thought_signature: 1 } },
			}),
		),
	],
].map(([name, body]) => [name, JSON.stringify(body)]);
