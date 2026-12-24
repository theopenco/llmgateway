// What the ported providers answer, replayed by generate.mjs for each of them. A third element names
// the cases the Blood path hands back, by the provider's traits; without one it must serve the case.
const J = JSON.stringify;
const usage = {
	prompt_tokens: 27,
	completion_tokens: 16,
	total_tokens: 43,
	prompt_tokens_details: { cached_tokens: 0 },
	completion_tokens_details: { reasoning_tokens: 0 },
};
const base = { id: "gen-0001", created: 1766500000, model: "upstream/model" };
const completion = (message, over = {}, finish_reason = "stop") =>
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
const thought = "Let me think 😀.\nDone";
const counted = (over) => ({ usage: { ...usage, ...over } });
const always = () => true;

/** One of each for every provider and kind of model. */
export const everyCompletion = [
	["plain", completion(hello)],
	["thinks", completion({ ...hello, reasoning_content: thought })],
];

export const completions = [
	...everyCompletion,
	["reasoning", completion({ ...hello, reasoning: thought })],
	["reasoning first", completion({ reasoning: thought, content: "Hello" })],
	[
		"content last",
		completion({ reasoning_content: thought, content: "Hello" }),
	],
	[
		"both names",
		completion({ ...hello, reasoning_content: "b", reasoning: "a" }),
	],
	[
		"null and text",
		completion({ ...hello, reasoning: null, reasoning_content: "b" }),
	],
	[
		"empty and text",
		completion({ ...hello, reasoning: "", reasoning_content: "b" }),
	],
	["empty reasoning", completion({ ...hello, reasoning_content: "" })],
	[
		"empty both",
		completion({ ...hello, reasoning: "", reasoning_content: "" }),
	],
	[
		"null reasoning",
		completion({ ...hello, reasoning: null, reasoning_content: null }),
	],
	["blank reasoning", completion({ ...hello, reasoning_content: " \n" })],
	["only reasoning", completion({ content: null, reasoning_content: thought })],
	[
		"only reasoning, empty text",
		completion({ content: "", reasoning: thought }),
	],
	["only reasoning, no text key", completion({ reasoning_content: thought })],
	[
		"only reasoning, length",
		completion({ content: null, reasoning: thought }, {}, "length"),
	],
	[
		"only reasoning, no finish",
		completion({ content: null, reasoning_content: thought }, {}, null),
	],
	[
		"reasoning counted",
		completion(
			{ ...hello, reasoning_content: thought },
			counted({ completion_tokens_details: { reasoning_tokens: 9 } }),
		),
	],
	[
		"reasoning counted on top",
		completion(
			{ ...hello, reasoning_content: thought },
			counted({ reasoning_tokens: 9 }),
		),
	],
	[
		"reasoning counted beside",
		completion(
			{ ...hello, reasoning_content: thought },
			counted({
				total_tokens: 52,
				completion_tokens_details: { reasoning_tokens: 9 },
			}),
		),
	],
	[
		"reasoning not counted",
		completion(
			{ ...hello, reasoning_content: thought },
			{ usage: { prompt_tokens: 27, completion_tokens: 16, total_tokens: 43 } },
		),
	],
	[
		"null details",
		completion(
			{ ...hello, reasoning: thought },
			counted({ prompt_tokens_details: null, completion_tokens_details: null }),
		),
	],
	[
		"cached",
		completion(
			hello,
			counted({ prompt_tokens_details: { cached_tokens: 20 } }),
		),
	],
	[
		"no total",
		completion(hello, { usage: { prompt_tokens: 27, completion_tokens: 16 } }),
		(traits) => !traits.sumsTotalTokens,
	],
	["end turn", completion(hello, {}, "end_turn")],
	["length", completion(hello, {}, "length")],
	[
		"priority",
		completion(hello, { service_tier: "priority" }),
		(traits) => traits.readsServiceTier,
	],
	[
		"on demand",
		completion(hello, { service_tier: "on_demand", x_groq: { id: "r" } }),
	],
	[
		"no id",
		completion(hello, { id: undefined }),
		(traits) => traits.rebuildsWithoutId,
	],
	[
		"empty id",
		completion(hello, { id: "" }),
		(traits) => traits.rebuildsWithoutId,
	],
	[
		"fenced json",
		completion({ content: '```json\n{ "a": 1 }\n```' }),
		(traits) => traits.unwrapsJsonFences,
	],
	["fenced code", completion({ content: "```js\n1\n```" })],
	[
		"search results",
		completion(hello, { web_search: [{ link: "https://a.b", title: "t" }] }),
		always,
	],
	[
		"typed chunks",
		completion({
			content: [
				{ type: "thinking", thinking: [{ type: "text", text: "t" }] },
				{ type: "text", text: "a" },
			],
		}),
		always,
	],
	[
		"reasoning details",
		completion({
			...hello,
			reasoning_details: [{ type: "reasoning.text", text: "t" }],
		}),
		always,
	],
];

const chunk = (choices, extra = {}) => ({
	...base,
	object: "chat.completion.chunk",
	choices,
	...extra,
});
const delta = (value, extra = {}, finish_reason = null) =>
	chunk([{ index: 0, delta: value, finish_reason }], extra);
const role = delta({ role: "assistant", content: "" });
const text = [delta({ content: "Hello" }), delta({ content: " there" })];
const thinking = (key = "reasoning_content") => [
	delta({ role: "assistant", content: null, [key]: "Let me " }),
	delta({ content: null, [key]: "think 😀.\n" }),
	delta({ [key]: '"Done"' }),
];
const end = (reason, extra) => delta({}, extra, reason);
const counts = (value = usage) => chunk([], { usage: value });
const sse = (...events) =>
	events
		.flat()
		.map((event) => `data: ${typeof event === "string" ? event : J(event)}\n\n`)
		.join("");
const tail = [end("stop"), counts(), "[DONE]"];

/** One of each for every provider and kind of model. */
export const everyStream = [
	["plain", sse(role, text, tail)],
	["thinks", sse(thinking(), text, tail)],
];

export const streams = [
	...everyStream,
	["no role", sse(text, tail)],
	["null role", sse(delta({ role: null, content: "Hi" }), tail)],
	["reasoning", sse(thinking("reasoning"), text, tail)],
	[
		"both names",
		sse(delta({ reasoning: "a", reasoning_content: "b" }), text, tail),
	],
	[
		"null and text",
		sse(delta({ reasoning: null, reasoning_content: "b" }), text, tail),
	],
	[
		"empty and text",
		sse(delta({ reasoning: "", reasoning_content: "b" }), text, tail),
	],
	[
		"empty names",
		sse(
			delta({ content: "", reasoning: "", reasoning_content: "" }),
			text,
			tail,
		),
	],
	[
		"null names",
		sse(
			[...text, ...text].map((event) =>
				delta({ ...event.choices[0].delta, reasoning_content: null }),
			),
			tail,
		),
	],
	[
		"together",
		sse(
			delta({ content: "Hel", reasoning_content: "hm" }),
			delta({ reasoning: "hm", content: "lo" }),
			tail,
		),
	],
	["reasoning after text", sse(role, text, thinking(), text, tail)],
	["reasoning alone", sse(thinking(), tail)],
	["reasoning alone by the other name", sse(thinking("reasoning"), tail)],
	[
		"reasoning alone, length",
		sse(thinking(), end("length"), counts(), "[DONE]"),
	],
	[
		"reasoning alone, uncounted",
		sse(thinking("reasoning"), end("stop"), "[DONE]"),
	],
	[
		"reasoning with the finish",
		sse(
			role,
			text,
			delta({ reasoning_content: "late" }, {}, "stop"),
			counts(),
			"[DONE]",
		),
	],
	[
		"empty details",
		sse(delta({ reasoning_content: "a", reasoning_details: null }), text, tail),
	],
	[
		"escapes",
		sse(
			delta({ reasoning_content: 'a"b\\c\nd\u0001 é' }),
			delta({ content: 'a"b\\c\nd' }),
			tail,
		),
	],
	["blank reasoning", sse(delta({ reasoning_content: " " }), text, tail)],
	[
		"reasoning counted",
		sse(
			thinking(),
			text,
			end("stop"),
			counts({ ...usage, completion_tokens_details: { reasoning_tokens: 9 } }),
			"[DONE]",
		),
	],
	[
		"reasoning counted beside",
		sse(
			thinking(),
			text,
			end("stop"),
			counts({ ...usage, total_tokens: 52, reasoning_tokens: 9 }),
			"[DONE]",
		),
	],
	[
		"reasoning count taken back",
		sse(
			thinking(),
			delta({ content: "a" }, { usage: { ...usage, reasoning_tokens: 9 } }),
			end("stop"),
			counts({
				...usage,
				completion_tokens_details: { reasoning_tokens: null },
			}),
			"[DONE]",
		),
	],
	[
		"no details",
		sse(
			thinking(),
			text,
			end("stop"),
			counts({ prompt_tokens: 27, completion_tokens: 16 }),
			"[DONE]",
		),
	],
	[
		"cached",
		sse(
			role,
			text,
			end("stop"),
			counts({ ...usage, prompt_tokens_details: { cached_tokens: 20 } }),
			"[DONE]",
		),
	],
	["no usage", sse(role, text, end("stop"), "[DONE]")],
	["usage with the finish", sse(role, text, end("stop", { usage }), "[DONE]")],
	[
		"usage everywhere",
		sse(
			delta(
				{ role: "assistant", content: "Hello" },
				{ usage: { ...usage, completion_tokens: 1, total_tokens: 28 } },
			),
			delta(
				{ content: " there" },
				{ usage: { ...usage, completion_tokens: 2, total_tokens: 29 } },
			),
			end("stop", { usage }),
			"[DONE]",
		),
	],
	[
		"usage in the choice",
		sse(
			role,
			text,
			chunk([{ index: 0, delta: {}, finish_reason: "stop", usage }]),
			"[DONE]",
		),
	],
	["no done", sse(thinking(), text, end("stop"), counts())],
	["no finish", sse(thinking(), text, counts(), "[DONE]")],
	["end turn", sse(role, text, end("end_turn"), counts(), "[DONE]")],
	["model length", sse(role, text, end("model_length"), counts(), "[DONE]")],
	["sensitive", sse(role, text, end("sensitive"), counts(), "[DONE]")],
	["tool use", sse(role, text, end("tool_use"), counts(), "[DONE]")],
	["unknown finish", sse(role, text, end("weird"), counts(), "[DONE]")],
	["empty finish", sse(delta({ content: "a" }, {}, ""), text, tail)],
	[
		"priority",
		sse(
			[role, text, tail]
				.flat()
				.map((event) =>
					typeof event === "string"
						? event
						: { ...event, service_tier: "priority" },
				),
		),
		(traits) => traits.readsServiceTier,
	],
	[
		"no id",
		sse(
			[role, text, tail]
				.flat()
				.map((event) =>
					typeof event === "string"
						? event
						: { ...event, id: undefined, created: undefined },
				),
		),
	],
	[
		"search results",
		sse(
			{ ...role, web_search: [{ link: "https://a.b", title: "t" }] },
			text,
			tail,
		),
		always,
	],
	[
		"typed chunks",
		sse(delta({ content: [{ type: "text", text: "a" }] }), text, tail),
		always,
	],
	[
		"reasoning details",
		sse(
			delta({ reasoning_details: [{ type: "reasoning.text", text: "t" }] }),
			text,
			tail,
		),
		always,
	],
];
