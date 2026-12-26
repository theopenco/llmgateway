// Records what /v1/responses and /v1/responses/compact make of answers of /v1/chat/completions, those no gateway
// should send included.
import { writeFileSync } from "node:fs";

import {
	ANNOTATIONS,
	DECLARED,
	DETAILS,
	IMAGES,
	METADATA,
	pick,
	random,
	REQUESTS,
	scale,
	short,
	some,
	SVG,
	USAGES,
	USUAL,
} from "./common.mjs";

const { WT, TESTDATA } = process.env;
const from = (name) =>
	import(`${WT}/apps/gateway/dist/responses/tools/${name}.js`);
const { convertChatResponseToResponses, stripEncryptedReasoningContent } =
	await from("convert-chat-to-responses");
const { convertChatResponseToCompaction } = await from(
	"convert-chat-to-compaction",
);
const { extractAdditionalTools } = await from("tool-registry");

const call = (name, args, more = {}) => ({
	id: "call_1",
	type: "function",
	function: { name, arguments: args },
	...more,
});
const CALLS = [
	call("shell", '{"a":1}'),
	call("patch", '{"input":"*** Begin \\ud83d"}'),
	call("patch", "not json"),
	call("space__tool", "{}", { id: "", extra_content: { google: { s: "1" } } }),
	call("space__raw", '{"input":""}', { extra_content: null }),
	call("raw", { a: 1 }, { id: undefined }),
	call(undefined, undefined),
	call(null, null, { id: null, extra_content: {} }),
];
const MESSAGE = {
	role: ["assistant"],
	content: ["Hello", "", " \n\ufeff\u2003", null, "\ud83d", `See ${SVG} here`],
	reasoning: ["because", "", null, "\ude00"],
	phase: ["final_answer", "", null],
	refusal: ["I will not", " ", null, ""],
	refusal_before_content: [true, false],
	content_before_tool_calls: [true, false],
};
const FINISHES = ["stop", "length", "incomplete", "content_filter", null, 5];
const item = () => ({
	text: pick(["one", "", undefined, "two\ud83d"]),
	phase: pick([undefined, "commentary", "final_answer", ""]),
	preceding_tool_calls: pick([undefined, 0, 1, 2, 9, null, "1", 1e300]),
});
function message() {
	const out = {};
	for (const [key, values] of Object.entries(MESSAGE)) {
		if (random(3) > 0) {
			out[key] = pick(values);
		}
	}
	if (random(2)) {
		out.tool_calls = some(CALLS, 3);
	}
	if (random(3) === 0) {
		out.reasoning_details = some(DETAILS, 3);
	}
	if (random(3) === 0) {
		out.annotations = some(ANNOTATIONS, 4);
	}
	if (random(3) === 0) {
		out.images = some(IMAGES, 3);
	}
	if (random(3) === 0) {
		out.message_items = Array.from({ length: random(4) }, item);
	}
	return out;
}
// What breaks the walk through an answer.
const BROKEN = [
	{ tool_calls: "x" },
	{ tool_calls: {} },
	{ tool_calls: [null] },
	{ tool_calls: [{}] },
	{ tool_calls: [{ function: null }] },
	{ tool_calls: null },
	{ reasoning_details: "x" },
	{ reasoning_details: [null] },
	{ reasoning_details: null },
	{ annotations: "x" },
	{ annotations: "" },
	{ annotations: 5 },
	{ annotations: { length: 1 } },
	{ annotations: { length: 0 } },
	{ annotations: [null] },
	{ images: "x" },
	{ images: {} },
	{ images: 5 },
	{ images: [null] },
	{ images: null },
	{ images: [IMAGES[3]], content: 5 },
	{ images: [IMAGES[3]], content: [SVG] },
	{ images: [IMAGES[3]], content: ["other"] },
	{ message_items: { length: 1 } },
	{ message_items: { length: 0 } },
	{ message_items: [null] },
	{ message_items: "" },
	{ content: ["a", 1] },
	{ content: 5, reasoning_details: [DETAILS[5]] },
	{ refusal: 5, reasoning: { a: 1 }, phase: 5 },
];
const chat = (choice, more = {}) => ({
	id: "chatcmpl-1",
	object: "chat.completion",
	created: 1700000000,
	model: "provider/model",
	choices: [choice],
	...more,
});
const chats = [
	null,
	5,
	"answer",
	[],
	{},
	{ choices: null },
	{ choices: "x" },
	{ choices: [] },
	{ choices: [null] },
	{ choices: { 0: { message: { content: "found" } } } },
	{ choices: [{ message: null, finish_reason: "length" }] },
	{ choices: [{ message: "text" }], created: null, model: null },
	{ choices: [{}], created: 0, model: "" },
	...BROKEN.map((given) => chat({ message: given, finish_reason: "stop" })),
];
for (let i = 0; i < 170 * scale; i++) {
	const more = {};
	if (random(2)) {
		more.usage = pick(USAGES);
	}
	if (random(2)) {
		more.metadata = pick(METADATA);
	}
	if (random(4) === 0) {
		more.service_tier = pick(["default", "flex", null, 5]);
	}
	if (random(4) === 0) {
		more.reasoning_context = pick(["current_turn", "all_turns", "other", 1]);
	}
	chats.push(chat({ message: message(), finish_reason: pick(FINISHES) }, more));
}

const { registry } = extractAdditionalTools(DECLARED);
const answers = chats.map((given, at) => {
	const req = at % REQUESTS.length;
	const asked = JSON.parse(JSON.stringify(REQUESTS[req]));
	const body = JSON.stringify(given);
	try {
		const made = convertChatResponseToResponses(
			JSON.parse(body),
			"asked",
			"resp_1",
			asked,
			registry,
		);
		const whole = short(JSON.stringify(made));
		made.output = stripEncryptedReasoningContent(made.output);
		const stripped = short(JSON.stringify(made));
		return { req, chat: body, whole, ...(stripped !== whole && { stripped }) };
	} catch (error) {
		if (!(error instanceof TypeError)) {
			throw error;
		}
		return { req, chat: body };
	}
});

const text = (type, more = {}) => ({ type, text: "words", ...more });
const PARTS = [
	text("input_text", { prompt_cache_breakpoint: {} }),
	text("text"),
	{ type: "input_text", text: 5 },
	text("output_text"),
	text("output_text", { annotations: null, 1: 1 }),
	text("output_text", { annotations: [1] }),
	{ type: "input_image", image_url: "https://a.example" },
	"a string",
	5,
	null,
	true,
	[1],
	{},
];
const INPUTS = [
	{ type: "message", role: "user", content: "hi" },
	{ role: "user", content: "hi", id: "msg_own", status: "in_progress" },
	{ content: null, role: 5, id: null, status: null, extra: 1, type: 5 },
	{ type: "message", role: "assistant", content: "no" },
	{ type: "message", role: "developer", content: "no" },
	{ type: "function_call", role: "user", name: "f" },
	{ type: "function_call_output", output: "x" },
	{ type: "reasoning", summary: [] },
	{ type: "other", role: "user" },
	["a", "b"],
	"plain",
	null,
	7,
	false,
];
const CONTENTS = [
	"A summary é \ud83d\ude00",
	"half \ud83d",
	"",
	null,
	undefined,
	[1, 300, -1, "7", "x", null, true, 2.9, {}],
	[],
];
const compactions = [
	null,
	{},
	5,
	{ choices: [{ message: { content: 5 } }] },
	{ choices: [{ message: { content: true } }] },
	...CONTENTS.map((content) => ({ choices: [{ message: { content } }] })),
	...USAGES.map((usage) => ({
		choices: [{ message: { content: "x" } }],
		usage,
	})),
].map((given, at) => {
	const items = [
		...INPUTS.filter((_, i) => at === 1 || (i + at) % 5 === 0),
		{ type: "message", role: "user", content: some(PARTS, 4) },
	];
	if (at === 1) {
		items.push({ role: "user", content: PARTS });
	}
	const body = JSON.stringify(given);
	const input = JSON.stringify(items);
	try {
		const made = convertChatResponseToCompaction(
			JSON.parse(body),
			JSON.parse(input),
			"resp_1",
			1700000000,
		);
		return { chat: body, input, made: short(JSON.stringify(made)) };
	} catch (error) {
		if (!(error instanceof TypeError)) {
			throw error;
		}
		return { chat: body, input };
	}
});

writeFileSync(
	`${TESTDATA}/respond-answers.json`,
	JSON.stringify({
		declared: JSON.stringify(DECLARED),
		usual: USUAL,
		requests: REQUESTS.map((request) => JSON.stringify(request)),
		answers,
		compactions,
	}) + "\n",
);
console.log({
	answers: answers.length,
	thrown: answers.filter(({ whole }) => whole === undefined).length,
	compactions: compactions.length,
});
process.exit(0);
