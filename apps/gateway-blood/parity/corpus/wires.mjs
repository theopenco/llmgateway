// format/*, params/*, tools/* and filtered/*: what a request can ask and how a provider can answer, over every API
// the providers speak.
import { completion, reply, stream } from "../lib/answers.mjs";
import {
	casesWith,
	CLOCK,
	HELLO,
	say,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import {
	fail,
	failInside,
	REASONING,
	sayNothing,
	speak,
	TEXT,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

// Nothing here changes what is cached, and the routes run on filled caches.
const { chat, both } = casesWith({ env: "all", coldOnly: true });

/** The first route of a provider that has everything asked for here, or the most of it. */
function routeOf(provider, matches = () => true) {
	const fitting = textRoutes.filter(
		(route) => route.provider === provider && matches(route.mapping),
	);
	const score = ({ mapping: { tools, reasoning, jsonOutputSchema } }) =>
		Number(Boolean(tools)) * 2 +
		Number(Boolean(reasoning)) * 2 +
		Number(Boolean(jsonOutputSchema));
	const [best] = fitting.sort((a, b) => score(b) - score(a));
	if (!best) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${provider}/${best.model.id}`;
}

const takesTools = (name) =>
	textRoutes.some(
		({ provider, model, mapping }) =>
			mapping.tools && `${provider}/${model.id}` === name,
	);

/** One route per API, and one per host that words the same API in its own way. */
const APIS = {
	anthropic: routeOf("anthropic"),
	"vertex-anthropic": routeOf("vertex-anthropic"),
	google: routeOf("google-ai-studio"),
	vertex: routeOf("google-vertex"),
	responses: routeOf("openai", (mapping) => mapping.supportsResponsesApi),
	converse: routeOf("aws-bedrock", (mapping) => !mapping.apiFormat),
	"bedrock-messages": routeOf(
		"aws-bedrock",
		(mapping) => mapping.apiFormat === "anthropic-messages",
	),
	chat: routeOf("novita"),
};
const DIALECTS = {
	mistral: routeOf("mistral"),
	deepseek: routeOf("deepseek"),
	xai: routeOf("xai"),
	groq: routeOf("groq"),
	alibaba: routeOf("alibaba"),
	zai: routeOf("zai"),
	moonshot: routeOf("moonshot"),
	perplexity: routeOf("perplexity"),
	sakana: routeOf("sakana"),
};

// Answers --------------------------------------------------------------------------------------

const thinking = { reasoning: REASONING };
const ANSWERS = {
	text: speak(),
	thoughts: speak(thinking),
	"thoughts-and-tools": speak({ ...thinking, tools: TOOL_CALLS }),
	"only-tools": speak({ text: [], tools: TOOL_CALLS }),
	"no-cache": speak({ usage: { cacheRead: 0, cacheWrite: 0 } }),
	"cut-by-length": speak({ finish: "length" }),
	filtered: speak({ finish: "filter" }),
	"no-usage": speak({ usage: null }),
	silent: sayNothing(),
	// Half a surrogate pair, as a provider sends that cuts its text by UTF-16 units.
	"half-characters": speak({
		text: ["cut \ud83d", "\ude00 and \ud83d", "off"],
	}),
};
for (const [api, model] of Object.entries({ ...APIS, ...DIALECTS })) {
	for (const [name, upstream] of Object.entries(ANSWERS)) {
		const usesTools = name.includes("tools");
		// The dialects differ from their API in usage and reasoning only.
		const matters = api in APIS || /thoughts|cache/.test(name);
		if (matters && (!usesTools || takesTools(model))) {
			const tools = usesTools ? [WEATHER, CLOCK] : undefined;
			both(`format/${api}/${name}`, { model, tools }, { upstream });
		}
	}
}
const rich = { reasoning: REASONING, tools: TOOL_CALLS };
for (const [api, model] of Object.entries(APIS)) {
	const streamed = (name, upstream, options) =>
		chat(
			`format/${api}/stream-${name}`,
			{ model, stream: true, tools: [WEATHER, CLOCK] },
			{ upstream, ...options },
		);
	streamed("split-every-7-bytes", speak(rich, { size: 7 }));
	streamed("split-every-byte", speak({ text: ["é", "👍"] }, { size: 1 }));
	streamed("split-and-slow", speak(rich, { size: 333, gapMs: 12 }));
	streamed("cut-in-the-middle", speak(rich, { cutAfter: 900 }));
	streamed(
		"error-in-the-middle",
		speak(
			{ text: TEXT },
			{ breakWith: { after: 5, status: 529, message: "Overloaded" } },
		),
	);
	streamed("nothing-at-all", stream(""));
	for (const status of [400, 429, 500]) {
		both(
			`format/${api}/error-${status}`,
			{ model },
			{ upstream: fail(status, `The model says ${status}.`) },
		);
	}
	both(
		`format/${api}/error-in-200`,
		{ model },
		{ upstream: failInside(500, "Internal error encountered.") },
	);
}

// A provider whose name is kept: nothing it says about itself may reach the client.
const hidden = routeOf("quartz");
for (const [name, upstream] of Object.entries({
	"cut-mid-event": speak({ text: TEXT }, { cutAfter: 900 }),
	"error-in-the-middle": speak(
		{ text: TEXT },
		{ breakWith: { after: 5, status: 529, message: "Quartz is overloaded" } },
	),
	"nothing-at-all": stream(""),
})) {
	chat(`hidden/stream-${name}`, { model: hidden, stream: true }, { upstream });
}
both(
	"hidden/error-500",
	{ model: hidden },
	{ upstream: fail(500, "Quartz says 500.") },
);
both(
	"hidden/error-in-200",
	{ model: hidden },
	{ upstream: failInside(500, "Quartz broke down.") },
);

// Sources nobody asked for: they are billed as one search, at the price of the model.
for (const provider of ["zai", "deepseek", "alibaba", "groq"]) {
	const cited = completion({
		message: {
			annotations: ["https://a.example/", "https://b.example/"].map((url) => ({
				type: "url_citation",
				url_citation: { url, title: "A source", start_index: 0, end_index: 5 },
			})),
		},
	});
	chat(
		`cited/${provider}`,
		{ model: DIALECTS[provider] },
		{ upstream: reply(cited) },
	);
}

// What only some answers have ------------------------------------------------------------------

both(
	"format/google/tier-in-a-header",
	{ model: APIS.google },
	{ upstream: speak({}, { headers: { "x-gemini-service-tier": "priority" } }) },
);

const sse = (list) =>
	stream(list.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
const candidate = (text, more = {}) => ({
	candidates: [
		{ index: 0, content: { role: "model", parts: [{ text }] }, ...more },
	],
});
chat(
	"format/google/stream-without-sources",
	{ model: APIS.google, stream: true },
	{
		upstream: sse([
			candidate("Hello"),
			{
				...candidate(" world", { finishReason: "STOP", groundingMetadata: {} }),
				usageMetadata: {
					promptTokenCount: 13,
					candidatesTokenCount: 5,
					totalTokenCount: 18,
				},
			},
		]),
	},
);
chat(
	"format/responses/stream-usage-beside",
	{ model: APIS.responses, stream: true },
	{
		upstream: sse([
			{ type: "response.output_text.delta", delta: "Hello" },
			{
				type: "response.completed",
				response: { status: "completed", output: [] },
				usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
			},
		]),
	},
);
for (const depth of [129, 300]) {
	const text = `${"[".repeat(depth)}1${"]".repeat(depth)}`;
	chat(
		`format/anthropic/json-${depth}-deep`,
		{
			model: APIS.anthropic,
			...say("Answer in JSON."),
			response_format: { type: "json_object" },
		},
		{ upstream: speak({ text: [text] }) },
	);
}

// Parameters -----------------------------------------------------------------------------------

const SCHEMA = {
	name: "answer",
	strict: true,
	schema: {
		type: "object",
		properties: {
			city: { type: "string" },
			degrees: { type: ["number", "null"] },
			tags: { type: "array", items: { $ref: "#/$defs/tag" } },
		},
		required: ["city", "degrees", "tags"],
		additionalProperties: false,
		$defs: { tag: { type: "string", enum: ["warm", "cold"] } },
	},
};
const JSON_ANSWER = speak({
	text: ['{"city":', ' "Zürich", ', '"degrees": 21.0, "tags": ["warm"]}'],
});
const inJson = say("Answer in JSON.");
/** name: [fields of the request, options of the case] */
const PARAMETERS = {
	"reasoning_effort=none": [{ reasoning_effort: "none" }],
	"reasoning_effort=minimal": [{ reasoning_effort: "minimal" }],
	"reasoning_effort=low": [{ reasoning_effort: "low" }],
	"reasoning_effort=high": [{ reasoning_effort: "high" }],
	"reasoning_effort=xhigh": [{ reasoning_effort: "xhigh" }],
	"reasoning_effort=max": [{ reasoning_effort: "max" }],
	"reasoning_effort=high-small-max_tokens": [
		{ reasoning_effort: "high", max_tokens: 700 },
	],
	"reasoning=effort": [{ reasoning: { effort: "medium" } }],
	"reasoning=max_tokens": [{ reasoning: { max_tokens: 2048 } }],
	"response_format=json_object": [
		{ ...inJson, response_format: { type: "json_object" } },
		{ upstream: JSON_ANSWER },
	],
	"response_format=json_schema": [
		{
			...inJson,
			response_format: { type: "json_schema", json_schema: SCHEMA },
		},
		{ upstream: JSON_ANSWER },
	],
	"response_format=json_schema-stream": [
		{
			...inJson,
			stream: true,
			response_format: { type: "json_schema", json_schema: SCHEMA },
		},
		{ upstream: JSON_ANSWER },
	],
	"response_format=json_object-broken": [
		{ ...inJson, response_format: { type: "json_object" } },
		{
			upstream: speak({ text: ["```json\n", '{"city": "Zür', "ich\n```"] }),
		},
	],
	"response_format=text": [{ response_format: { type: "text" } }],
	"stop=one": [{ stop: "END" }],
	"stop=several": [{ stop: ["\n\n", "END", "·"] }],
	"seed=42": [{ seed: 42 }],
	"verbosity=low": [{ verbosity: "low" }],
	"user=named": [{ user: "customer-42" }],
	"sampling=all": [
		{
			temperature: 0.3,
			top_p: 0.8,
			frequency_penalty: 0.1,
			presence_penalty: -0.1,
			max_tokens: 200,
		},
	],
	"sampling=hot": [{ temperature: 1.7 }],
	"max_completion_tokens=300": [{ max_completion_tokens: 300 }],
	"prompt_cache_key=named": [{ prompt_cache_key: "conversation-1" }],
	"service_tier=flex": [{ service_tier: "flex" }],
	"service_tier=priority": [{ service_tier: "priority" }],
};
for (const [parameter, [body, options]] of Object.entries(PARAMETERS)) {
	for (const [api, model] of Object.entries(APIS)) {
		chat(
			`params/${parameter}/${api}`,
			{ model, ...body },
			{ upstream: speak(), ...options },
		);
	}
}
const CACHED = {
	type: "text",
	text: "A long and stable preamble. ".repeat(400),
	cache_control: { type: "ephemeral" },
};
for (const [api, model] of Object.entries(APIS)) {
	const upstream = speak();
	chat(
		`params/cache_control/${api}`,
		{ model, messages: [{ role: "system", content: [CACHED] }, HELLO] },
		{ upstream },
	);
	chat(
		`params/cache_control=1h/${api}`,
		{
			model,
			messages: [
				SYSTEM,
				{
					role: "user",
					content: [
						{ ...CACHED, cache_control: { type: "ephemeral", ttl: "1h" } },
						{ type: "text", text: "Go on." },
					],
				},
			],
		},
		{ upstream },
	);
	chat(
		`params/long-system/${api}`,
		{
			model,
			messages: [{ role: "system", content: CACHED.text }, SYSTEM, HELLO],
		},
		{ upstream },
	);
	chat(
		`params/roles/${api}`,
		{
			model,
			messages: [
				HELLO,
				HELLO,
				{ role: "assistant", content: "Hi." },
				{ role: "assistant", content: "Hello again." },
				{ role: "system", content: "Now be verbose." },
				{ role: "developer", content: "And polite." },
				HELLO,
			],
		},
		{ upstream },
	);
	chat(
		`params/last-is-assistant/${api}`,
		{ model, messages: [HELLO, { role: "assistant", content: "Hel" }] },
		{ upstream },
	);
}

// Tools ----------------------------------------------------------------------------------------

const called = TOOL_CALLS.map(({ id, name, input }) => ({
	id: `call_${id}`,
	type: "function",
	function: { name, arguments: JSON.stringify(input) },
}));
const result = (index, content) => ({
	role: "tool",
	tool_call_id: called[index].id,
	content,
});
const calling = { role: "assistant", content: null, tool_calls: called };
const results = [result(0, '{"degrees":21}'), result(1, "12:00")];
const NESTED = {
	type: "function",
	function: {
		name: "get_time",
		description: "Everything a schema can hold",
		strict: true,
		parameters: {
			$schema: "http://json-schema.org/draft-07/schema#",
			type: "object",
			properties: {
				when: {
					anyOf: [{ type: "string", format: "date-time" }, { type: "null" }],
				},
				kind: { type: "string", enum: ["a", "b"], default: "a" },
				list: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						properties: { n: { type: "number", exclusiveMinimum: 0 } },
						patternProperties: { "^x-": { type: "string" } },
					},
				},
				same: { $ref: "#/definitions/node" },
			},
			required: ["when", "kind", "list", "same"],
			additionalProperties: false,
			definitions: { node: { type: "object", properties: {} } },
		},
	},
};
const CONVERSATIONS = {
	offered: {},
	"choice-none": { tool_choice: "none" },
	"choice-required": { tool_choice: "required" },
	"choice-named": {
		tool_choice: { type: "function", function: { name: "get_time" } },
	},
	"not-parallel": { parallel_tool_calls: false },
	"rich-schema": { tools: [NESTED] },
	"no-parameters": {
		tools: [{ type: "function", function: { name: "get_time" } }],
	},
	replayed: { messages: [HELLO, calling, ...results] },
	"replayed-with-text": {
		messages: [
			SYSTEM,
			HELLO,
			{ ...calling, content: "Let me look." },
			...results,
			{ role: "assistant", content: "21 degrees at noon." },
			HELLO,
		],
	},
	"replayed-with-thoughts": {
		messages: [
			HELLO,
			{ ...calling, reasoning_content: "I should look both up." },
			...results,
		],
	},
	"replayed-in-parts": {
		messages: [
			HELLO,
			{ ...calling, tool_calls: [called[0]] },
			result(0, [
				{ type: "text", text: "21" },
				{ type: "text", text: " degrees" },
			]),
			{ ...calling, tool_calls: [called[1]] },
			result(1, ""),
		],
	},
	"replayed-without-tools": {
		tools: undefined,
		messages: [HELLO, calling, ...results],
	},
	"replayed-bad-arguments": {
		messages: [
			HELLO,
			{
				...calling,
				tool_calls: [
					{
						...called[0],
						function: { name: "get_weather", arguments: '{"city": ' },
					},
				],
			},
			result(0, "failed"),
		],
	},
	"result-without-call": { messages: [HELLO, results[0]] },
	"call-without-result": { messages: [HELLO, calling, HELLO] },
};
for (const [name, body] of Object.entries(CONVERSATIONS)) {
	for (const [api, model] of Object.entries(APIS)) {
		// Whether the answer is streamed does not depend on the conversation, so every other one is.
		const isStream = name.length % 2 === 0;
		chat(
			`tools/${name}/${api}`,
			{ model, tools: [WEATHER, CLOCK], ...body, stream: isStream },
			{
				upstream: /replayed-with|none/.test(name) ? speak() : speak(rich),
			},
		);
	}
}

// What a content filter's refusal costs, also in a region without a listed price -----------------

const FILTERED = "rejected: content_policy_violation";
for (const model of [
	...Object.values(APIS),
	"alibaba/glm-5",
	"aws-bedrock/mistral-large-2512",
]) {
	both(`filtered/${model}`, { model }, { upstream: fail(400, FILTERED) });
	chat(
		`filtered/${model}/in-the-middle`,
		{ model, stream: true },
		{
			upstream: speak(
				{ text: TEXT },
				{ breakWith: { after: 5, status: 400, message: FILTERED } },
			),
		},
	);
}
