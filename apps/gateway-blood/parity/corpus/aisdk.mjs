// aisdk/*: `POST /v4/ai/language-model`, the AI SDK's own protocol, over a chat of the gateway itself. What becomes of a
// prompt and of an answer is in golden/aisdk; here it is the way there: headers, refusals, failures, streams and rows.
import {
	chunks,
	completion,
	dropBeforeHeaders,
	events,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import {
	fail,
	failInside,
	REASONING,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { FOUR, FOUR_PROVIDERS, textRoutes } from "../lib/providers.mjs";

const { call } = casesWith({ env: "openai" });
const { call: callAny } = casesWith({ env: "all", coldOnly: true });
const PATH = "/v4/ai/language-model";
const MODEL = "openai/gpt-4o-mini";
const HELLO = {
	prompt: [
		{ role: "system", content: "Be brief." },
		{ role: "user", content: [{ type: "text", text: "Hello" }] },
	],
};

/** One call of the AI SDK. `send` is the builder of an environment. */
function ask(
	name,
	body = {},
	{ model = MODEL, headers, streamed, send = call, ...options } = {},
) {
	send(`aisdk/${name}`, {
		path: PATH,
		body: typeof body === "string" ? body : { ...HELLO, ...body },
		headers: {
			"ai-language-model-specification-version": "4",
			"ai-language-model-id": model,
			"ai-language-model-streaming": streamed ? "true" : "false",
			...headers,
		},
		...options,
	});
}
const both = (name, body, options = {}) => {
	ask(name, body, options);
	ask(`${name}-stream`, body, { ...options, streamed: true });
};

// Calls and answers --------------------------------------------------------------------------------

both("hello", {});
for (const version of ["2", "3", "5", "", "three"]) {
	both(
		`version-${version || "empty"}`,
		{
			tools: [
				{ type: "provider-defined", id: "other.tool", name: "x", args: {} },
			],
		},
		{ headers: { "ai-language-model-specification-version": version } },
	);
}
for (const version of ["v1", "v2", "v3"]) {
	ask(
		`path-${version}`,
		{},
		{ path: `/${version}/ai/language-model`, coldOnly: true },
	);
}
ask("path-v5", {}, { path: "/v5/ai/language-model", expect: 404 });
ask("path-slash", {}, { path: `${PATH}/`, expect: 404 });
ask("path-get", {}, { method: "GET", expect: 404 });
both("settings", {
	maxOutputTokens: 50,
	temperature: 0.5,
	stopSequences: ["a"],
	topK: 5,
	seed: 7,
	responseFormat: { type: "json" },
	providerOptions: { gateway: { user: "someone" }, llmgateway: { top_p: 0.5 } },
});
both("raw", { includeRawChunks: true });
const TOOLS = [
	{
		type: "function",
		name: "get_weather",
		inputSchema: { type: "object", properties: { city: { type: "string" } } },
	},
	{ type: "function", name: "get_time", inputSchema: { type: "object" } },
];
both(
	"tools",
	{ tools: TOOLS, toolChoice: { type: "auto" } },
	{ upstream: speak({ tools: TOOL_CALLS }) },
);
both("cached", {}, { tenant: "caching", warmUp: 1 });
const byProvider = new Map(textRoutes.map((route) => [route.provider, route]));
for (const provider of [
	"anthropic",
	"google-ai-studio",
	"groq",
	"aws-bedrock",
]) {
	const model = `${provider}/${byProvider.get(provider).model.id}`;
	both(`from-${provider}`, {}, { model, send: callAny, upstream: speak() });
}
const thinker = textRoutes.find(
	({ provider, mapping }) => provider === "anthropic" && mapping.reasoning,
);
both(
	"thinks",
	{ reasoning: "high" },
	{
		model: `anthropic/${thinker.model.id}`,
		send: callAny,
		upstream: speak({ reasoning: REASONING }),
	},
);
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64");
const say = (...content) => ({ prompt: [{ role: "user", content }] });
const question = { type: "text", text: "What is it?" };
for (const [name, body] of Object.entries({
	history: {
		prompt: [
			...HELLO.prompt,
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "They greet." },
					{ type: "text", text: "Let me look." },
					{
						type: "tool-call",
						toolCallId: "call_1",
						toolName: "get_weather",
						input: { city: "Oslo" },
					},
					{
						type: "tool-call",
						toolCallId: "call_2",
						toolName: "get_time",
						input: {},
					},
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "call_1",
						toolName: "get_weather",
						output: { type: "json", value: { sky: "blue" } },
					},
					{
						type: "tool-result",
						toolCallId: "call_2",
						toolName: "get_time",
						output: { type: "error-text", value: "No clock." },
					},
				],
			},
		],
		tools: TOOLS,
	},
	// Half a character, and one that stands in for a half in Blood.
	"odd-results": {
		prompt: [
			...HELLO.prompt,
			{
				role: "assistant",
				content: [
					{
						type: "tool-call",
						toolCallId: "call_1",
						toolName: "get_weather",
						input: { city: "\u{10d800} \ud83d" },
					},
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "call_1",
						toolName: "get_weather",
						output: { type: "json", value: { "\ud83d": "\u{10d800}" } },
					},
				],
			},
		],
		tools: TOOLS,
	},
	picture: say(
		{ type: "file", mediaType: "image/png", data: { type: "data", data: PNG } },
		question,
	),
	"picture-v2": say(
		{ type: "file", mediaType: "image/*", data: PNG },
		question,
	),
	"picture-refused": say(
		{
			type: "file",
			mediaType: "image/png",
			data: "http://169.254.169.254/a.png",
		},
		question,
	),
	document: say(
		{
			type: "file",
			mediaType: "application/pdf",
			filename: "a.pdf",
			data: PDF,
		},
		question,
	),
	"text-file": say(
		{
			type: "file",
			mediaType: "text/plain",
			data: { type: "text", text: "Hi." },
		},
		question,
	),
	odd: say(
		{ type: "file", mediaType: "audio/x", data: "AAAA" },
		{ type: "hologram" },
		question,
	),
})) {
	both(name, body);
}
const searcher = textRoutes.find(
	({ provider, mapping }) => provider === "anthropic" && mapping.webSearch,
);
both(
	"searches",
	{
		tools: [
			{
				type: "provider",
				id: "anthropic.web_search_20250305",
				name: "look_up",
				args: { maxUses: 2 },
			},
		],
	},
	{
		model: `anthropic/${searcher.model.id}`,
		send: callAny,
		upstream: speak({
			searches: [
				{ query: "q", pages: [{ url: "https://example.com/a", title: "A" }] },
			],
		}),
	},
);

// Who asks -----------------------------------------------------------------------------------------

for (const tenant of [
	"noretention",
	"byok",
	"hybridbyok",
	"dev_fresh",
	"dev_spent",
	"chat_plus",
	"guest_paying",
	"lowcredits",
	"iamprovider",
]) {
	both(
		`tenant-${tenant}`,
		{},
		{ tenant, coldOnly: true, leavesHeld: tenant === "guest_paying" },
	);
}

// Refusals -----------------------------------------------------------------------------------------

for (const kind of [
	"embedding-model",
	"image-model",
	"speech-model",
	"reranking-model",
]) {
	ask(`path-${kind}`, {}, { path: `/v4/ai/${kind}`, expect: 404 });
}

ask("no-model", {}, { headers: { "ai-language-model-id": null }, expect: 400 });
ask(
	"blank-model",
	{},
	{ headers: { "ai-language-model-id": "  " }, expect: 400 },
);
ask("no-model-no-json", "{", {
	headers: { "ai-language-model-id": null },
	expect: 400,
});
ask(
	"spaces-around-model",
	{},
	{ headers: { "ai-language-model-id": ` ${MODEL}  ` } },
);
for (const [name, body] of [
	["no-json", "{"],
	["empty", ""],
	["null", "null"],
	["list", "[]"],
	["no-prompt", "{}"],
	["wrong", '{"prompt":[{"role":"robot","content":5}],"temperature":"a"}'],
]) {
	ask(`body-${name}`, body, { expect: 400 });
}
ask(
	"content-type",
	{},
	{ headers: { "Content-Type": "text/plain" }, expect: 415 },
);
ask(
	"content-type-charset",
	{},
	{
		headers: { "Content-Type": "application/json; charset=utf-8" },
		coldOnly: true,
	},
);
both("unknown-model", {}, { model: "openai/no-such-model" });
both("unknown-provider", {}, { model: "nobody/gpt-4o-mini" });
for (const [who, headers] of Object.entries({
	"no-key": { Authorization: null },
	"other-header": { Authorization: null, "x-api-key": "parity-token-t03" },
	"unknown-key": { Authorization: "Bearer nobody" },
})) {
	both(who, {}, { tenant: "t03", headers, expect: 401 });
}
for (const tenant of [
	"keyoff",
	"keylimit",
	"nocredits",
	"projectdeleted",
	"orgdeleted",
	"iamdeny",
	"outsider",
	"projectspent",
	"orgrpm",
]) {
	both(`${tenant}`, {}, { tenant, coldOnly: true });
}
both("limited", {}, { tenant: "orgrpm", warmUp: 1 });
both("limited-provider", {}, { tenant: "limit_strict", warmUp: 1 });

// Failures of the provider -------------------------------------------------------------------------

for (const status of [400, 401, 403, 404, 408, 413, 429, 500, 503]) {
	both(
		`fails-${status}`,
		{},
		{ upstream: fail(status), poisons: true, coldOnly: true },
	);
}
both("fails-inside", {}, { upstream: failInside(429), poisons: true });
both("drops", {}, { upstream: dropBeforeHeaders(), poisons: true });
both("no-json-answer", {}, { upstream: reply("<html>"), poisons: true });
both("filtered", {}, { upstream: speak({ finish: "filter" }) });
both("too-long", {}, { upstream: speak({ finish: "length" }) });
ask(
	"breaks-late",
	{},
	{
		streamed: true,
		upstream: speak(
			{},
			{ breakWith: { after: 4, status: 500, message: "Broken." } },
		),
		poisons: true,
	},
);
ask(
	"cut-late",
	{},
	{
		streamed: true,
		upstream: stream(events(chunks()), { cutAfter: 900 }),
		poisons: true,
	},
);
ask(
	"small-pieces",
	{},
	{ streamed: true, upstream: stream(events(chunks()), { size: 7 }) },
);
both(
	"next-provider",
	{},
	{
		model: FOUR.id,
		send: callAny,
		upstream: [fail(500), speak()],
		poisons: true,
	},
);
both(
	"no-fallback",
	{},
	{
		model: `${FOUR_PROVIDERS[0]}/${FOUR.id}`,
		send: callAny,
		headers: { "x-no-fallback": "true" },
		upstream: fail(500),
		poisons: true,
	},
);

// Headers ------------------------------------------------------------------------------------------

for (const [name, headers] of Object.entries({
	session: { "x-session-id": "s-1" },
	source: { "x-source": "example.com" },
	"bad-source": { "x-source": "not a source!" },
	referer: { "HTTP-Referer": "https://example.com/a" },
	debug: { "x-debug": "true" },
	"no-cache": { "x-no-cache": "true" },
	"request-id": { "x-request-id": "mine-1" },
	custom: { "X-LLMGateway-Team": "a", "x-llmgateway-thinking-type": "enabled" },
	agent: { "User-Agent": null },
	origin: { Origin: "https://example.com" },
})) {
	both(`header-${name}`, {}, { headers, coldOnly: true });
}

// The client leaves --------------------------------------------------------------------------------

const slow = stream(events(chunks()), { size: 200, gapMs: 40 });
ask(
	"leaves-stream",
	{},
	{
		streamed: true,
		upstream: slow,
		hangUpAfter: { events: 4 },
		settleMs: 2000,
	},
);
ask(
	"leaves-whole",
	{},
	{
		upstream: reply(completion(), { delayMs: 1800 }),
		hangUpAfter: { ms: 1200 },
		settleMs: 3000,
	},
);
ask(
	"leaves-before-first",
	{},
	{
		streamed: true,
		upstream: reply(events(chunks()), {
			delayMs: 2500,
			headers: { "content-type": "text/event-stream" },
		}),
		hangUpAfter: { ms: 1500 },
		settleMs: 3000,
	},
);
ask("times-out", {}, { upstream: silence(), poisons: true, coldOnly: true });
