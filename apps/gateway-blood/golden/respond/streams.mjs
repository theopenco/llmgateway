// Records the events /v1/responses makes of streams of /v1/chat/completions, those no gateway should send included,
// and what it stores of them. The reader of the stream is no function of its own, so its compiled text is cut out and run.
import { readFileSync, writeFileSync } from "node:fs";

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
const dist = `${WT}/apps/gateway/dist/responses`;
const streaming = await import(
	`${dist}/tools/convert-streaming-to-responses.js`
);
const { extractAdditionalTools } = await import(
	`${dist}/tools/tool-registry.js`
);
const source = readFileSync(`${dist}/responses.js`, "utf8");
const START = "return streamSSE(c, async (stream) => {";
const start = source.indexOf(START);
const end = source.indexOf("    const chatJson = await response.json();");
if (start < 0 || end < start) {
	throw new Error("the handler changed: find its reader again");
}
const body = source
	.slice(start + START.length, end)
	.replace(/\}\);\s*\}\s*$/, "");
const AsyncFunction = (async () => {}).constructor;
const read = new AsyncFunction(
	"c",
	"stream",
	"streamBody",
	"state",
	"req",
	"env",
	`const { includeEncryptedReasoning, shouldStore, storeResponse, settleConversationTurn, isFinished, storedInput, logger, logId, projectId, inputItems, ${Object.keys(streaming).join(", ")} } = env;\n${body}`,
);

// --- chunks ---
const event = (data) =>
	`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const chunk = (delta, more = {}, finish = null) => ({
	// The id, the object and the time of a chunk are not read.
	model: "provider/model",
	choices: [{ delta, ...(finish !== null && { finish_reason: finish }) }],
	...more,
});
const call = (index, id, name, args, more = {}) => ({
	index,
	...(id !== undefined && { id }),
	type: "function",
	function: {
		...(name !== undefined && { name }),
		...(args !== undefined && { arguments: args }),
	},
	...more,
});
const CALLS = [
	call(0, "call_a", "shell", ""),
	call(0, undefined, undefined, '{"a":'),
	call(0, undefined, undefined, '"\ud83d'),
	call(0, undefined, undefined, '\ude00"}'),
	call(0, "call_b", "shell", '{"b":1}'),
	call(0, "call_b", undefined, "more"),
	call(1, "call_c", "patch", '{"input":"'),
	call(1, undefined, undefined, '*** \\"Begin\\" \\ud83d"}'),
	call(1, "call_d", "space__raw", '{"input":5}'),
	call(2, undefined, "space__tool", "{}", { extra_content: { google: "s" } }),
	call(2, "call_late", undefined, undefined, { extra_content: { 2: 1, 1: 2 } }),
	call("0", null, "plain", "text"),
	call(undefined, "", undefined, undefined),
	call(null, 7, 8, { a: 1 }),
	call(null, 7, undefined, "x"),
	call(3, "call_n", "shell", 5),
	call(3, undefined, undefined, 6),
	call(3, undefined, undefined, true),
	call(3, undefined, undefined, [1, null, ["a"]]),
	call({ a: 1 }, "call_o", "shell", "o"),
	{ index: 0, function: null },
	{ index: 9, id: { a: 1 }, function: { name: "shell" } },
	"call",
];
const DELTAS = [
	{ role: "assistant", content: "" },
	{ content: "Hello" },
	{ content: ' "world"\n\u2028\\' },
	{ content: "\ud83d" },
	{ content: "\ude00 and \udbff\udc00 so" },
	{ content: "\u{10d83d}" },
	{ content: null, refusal: "No" },
	{ content: "both", refusal: "and no" },
	{ refusal: " more no" },
	{ reasoning: "think" },
	{ reasoning: " \ud83d harder", content: "said" },
	{ reasoning: "" },
	{ message_start: true },
	{ message_start: true, phase: "commentary" },
	{ message_start: true, phase: "final_answer", content: "new" },
	{ phase: "commentary" },
	{ phase: "final_answer", content: "phased" },
	{ phase: "" },
	{ content: `See ${SVG}` },
	{},
];
const ODD = [
	{ content: 5 },
	{ content: ["a", null, 5] },
	{ content: { a: 1 }, reasoning: [1] },
	{ content: true, refusal: 7 },
	{ phase: 5, message_start: 1 },
	{ tool_calls: "xy" },
	{ tool_calls: [] },
	{ annotations: "" },
	{ annotations: { length: 0 } },
	{ images: "x" },
	{ images: 5 },
	{ images: {} },
	"delta",
	5,
	null,
	[],
];
// What breaks a chunk after some of its events were made.
const BREAKING = [
	{ tool_calls: 5 },
	{ tool_calls: {} },
	{ tool_calls: [CALLS[0], null] },
	{ reasoning: "a", reasoning_details: "x", tool_calls: [CALLS[0]] },
	{ reasoning_details: [DETAILS[0], null] },
	{ reasoning_details: { length: 1 }, tool_calls: [CALLS[0]] },
	{ reasoning_details: 0, content: "a" },
	{ content: "a", annotations: [null] },
	{ content: "a", annotations: "x" },
	{ content: "a", annotations: { length: 1 } },
	{ content: "a", images: [IMAGES[0], null] },
	{ content: "a", images: { length: 2 } },
];
function delta() {
	switch (random(9)) {
		case 0:
		case 1:
			return {
				tool_calls: Array.from({ length: 1 + random(2) }, () => pick(CALLS)),
			};
		case 2:
			return { ...pick(DELTAS), reasoning_details: some(DETAILS, 2) };
		case 3:
			return { ...pick(DELTAS), annotations: some(ANNOTATIONS, 2) };
		case 4:
			return { ...pick(DELTAS), images: some(IMAGES, 2) };
		case 5:
			return random(3) ? pick(DELTAS) : pick(ODD);
		default:
			return pick(DELTAS);
	}
}
const MORE = [
	{ model: "" },
	{ model: "other \ud83d" },
	{ model: null },
	{ reasoning_context: "current_turn" },
	{ reasoning_context: "other" },
	{ service_tier: "flex" },
	{ service_tier: null },
	{ error: null },
	{ error: ["x"] },
	{ error: { message: "kept", code: "x" } },
];
const ERRORS = [
	{ error: { message: "slow down", type: "rate_limit_error", code: null } },
	{ error: { message: "m", type: "x", code: "context_length_exceeded" } },
	{ error: { message: "", type: "client_error", code: 5 } },
	{
		error: {
			message: "a\ud83d",
			code: "content_filter",
			type: "rate_limit_error",
		},
	},
	{ error: { type: "invalid_request_error", code: "insufficient_quota" } },
	{ error: { type: "invalid_request_error", code: "other" }, choices: null },
	{ error: "text", type: "error", message: "top", code: "rate_limit_exceeded" },
	{ type: "error" },
	{ type: "error", error: ["x"], message: 5 },
	{ error: {} },
];
const FINISHES = ["stop", "length", "incomplete", "content_filter", 5, ""];
const RAW = [
	": a comment\n\n",
	"\n",
	'data:{"a":1}\n\n',
	"data: \n\n",
	"data: {broken\n\n",
	"data: 5\n\n",
	'data: "text"\n\n',
	"data: []\n\n",
	"event: message\nid: 5\n",
	'data: {"choices":{"0":{"delta":{"content":"keyed"}}}}\n\n',
	'data: {"choices":"text"}\n\n',
	'data: {"choices":[null]}\n\n',
	'data: {"choices":[],"choices":[{"delta":{"content":"last","content":"wins"}}]}\n\n',
];
const DONE = "data: [DONE]\n\n";
const ENDS = [
	DONE,
	DONE,
	DONE,
	DONE,
	DONE,
	"data: [DONE]",
	"data:  [DONE] \r\n",
	"",
	DONE + event(chunk({ content: "after" })),
];

function stream() {
	let out = "";
	for (let i = random(9); i >= 0; i--) {
		const more = {};
		if (random(6) === 0) {
			Object.assign(more, pick(MORE));
		}
		if (random(8) === 0) {
			more.metadata = pick(METADATA);
		}
		if (random(8) === 0) {
			more.usage = pick(USAGES);
		}
		out += event(chunk(delta(), more));
		if (random(12) === 0) {
			out += pick(RAW);
		}
	}
	const last = random(24);
	if (last === 0) {
		out += event(chunk(pick(BREAKING)));
	} else if (last === 1) {
		out += event(pick(ERRORS));
	} else if (last === 2) {
		out += `event: error\n${event(pick(ERRORS))}`;
	}
	out += event(chunk({}, {}, pick(FINISHES)));
	out += event({
		...chunk({}),
		choices: [],
		usage: pick(USAGES),
		metadata: pick(METADATA),
	});
	out += pick(ENDS);
	return random(5) ? out : out.replaceAll("\n", "\r\n");
}
const say = (...deltas) => deltas.map((given) => event(chunk(given))).join("");
const given = [
	"",
	DONE,
	"data: null\n\n",
	event(chunk({ content: "a" })) + "data: null\n\n",
	"event: error\ndata: null\n\n",
	"event: error\ndata: 5\n\n",
	"event: error\n\n" + say({ content: "a" }) + DONE,
	"event:  error \r\ndata: {}\r\n\r\n",
	say({ content: "cut" }) + 'data: {"choices":[{"delta":{"content":"half',
	say({ content: "cut" }) +
		`data: ${JSON.stringify(chunk({ content: "whole" }))}`,
	say({ content: "cut" }) + "  \n \ufeff",
	...RAW.map((raw) => raw + say({ content: "a" }) + DONE),
	...ERRORS.map((error) => say({ content: "a" }) + event(error) + DONE),
	...ERRORS.map((error) => `event: error\n${event(error)}`),
	...MORE.map((more) => event(chunk({ content: "a" }, more)) + DONE),
	...BREAKING.map((delta) => say({ reasoning: "r" }, delta) + DONE),
	...BREAKING.map((delta) => say({ content: "t" }, delta, { content: "u" })),
	...ODD.map((delta) => say(delta, { content: "t" }, delta) + DONE),
	...USAGES.map(
		(usage) => event(chunk({}, { usage: USAGES[0] })) + event({ usage }) + DONE,
	),
	...CALLS.map((made) => say({ tool_calls: [made, made] }) + DONE),
	...DETAILS.map(
		(detail) =>
			say(
				{ reasoning: "r" },
				{ reasoning_details: [detail] },
				{ tool_calls: [CALLS[0]] },
			) + DONE,
	),
	...IMAGES.map((image) => say({ content: SVG }, { images: [image] }) + DONE),
	...ANNOTATIONS.map(
		(cited) => say({ annotations: [cited] }, { content: "a" }) + DONE,
	),
	...ANNOTATIONS.map(
		(cited) => say({ content: "a" }, { annotations: [cited, cited] }) + DONE,
	),
];
for (let i = 0; i < 25 * scale; i++) {
	given.push(stream());
}

const { registry } = extractAdditionalTools(DECLARED);
const quiet = { info() {}, warn() {}, error() {} };
const cases = [];
for (const [at, text] of given.entries()) {
	const req = at % REQUESTS.length;
	const asked = JSON.parse(JSON.stringify(REQUESTS[req]));
	const state = streaming.createStreamingState(
		"asked",
		"resp_1",
		asked,
		registry,
	);
	const queued = short(JSON.stringify(streaming.createQueuedResponse(state)));
	let events = "";
	let stored;
	await read(
		{ req: { path: "" } },
		{
			aborted: false,
			write: async () => {},
			writeSSE: async ({ event: name, data }) => {
				events += `event: ${name}\ndata: ${data}\n\n`;
			},
		},
		new Response(text).body,
		state,
		{},
		{
			...streaming,
			includeEncryptedReasoning: !!asked.include?.includes(
				"reasoning.encrypted_content",
			),
			shouldStore: true,
			storeResponse: async (_, data) => {
				// The last event is not out yet.
				const { metadata: _metadata, ...response } = data.response;
				stored = JSON.stringify({
					output: data.output,
					before: events.length,
					response,
				});
			},
			settleConversationTurn: async () => {},
			isFinished: () => true,
			storedInput: () => [],
			logger: quiet,
			logId: "resp_1",
			projectId: "p",
			inputItems: [],
		},
	);
	let output;
	if (stored) {
		const { output: kept, before, response } = JSON.parse(stored);
		// The response is that of the last event. Its output is only worth keeping when it differs.
		const last = JSON.parse(events.slice(before).split("\ndata: ")[1]);
		delete last.response.metadata;
		if (JSON.stringify(last.response) !== JSON.stringify(response)) {
			throw new Error("what is stored is not what is sent");
		}
		// Numbered together with the events, so that both have to agree on the ids.
		if (JSON.stringify(kept) !== JSON.stringify(response.output)) {
			output = short(events + JSON.stringify(kept)).slice(short(events).length);
		}
	}
	cases.push({
		req,
		given: text,
		events: short(events),
		...(output && { output }),
		...(at < REQUESTS.length && { queued }),
	});
}

writeFileSync(
	`${TESTDATA}/respond-streams.json`,
	JSON.stringify({
		declared: JSON.stringify(DECLARED),
		usual: USUAL,
		requests: REQUESTS.map((request) => JSON.stringify(request)),
		cases,
	}) + "\n",
);
console.log({
	cases: cases.length,
	failed: cases.filter(({ events }) => events.includes("<failed>")).length,
	stored: cases.filter(({ output }) => output).length,
});
process.exit(0);
