// Records the messages and the chat request TypeScript makes of requests to /v1/responses. The middle of the
// handler is no function of its own, so its compiled text is cut out and run.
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
const source = readFileSync(`${dist}/responses/responses.js`, "utf8");
const start = source.indexOf("    const tools = req.tools\n");
const end = source.indexOf("    const responseModel = (await resolve", start);
if (start < 0 || end < 0) {
	throw new Error("the handler changed: find its middle again");
}
const middle = new Function(
	"req",
	"messages",
	"getClientSafetyIdentifierParams",
	`${source.slice(start, end)}\nreturn chatRequest;`,
);
const json = (value) => JSON.stringify(value);
let state = 11;
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];
const base64 = (text) => Buffer.from(text, "latin1").toString("base64");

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
		input: pick(['say "hi"\n', "\ud83d", undefined]),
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
const convert = (items, instructions) => {
	let messages = null;
	let refused = null;
	const input = json(items);
	try {
		messages = json(
			convertResponsesInputToMessages(JSON.parse(input), instructions),
		);
	} catch (error) {
		refused = error.message;
	}
	conversions.push({
		input,
		instructions: instructions ?? "",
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

writeFileSync(
	`${TESTDATA}/respond-requests.json`,
	`${json({ conversions, requests })}\n`,
);
console.log("respond requests:", {
	conversions: conversions.length,
	refused: conversions.filter((item) => item.refused).length,
	requests: requests.length,
});
process.exit(0);
