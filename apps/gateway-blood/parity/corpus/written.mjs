// written/*: requests few clients send, over every API: calls and results that do not match, arguments and schemas that
// JavaScript changes, fields only another provider of the model has. The bodies of all providers are compared by the
// golden data of `golden/leftovers`; here is what comes of them: refusals and their rows, and the next provider's turn.
import { casesWith, HELLO, SYSTEM } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

const { call, chat, both } = casesWith({
	env: "all",
	coldOnly: true,
	upstream: speak(),
});

/** A route of a provider with tools, reasoning and schemas, over the API the catalogue has for `format`. */
function routeOf(provider, matches = () => true) {
	const found = textRoutes.find(
		(route) =>
			route.provider === provider &&
			route.mapping.tools &&
			route.mapping.reasoning &&
			matches(route.mapping),
	);
	if (!found) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${provider}/${found.model.id}`;
}

const APIS = {
	anthropic: routeOf("anthropic", (mapping) => mapping.jsonOutputSchema),
	google: routeOf("google-ai-studio", (mapping) => mapping.jsonOutputSchema),
	vertex: routeOf("google-vertex", (mapping) => mapping.jsonOutputSchema),
	responses: routeOf("openai", (mapping) => mapping.supportsResponsesApi),
	converse: routeOf("aws-bedrock", (mapping) => !mapping.apiFormat),
	chat: routeOf("zai", (mapping) => mapping.jsonOutputSchema),
};

const called = (id, args = "{}", name = "f") => ({
	id,
	type: "function",
	function: { name, arguments: args },
});
const calls = (...list) => ({
	role: "assistant",
	content: null,
	tool_calls: list,
});
const result = (id, content = "r") => ({
	role: "tool",
	tool_call_id: id,
	content,
});
const DEEP = `{"a":${"[".repeat(3000)}${"]".repeat(3000)}}`;
const TALKS = {
	"ids-twice": [
		...[HELLO, calls(called("a"), called("a")), result("a"), result("a", "s")],
		...[calls(called("a")), result("a", "t"), HELLO],
	],
	"result-of-nothing": [HELLO, calls(called("a")), result("a"), result("b")],
	"only-a-result": [result("a"), HELLO],
	"call-without-result": [
		...[HELLO, calls(called("a"), called("b")), result("b"), HELLO],
	],
	"system-between": [
		...[HELLO, calls(called("a")), SYSTEM, result("a"), HELLO],
	],
	"broken-arguments": [HELLO, calls(called("a", "{")), result("a")],
	"arguments-that-are-a-list": [HELLO, calls(called("a", "[1]")), result("a")],
	"arguments-with-numbers-as-keys": [
		HELLO,
		calls(called("a", '{"b":1.0,"2":1e2,"1":2,"b":3,"__proto__":{"c":1}}')),
		result("a"),
	],
	"half-a-character-in-arguments": [
		...[HELLO, calls(called("a", '{"a":"\\ud83d"}')), result("a")],
	],
	"deep-arguments": [HELLO, calls(called("a", DEEP)), result("a")],
};
/** Schemas as text, for what does not survive a trip through JavaScript objects. */
const SCHEMAS = {
	keys: '{"type":"object","properties":{"2":{"type":"string"},"b":{"type":"object"},"1":{"type":"string"},"__proto__":{"type":"string"},"b":{"type":"integer","minimum":1}}}',
	groups:
		'{"type":"object","properties":[{"type":"string","format":"date"},5,null],"required":["a"]}',
	types:
		'{"type":"object","properties":{"a":{"type":["string","null"],"enum":["b",null]},"c":{"const":1.50},"d":{"type":"stra\\u00dfe"}}}',
	loop: '{"type":"object","properties":{"a":{"$ref":"#/$defs/n"}},"$defs":{"n":{"type":"object","properties":{"next":{"$ref":"#/$defs/n"}}}}}',
};
const FIELDS = {
	verbosity: { verbosity: "low" },
	budget: { reasoning: { max_tokens: 1500 } },
	"budget-above-the-limit": {
		...{ reasoning: { max_tokens: 2_000_000 }, max_tokens: 900 },
		reasoning_effort: "xhigh",
	},
	"effort-with-a-forced-tool": {
		...{ reasoning_effort: "max", tool_choice: "required" },
		tools: [{ type: "function", function: { name: "f" } }],
	},
	context: { reasoning: { context: "all_turns" } },
};

const withSchema = (model, schema) =>
	JSON.stringify({
		...{ model, messages: [HELLO] },
		tools: [
			{ type: "function", function: { name: "f", parameters: "<schema>" } },
		],
	}).replace('"<schema>"', () => schema);

for (const [api, model] of Object.entries(APIS)) {
	for (const [name, messages] of Object.entries(TALKS)) {
		chat(`written/${api}/${name}`, { model, messages });
	}
	both(`written/${api}/refused-late`, {
		...{ model, messages: TALKS["result-of-nothing"] },
		max_tokens: 900_000,
	});
	for (const [name, schema] of Object.entries(SCHEMAS)) {
		call(`written/${api}/schema-${name}`, { body: withSchema(model, schema) });
	}
	for (const [name, fields] of Object.entries(FIELDS)) {
		chat(`written/${api}/${name}`, { model, ...fields });
	}
}

/** Models several providers have, each in words of its own. */
const SHARED = ["claude-sonnet-4-5", "gpt-5.1", "gemini-3.1-pro-preview"];
for (const model of SHARED) {
	for (const [name, more] of Object.entries({
		...FIELDS,
		"ids-twice": { messages: TALKS["ids-twice"] },
		"result-of-nothing": { messages: TALKS["result-of-nothing"] },
		"broken-arguments": { messages: TALKS["broken-arguments"] },
	})) {
		both(
			`written/next/${model}/${name}`,
			{ model, ...more },
			{ upstream: [fail(500), speak()] },
		);
	}
}
