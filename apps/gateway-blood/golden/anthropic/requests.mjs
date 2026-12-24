// Chat requests for the golden bodies: named cases, and conversations put together at random.

const user = (content) => ({ role: "user", content });
const system = (content) => ({ role: "system", content });
const said = (content, over = {}) => ({ role: "assistant", content, ...over });
const part = (text, ttl) => ({
	type: "text",
	text,
	...(ttl && {
		cache_control: { type: "ephemeral", ...(ttl !== "bare" && { ttl }) },
	}),
});
const call = (id, name = "get_weather", args = '{"city":"Paris"}') => ({
	id,
	type: "function",
	function: { name, arguments: args },
});
const calls = (...ids) => said(null, { tool_calls: ids.map((id) => call(id)) });
const result = (id, content = "sunny") => ({
	role: "tool",
	content,
	tool_call_id: id,
});
const tool = (name, fields = {}, over = {}) => ({
	type: "function",
	function: {
		name,
		description: `Does ${name}.`,
		parameters: {
			type: "object",
			properties: { city: { type: "string", description: "Ünïcödé 😀" } },
			required: ["city"],
		},
		...fields,
	},
	...over,
});
const marker = (ttl) => ({
	cache_control: { type: "ephemeral", ...(ttl && { ttl }) },
});
const thought = (signer, index, over = {}) => ({
	text: "Hm, ünïcödé 😀.",
	type: "reasoning.text",
	signature: `${signer}:c2ln${index}`,
	format: "anthropic-claude-v1",
	block_index: index,
	...over,
});
const redacted = (signer, index) => ({
	type: "reasoning.encrypted",
	data: `${signer}:cmVk${index}`,
	format: "anthropic-claude-v1",
	block_index: index,
});
const schema = (value, over = {}) => ({
	response_format: {
		type: "json_schema",
		json_schema: { name: "answer", schema: value, ...over },
	},
});

const LONG = "Long text. ".repeat(1800);
const quoted = 'Ünïcödé 😀 "quoted"\n\\ back\tslash \u2028 \u0001 </x>';
const hi = [user("Hi")];
const rounds = [user("One"), said("Two"), user("Three")];
const weather = [tool("get_weather")];

/**
 * `[name, request, project]`, where `signer` is the provider of the mapping. Only what differs from a
 * plain question is given.
 */
export const requests = (signer) => [
	["plain", {}],
	["stream", { stream: true }],
	["unicode", { messages: [system(quoted), user(quoted)] }],
	[
		"parts",
		{ messages: [user([part("One. "), part(quoted), part(""), part(" ")])] },
	],
	["name", { messages: [{ ...user("Hi"), name: "ann" }] }],
	["blank user", { messages: [user(" "), user("Hi"), user("")] }],
	["nothing but blanks", { messages: [user(" ")] }],
	["system", { messages: [system("Be brief."), ...rounds] }],
	[
		"two systems",
		{ messages: [system("One."), system([part("Two."), part("3")]), ...hi] },
	],
	["blank system", { messages: [system(" \n"), system([part("")]), ...hi] }],
	["system alone", { messages: [system("Be brief.")] }],
	["developer", { messages: [{ role: "developer", content: "Be." }, ...hi] }],
	[
		"late system",
		{ messages: [...rounds, system("Late."), said("Four"), user("Five")] },
	],
	["last system", { messages: [...rounds, system("Late.")] }],
	[
		"system after answer",
		{ messages: [user("One"), said("Two"), system("Late."), user("Three")] },
	],
	[
		"system run",
		{
			messages: [
				user("One"),
				system("A"),
				system([part("B"), part("")]),
				user("Two"),
				system("C"),
				system("D"),
				said("Three"),
				user("Four"),
			],
		},
	],
	["blank late system", { messages: [...rounds, system(" "), system("")] }],
	[
		"blank late parts",
		{ messages: [...rounds, system([part(" "), part("", "5m"), part("x")])] },
	],
	["empty answers", { messages: [user("One"), said(""), said(null), ...hi] }],
	[
		"reasoning alone",
		{
			messages: [
				user("One"),
				said("", { reasoning_details: [thought(signer, 0)] }),
				user("Two"),
			],
		},
	],
	["sampling", { temperature: 0.7, max_tokens: 100 }],
	["top p", { top_p: 0.9, max_tokens: 1 }],
	["both", { temperature: 1.5, top_p: 0.9 }],
	["penalties", { frequency_penalty: 1, presence_penalty: -1, seed: 7 }],
	["stop", { stop: "END" }],
	["stops", { stop: ["\n", "END", " ", quoted] }],
	["blank stops", { stop: ["\n"] }],
	["blank stop", { stop: " " }],
	["user", { user: "someone", prompt_cache_key: "key" }],
	...["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(
		(effort) => [`effort ${effort}`, { reasoning_effort: effort }],
	),
	["effort object", { reasoning: { effort: "high" }, max_tokens: 3000 }],
	["effort and little room", { reasoning_effort: "max", max_tokens: 100 }],
	["budget", { reasoning: { max_tokens: 5000 }, max_tokens: 9000 }],
	["small budget", { reasoning: { max_tokens: 10 }, top_p: 0.5 }],
	["huge budget", { reasoning: { max_tokens: 1_000_000 }, top_p: 0.96 }],
	[
		"budget and effort",
		{ reasoning: { effort: "low", max_tokens: 6000 }, temperature: 0.3 },
	],
	["off with budget", { reasoning: { effort: "none", max_tokens: 6000 } }],
	["effort field", { effort: "low", stop: "x" }],
	["both efforts", { effort: "medium", reasoning_effort: "max" }],
	["effort field and off", { effort: "high", reasoning_effort: "none" }],
	["tools", { tools: [tool("get_weather"), tool("get_time")] }],
	[
		"bare tools",
		{
			tools: [
				{ type: "function", function: { name: "ping" } },
				{ type: "function", function: { name: "pong", parameters: {} } },
				{
					type: "function",
					function: {
						name: "null",
						parameters: { type: null, properties: null, x: 1 },
					},
				},
			],
		},
	],
	[
		"strict tools",
		{
			tools: [
				tool("a", { strict: true }),
				tool("b", { strict: false }),
				tool("c", {}, { eager_input_streaming: false }),
			],
			stream: true,
		},
	],
	[
		"extended tools",
		{
			tools: [
				tool(
					"a",
					{},
					{
						allowed_callers: ["direct", "code_execution_20250825"],
						eager_input_streaming: true,
						defer_loading: true,
						...marker("1h"),
					},
				),
				tool("b", {}, { defer_loading: false, ...marker() }),
			],
		},
	],
	...["auto", "none", "required"].flatMap((choice) => [
		[`choice ${choice}`, { tools: weather, tool_choice: choice }],
		[
			`choice ${choice} alone`,
			{ tools: weather, tool_choice: choice, parallel_tool_calls: false },
		],
	]),
	[
		"choice function",
		{
			tools: weather,
			tool_choice: { type: "function", function: { name: "get_weather" } },
			parallel_tool_calls: true,
		},
	],
	[
		"choice function alone",
		{
			tools: weather,
			tool_choice: { type: "function", function: { name: "get_weather" } },
			parallel_tool_calls: false,
			reasoning_effort: "low",
		},
	],
	["one call", { tools: weather, parallel_tool_calls: false }],
	[
		"tool loop",
		{
			tools: weather,
			messages: [
				system("Be brief."),
				user("Weather?"),
				said("Looking.", { tool_calls: [call("1"), call("2", "t", "")] }),
				result("1"),
				result("2", ""),
			],
		},
	],
	[
		"arguments",
		{
			messages: [
				user("Weather?"),
				said(null, {
					tool_calls: [
						call(
							"1",
							"a",
							' {"b":[1.50,1e21,null,-0],"2":2,"1":{"b":1,"a":2}} ',
						),
						call("2", "b", " "),
						call("3", "c", '{"a":1,"a":2,"é":"\\u00e9\\/"}'),
					],
				}),
				result("1"),
				result("2"),
				result("3"),
			],
		},
	],
	[
		"results",
		{
			messages: [
				user("Go"),
				calls("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"),
				result("1", " 5 "),
				result("2", "1.50"),
				result("3", '"text\\n"'),
				result("4", '" "'),
				result("5", "true"),
				result("6", "null"),
				result("7", '{"a": 1}'),
				result("8", "[broken"),
				result("9", "-1e999"),
				result("10", "5 apples"),
				result("11", "-0"),
				result("12", quoted),
			],
		},
	],
	[
		"result parts",
		{
			messages: [
				user("Go"),
				calls("1", "2"),
				result("1", [part("One"), part(quoted, "5m"), part("")]),
				result("2", [part("Two", "bare")]),
				user("And?"),
			],
		},
	],
	[
		"results out of order",
		{
			messages: [
				user("Go"),
				calls("1", "2"),
				result("2", "b"),
				result("1", "a"),
				result("2", "c"),
				said("Fine."),
				user("Thanks"),
			],
		},
	],
	[
		"repeated ids",
		{
			messages: [
				user("Go"),
				calls("1", "1", "2"),
				result("1", "a"),
				result("1", "b"),
				result("2", "c"),
				calls("1", "2"),
				result("1", "d"),
				result("2", "e"),
				result("9", "f"),
				calls("1_2"),
				result("1_2"),
			],
		},
	],
	[
		"reminder between results",
		{
			messages: [
				user("Go"),
				calls("1", "2"),
				result("1", "a"),
				system("Note."),
				result("2", "b"),
				system("Note 2."),
				said("Fine."),
				user("Thanks"),
			],
		},
	],
	[
		"reminder in open results",
		{
			messages: [
				user("Go"),
				calls("1", "2"),
				result("1", "a"),
				system("Note."),
				user("Stop"),
			],
		},
	],
	[
		"google extras",
		{
			messages: [
				user([{ ...part("Hi"), extra_content: { google: {} } }]),
				said("", {
					tool_calls: [{ ...call("1"), extra_content: { google: {} } }],
				}),
				result("1"),
			],
		},
	],
	["long system", { messages: [system(LONG), ...hi] }],
	["long systems", { messages: Array(5).fill(system(LONG)).concat(hi) }],
	["long parts", { messages: [user(Array(5).fill(part(LONG)))] }],
	[
		"long conversation",
		{
			messages: [
				system(LONG),
				user(LONG),
				said("Two"),
				user(LONG),
				said(LONG),
				user("Six"),
			],
			tools: weather,
		},
	],
	[
		"long, passed on",
		{
			messages: [
				system(LONG),
				user(LONG),
				said("Two"),
				user([part("3", "5m")]),
			],
		},
		{ cacheMode: "passthrough" },
	],
	[
		"long, off",
		{
			messages: [
				system([part(LONG, "1h")]),
				user([part(LONG, "5m")]),
				calls("1"),
				result("1", [part("a", "1h")]),
			],
			tools: [tool("a", {}, marker("1h"))],
		},
		{ cacheMode: "off" },
	],
	[
		"long for an hour",
		{ messages: [system(LONG), user(LONG), said("Two"), user("Three")] },
		{ cacheTtl: "1h" },
	],
	[
		"own markers for an hour",
		{ messages: [system(LONG), user([part("One", "5m")]), said("2"), ...hi] },
		{ cacheTtl: "1h" },
	],
	[
		"own markers",
		{
			messages: [
				system([part("A", "1h"), part("B", "5m"), part(" ", "5m"), part("C")]),
				system("D"),
				user([part("E", "bare"), part(LONG)]),
				said([part("F", "5m")]),
				user([part("G", "5m"), part("H", "5m")]),
			],
			tools: [tool("a", {}, marker("5m")), tool("b", {}, marker("1h"))],
		},
	],
	[
		"own hour in messages",
		{
			messages: [
				system(LONG),
				user([part("A", "5m")]),
				said("B"),
				user([part("C", "1h")]),
				said("D"),
				user([part("E", "5m")]),
			],
			tools: [tool("a", {}, marker("5m"))],
		},
	],
	[
		"marked tools",
		{
			messages: [system(LONG), user(LONG), said("B"), user("C")],
			tools: ["a", "b", "c", "d", "e"].map((name) => tool(name, {}, marker())),
		},
	],
	[
		"marked results",
		{
			messages: [
				user("Go"),
				calls("1", "2"),
				result("1", [part("a", "5m"), part("b", "1h")]),
				result("2", [part("c", "5m")]),
				said("Fine."),
				user(LONG),
			],
		},
	],
	[
		"thinking replayed",
		{
			messages: [
				user("One"),
				said("Two", {
					reasoning: "Hm.",
					reasoning_content: "Hm.",
					reasoning_details: [thought(signer, 0), redacted(signer, 1)],
				}),
				user("Three"),
			],
			reasoning_effort: "high",
		},
	],
	[
		"thinking replayed without effort",
		{
			messages: [
				user("One"),
				said(null, {
					tool_calls: [call("1")],
					reasoning_details: [thought(signer, 0)],
				}),
				result("1"),
			],
		},
	],
	[
		"foreign thinking",
		{
			messages: [
				user("One"),
				said("A", { reasoning_details: [thought("elsewhere", 0)] }),
				user("Two"),
				said("B", { reasoning_details: [thought(signer, 1)] }),
				user("Three"),
				said("C", {
					reasoning_details: [
						{
							type: "reasoning.encrypted",
							data: "x",
							format: "openai-responses-v1",
						},
						thought("elsewhere", 0),
						thought(signer, 1, { text: undefined }),
						thought(signer, 2, { signature: undefined }),
						thought(signer, 2, { signature: `${signer}:` }),
					],
				}),
				user("Four"),
			],
			reasoning_effort: "low",
		},
	],
	["json object", { response_format: { type: "json_object" } }],
	["text format", { response_format: { type: "text" } }],
	[
		"schema",
		{
			...schema(
				{
					type: "object",
					description: "An answer.",
					properties: {
						n: { type: "integer", minimum: 1, maximum: 5.5 },
						list: {
							type: "array",
							description: "Some.",
							items: { type: "string", minLength: 1 },
							minItems: 1,
							maxItems: 3,
							uniqueItems: true,
						},
						more: {
							type: "array",
							minItems: 2,
							description: "",
							prefixItems: [{ multipleOf: 2 }, true],
							contains: { const: 1 },
						},
						pick: { anyOf: [{ minimum: 0 }, { $ref: "#/$defs/x" }] },
						minimum: { type: "number" },
					},
					$defs: { x: { exclusiveMinimum: 0, additionalProperties: {} } },
					required: ["n"],
				},
				{ strict: true },
			),
			reasoning_effort: "low",
		},
	],
	[
		"open schema",
		schema({
			type: "object",
			additionalProperties: { minimum: 1 },
			definitions: null,
			minProperties: 1,
		}),
	],
	["schema and effort", { ...schema({ type: "object" }), effort: "low" }],
];

/** Requests this port hands over: TypeScript refuses them, or JavaScript's own oddities show. */
export const refused = [
	[
		"broken arguments",
		{
			messages: [
				user("x"),
				said("", { tool_calls: [call("1", "a", "{")] }),
				result("1"),
			],
		},
	],
	[
		"array arguments",
		{
			messages: [
				user("x"),
				said("", { tool_calls: [call("1", "a", "[]")] }),
				result("1"),
			],
		},
	],
	[
		"half a pair",
		{ messages: [user("x"), calls("1"), result("1", '"\\ud800"')] },
	],
	["too much effort", { verbosity: "low" }],
];

/** A small generator of its own, so that every run makes the same conversations. */
function dice(seed) {
	let state = seed;
	return (sides) => {
		state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
		return (state >> 8) % sides;
	};
}

/** The `index`th random request. */
export function randomRequest(index, signer) {
	const roll = dice(index * 7919 + 13);
	const pick = (list) => list[roll(list.length)];
	const words = () =>
		pick([
			"Hi",
			"One two.",
			quoted,
			" ",
			"",
			"s".repeat(2100),
			"é".repeat(4100),
			LONG,
		]);
	const parts = () =>
		Array.from({ length: 1 + roll(3) }, () =>
			part(
				words(),
				pick([undefined, undefined, undefined, "bare", "5m", "1h"]),
			),
		);
	const content = () => (roll(3) === 0 ? parts() : words());
	const ids = ["a", "b", "c", "a_1", "a_2"];
	const details = () =>
		Array.from({ length: 1 + roll(3) }, (_, at) =>
			pick([
				thought(pick([signer, "elsewhere"]), pick([at, at, at, 1])),
				redacted(signer, at),
			]),
		);
	const messages = [];
	const count = 1 + roll(9);
	while (messages.length < count) {
		const kind = roll(8);
		if (kind < 2) {
			messages.push({
				role: pick(["system", "system", "developer"]),
				content: content(),
			});
		} else if (kind < 4) {
			messages.push(user(content()));
		} else if (kind < 6) {
			messages.push(
				said(content(), roll(3) === 0 ? { reasoning_details: details() } : {}),
			);
		} else {
			const chosen = Array.from({ length: 1 + roll(3) }, () => pick(ids));
			messages.push(
				said(pick([null, "", content()]), {
					tool_calls: chosen.map((id) => call(id)),
					...(roll(3) === 0 && { reasoning_details: details() }),
				}),
			);
			for (const id of chosen) {
				if (roll(5) === 0) {
					messages.push(system(words()));
				}
				if (roll(8) !== 0) {
					messages.push(result(roll(8) === 0 ? pick(ids) : id, content()));
				}
			}
		}
	}
	messages.push(user(content()));
	const request = {
		messages,
		...(roll(3) === 0 && {
			tools: Array.from({ length: 1 + roll(3) }, (_, at) =>
				tool(
					`t${at}`,
					{},
					roll(2) === 0 ? marker(pick([undefined, "5m", "1h"])) : {},
				),
			),
		}),
		...(roll(3) === 0 && {
			reasoning_effort: pick([
				"none",
				"minimal",
				"low",
				"medium",
				"high",
				"max",
			]),
		}),
		...(roll(4) === 0 && { max_tokens: 1 + roll(40_000) }),
		...(roll(4) === 0 && { temperature: roll(20) / 10 }),
		...(roll(4) === 0 && { top_p: (1 + roll(100)) / 100 }),
	};
	const project = {
		cacheMode: pick(["auto", "auto", "auto", "passthrough", "off"]),
		cacheTtl: pick(["5m", "5m", "1h"]),
	};
	return [`random ${index}`, request, project];
}
