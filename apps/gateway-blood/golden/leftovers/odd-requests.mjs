/** Requests for `odd.mjs`, as texts: some of what is in them does not survive a trip through JavaScript objects. */
import { named as loads, random as randomLoads } from "../tool-loads.mjs";

const hi = { role: "user", content: "Hi" };
const bye = { role: "user", content: "Bye" };
const system = (content) => ({ role: "system", content });
const call = (id, args = "{}", name = "f") => ({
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
const marked = (text, ttl) => ({
	type: "text",
	text,
	cache_control: { type: "ephemeral", ttl },
});
const thought = (format, signature, more = {}) => ({
	...{ type: "reasoning.text", text: "hm", format, signature },
	...more,
});
const signed = (...list) => ({
	role: "assistant",
	content: null,
	reasoning_details: list,
});
const claude = (place = 0, signer = "aws-bedrock") =>
	thought("anthropic-claude-v1", `${signer}:sig${place}`, {
		block_index: place,
	});

const text = (messages, more = {}) =>
	JSON.stringify({ messages: messages ?? [hi], ...more });

/** A request with the schema `json` in a tool and as the format of the answer. */
const withSchema = (json) => {
	const holder = { type: "function", function: { name: "f", parameters: 0 } };
	const format = {
		type: "json_schema",
		json_schema: { name: "n", schema: 0 },
	};
	const empty = text(undefined, { tools: [holder], response_format: format });
	return empty
		.replace('"parameters":0', () => `"parameters":${json}`)
		.replace('"schema":0', () => `"schema":${json}`);
};
/** The same for a schema of a property. */
const withProperty = (json) =>
	withSchema(`{"type":"object","properties":{"x":${json}}}`);

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const FIELDS = [
	text(undefined, { verbosity: "low" }),
	text(undefined, { verbosity: "high", reasoning_effort: "high" }),
	text(undefined, { reasoning: { context: "all_turns" } }),
	text(undefined, { response_format: { type: "json_object" } }),
	text(undefined, { max_tokens: 5 }),
	text([hi, { role: "assistant", content: "Well" }]),
	...[undefined, ...EFFORTS].flatMap((reasoning_effort) => [
		text(undefined, { reasoning_effort }),
		text(undefined, { reasoning_effort, reasoning: { max_tokens: 1500 } }),
		text(undefined, {
			...{ reasoning_effort, max_tokens: 900 },
			reasoning: { max_tokens: 2_000_000 },
		}),
		text(undefined, {
			...{ reasoning_effort, tool_choice: "required", stream: true },
			tools: [{ type: "function", function: { name: "f" } }],
		}),
	]),
];

const GROUPS = [
	'[{"type":"string","format":"date"},5,null]',
	'"a\u{1f600}b"',
	'""',
	"0",
	"5",
	"true",
	"null",
	"{}",
	'{"2":{"type":"string"},"b":{"type":"object"},"1":{"type":"string"}}',
	'{"__proto__":{"type":"string"},"a":{"type":"string","minLength":1}}',
	'{"a":{"type":"string"},"a":{"type":"object"}}',
	'{"type":{"type":"string","pattern":"x"},"default":{"default":1}}',
];
const PROPERTIES = [
	// Types.
	...['["null"]', '["string","null"]', '["null",5,"integer","string"]', "[]"],
	...['"stra\u00dfe"', '"\u0131\u1f80"', '""', "5", "{}", '["\u00e9"]', "null"],
].map((type) => `{"type":${type},"enum":[1,"a"]}`);
const VALUES = [
	...['"a"', '""', "null", "true", "false", "0", "-0", "7", "1.5", "1e21"],
	...["1e300", "[]", "[1]", "{}", '{"a":1}'],
];
PROPERTIES.push(
	...VALUES.flatMap((value) => [
		`{"const":${value}}`,
		`{"type":"number","const":${value},"description":${value}}`,
		`{"type":"integer","enum":[1,2],"description":${value}}`,
		`{"type":"string","required":${value},"properties":{"a":{}},"default":${value}}`,
	]),
	'{"const":null,"nullable":false}',
	'{"const":"a","enum":null}',
	'{"const":"a","enum":["b"]}',
	'{"const":1,"anyOf":[{"type":"string"},{"type":"null"}]}',
	'{"enum":[1,null,true,1e21,-0,0.1,"a"]}',
	'{"enum":[1,[2]],"type":"string"}',
	'{"enum":"ab"}',
	'{"enum":[]}',
	'{"type":"integer","enum":[1],"description":["a",["b",null,{"c":1}],null]}',
	'{"type":"string","pattern":5,"format":5}',
	'{"type":"INTEGER","pattern":"x"}',
	'{"type":["integer","null"],"pattern":"x"}',
	'{"items":[{"type":"string"},{"type":"number"}],"type":"array"}',
	'{"items":["a"],"type":"array"}',
	'{"items":[],"type":"array"}',
	'{"items":"a\u{1f600}","type":"array"}',
	'{"items":true,"minItems":2,"maxItems":3,"uniqueItems":true,"contains":{"a":[1]}}',
	'{"anyOf":["a\u{1f600}"],"type":"string"}',
	'{"anyOf":[[{"type":"string"}]]}',
	'{"anyOf":[5]}',
	'{"anyOf":[null,{"type":"null"}],"description":"d"}',
	'{"anyOf":[{"type":"null"}]}',
	'{"anyOf":[]}',
	'{"anyOf":"ab","oneOf":[{"type":"string","description":"inner"}],"description":"outer"}',
	'{"anyOf":{"a":1},"allOf":[{"type":"string"}]}',
	'{"allOf":[{"type":"string","minLength":2}],"type":"object"}',
	'{"allOf":["ab"]}',
	'{"allOf":[[1]]}',
	'{"allOf":[null]}',
	'{"allOf":[{"allOf":[{"type":"string"},{}]}]}',
	'{"allOf":[{"type":"string"},{"minLength":1}]}',
	'{"description":" ","type":"object","additionalProperties":{"type":"object"}}',
	'{"description":["a"],"maximum":5,"exclusiveMinimum":null}',
	'{"description":"d","multipleOf":0.1,"minItems":1,"maxContains":1}',
	'{"required":["a","b",5,["a"],null],"properties":{"a":{}}}',
	'{"required":["0","1","5"],"properties":["a","b"]}',
	'{"required":["b"],"properties":{"a":{}},"type":"object"}',
	'{"required":["a"],"properties":"ab"}',
	'{"required":["a"],"properties":null}',
	'{"required":{"a":1},"properties":{"b":{}}}',
	'{"default":{"__proto__":1,"2":1,"1":[{"__proto__":null}]},"example":{"type":["null"]}}',
	'{"contains":{"const":"\\ud83d\\udbf6\\udc00"},"minimum":1,"description":"\\ude00"}',
	'{"uniqueItems":true,"contains":{"\u{10d800}":"\\ude00"},"maximum":2,"enum":["\\ud83d"]}',
	'{"__proto__":{"type":"string"},"type":"object"}',
	'{"__proto__":{"allOf":[{"type":"string"},{"type":"number"}]}}',
	'{"title":{"type":["null"]},"propertyOrdering":["a"],"nullable":{"type":"x"}}',
	'{"definitions":{"a":{"type":"string","format":"x"}},"$defs":["a"]}',
	"[]",
	'[{"type":"string","minimum":1}]',
	'"text"',
	"null",
);

const REFERENCES = [
	"#",
	"#/",
	"#/$defs",
	"#/definitions",
	"#/$defs/a",
	"#/definitions/a",
	"#/$defs/none",
	"#/$defs/list/0",
	"#/$defs/list/01",
	"#/$defs/list",
	"#/$defs/text",
	"#/$defs/a~1b/x~0y",
	"#/$defs/self",
	"#/$defs/__proto__",
	"#/$defs/list/__proto__",
	"#/$defs/a/__proto__",
	"#/$defs/constructor",
	"#/__proto__",
	"#/constructor",
	"#/properties/x",
	"#/properties/other",
	"$defs/a",
	"other.json#/a",
	"",
];
const DEFINITIONS =
	'{"a":{"type":"string","description":"of a"},"list":[{"type":["integer","null"],"const":3}],"text":"t","a/b":{"x~y":{"type":"boolean"}},"self":{"type":"object","properties":{"again":{"$ref":"#/$defs/self","description":"again"}}}}';
const withReference = (ref, key = "$defs") =>
	withSchema(
		`{"type":"object","properties":{"x":{"$ref":${ref},"description":"own","default":{"a":1}},"other":{"$ref":${ref}}},"${key}":${DEFINITIONS}}`,
	);
/** Definitions that each point at the next one `width` times. */
const chain = (length, width) =>
	`{"$ref":"#/$defs/d0","$defs":{${Array.from(
		{ length },
		(_, at) =>
			`"d${at}":{"type":"object","properties":{${Array.from({ length: width }, (_each, place) => `"p${place}":{"$ref":"#/$defs/d${at + 1}"}`).join(",")}}}`,
	).join(",")},"d${length}":{"type":"string"}}}`;

const SCHEMAS = [
	...GROUPS.flatMap((group) => [
		withSchema(`{"type":"object","properties":${group}}`),
		withProperty(`{"properties":${group},"required":["1","a"]}`),
		withSchema(`{"$defs":${group},"definitions":${group},"items":${group}}`),
	]),
	...PROPERTIES.map(withProperty),
	...REFERENCES.map((ref) => withReference(JSON.stringify(ref))),
	withReference('"#/$defs/a"', "definitions"),
	withReference('"#/definitions"', "definitions"),
	withSchema('{"$ref":"#/$defs","type":"object"}'),
	withSchema('{"$ref":"#/$defs/a","type":"object"}'),
	...["5", "0", "true", "[]", '{"a":1}', "null"].map((ref) =>
		withReference(ref),
	),
	withSchema(chain(40, 1)),
	withSchema(chain(8, 2)),
	withSchema('{"__proto__":{"type":"string"},"type":"object"}'),
	withSchema('{"type":null,"properties":null}'),
	withSchema('{"2":1,"1":2,"type":"object"}'),
];

const ARGUMENTS = [
	...["", " \n", "{}", '{"a":1.0}', "null", "5", '"x"', "[1]", "true"],
	...["{bad", '{"a":1', '{"a":1}}', "hello", "{'a':1}", '{"a":\u00a01}'],
	...['{"a":"\\ud83d","\\ude00":["\\udc00x"]}', '{"a":1e999,"b":-0}'],
	...['{"2":1,"1":2,"b":1,"a":2,"b":3,"__proto__":{"x":1}}', '\ufeff{"a":1}'],
	`{"a":${"[".repeat(300)}1${"]".repeat(300)}}`,
	`{"a":${'{"2":1,"1":'.repeat(150)}{}${"}".repeat(150)}}`,
];
const RESULTS = [
	...["", " ", "null", "5", "1e999", "-1e999", "-0", "1.50", "true", " false "],
	...['"x"', '" "', '" y "', '"\\ud83d"', '"\\ud83d\\ude00"', '"open', '"a" b'],
	...['{"a":1}', "[1", "1 2", "\ufeff5", "0x10", "nul", "NaN"],
	...[[{ type: "text", text: "5" }], [marked("a"), marked("b", "1h")], []],
];
const google = (more, signature = "gs") =>
	thought("google-gemini-v1", signature, more);
const place = (offset, length, said) => ({
	google_part: {
		...{ thought: false, text_offset: offset, text_length: length },
		// The hash of what is there; without a right one the signature stays out.
		text_hash: said,
	},
});
const HASHES = {
	// Of the first three units, and of half a character, which is hashed as U+FFFD.
	first: "2594c489f92f9dab0d549664533a349917488bea05b752aff58d0a4d1f3a163e",
	half: "83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097",
	nothing: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
};

/** Half characters, and the last private ones of Unicode, which stand in for halves in Blood. */
const HALVES = [
	...["\u{10d800}", "\ud83d", "\u{10d800}\ud83d", "\ude00\u{10dfff}\udc00"],
	...["\udbf6\udc01\udbf6", "\u{10d83d}\u{10de00}", "\u{10d800}\u{1f600}"],
];
const halved = (half) => {
	const quoted = JSON.stringify({ [half]: [half, "\u{10dc00}"] });
	const texts = [half, JSON.stringify(half), [marked(half)], quoted];
	return [
		[{ role: "user", content: `a${half}` }, bye],
		[hi, calls(call("1", quoted)), result("1"), bye],
		[hi, calls(call("1", `{"a":"${half}"}`)), result("1"), bye],
		...texts.map((text) => [hi, calls(call("1")), result("1", text), bye]),
		...[quoted, `{"a":"${half}\\ud800"}`].map((args) => [
			{ role: "system", content: half },
			...[calls(call("1", args)), result("1", texts[2]), bye],
		]),
		...[
			[place(0, 1, HASHES.half)],
			[place(1, 1, HASHES.half)],
			[place(4, 0, HASHES.nothing)],
			[{ google_part: { thought: true, text_offset: 1 } }],
			[{ google_response: { original_text: `${half}O`, text: `${half}abc` } }],
		].map((list) => [
			hi,
			{
				role: "assistant",
				content: `${half}abc`,
				reasoning_details: list.map((more) => google(more)),
			},
			bye,
		]),
	];
};

const TALKS = [
	...HALVES.flatMap(halved),
	...ARGUMENTS.map((args) => [hi, calls(call("1", args)), result("1"), bye]),
	...RESULTS.map((content) => [
		hi,
		calls(call("1")),
		result("1", content),
		bye,
	]),
	// Ids that come twice.
	[hi, calls(call("1"), call("1"), call("1_2")), result("1"), result("1"), bye],
	[hi, calls(call("1"), call("2")), result("2"), result("1"), result("2"), bye],
	[
		...[hi, calls(call("1")), result("1"), calls(call("1")), result("1")],
		...[calls(call("1_1"), call("1")), result("1"), result("1_1"), bye],
	],
	[hi, calls(call("a"), call("b")), result("c"), result("b"), result("a"), bye],
	[
		hi,
		calls(call("a")),
		result("a"),
		result("x"),
		result("a"),
		hi,
		result("a"),
	],
	[
		...[hi, calls(call("a"), call("b"), call("a"))],
		...[system("S"), result("b", [marked("x")]), system("T"), result("a"), bye],
	],
	[hi, calls(call("a"), call("b")), result("a"), system("S"), bye],
	[hi, calls(call("a")), system("S"), result("a"), result("a"), bye],
	[hi, system(null), bye],
	[hi, { role: "system" }, bye],
	[hi, system(null), calls(call("1", "bad")), result("1")],
	[hi, calls(call("1", "bad"), call("2", "worse")), calls(call("3", "[]"))],
	// Turns that bring only reasoning.
	[hi, signed(claude()), bye],
	[hi, { ...signed(claude()), content: [marked(" ")] }, bye],
	[hi, { ...signed(thought("x", undefined)), content: [marked(" ")] }, bye],
	[
		...[hi, calls(call("a"), call("b")), result("b"), signed(claude())],
		...[result("a"), bye],
	],
	[
		...[hi, calls(call("a")), signed(claude(0, "anthropic")), result("a")],
		{ role: "user", content: "long ".repeat(4000) },
	],
	[
		{ role: "user", content: "long ".repeat(4000) },
		signed(claude()),
		{ role: "user", content: "wide ".repeat(4000) },
	],
	[hi, { ...signed(), content: [marked("a", "1h"), marked(" ")] }, bye],
	[
		hi,
		{ role: "assistant", content: " ", message_items: [{ text: "x" }] },
		bye,
	],
	[
		...[hi, calls(call("a"), call("b")), result("b")],
		{
			...{ role: "assistant", content: [marked(" ")] },
			...{ message_items: [{ text: "x" }], reasoning_details: [claude()] },
		},
		...[result("a"), bye],
	],
	// Signatures Gemini set in the middle of a text.
	...[
		[place(0, 1, HASHES.half)],
		[place(1, 1, HASHES.half)],
		[place(0, 3, HASHES.first), {}],
		[place(3, 0, HASHES.nothing)],
		[{ google_part: { thought: true, text_offset: 1 } }],
		[{ google_part: { thought: true, text_offset: 9 } }, {}],
		[{ google_part: null }, { google_part: 5 }],
		[{ google_response: { original_text: "O", text: "\u{1f600}abc" } }],
	].map((list) => [
		hi,
		{
			role: "assistant",
			content: "\u{1f600}abc",
			reasoning_details: list.map((more) => google(more)),
		},
		bye,
	]),
	[
		hi,
		{
			role: "assistant",
			content: [
				{ type: "text", text: "a" },
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
				},
				{ type: "text", text: "b" },
			],
			reasoning_details: [
				google({ google_part: { thought: true, text_offset: 1 } }),
				google({}),
			],
		},
		bye,
	],
];

/** Tools that messages add on the way. LOADS says how many of those by chance. */
const LOADS = [
	...loads.map(([, request]) => request),
	...Array.from({ length: Number(process.env.LOADS ?? 90) }, (_, index) =>
		randomLoads(index, index % 2 === 0 ? undefined : "anthropic"),
	),
].map((request) => JSON.stringify(request));

/** A request with its private characters written as clients in Python write them. */
const escaped = (json) =>
	json.replace(
		/[\u{10d800}-\u{10dfff}]/gu,
		(whole) =>
			`\\u${whole.charCodeAt(0).toString(16)}\\u${whole.charCodeAt(1).toString(16)}`,
	);

export const REQUESTS = [
	...new Set([
		...FIELDS,
		...SCHEMAS,
		...TALKS.map((talk) => text(talk)),
		...[HALVES[0], HALVES[2]]
			.flatMap(halved)
			.map((talk) => escaped(text(talk))),
		...LOADS,
	]),
];
