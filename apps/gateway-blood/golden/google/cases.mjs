// What the golden files for Google's API are made from: requests, schemas, answers and streams.
import { createHash } from "node:crypto";

const user = (content) => ({ role: "user", content });
const text = (value, extra) => ({ type: "text", text: value, ...extra });
const signed = (signature) => ({
	extra_content: { google: { thought_signature: signature } },
});
const call = (id, name, args, extra) => ({
	id,
	type: "function",
	function: { name, arguments: args },
	...extra,
});
const sha = (value) => createHash("sha256").update(value).digest("hex");
/** A signed part as the gateway hands it to clients. */
const detail = (signature, index, part, extra) => ({
	type: "reasoning.text",
	format: "google-gemini-v1",
	signature,
	index,
	...extra,
	...(part && { google_part: part }),
});
const answerPart = (offset, value) => ({
	thought: false,
	text_offset: offset,
	text_length: value.length,
	text_hash: sha(value),
});
const thoughtPart = (offset) => ({ thought: true, text_offset: offset });

const weather = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Weather of a city",
		parameters: {
			type: "object",
			properties: {
				city: { type: "string", minLength: 1 },
				unit: { type: "string", enum: ["c", "f"] },
			},
			required: ["city"],
			additionalProperties: false,
		},
		strict: true,
	},
};
const clock = { type: "function", function: { name: "clock" } };
const u = [user("u")];

/** `[name, request without its model, signatures Redis has]` */
export const requests = [
	["plain", { messages: [user('Hello 😀 "quoted" \\ \u2028 \n')] }],
	["stream", { messages: u, stream: true }],
	[
		"system and developer",
		{
			messages: [
				{ role: "system", content: "s" },
				{ role: "developer", content: [text("d")] },
				user("u"),
				{ role: "assistant", content: "a" },
				user([text("one"), text("two")]),
			],
		},
	],
	[
		"turns side by side",
		{
			messages: [
				user("a"),
				user(""),
				{ role: "assistant", content: "x" },
				{ role: "assistant", content: [text("y"), text("")] },
				user("b"),
			],
		},
	],
	[
		"blank answers",
		{
			messages: [
				user("a"),
				{ role: "assistant", content: "" },
				{ role: "assistant", content: " \n" },
				{ role: "assistant", content: null },
				{ role: "assistant", content: [text(" ")] },
				user("b"),
			],
		},
	],
	[
		"sampling",
		{
			messages: u,
			temperature: 0.7,
			max_tokens: 256,
			top_p: 0.95,
			frequency_penalty: 0.5,
			presence_penalty: -0.5,
		},
	],
	["hottest", { messages: u, temperature: 2, top_p: 0, max_tokens: 1 }],
	["stop and seed", { messages: u, stop: "END", seed: 42 }],
	["stops", { messages: u, stop: ["a", "\n", '"b"'], seed: -1 }],
	["no stops", { messages: u, stop: [], user: "someone" }],
	...["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(
		(effort) => [`effort ${effort}`, { messages: u, reasoning_effort: effort }],
	),
	["reasoning object", { messages: u, reasoning: { effort: "low" } }],
	["budget", { messages: u, reasoning: { max_tokens: 2048 } }],
	["json object", { messages: u, response_format: { type: "json_object" } }],
	["text format", { messages: u, response_format: { type: "text" } }],
	[
		"json schema",
		{
			messages: u,
			max_tokens: 9,
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "n",
					strict: true,
					schema: {
						type: "object",
						properties: {
							a: { allOf: [{ $ref: "#/$defs/A" }], description: "wrapped" },
							b: { const: "fixed" },
							c: { anyOf: [{ type: "number" }, { type: "null" }] },
							d: { type: ["integer", "null"], enum: [1, 2] },
						},
						required: ["a"],
						additionalProperties: false,
						$defs: { A: { type: "string", enum: ["x", "y"] } },
					},
				},
			},
		},
	],
	["tools", { messages: u, tools: [weather, clock], tool_choice: "auto" }],
	[
		"parallel tools",
		{ messages: u, tools: [weather], parallel_tool_calls: false, stream: true },
	],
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
		"tools, a schema and thinking off",
		{
			messages: u,
			tools: [clock],
			tool_choice: "required",
			reasoning_effort: "none",
			response_format: { type: "json_object" },
		},
	],
	[
		"tool results",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: null,
					tool_calls: [
						call("1", "get_weather", '{"city":"Bern","n":1.50,"2":0,"1":[]}'),
						call("2", "clock", ""),
					],
				},
				{ role: "tool", tool_call_id: "1", content: "sunny" },
				{ role: "tool", tool_call_id: "2", content: [text("12"), text("30")] },
				{ role: "assistant", content: "It is sunny." },
				user("thanks"),
			],
			tools: [weather, clock],
		},
	],
	[
		"odd tool turns",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: "first",
					tool_calls: [call("1", "clock", "not json")],
				},
				{ role: "tool", tool_call_id: "1", content: "" },
				user("more"),
				{ role: "tool", tool_call_id: "9", content: "lost" },
				{ role: "tool", tool_call_id: "9", name: "named", content: "lost" },
				{
					role: "assistant",
					content: "",
					tool_calls: [call("1", "get_weather", "null")],
				},
				{ role: "tool", tool_call_id: "1", name: "other", content: "again" },
				{
					role: "assistant",
					content: [text("a"), text("b")],
					tool_calls: [call("3", "clock", "[1]"), call("4", "clock", '"x"')],
				},
				{ role: "tool", tool_call_id: "4", content: "r" },
				{ role: "tool", tool_call_id: "3", content: "r" },
			],
		},
	],
	[
		"signatures",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: [text("a", signed("sig-text")), text("b")],
					tool_calls: [
						call("1", "clock", "{}", signed("sig-1")),
						call("2", "clock", "{}"),
					],
				},
				{ role: "tool", tool_call_id: "1", content: "r" },
				{ role: "tool", tool_call_id: "2", content: "r" },
				{
					role: "assistant",
					content: null,
					tool_calls: [call("3", "clock", "{}"), call("4", "clock", "{}")],
				},
				{ role: "tool", tool_call_id: "3", content: "r" },
				{ role: "tool", tool_call_id: "4", content: "r" },
				{
					role: "assistant",
					content: null,
					tool_calls: [call("5", "clock", "{}", { extra_content: {} })],
				},
				{ role: "tool", tool_call_id: "5", content: "r" },
			],
		},
		{ 2: "kept-2", 4: "kept-4", 1: "never asked for" },
	],
	[
		"signed answers",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: "Hello world",
					reasoning: "thinking",
					reasoning_details: [
						detail("s0", 0, thoughtPart(0), { text: "deep thought" }),
						detail("s1", 1, answerPart(0, "Hello ")),
						detail("s2", 2, answerPart(6, "world")),
						detail("s3", 3, answerPart(11, "")),
					],
				},
				user("next"),
				{
					role: "assistant",
					content: "changed",
					reasoning_details: [detail("s4", 0, answerPart(0, "original"))],
				},
				user("next"),
				{
					role: "assistant",
					content: "😀 smile",
					reasoning_details: [
						detail("s5", 0, answerPart(3, "smile")),
						detail("s6", 1),
						detail("s7", 2, null, { google_part: "odd" }),
						{ type: "reasoning.text", text: "unsigned" },
						detail("", 3, answerPart(0, "")),
					],
				},
				user("next"),
			],
		},
	],
	[
		"signed calls",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: "Let me look",
					reasoning_details: [
						detail("s0", 0, thoughtPart(0)),
						detail("s1", 1, answerPart(4, "me")),
					],
					tool_calls: [call("1", "clock", "{}")],
				},
				{ role: "tool", tool_call_id: "1", content: "r" },
				{
					role: "assistant",
					content: null,
					reasoning_details: [detail("s2", 0, thoughtPart(0), { text: "t" })],
				},
				user("u"),
			],
		},
	],
	[
		"signed parts sent back twice",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: [
						text("ab", signed("s1")),
						text("cd"),
						text("", signed("s2")),
					],
					reasoning_details: [
						detail("s1", 0, answerPart(0, "ab")),
						detail("s3", 1, answerPart(2, "c")),
						detail("s2", 2),
						detail("s4", 3, thoughtPart(4), { text: "last" }),
					],
				},
				user("u"),
			],
		},
	],
	[
		"repaired answer",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: '{"a":1}',
					reasoning_details: [
						detail("s1", 0, answerPart(0, '{"a":1}}'), {
							google_response: { original_text: '{"a":1}}', text: '{"a":1}' },
						}),
					],
				},
				user("u"),
			],
		},
	],
	[
		"marks for a cache",
		{
			messages: [
				user([
					text("long", { cache_control: { type: "ephemeral", ttl: "1h" } }),
					text("short"),
				]),
				{
					role: "assistant",
					content: null,
					tool_calls: [call("1", "clock", "{}")],
				},
				{
					role: "tool",
					tool_call_id: "1",
					content: [text("r", { cache_control: { type: "ephemeral" } })],
				},
			],
		},
	],
];

/** Requests only TypeScript can write. */
export const refused = [
	[
		"half a character in the arguments",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: null,
					tool_calls: [call("1", "clock", '{"a":"\\ud83d"}')],
				},
				{ role: "tool", tool_call_id: "1", content: "r" },
			],
		},
	],
	[
		"a signature inside a character",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: "😀",
					reasoning_details: [detail("s", 0, thoughtPart(1), { text: "t" })],
				},
				user("u"),
			],
		},
	],
	[
		"reasoning of another provider",
		{
			messages: [
				user("u"),
				{
					role: "assistant",
					content: "a",
					reasoning_details: [
						{
							type: "reasoning.encrypted",
							format: "openai-responses-v1",
							data: "x",
						},
					],
				},
				user("u"),
			],
		},
	],
];

/** Schemas that meet every branch, besides the random ones. */
export const schemas = [
	{ type: ["string", "null"], pattern: "^a$" },
	{ type: ["null"], description: "nothing" },
	{ type: ["integer", "string"], pattern: "x", format: "int32" },
	{ type: [], title: "t", nullable: false },
	{ const: "a" },
	{ const: null },
	{ const: null, type: "integer" },
	{ const: 3, description: "three" },
	{ const: 1.5 },
	{ const: true, description: "" },
	{ const: { a: 1 } },
	{ const: "", type: "string" },
	{ const: "a", enum: ["b"] },
	{ const: 9007199254740993 },
	{ enum: [1, null, true, "x", 0.1] },
	{ enum: [1, 2], type: "integer", description: "d" },
	{ enum: [{ a: 1 }] },
	{ enum: "no" },
	{ items: [{ type: "string", minLength: 1 }, { type: "number" }] },
	{ items: { type: "array", items: { $ref: "#/$defs/A" } } },
	{ items: true, additionalItems: false },
	{ properties: { examples: { type: "string", examples: ["a"] }, const: {} } },
	{ properties: { 2: { type: "string" }, b: {}, 1: { const: 1 } } },
	{ properties: { a: {} }, required: ["a", "gone", 1] },
	{ properties: { a: {} }, required: ["gone"] },
	{ properties: ["no"], required: ["a"] },
	{ required: ["a"], default: { minLength: 3, $ref: "x" }, example: [1] },
	{ $ref: "#/$defs/A" },
	{ $ref: "#/$defs/A", description: "own", default: "x" },
	{ $ref: "#/$defs/Gone", type: "string" },
	{ $ref: "#/$defs/Tree" },
	{ $ref: "#/$defs/a~1b~0c" },
	{ $ref: "#/$defs/Deep/properties/x" },
	{ $ref: "#/$defs/List/anyOf/1" },
	{ $ref: "https://example.com/a" },
	{ $ref: "#" },
	{ $ref: "" },
	{ allOf: [{ $ref: "#/$defs/A" }], description: "wrapped" },
	{ allOf: [{ type: "string" }, { description: "b" }] },
	{ allOf: [true] },
	{ anyOf: [{ type: "string" }, { type: "null" }], description: "d" },
	{ anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
	{ anyOf: [{ type: "null" }] },
	{ oneOf: [{ const: "a" }, { const: 2 }], const: "c" },
	{ anyOf: [{ type: "object", properties: { a: { $ref: "#/$defs/A" } } }] },
	{ prefixItems: [{ const: 1 }], additionalProperties: { const: "x" } },
	{ const: 5, type: "number" },
	{ const: 5, type: ["string", "integer"] },
	{ const: 5, type: "string" },
	{ const: 5, type: null },
	{ type: "STRING", const: "a", pattern: "a" },
	{ type: "number", enum: [], description: 5 === 6 },
	{ propertyOrdering: ["b", "a"], "~optional": true, "x-y": 1, readOnly: true },
	{ type: "object", properties: {}, minProperties: 1, not: {} },
	true,
	null,
	"text",
];
export const definitions = {
	A: { type: "string", enum: ["x", "y"], title: "A" },
	Tree: {
		type: "object",
		properties: {
			value: { $ref: "#/$defs/A" },
			next: { $ref: "#/$defs/Tree", description: "again" },
		},
	},
	"a/b~c": { type: "integer", const: 1 },
	Deep: { properties: { x: { type: ["null", "boolean"] } } },
	List: { anyOf: [{ type: "null" }, { type: "string", format: "date" }] },
};

/** A schema of random keywords, the same every time for the same draws. */
export function randomSchema(draw, depth = 0) {
	const pick = (list) => list[Math.floor(draw() * list.length)];
	const maybe = (chance) => draw() < chance;
	const inner = () => (depth > 2 ? {} : randomSchema(draw, depth + 1));
	const types = ["string", "integer", "number", "boolean", "object", "array"];
	const schema = {};
	const keywords = {
		type: () =>
			maybe(0.3)
				? [pick([...types, "null"]), pick([...types, "null"])]
				: pick(types),
		description: () => pick(["d", "", "longer text"]),
		title: () => "t",
		format: () => pick(["date", ""]),
		nullable: () => maybe(0.5),
		enum: () => pick([["a", "b"], [1, 2], [true, null], []]),
		const: () => pick(["a", "", 1, 2.5, true, null]),
		pattern: () => pick(["^a", 5]),
		properties: () =>
			Object.fromEntries(
				["a", "b", "10", "type"]
					.filter(() => maybe(0.5))
					.map((name) => [name, inner()]),
			),
		required: () => pick([["a"], ["b", "z"], []]),
		items: () => (maybe(0.2) ? [inner()] : inner()),
		anyOf: () =>
			maybe(0.5) ? [inner(), { type: "null" }] : [inner(), inner()],
		oneOf: () => [inner()],
		allOf: () => (maybe(0.6) ? [inner()] : [inner(), inner()]),
		$ref: () =>
			pick(["#/$defs/A", "#/$defs/Tree", "#/$defs/Deep", "#/$defs/List"]),
		default: () => pick([{ a: { minLength: 1 } }, null, 0]),
		minimum: () => 1,
		additionalProperties: () => (maybe(0.5) ? false : inner()),
	};
	for (const name of Object.keys(keywords).sort(() => draw() - 0.5)) {
		if (maybe(name === "type" ? 0.6 : 0.16)) {
			schema[name] = keywords[name]();
		}
	}
	return schema;
}

const usage = (over) => ({
	usageMetadata: {
		promptTokenCount: 12,
		candidatesTokenCount: 5,
		totalTokenCount: 17,
		promptTokensDetails: [{ modality: "TEXT", tokenCount: 12 }],
		...over,
	},
});
const answer = (parts, over = {}, counts = {}) => ({
	candidates: [
		{
			content: { parts, role: "model" },
			finishReason: "STOP",
			index: 0,
			...over,
		},
	],
	...usage(counts),
	modelVersion: "gemini",
	responseId: "resp-1",
});
const fn = (name, args, extra) => ({ functionCall: { name, args }, ...extra });
const REASONS = [
	...["MAX_TOKENS", "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT"],
	...["SPII", "LANGUAGE", "OTHER", "MALFORMED_FUNCTION_CALL"],
	...["UNEXPECTED_TOOL_CALL", "FINISH_REASON_UNSPECIFIED"],
];

/** `[name, whole answer]` */
export const answers = [
	["text", answer([{ text: 'Hi there 😀 "q" \u2028' }])],
	["several parts", answer([{ text: "a" }, { text: "" }, { text: "b" }])],
	[
		"thoughts",
		answer(
			[{ text: "hm", thought: true }, { text: "yes" }],
			{},
			{ thoughtsTokenCount: 7, totalTokenCount: 24 },
		),
	],
	[
		"thoughts counted among the candidates",
		answer(
			[{ text: "hm", thought: true }, { text: "yes" }],
			{},
			{ candidatesTokenCount: 9, thoughtsTokenCount: 7, totalTokenCount: 21 },
		),
	],
	[
		"thoughts uncounted",
		answer([{ text: "hm hm hm hm", thought: true }, { text: "yes" }]),
	],
	[
		"thoughts alone",
		answer(
			[{ text: "hm", thought: true }],
			{ finishReason: "MAX_TOKENS" },
			{ candidatesTokenCount: undefined, thoughtsTokenCount: 7 },
		),
	],
	[
		"cached",
		answer(
			[{ text: "a" }],
			{},
			{
				promptTokenCount: 5000,
				cachedContentTokenCount: 4096,
				totalTokenCount: 5005,
				cacheTokensDetails: [{ modality: "TEXT", tokenCount: 4096 }],
			},
		),
	],
	[
		"signed text",
		answer([
			{ text: "hm", thought: true, thoughtSignature: "s0" },
			{ text: "Hello 😀" },
			{ text: " world", thoughtSignature: "s1" },
			{ text: "", thoughtSignature: "s2" },
			{ thought_signature: "s3" },
		]),
	],
	["call", answer([fn("get_weather", { city: "Bern", n: 1.5 })])],
	[
		"signed calls",
		answer([
			{ text: "Let me look." },
			fn("get_weather", { city: "Bern" }, { thoughtSignature: "sig-1" }),
			fn("clock", undefined),
			fn("clock", {}, { thought_signature: "snake" }),
			fn("clock", { a: null }, { thoughtSignature: "sig-1" }),
		]),
	],
	[
		"no candidates tokens",
		answer([{ text: "twelve chars" }], {}, { candidatesTokenCount: undefined }),
	],
	[
		"zero tokens",
		answer(
			[{ text: "twelve chars" }],
			{},
			{ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
		),
	],
	[
		"no usage",
		{ ...answer([{ text: "twelve chars" }]), usageMetadata: undefined },
	],
	[
		"tool use tokens",
		answer(
			[{ text: "a" }],
			{},
			{ toolUsePromptTokenCount: 30, totalTokenCount: 47 },
		),
	],
	["no finish reason", answer([{ text: "a" }], { finishReason: undefined })],
	[
		"no index",
		answer([{ text: "a" }], { index: undefined, avgLogprobs: -0.1 }),
	],
	...REASONS.map((reason) => [
		`reason ${reason}`,
		answer([{ text: "cut" }], { finishReason: reason }),
	]),
	[
		"filtered without text",
		answer(
			[],
			{ finishReason: "SAFETY", content: undefined },
			{ candidatesTokenCount: undefined, totalTokenCount: 12 },
		),
	],
	[
		"prompt blocked",
		{
			promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
			...usage({ candidatesTokenCount: undefined, totalTokenCount: 12 }),
		},
	],
	[
		"prompt blocked for another reason",
		{
			promptFeedback: { blockReason: "OTHER" },
			...usage({ candidatesTokenCount: undefined }),
		},
	],
	["nothing", answer([], {}, { candidatesTokenCount: undefined })],
	[
		"empty text",
		answer(
			[{ text: "" }],
			{},
			{ candidatesTokenCount: 0, totalTokenCount: 12 },
		),
	],
	[
		"no candidates",
		{ candidates: [], ...usage({ candidatesTokenCount: undefined }) },
	],
	["code", answer([{ text: "a" }, { executableCode: { code: "1" } }])],
	[
		"standard traffic",
		answer(
			[{ text: "a" }],
			{},
			{ trafficType: "ON_DEMAND", serviceTier: "standard" },
		),
	],
];

const event = (value) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const chunk = (parts, over = {}, counts = {}) =>
	answer(parts, { finishReason: undefined, ...over }, counts);

const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const image = (data = PIXEL, extra = {}, mimeType = "image/png") => ({
	inlineData: { mimeType, data },
	...extra,
});
/** The counts of an answer with an image, as Google tells them apart. */
const imageUsage = (tokens = 1290, over = {}) => ({
	candidatesTokenCount: tokens + 5,
	totalTokenCount: tokens + 17,
	candidatesTokensDetails: [
		{ modality: "TEXT", tokenCount: 5 },
		{ modality: "IMAGE", tokenCount: tokens },
	],
	...over,
});
const uncounted = { usageMetadata: undefined };

/** `[name, whole answer]` of models that answer with images. */
export const imageAnswers = [
	["image", answer([image()], {}, imageUsage())],
	[
		"image between texts",
		answer([{ text: "Here: " }, image(), { text: " 😀" }], {}, imageUsage()),
	],
	[
		"several images",
		answer([image(), image("AAAA", {}, "image/jpeg"), image("AAA=")]),
	],
	[
		"thought image",
		answer(
			[
				{ text: "hm", thought: true },
				image("AAAA", { thought: true }),
				image(),
			],
			{},
			imageUsage(1120, { thoughtsTokenCount: 30, totalTokenCount: 1167 }),
		),
	],
	["thought image alone", answer([image("AAAA", { thought: true })])],
	[
		"signed image",
		answer(
			[{ text: "a" }, image(PIXEL, { thoughtSignature: "c2ln" })],
			{},
			imageUsage(),
		),
	],
	["image without counts", { ...answer([image()]), ...uncounted }],
	[
		"text and image without counts",
		{ ...answer([{ text: "Look at this" }, image()]), ...uncounted },
	],
	[
		"image without candidate counts",
		answer(
			[{ text: "Look at this" }, image()],
			{},
			{ candidatesTokenCount: undefined, totalTokenCount: 12 },
		),
	],
	["blank text and image", answer([{ text: " " }, image()])],
	["image without a type", answer([{ inlineData: { data: "AAAA" } }])],
	[
		"image of no type",
		answer([{ inlineData: { mimeType: null, data: "AAAA" } }]),
	],
	[
		"image that is null",
		answer([{ inlineData: { mimeType: "image/png", data: null } }]),
	],
	["image without data", answer([{ inlineData: { mimeType: "image/png" } }])],
	["empty image", answer([image("")])],
	["escapes in an image", answer([image('A\\"\n😀A', {}, 'image/"x"')])],
	["no image", answer([{ text: "I cannot draw that." }])],
	["image refused", answer([], { finishReason: "IMAGE_SAFETY" }, {})],
	["image cut short", answer([image()], { finishReason: "MAX_TOKENS" })],
	[
		"image counted in the prompt",
		answer(
			[image()],
			{},
			imageUsage(1290, {
				promptTokensDetails: [
					{ modality: "TEXT", tokenCount: 4 },
					{ modality: "IMAGE", tokenCount: 8 },
				],
			}),
		),
	],
	[
		"cached image tokens",
		answer(
			[image()],
			{},
			imageUsage(1290, {
				cachedContentTokenCount: 6,
				cacheTokensDetails: [{ modality: "IMAGE", tokenCount: 6 }],
			}),
		),
	],
];

const imageEvents = imageAnswers.map(([name, value]) => [name, event(value)]);
const drawn = event(chunk([image()], {}, imageUsage()));
const last = event(answer([{ text: "Done." }], {}, imageUsage()));
const uncountedEvent = (parts, over) =>
	event({ ...chunk(parts, over), ...uncounted });

/** `[name, events]` of models that answer with images. */
export const imageStreams = [
	["image, then the end", drawn + last],
	[
		"text, image, text",
		event(chunk([{ text: "Here: " }], {}, { candidatesTokenCount: 2 })) +
			drawn +
			last,
	],
	["an image per event", drawn + drawn + drawn + last],
	[
		"images without counts",
		uncountedEvent([{ text: "Look" }]) +
			uncountedEvent([image()]) +
			uncountedEvent([image("AAAA")]) +
			uncountedEvent([], { finishReason: "STOP" }),
	],
	[
		"image without counts",
		uncountedEvent([image()]) + uncountedEvent([], { finishReason: "STOP" }),
	],
	[
		"image without candidate counts",
		event(
			chunk(
				[{ text: "Look" }, image()],
				{},
				{ candidatesTokenCount: undefined, totalTokenCount: 12 },
			),
		) +
			event(
				answer(
					[],
					{},
					{ candidatesTokenCount: undefined, totalTokenCount: 12 },
				),
			),
	],
	["cut after an image", drawn],
	["cut in an image", drawn + drawn.slice(0, 180)],
	["cut in the first image", drawn.slice(0, 180)],
	[
		"an error after an image",
		drawn +
			event({
				error: { code: 503, message: "overloaded", status: "UNAVAILABLE" },
			}),
	],
	["end marker after an image", `${drawn}${last}data: [DONE]\n\n`],
	["end marker without a reason", `${drawn}data: [DONE]\n\n`],
	...imageEvents,
];

/** `[name, events]` */
export const streams = [
	[
		"text",
		[
			chunk(
				[{ text: "Hi" }],
				{},
				{ candidatesTokenCount: 1, totalTokenCount: 13 },
			),
			chunk(
				[{ text: " there 😀" }],
				{},
				{ candidatesTokenCount: 3, totalTokenCount: 15 },
			),
			answer([{ text: "." }]),
		],
	],
	[
		"thoughts",
		[
			chunk(
				[{ text: "hm", thought: true }],
				{},
				{
					candidatesTokenCount: undefined,
					thoughtsTokenCount: 4,
					totalTokenCount: 16,
				},
			),
			chunk(
				[{ text: "still", thought: true }],
				{},
				{
					candidatesTokenCount: undefined,
					thoughtsTokenCount: 6,
					totalTokenCount: 18,
				},
			),
			chunk(
				[{ text: "Yes, of course." }],
				{},
				{
					candidatesTokenCount: undefined,
					thoughtsTokenCount: 6,
					totalTokenCount: 18,
				},
			),
			answer(
				[{ text: " Bye", thoughtSignature: "s1" }],
				{},
				{
					thoughtsTokenCount: 6,
					totalTokenCount: 23,
					cachedContentTokenCount: 4,
				},
			),
		],
	],
	[
		"signed parts",
		[
			chunk([
				{ text: "a", thought: true, thoughtSignature: "s0" },
				{ text: "😀b" },
			]),
			chunk([
				{ text: "c", thoughtSignature: "s1" },
				{ thoughtSignature: "s2", text: "" },
			]),
			answer([{ text: "", thoughtSignature: "s3" }]),
		],
	],
	[
		"calls",
		[
			chunk([{ text: "Let me look." }]),
			chunk([
				fn("get_weather", { city: "Bern" }, { thoughtSignature: "sig-1" }),
				fn("clock", {}),
			]),
			chunk([fn("other", undefined, { thought_signature: "snake" })]),
			answer([{ text: "" }]),
		],
	],
	[
		"call at the end",
		[
			answer([
				fn("get_weather", { a: [1, { b: "\n" }] }, { thoughtSignature: "sig" }),
			]),
		],
	],
	[
		"usage at the end",
		[
			{ ...answer([{ text: "a" }]), usageMetadata: undefined },
			{ ...usage({}), modelVersion: "gemini", responseId: "resp-1" },
		],
	],
	[
		"no usage",
		[
			{
				...answer([{ text: "twelve chars" }]),
				usageMetadata: undefined,
				responseId: undefined,
			},
		],
	],
	[
		"zero tokens",
		[
			answer(
				[{ text: "twelve chars" }],
				{},
				{ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
			),
		],
	],
	[
		"text after the end",
		[
			{ ...answer([{ text: "a" }]), usageMetadata: undefined },
			{ ...chunk([{ text: "bcdefghijklmnop" }]), usageMetadata: undefined },
		],
	],
	[
		"empty reason",
		[chunk([{ text: "a" }], { finishReason: "" }), answer([{ text: "b" }])],
	],
	[
		"null reason",
		[chunk([{ text: "a" }], { finishReason: null }), answer([{ text: "b" }])],
	],
	[
		"nothing in between",
		[
			chunk([{ text: "a" }]),
			chunk([], { content: { role: "model" } }),
			chunk([{ executableCode: { code: "1" } }]),
			{ candidates: [], modelVersion: "gemini" },
			answer([], { content: undefined }),
		],
	],
	[
		"other index",
		[
			chunk([{ text: "a" }], { index: 2 }),
			answer([{ text: "b" }], { index: undefined }),
		],
	],
	...REASONS.map((reason) => [
		`reason ${reason}`,
		[
			chunk([{ text: "cut" }]),
			answer([], { finishReason: reason, content: undefined }),
		],
	]),
	[
		"filtered without text",
		[
			answer(
				[],
				{ finishReason: "SAFETY", content: undefined },
				{ candidatesTokenCount: undefined, totalTokenCount: 12 },
			),
		],
	],
	[
		"prompt blocked",
		[
			{
				promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
				...usage({ candidatesTokenCount: undefined, totalTokenCount: 12 }),
			},
		],
	],
	[
		"blocked with a candidate",
		[{ ...answer([{ text: "a" }]), promptFeedback: { blockReason: "SAFETY" } }],
	],
	[
		"tool use tokens",
		[
			answer(
				[{ text: "a" }],
				{},
				{ toolUsePromptTokenCount: 30, totalTokenCount: 47 },
			),
		],
	],
	[
		"thoughts counted among the candidates",
		[
			answer(
				[{ text: "hm", thought: true }, { text: "yes" }],
				{},
				{ candidatesTokenCount: 9, thoughtsTokenCount: 7, totalTokenCount: 21 },
			),
		],
	],
	[
		"standard traffic",
		[
			answer(
				[{ text: "a" }],
				{},
				{ trafficType: "ON_DEMAND", serviceTier: "standard" },
			),
		],
	],
	[
		"an error in the middle",
		[
			chunk([{ text: "a" }]),
			{ error: { code: 503, message: "overloaded", status: "UNAVAILABLE" } },
			chunk([{ text: "b" }]),
		],
	],
	["cut short", [chunk([{ text: "a" }]), chunk([fn("clock", { a: 1 })])]],
	["empty candidates", [{ candidates: [] }, answer([{ text: "a" }])]],
	["nothing said", [answer([], {}, { candidatesTokenCount: 0 })]],
].map(([name, events]) => [name, events.map(event).join("")]);
