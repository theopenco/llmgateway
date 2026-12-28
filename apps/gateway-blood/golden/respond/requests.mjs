// Records the messages, the chat request and the headers TypeScript makes of requests to /v1/responses. The middle of
// the handler is no function of its own, so its compiled text is cut out and run.
import { readFileSync, writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const dist = `${WT}/apps/gateway/dist`;
const { convertResponsesInputToMessages } = await import(
	`${dist}/responses/tools/convert-responses-to-chat.js`
);
const { responsesRequestSchema } = await import(`${dist}/responses/schemas.js`);
const { getClientSafetyIdentifierParams } = await import(
	`${dist}/lib/safety-identifier.js`
);
const { extractAdditionalTools, toResponsesToolCallItem } = await import(
	`${dist}/responses/tools/tool-registry.js`
);
const { internalPrincipalHeaders } = await import(
	`${dist}/lib/internal-principal-headers.js`
);
const { forwardedCustomHeaders } = await import(
	`${dist}/chat/tools/extract-custom-headers.js`
);
const source = readFileSync(`${dist}/responses/responses.js`, "utf8");
function cut(from, to) {
	const start = source.indexOf(from);
	const end = source.indexOf(to, start);
	if (start < 0 || end < 0) {
		throw new Error(`the handler changed: find "${from}" again`);
	}
	return source.slice(start, end);
}
const END = "    const responseModel = (await resolve";
const middle = new Function(
	"req",
	"messages",
	"getClientSafetyIdentifierParams",
	`${cut("    const tools = req.tools\n", END)}\nreturn chatRequest;`,
);
const handle = new Function(
	"req",
	"inputItems",
	"extractAdditionalTools",
	"convertResponsesInputToMessages",
	"getClientSafetyIdentifierParams",
	`${cut("    const additionalTools = extract", END)}\nreturn { chatRequest, toolRegistry };`,
);
const forwardedHeaders = new Function(
	"resolveRequestId",
	"internalApiOriginHeaders",
	"internalPrincipalHeaders",
	"forwardedCustomHeaders",
	`${cut("function forwardedHeaders(c)", "async function requestChatCompletion")}\nreturn forwardedHeaders;`,
)(
	() => "made",
	() => ({}),
	internalPrincipalHeaders,
	forwardedCustomHeaders,
);
const json = (value) => JSON.stringify(value);
let state = 11;
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];
const base64 = (text) => Buffer.from(text, "latin1").toString("base64");

// --- tools added in the input ---
const TOOL_NAMES = ["f", "sh", "a", "b", "ns__f", "ü", ""];
function tree(depth) {
	const type = pick([
		"function",
		"custom",
		depth > 2 ? "function" : "namespace",
		"function",
	]);
	if (type === "namespace") {
		return {
			type,
			name: pick(["ns", "functions", "a", ""]),
			tools: Array.from({ length: random(3) }, () => tree(depth + 1)),
		};
	}
	return {
		type,
		name: pick(TOOL_NAMES),
		...pick([{}, { description: "does it" }]),
		...(type === "function" &&
			pick([{}, { parameters: { type: "object" } }, { strict: true }])),
	};
}
const added = () => ({
	type: "additional_tools",
	...pick([{}, { id: "at_1" }, { role: "developer" }]),
	tools: Array.from({ length: random(3) }, () => tree(0)),
});

// --- messages ---
const signed = {
	type: "reasoning.text",
	format: "google-gemini-v1",
	signature: "s1",
	text: "t",
};
const PARTS = [
	{ type: "input_text", text: "a" },
	{
		type: "input_text",
		text: "",
		prompt_cache_breakpoint: { mode: "explicit" },
	},
	{
		type: "output_text",
		text: "b",
		extra_content: { google: {} },
		annotations: [],
	},
	{ type: "text", text: "c", extra_content: null },
	{ type: "refusal", refusal: "no" },
	{ type: "input_image", image_url: "https://x/y.png", detail: "original" },
	{ type: "input_image", image_url: null, url: "data:u", detail: "low" },
	{ type: "input_file", file_data: "d", filename: "f.pdf", file_id: "" },
	{ type: "input_file", file_id: "file_1", prompt_cache_breakpoint: {} },
	{ type: "image_url", image_url: { url: "u" } },
];
const BROKEN = [
	{ type: "input_image", file_id: "f" },
	{ type: "input_image", image_url: "" },
	{ type: "input_file", file_url: "u" },
];
const ITEMS = [
	() => ({
		type: "message",
		role: pick(["user", "system", "developer"]),
		content: "hi",
	}),
	() => ({
		role: "user",
		content: [pick(PARTS), pick(PARTS)],
		name: pick([undefined, "", "bo"]),
	}),
	() => ({
		type: "message",
		role: "assistant",
		content: pick(["yes", "", null, undefined, [pick(PARTS), pick(PARTS)]]),
		phase: pick([undefined, "commentary", "final_answer"]),
		reasoning_details: pick([
			undefined,
			[],
			[signed],
			[{ ...signed, signature: "" }],
			[signed, { type: "x" }],
		]),
		tool_calls: pick([
			undefined,
			[],
			[{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
		]),
	}),
	() => ({
		type: "message",
		role: "assistant",
		content: "signed",
		phase: "commentary",
		reasoning_details: [signed],
	}),
	() => ({
		type: "function_call",
		call_id: "c1",
		name: "f",
		namespace: pick([undefined, null, "functions", "ns"]),
		arguments: pick(['{"a":1}', "", undefined]),
		extra_content: pick([undefined, { google: { thought_signature: "s" } }]),
	}),
	() => ({
		type: "custom_tool_call",
		call_id: "c2",
		name: "sh",
		namespace: "ns",
		input: pick(['say "hi"\n', "\ud83d", "\u{10d800}\ude00", undefined]),
	}),
	() => ({
		type: "reasoning",
		id: pick([undefined, "rs_1"]),
		summary: pick([
			undefined,
			[],
			[{ text: "one" }, { text: "" }, { text: "two" }],
		]),
		content: pick([undefined, [{ text: "raw" }, 5, null]]),
		encrypted_content: pick([undefined, "", "enc"]),
	}),
	() => ({
		type: pick(["function_call_output", "custom_tool_call_output"]),
		call_id: "c1",
		output: pick([
			"ok",
			"",
			[],
			[PARTS[0], PARTS[7]],
			[PARTS[0], PARTS[5], PARTS[7], { type: "input_image", file_id: "x" }],
			[{ type: "input_text", text: "\ud83d" }],
			// In Blood the first stands in for a half.
			[{ type: "input_text", text: "\u{10d800}\ud83d" }],
			[PARTS[5], { type: "note", text: "\ude00\u{10dfff}" }],
		]),
	}),
	() => ({ type: "image_generation_call", result: pick(PICTURES) }),
	() => ({
		type: "compaction",
		id: pick(["cmp_gw_1", "cmp_1", undefined]),
		encrypted_content: pick([
			Buffer.from("so far: ü").toString("base64"),
			"",
			"!!",
			undefined,
		]),
	}),
	() => ({
		type: pick([
			"web_search_call",
			"additional_tools",
			"agent_message",
			"context_compaction",
		]),
		id: "x",
	}),
];
const PICTURES = [
	undefined,
	"",
	"AAAA",
	base64("\x89PNG\r\n\x1a\n1234"),
	base64("\xff\xd8\xff\xe0"),
	base64("GIF89a.."),
	base64("RIFF1234WEBPVP8 "),
	base64("RIFF1234AVI <svg>"),
	base64("<svg xmlns='x'/>"),
	base64("\xef\xbb\xbf \n<?xml version='1.0'?><!-- a --><!DOCTYPE svg>\n<SVG>"),
	base64("<?xml version='1.0'><svg>"),
	base64("<!-- open <svg>"),
	base64("<svgx>"),
];
const conversions = [];
const convert = (items, instructions, declared = []) => {
	let messages = null;
	let refused = null;
	const input = json(items);
	try {
		messages = json(
			convertResponsesInputToMessages(
				JSON.parse(input),
				instructions,
				new Set(declared),
			),
		);
	} catch (error) {
		refused = error.message;
	}
	conversions.push({
		input,
		instructions: instructions ?? "",
		declared,
		messages,
		refused,
	});
};
for (const make of ITEMS) {
	for (let i = 0; i < 4; i++) {
		convert([make()], undefined);
	}
}
for (const result of PICTURES) {
	convert(
		[
			{ type: "image_generation_call", result },
			{ role: "user", content: pick(["x", null, [PARTS[0]]]) },
		],
		undefined,
	);
}
for (const part of BROKEN) {
	convert([{ role: "user", content: [part] }], undefined);
}
for (let i = 0; i < 220; i++) {
	convert(
		Array.from({ length: 2 + random(8) }, () => pick(ITEMS)()),
		pick([undefined, "", "be kind"]),
	);
}
// Tools added at every place: among calls, between a call and its result, behind a signed text, before anything is said.
const TURNS = [
	...ITEMS,
	...ITEMS.slice(2, 8),
	() => ({ role: "tool", content: "r", tool_call_id: "c1" }),
];
for (let i = 0; i < 250; i++) {
	convert(
		Array.from({ length: 2 + random(7) }, () =>
			random(5) < 2 ? added() : pick(TURNS)(),
		),
		pick([undefined, "be kind"]),
		TOOL_NAMES.filter(() => random(4) === 0),
	);
}
for (const text of ["", "signed"]) {
	const before = { ...ITEMS[3](), content: text };
	const call = { type: "function_call", call_id: "c1", name: "f" };
	const result = { type: "function_call_output", call_id: "c1", output: "r" };
	const one = {
		type: "additional_tools",
		tools: [{ type: "function", name: "a" }],
	};
	for (const items of [
		[before, one, call, result],
		[before, call, one, result],
		[before, call, one, call, result, result],
		[before, call, result, one, result, one],
		[call, one, before, result],
		[one, before],
	]) {
		convert(items, undefined);
		convert([{ role: "user", content: "hi" }, ...items], "be kind");
	}
}

// --- requests ---
const FIELDS = {
	model: ["m", "@prompt/a"],
	prompt: [
		{ id: "p", version: "3", variables: { a: 1 } },
		{ version: 2, id: "p", label: null },
		{ id: "p" },
	],
	stream: [true, false],
	safety_identifier: ["me", "", null],
	user: ["you", 5, "😀".repeat(128), "x".repeat(129)],
	temperature: [0, 0.5, null],
	max_output_tokens: [5, null],
	top_p: [1],
	tools: [
		[],
		[{ type: "function", name: "f" }, { type: "image_generation" }],
		[
			{
				type: "function",
				name: "f",
				description: "d",
				parameters: { b: 1, 1: 2 },
				strict: true,
			},
			{ type: "shell" },
		],
		[
			{
				type: "web_search",
				filters: { allowed_domains: ["a.com"] },
				max_uses: 1,
			},
			{ type: "image_generation", size: "1024x1024" },
		],
		[
			{
				type: "web_search_preview_2025_03_11",
				filters: { allowed_domains: ["a"] },
				allowed_domains: ["b"],
				other: 1,
			},
		],
		[
			{ filters: null, type: "web_search_2025_08_26" },
			{ type: "web_search_25" },
			{ type: "web_searches" },
			{ type: "web_search_preview" },
		],
		[{ type: "function", name: 5, strict: "x" }],
	],
	tool_choice: [
		"auto",
		"required",
		{ type: "function", name: "f" },
		{ type: "function", function: { name: "f" } },
		{ type: "web_search_preview" },
		{ type: "web_search" },
	],
	parallel_tool_calls: [true, false, null],
	reasoning: [
		{ effort: "low", summary: "auto" },
		{ context: "auto", mode: "pro" },
		{},
		null,
	],
	text: [
		{ verbosity: "low" },
		{ verbosity: null, format: { type: "text" } },
		{
			format: {
				type: "json_schema",
				name: "n",
				schema: { type: "object" },
				strict: true,
				extra: 1,
			},
		},
		{ format: { type: "json_schema" } },
		{ format: "json" },
	],
	prompt_cache_key: ["k", null],
	prompt_cache_retention: ["24h"],
	prompt_cache_options: [{ mode: "explicit", ttl: "30m" }],
	routing: ["price"],
	service_tier: ["flex", null],
};
const requests = [];
const names = Object.keys(FIELDS);
const request = (body) => {
	const { data, error } = responsesRequestSchema.safeParse(body);
	if (error) {
		throw error;
	}
	requests.push({
		req: json(data),
		chat: json(middle(data, [], getClientSafetyIdentifierParams)),
	});
};
for (const name of names) {
	for (const value of FIELDS[name]) {
		request({ model: "m", input: "hi", [name]: value });
	}
}
for (let i = 0; i < 100; i++) {
	const body = { model: "m", input: "hi" };
	for (const name of names) {
		if (random(2) === 0) {
			body[name] = pick(FIELDS[name]);
		}
	}
	request(body);
}

// --- requests whose input adds tools ---
const SAID = [
	() => ({ role: pick(["user", "developer"]), content: "hi" }),
	() => ({ type: "message", role: "assistant", content: "yes" }),
	() => ({
		type: "function_call",
		call_id: "c1",
		name: "f",
		namespace: pick([undefined, "ns"]),
		arguments: "{}",
	}),
	() => ({ type: "function_call_output", call_id: "c1", output: "r" }),
	() => ({ type: "reasoning", encrypted_content: "enc", summary: [] }),
];
const OWN = [
	...TOOL_NAMES.map((name) => ({ type: "function", name, strict: false })),
	{ type: "web_search" },
	{ type: "custom", name: "sh" },
];
const additions = [];
for (let i = 0; i < 100; i++) {
	const { data, error } = responsesRequestSchema.safeParse({
		model: "m",
		input: Array.from({ length: 1 + random(7) }, () =>
			random(5) < 2 ? added() : pick(SAID)(),
		),
		...pick([{}, { instructions: "be kind" }]),
		...pick([{}, { conversation: { id: "conv_1" } }, {}]),
		...pick([
			{},
			{ tools: [] },
			{ tools: OWN.filter(() => random(3) === 0) },
			{ tools: OWN.filter(() => random(2) === 0) },
		]),
	});
	if (error) {
		throw error;
	}
	const req = json(data);
	const input = json(data.input);
	const { chatRequest, toolRegistry } = handle(
		data,
		JSON.parse(input),
		extractAdditionalTools,
		convertResponsesInputToMessages,
		getClientSafetyIdentifierParams,
	);
	additions.push({
		req,
		chat: json(chatRequest),
		tools: data.tools ? json(data.tools) : null,
		// How a call of each tool goes back. The whole item is in parts.mjs.
		calls: [...TOOL_NAMES, "ns__sh", "a__f", "ns__ns__f"].map((flat) => {
			const item = toResponsesToolCallItem(toolRegistry, { name: flat });
			return [flat, item.type, item.namespace ?? "", item.name];
		}),
	});
}

// --- headers ---
const HEADERS = {
	authorization: ["Bearer k", ""],
	"x-api-key": ["k"],
	"user-agent": ["codex/1", ""],
	"x-source": ["example.com"],
	"x-debug": ["true", ""],
	"http-referer": ["https://example.com/"],
	origin: ["https://example.com", ""],
	"x-forwarded-for": ["10.0.0.1, 10.0.0.2", ""],
	"x-no-fallback": ["true", ""],
	"x-no-cache": ["true", ""],
	"x-google-interactions": ["true", "", "false", " true ", "TRUE"],
	"x-session-id": [" s-1 ", ""],
	"x-session-affinity": ["aff"],
	session_id: ["under"],
	"session-id": ["minus"],
	"x-llmgateway-team": ["blue"],
	"X-LLMGateway-Thinking-Type": ["enabled"],
	"x-internal-api-origin": ["forged:responses"],
	"x-title": ["mine"],
};
const headers = [];
const pass = (given) => {
	const raw = new Headers(given);
	const sent = forwardedHeaders({
		req: {
			raw: { headers: raw },
			header: (name) => raw.get(name) ?? undefined,
		},
	});
	headers.push({
		given,
		sent: Object.entries(sent)
			.map(([name, value]) => [name.toLowerCase(), value])
			.sort(([a], [b]) => (a < b ? -1 : 1)),
	});
};
pass({});
for (const [name, values] of Object.entries(HEADERS)) {
	for (const value of values) {
		pass({ [name]: value });
	}
}
for (let i = 0; i < 30; i++) {
	pass(
		Object.fromEntries(
			Object.entries(HEADERS)
				.filter(() => random(2) === 0)
				.map(([name, values]) => [name, pick(values)]),
		),
	);
}

writeFileSync(
	`${TESTDATA}/respond-requests.json`,
	`${json({ conversions, requests, additions, headers })}\n`,
);
console.log("respond requests:", {
	conversions: conversions.length,
	refused: conversions.filter((item) => item.refused).length,
	requests: requests.length,
	additions: additions.length,
	headers: headers.length,
});
process.exit(0);
