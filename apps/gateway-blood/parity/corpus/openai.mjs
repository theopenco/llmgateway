// Everything a request and an answer can look like, with OpenAI as the only provider.
import { createHash } from "node:crypto";
import { gzipSync, brotliCompressSync, deflateSync } from "node:zlib";

import {
	chunks,
	completion,
	dropBeforeHeaders,
	events,
	ordinary,
	pausing,
	reply,
	silence,
	stream,
	usageOf,
} from "../lib/answers.mjs";
import {
	casesWith,
	CHAT,
	fill,
	headersFor,
	HELLO,
	inflight,
	nextTenant,
	pathWindow,
	say,
	SYSTEM,
} from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { orgId, token } from "../lib/seed.mjs";

const { add, call, chat, both } = casesWith({
	model: "openai/gpt-4o-mini",
	env: "openai",
});

// Plain chat -----------------------------------------------------------------------------------

chat("chat/json", {}, { strict: true, cross: true });
chat("chat/stream", { stream: true }, { strict: true, cross: true });
chat("chat/user-only", { messages: [HELLO] });
chat("chat/bare-model-name", { model: "gpt-4o-mini" }, { cross: true });
both("chat/multi-turn", {
	messages: [
		SYSTEM,
		HELLO,
		{ role: "assistant", content: "Hello!" },
		{ role: "user", content: "Again, louder." },
	],
});
chat("chat/assistant-last", {
	messages: [HELLO, { role: "assistant", content: "Hel" }],
});
chat("chat/developer-role", {
	messages: [{ role: "developer", content: "Be brief." }, HELLO],
});
chat("chat/two-system-messages", { messages: [SYSTEM, SYSTEM, HELLO] });
chat("chat/named-user", { messages: [{ ...HELLO, name: "alice" }] });
chat("chat/empty-user-content", { messages: [{ role: "user", content: "" }] });
chat("chat/empty-messages", { messages: [] });
chat("chat/unknown-role", { messages: [{ role: "robot", content: "hi" }] });
chat("chat/null-content", { messages: [{ role: "user", content: null }] });
chat("chat/missing-content", { messages: [{ role: "user" }] });
chat("chat/unknown-message-field", { messages: [{ ...HELLO, mood: "good" }] });
chat("chat/unknown-top-level-field", {
	flavour: "vanilla",
	nested: { a: [1] },
});
chat("chat/stream-false", { stream: false });
chat("chat/stream-null", { stream: null });
chat("chat/stream-string", { stream: "true" });

// Text -----------------------------------------------------------------------------------------
both("text/unicode", say("Grüße, 世界! Привет мир. שלום עולם. ก็"), {
	tenant: "unicode",
});
both("text/emoji", say("👩‍👩‍👧‍👦 🏳️‍🌈 🇲🇦 👍🏽 𝕏 done"));
chat(
	"text/quotes-and-slashes",
	say('He said "hi" \\ / </script> \t tab \r\n newline'),
);
chat(
	"text/control-characters",
	say("\u0001\u001f\u007f\u0080\u2028\u2029\ufeff"),
);
call("text/escaped-ascii", {
	body: '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"\\u0048\\u00e9 \\ud83d\\ude00 \\/ \\b\\f"}]}',
});
call("text/lone-surrogate", {
	body: '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"broken \\ud83d end"}]}',
});
chat("text/nul-character", say("before\u0000after"));
chat("text/only-whitespace", say("   \n\t "));
chat("text/number-like", say("007 1e3 0.10 -0"));
chat("text/long-100kb", say("lorem ipsum dolor sit amet ".repeat(3800)));
chat("text/long-1mb", say("x".repeat(1_048_576)));
chat("text/long-unicode-stream", {
	...say("漢字かな交じり文 ".repeat(8000)),
	stream: true,
});
call("text/invalid-utf8", {
	body: Buffer.concat([
		Buffer.from(
			'{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"a',
		),
		Buffer.from([0xff, 0xc3, 0x28]),
		Buffer.from('b"}]}'),
	]),
});
call("text/pretty-printed-body", {
	body: JSON.stringify(
		{
			model: "openai/gpt-4o-mini",
			messages: [SYSTEM, HELLO],
			temperature: 0.5,
		},
		null,
		"\t",
	),
});
call("text/duplicate-keys", {
	body: '{"model":"openai/gpt-4","model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"first","content":"second"}]}',
});
call("text/reordered-keys", {
	body: '{"stream":false,"top_p":0.5,"messages":[{"content":"hi","role":"user"}],"temperature":1.0,"model":"openai/gpt-4o-mini"}',
});
call("text/number-spellings", {
	body: '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"hi"}],"temperature":1.0,"top_p":1e-1,"max_tokens":1.6e1,"frequency_penalty":-0,"presence_penalty":0.30000000000000004}',
});
chat("text/one-text-part", say([{ type: "text", text: "Just text." }]), {
	cross: true,
});
both(
	"text/several-text-parts",
	say([
		{ type: "text", text: "First. " },
		{ type: "text", text: "Zweite „Zeile“." },
		{ type: "text", text: "" },
	]),
);
chat("text/system-as-parts", {
	messages: [
		{ role: "system", content: [{ type: "text", text: "Be brief." }] },
		HELLO,
	],
});
chat(
	"text/part-with-cache-control",
	say([
		{ type: "text", text: "Cache me.", cache_control: { type: "ephemeral" } },
	]),
);
chat("text/unknown-part-type", say([{ type: "hologram", text: "?" }]));
chat("text/empty-part-list", say([]));

// Parameters -----------------------------------------------------------------------------------

const PARAMETERS = {
	temperature: [0, 0.7, 1, 2, 2.1, -0.1, 1e-7, null, "0.5"],
	top_p: [0, 0.9999, 1, 1.1, null],
	frequency_penalty: [-2, 0, 0.5, 2, 2.5],
	presence_penalty: [-2, 1.25, 2.5],
	max_tokens: [1, 0, -1, 16_384, 1_000_000_000, 1.5, null],
	max_completion_tokens: [64, 0],
	seed: [0, 42, -1],
	stop: ["END", ["a", "b", "c", "d"], ["1", "2", "3", "4", "5"], [], null],
	logprobs: [true, false],
	top_k: [40],
	n: [1],
	user: ["user-123", ""],
	logit_bias: [{ 50256: -100 }],
	parallel_tool_calls: [false],
	store: [true],
	metadata: [{ team: "a" }],
	service_tier: ["auto", "default", "flex", "priority", "nonsense"],
	verbosity: ["low"],
	modalities: [["text"]],
	safety_identifier: ["end-user-7"],
	prompt_cache_key: ["key-1"],
	prediction: [{ type: "content", content: "guess" }],
};
for (const [parameter, values] of Object.entries(PARAMETERS)) {
	for (const value of values) {
		const text = JSON.stringify(value)
			.replace(/[^\w.+-]+/g, "_")
			.slice(0, 24);
		chat(`params/${parameter}=${text}`, { [parameter]: value });
	}
}
chat("params/logprobs-with-top", { logprobs: true, top_logprobs: 5 });
chat("params/top-logprobs-too-high", { logprobs: true, top_logprobs: 21 });
both("params/all-together", {
	temperature: 0.3,
	top_p: 0.8,
	max_tokens: 200,
	frequency_penalty: 0.1,
	presence_penalty: -0.1,
	seed: 7,
	stop: ["\n\n"],
	user: "u",
});
for (const [name, value] of Object.entries({
	usage: { include_usage: true },
	"no-usage": { include_usage: false },
	empty: {},
	null: null,
	unknown: { include_usage: true, include_obfuscation: false },
})) {
	chat(`params/stream-options-${name}`, {
		stream: true,
		stream_options: value,
	});
}
chat("params/stream-options-without-stream", {
	stream_options: { include_usage: true },
});

// Headers --------------------------------------------------------------------------------------

const withHeaders = (name, headers, options = {}) =>
	chat(`headers/${name}`, {}, { headers, ...options });
withHeaders("content-type-charset", {
	"Content-Type": "application/json; charset=utf-8",
});
withHeaders("content-type-uppercase", { "Content-Type": "APPLICATION/JSON" });
withHeaders("content-type-suffix", {
	"Content-Type": "application/vnd.api+json",
});
withHeaders("content-type-second", {
	"Content-Type": "text/plain, application/json",
});
const viaApiKey = (name, extra) => {
	const tenant = nextTenant();
	withHeaders(
		name,
		{ Authorization: null, "x-api-key": token(tenant), ...extra },
		{ tenant },
	);
};
viaApiKey("x-api-key", {});
viaApiKey("x-api-key-and-bad-bearer", { Authorization: "Bearer nope" });
withHeaders(
	"bearer-lowercase",
	{ Authorization: `bearer ${token("t01")}` },
	{ tenant: "t01" },
);
withHeaders(
	"bearer-two-spaces",
	{ Authorization: `Bearer  ${token("t02")}` },
	{ tenant: "t02" },
);
withHeaders("raw-token", { Authorization: token("t03") }, { tenant: "t03" });
withHeaders(
	"lowercase-names",
	{
		Authorization: null,
		"Content-Type": null,
		"User-Agent": null,
		authorization: `Bearer ${token("t04")}`,
		"content-type": "application/json",
		"user-agent": "lower/1",
	},
	{ tenant: "t04" },
);
const requestId = (name, value) =>
	withHeaders(name, { "x-request-id": value }, { callerIds: [value.trim()] });
requestId("request-id", "caller-request-1");
requestId("request-id-forty-chars", "abcdefghijABCDEFGHIJ0123456789abcdefghij");
requestId("request-id-padded", "  padded id  ");
requestId("request-id-long", "r".repeat(300));
const TOO_LONG = "r".repeat(600);
const digest = createHash("sha256").update(TOO_LONG).digest("hex");
withHeaders(
	"request-id-too-long",
	{ "x-request-id": TOO_LONG },
	{ callerIds: [`${TOO_LONG.slice(0, 447)}:${digest}`] },
);
withHeaders("request-id-empty", { "x-request-id": "" });
withHeaders(
	"request-id-latin1",
	{ "x-request-id": "id-\u00e9" },
	{ callerIds: ["id-\u00e9"] },
);
withHeaders(
	"traceparent",
	{
		traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
	},
	{ callerIds: ["0af7651916cd43dd8448eb211c80319c"] },
);
withHeaders(
	"cloud-trace",
	{
		"x-cloud-trace-context": "105445aa7843bc8bf206b12000100000/123456789;o=1",
	},
	{ callerIds: ["105445aa7843bc8bf206b12000100000"] },
);
withHeaders(
	"traceparent-not-sampled",
	{ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00" },
	{ callerIds: ["0af7651916cd43dd8448eb211c80319c"] },
);
withHeaders(
	"cloud-trace-not-sampled",
	{ "x-cloud-trace-context": "105445aa7843bc8bf206b12000100000/12;o=0" },
	{ callerIds: ["105445aa7843bc8bf206b12000100000"] },
);
withHeaders("client-ip", { "x-forwarded-for": "203.0.113.7, 10.0.0.1" });
withHeaders("no-user-agent", { "User-Agent": null });
withHeaders("accept-encoding", { "Accept-Encoding": "gzip, deflate, br" });
withHeaders("app-attribution", {
	"HTTP-Referer": "https://example.com/app",
	"X-Title": "My App",
});
withHeaders("x-source", { "x-source": "my-tool" });
for (const [name, headers] of Object.entries({
	"claude-code": { "User-Agent": "claude-cli/2.0.1 (external, cli)" },
	codex: { "User-Agent": "codex_cli_rs/0.50.0 (Mac OS 26.0; arm64)" },
	opencode: { "User-Agent": "opencode/1.0.0" },
	"fork-of-claw": { "User-Agent": "AnyClaw/2 (linux)" },
	"x-source-agent": { "x-source": "open-code", "User-Agent": "curl/8" },
	"x-source-site": { "x-source": "https://www.lovable.dev" },
	"x-source-invalid": { "x-source": "my app!" },
	"x-source-empty": { "x-source": "", "User-Agent": "aider/0.80" },
	"referer-site": { "HTTP-Referer": "https://bolt.new" },
	"referer-agent": { "HTTP-Referer": "https://hermes-agent.nousresearch.com/" },
	"title-agent": { "X-Title": "Hermes Agent" },
	"other-title-agent": { "X-OpenRouter-Title": "hermes agent" },
	"unknown-source-known-agent": {
		"x-source": "my-tool",
		"User-Agent": "roo-cline/3",
	},
})) {
	withHeaders(`tool/${name}`, headers);
}
chat(
	"headers/tool/refused",
	{ temperature: "hot" },
	{
		headers: { "x-source": "cline", "X-LLMGateway-Run": "42" },
	},
);
withHeaders("custom-metadata-order", {
	"X-LLMGateway-Zone": "b",
	"x-llmgateway-app": 'a "quoted" one',
});
withHeaders("custom-metadata", {
	"X-LLMGateway-Team": "core",
	"X-LLMGateway-Run": "42",
});
withHeaders("custom-metadata-prototype", {
	"X-LLMGateway-__proto__": "nobody",
	"X-LLMGateway-Run": "42",
});
withHeaders("origin", { Origin: "https://example.com" });
withHeaders("no-fallback", { "x-no-fallback": "true" });
withHeaders("no-cache", { "x-no-cache": "true" });
withHeaders("connection-close", { Connection: "close" });
withHeaders("connection-keep-alive", { Connection: "keep-alive" });
withHeaders("expect-continue", { Expect: "100-continue" });
chat("headers/query-string", {}, { path: `${CHAT}?api-version=1` });
chat("headers/trailing-slash", {}, { path: `${CHAT}/` });

// Models ---------------------------------------------------------------------------------------

for (const model of [
	"gpt-4o",
	"gpt-4.1",
	"gpt-4.1-mini",
	"gpt-5.1",
	"gpt-5.2",
	"gpt-5.4-mini",
	"gpt-5.5",
	"gpt-5.6-luna",
	"gpt-6-sol",
	"gpt-6.3-astra",
]) {
	both(`models/${model}`, { model: `openai/${model}` });
}
for (const model of [
	"gpt-5.2-pro",
	"gpt-5.4",
	"gpt-5.4-nano",
	"gpt-5.3-codex",
	"gpt-6-luna",
]) {
	chat(`models/${model}`, { model: `openai/${model}` });
}
chat("models/deactivated", { model: "openai/gpt-4" });
chat("models/uppercase", { model: "OpenAI/GPT-4o-mini" });
chat("models/dated-id", { model: "openai/gpt-4o-mini-2024-07-18" });
chat("models/embedding-model-in-chat", {
	model: "openai/text-embedding-3-small",
});

// Upstream answers ----------------------------------------------------------------------------

const answered = (name, options) =>
	chat(`upstream/${name}`, {}, { upstream: reply(completion(options)) });
answered("usage-missing", { usage: null });
answered("usage-null", { extra: { usage: null } });
answered("usage-only-totals", {
	usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
answered("usage-cached-tokens", {
	usage: usageOf(16, {
		prompt_tokens: 2048,
		total_tokens: 2064,
		prompt_tokens_details: { cached_tokens: 1536, audio_tokens: 0 },
	}),
});
answered("usage-more-cached-than-prompt", {
	usage: usageOf(16, { prompt_tokens_details: { cached_tokens: 100 } }),
});
answered("usage-huge", {
	usage: usageOf(16, {
		prompt_tokens: 1_234_567,
		completion_tokens: 987_654,
		total_tokens: 2_222_221,
	}),
});
answered("usage-zero", {
	usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
});
answered("usage-strings", {
	usage: { prompt_tokens: "10", completion_tokens: "5", total_tokens: "15" },
});
answered("usage-unknown-fields", {
	usage: usageOf(16, { queue_time: 0.0123, nested: { a: null } }),
});
answered("extra-fields", {
	message: { mood: "good" },
	choice: { stop_reason: null },
	extra: { x_provider: { region: "eu", scores: [1, 2.5, 1e21, 1e-9] } },
});
answered("content-null", { content: null });
answered("content-empty", { content: "" });
answered("content-unicode", {
	content: 'Naïve café — 東京 🗼 \u2028 "quoted" \\ \u0007',
});
answered("content-long", {
	content: "All work and no play. ".repeat(5000),
	usage: usageOf(30_000),
});
answered("finish-length", { choice: { finish_reason: "length" } });
answered("finish-content-filter", {
	choice: { finish_reason: "content_filter" },
});
answered("finish-null", { choice: { finish_reason: null } });
answered("finish-unknown", { choice: { finish_reason: "tired" } });
answered("refusal", {
	content: null,
	message: { refusal: "I can't help with that." },
});
answered("logprobs", {
	choice: {
		logprobs: {
			content: [
				{ token: "Hi", logprob: -0.000012, bytes: [72, 105], top_logprobs: [] },
			],
			refusal: null,
		},
	},
});
const jsonText = (name, text, options) =>
	chat(`upstream/${name}`, {}, { upstream: reply(text, options) });
jsonText("json-pretty", JSON.stringify(completion(), null, 2));
jsonText(
	"json-escaped-and-odd-numbers",
	JSON.stringify(completion())
		.replace("The quick", "\\u0054he\\u0020quick")
		.replace("1766500000", "1.7665e9"),
);
jsonText("choices-empty", { ...completion(), choices: [] });
jsonText("choices-missing", { id: "x", object: "chat.completion" });
jsonText("two-choices", {
	...completion(),
	choices: [completion().choices[0], { ...completion().choices[0], index: 1 }],
});
jsonText("content-type-text", JSON.stringify(completion()), {
	headers: { "content-type": "text/plain" },
});
jsonText("response-headers", completion(), {
	headers: {
		"x-request-id": "req_upstream_1",
		"openai-processing-ms": "12",
		"openai-organization": "org-x",
		"set-cookie": "a=b",
	},
});
jsonText("gzip-json", gzipSync(JSON.stringify(completion())), {
	headers: { "content-encoding": "gzip" },
});
jsonText("slow-first-byte", completion(), { delayMs: 300 });
/** `1` in `depth` lists. */
const nested = (depth) => `${"[".repeat(depth)}1${"]".repeat(depth)}`;
jsonText(
	"unknown-field-too-deep",
	JSON.stringify({ ...completion(), details: 0 }).replace(
		'"details":0',
		`"details":${nested(300)}`,
	),
);
// The head of a stream is sent before the provider answers. Whatever comes then goes on under it.
chat(
	"upstream/stream-gzip",
	{ stream: true },
	{
		upstream: reply(gzipSync(events(chunks())), {
			headers: {
				"content-type": "text/event-stream",
				"content-encoding": "gzip",
			},
		}),
	},
);
chat(
	"upstream/stream-odd-index",
	{ stream: true },
	{ upstream: stream(events(chunks()).replaceAll('"index":0', '"index":"0"')) },
);

const streamed = (name, text, options, body = {}) =>
	chat(
		`upstream/stream-${name}`,
		{ stream: true, ...body },
		{ upstream: stream(text, options) },
	);
const UNICODE_TOKENS = ["Zur", "ü", "ck ", "東", "京", " 👩‍👩‍👧 ", "fin"];
const plainEvents = events(chunks());
const unicodeEvents = events(chunks({ tokens: UNICODE_TOKENS }));
streamed("one-write", plainEvents);
streamed("split-7-bytes", unicodeEvents, { size: 7 });
streamed("split-every-byte", events(chunks({ tokens: ["é", "👍"] })), {
	size: 1,
});
streamed("split-inside-character", unicodeEvents, {
	at: [
		Buffer.from(unicodeEvents.slice(0, unicodeEvents.indexOf("東"))).length + 1,
	],
	gapMs: 30,
});
streamed("slow", plainEvents, { size: 900, gapMs: 25 });
streamed("crlf", events(chunks(), "\r\n"));
streamed("cr-lf-split", events(chunks({ tokens: ["a", "b"] }), "\r\n"), {
	size: 11,
});
streamed(
	"comments",
	`: keep-alive\n\n${plainEvents.replaceAll("}\n\n", "}\n\n: ping\n\n")}`,
);
streamed("no-space-after-data", plainEvents.replaceAll("data: ", "data:"));
streamed(
	"event-names",
	plainEvents.replaceAll("data: ", "event: message\ndata: "),
);
streamed(
	"event-ids",
	plainEvents.replaceAll("data: ", "id: 7\nretry: 10\ndata: "),
);
streamed("no-done", plainEvents.replace("data: [DONE]\n\n", ""));
streamed("no-final-newline", plainEvents.trimEnd());
streamed("no-finish-reason", events(chunks({ finish: null })));
streamed(
	"no-usage",
	events(chunks({ usage: null })),
	{},
	{ stream_options: { include_usage: true } },
);
streamed(
	"usage-hidden",
	plainEvents,
	{},
	{ stream_options: { include_usage: false } },
);
streamed(
	"usage-in-every-chunk",
	events(chunks({ extra: { usage: usageOf(3) }, usage: null })),
);
streamed(
	"usage-with-finish",
	events([
		...chunks({ tokens: ["Hi"], finish: null, usage: null }),
		{ ...chunks({ tokens: [], usage: null })[1], usage: usageOf(1) },
	]),
);
streamed(
	"cached-tokens",
	events(
		chunks({
			usage: usageOf(16, {
				prompt_tokens: 2048,
				prompt_tokens_details: { cached_tokens: 1024 },
			}),
		}),
	),
);
streamed(
	"extra-fields",
	events(
		chunks({
			extra: { x_provider: { a: 1.0 }, obfuscation: "abc" },
			delta: { mood: "ok" },
		}),
	),
);
streamed("finish-length", events(chunks({ finish: "length" })));
streamed("finish-content-filter", events(chunks({ finish: "content_filter" })));
streamed("empty-completion", events(chunks({ tokens: [], usage: usageOf(0) })));
streamed("only-done", "data: [DONE]\n\n");
streamed("empty-body", "");
streamed(
	"unparsable-event",
	plainEvents.replace("data: {", "data: {not json}\n\ndata: {"),
);
streamed("empty-data-line", `data: \n\n${plainEvents}`);
streamed(
	"wide-spaces",
	plainEvents
		.replaceAll("data: {", "data:\u00a0{")
		.replaceAll("}\n\n", "}\u3000\n\n"),
);
// U+10D800 is what stands for half a character inside of the Blood gateway.
streamed(
	"private-characters",
	events(chunks({ tokens: ["\u{10d800}", "<1>", "<2>", "\u{10dbff}", "."] }))
		.replace("<1>", String.raw`\ud83d`)
		.replace("<2>", String.raw`\ude00`),
);
streamed(
	"call-with-an-object",
	events([
		...chunks({ tokens: ["Hi"], finish: null, usage: null }),
		...chunks({
			tokens: [null],
			finish: "tool_calls",
			delta: {
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: {
							name: "get_weather",
							arguments: { city: "Rabat", 1: 2 },
						},
					},
				],
			},
		}),
	]),
);
streamed(
	"long-output",
	events(chunks({ tokens: Array.from({ length: 1500 }, (_, i) => ` w${i}`) })),
);
streamed("big-event", events(chunks({ tokens: ["y".repeat(200_000)] })), {
	size: 16_384,
});
chat(
	"upstream/json-for-a-stream",
	{ stream: true },
	{ upstream: reply(completion()) },
);
chat("upstream/stream-for-json", {}, { upstream: stream(plainEvents) });

// Refusals -------------------------------------------------------------------------------------

chat("refuse/identifier-too-deep", {
	temperature: "hot",
	user: "customer-1",
	safety_identifier: JSON.parse(nested(300)),
});

const refused = (name, options) =>
	call(`refuse/${name}`, {
		body: { model: "openai/gpt-4o-mini", messages: [HELLO] },
		...options,
	});
refused("no-key", { headers: { Authorization: null } });
refused("unknown-key", {
	headers: { Authorization: "Bearer parity-token-does-not-exist" },
});
refused("empty-bearer", { headers: { Authorization: "Bearer " } });
refused("basic-auth", { headers: { Authorization: "Basic dXNlcjpwYXNz" } });
for (const tenant of [
	"keyoff",
	"keydeleted",
	"keyexpired",
	"orgoff",
	"orgdeleted",
	"projectoff",
	"projectdeleted",
	"nocredits",
	"negative",
	"lowcredits",
	"keylimit",
	"keyperiod",
	"iamdeny",
	"iamprovider",
	"apikeysmode",
]) {
	refused(tenant, { tenant, cross: tenant === "nocredits" });
}
refused("nocredits-stream", {
	tenant: "nocredits",
	body: { model: "openai/gpt-4o-mini", messages: [HELLO], stream: true },
});
refused("malformed-json", {
	body: '{"model": "openai/gpt-4o-mini", "messages": [',
});
refused("empty-body", { body: "" });
refused("json-array", { body: "[]" });
refused("json-scalar", { body: "42" });
refused("trailing-garbage", {
	body: '{"model":"openai/gpt-4o-mini","messages":[]} x',
});
refused("deeply-nested", {
	body: `{"model":"openai/gpt-4o-mini","messages":${"[".repeat(5000)}${"]".repeat(5000)}}`,
});
refused("wrong-content-type", { headers: { "Content-Type": "text/plain" } });
refused("no-content-type", { headers: { "Content-Type": null } });
refused("unknown-model", {
	body: { model: "openai/gpt-nope", messages: [HELLO] },
});
refused("unknown-provider", {
	body: { model: "nope/gpt-4o-mini", messages: [HELLO] },
});
refused("missing-model", { body: { messages: [HELLO] } });
refused("empty-model", { body: { model: "", messages: [HELLO] } });
refused("model-not-a-string", { body: { model: 5, messages: [HELLO] } });
refused("missing-messages", { body: { model: "openai/gpt-4o-mini" } });
refused("messages-not-a-list", {
	body: { model: "openai/gpt-4o-mini", messages: "hi" },
});
refused("several-problems", {
	body: { model: 5, messages: "hi", temperature: "x" },
});
refused("wrong-content-type-and-no-key", {
	headers: { "Content-Type": "text/plain", Authorization: null },
});

// t05, t09, t13, t17 and t21 are new organizations: 600 requests a minute, 5 at once, $25 a day.
refused("rate-limit-reached", {
	tenant: "t05",
	before: fill(pathWindow("t05"), 600, 10_400),
});
refused("rate-limit-reached-stream", {
	tenant: "t09",
	before: fill(pathWindow("t09"), 600, 10_400),
	body: { model: "openai/gpt-4o-mini", messages: [HELLO], stream: true },
});
refused("rate-limit-last-slot", {
	tenant: "t13",
	before: fill(pathWindow("t13"), 599, 10_400),
});
refused("rate-limit-expired-entries", {
	tenant: "t17",
	before: fill(pathWindow("t17"), 600, 61_000),
});
refused("rate-limit-raised-by-tier", {
	tenant: "t06",
	before: fill(pathWindow("t06"), 600, 10_400),
});
refused("inflight-limit-reached", {
	tenant: "t21",
	leavesHeld: true,
	before: fill(inflight("t21"), 5, 5_000),
});
refused("inflight-limit-raised-by-tier", {
	tenant: "t10",
	leavesHeld: true,
	before: fill(inflight("t10"), 5, 5_000),
});
refused("inflight-stale-entries", {
	tenant: "t05",
	before: fill(inflight("t05"), 5, 1_810_000),
});
refused("held-spend-leaves-no-room", {
	tenant: "lowcredits",
	leavesHeld: true,
	before: async (redis) => {
		await redis.hset(
			`spend_hold:${orgId("lowcredits")}`,
			"parity-hold",
			`900000|${Date.now() + 80_000}`,
		);
	},
});
const spendCap = (tenant, spent) => async (redis) => {
	const day = new Date().toISOString().slice(0, 10);
	await redis.set(
		`spend_cap:daily:${orgId(tenant)}:${day}`,
		spent,
		"EX",
		172_800,
	);
	await redis.set(
		`spend_cap:monthly:${orgId(tenant)}:${day.slice(0, 7)}`,
		spent,
		"EX",
		3_024_000,
	);
};
refused("spend-cap-reached", { tenant: "t01", before: spendCap("t01", "25") });
refused("spend-cap-almost-reached", {
	tenant: "t09",
	before: spendCap("t09", "24.999999"),
});
refused("spend-cap-partly-used", {
	tenant: "t12",
	before: spendCap("t12", "0.1"),
});

// Upstream failures ----------------------------------------------------------------------------

const errorBody = (message, code = null, type = "invalid_request_error") => ({
	error: { message, type, param: null, code },
});
const failure = (name, upstream, options = {}) =>
	both(`fail/${name}`, {}, { upstream, ...options });
failure("400", reply(errorBody("Invalid value: 'x'."), { status: 400 }));
failure(
	"400-context-length",
	reply(
		errorBody(
			"This model's maximum context length is 128000 tokens.",
			"context_length_exceeded",
		),
		{ status: 400 },
	),
);
failure(
	"400-not-json",
	reply("<html>bad request</html>", {
		status: 400,
		headers: { "content-type": "text/html" },
	}),
);
failure(
	"404",
	reply(errorBody("The model does not exist", "model_not_found"), {
		status: 404,
	}),
);
failure("422", reply(errorBody("Unprocessable"), { status: 422 }));
failure(
	"429",
	reply(errorBody("Rate limit reached", "rate_limit_exceeded", "requests"), {
		status: 429,
		headers: { "retry-after": "7" },
	}),
);
failure(
	"500",
	reply(errorBody("The server had an error", null, "server_error"), {
		status: 500,
	}),
);
failure("503-empty-body", reply("", { status: 503 }));
failure("500-then-ok", [
	reply(errorBody("Try again", null, "server_error"), { status: 500 }),
	ordinary,
]);
failure("connection-refused", ordinary, { refuseUpstream: true });
failure("dropped-before-headers", dropBeforeHeaders());
failure("dropped-then-ok", [dropBeforeHeaders(), ordinary]);
failure("timeout-before-headers", silence(), { usesTimeout: true });
chat(
	"fail/cut-mid-json",
	{},
	{ upstream: reply(completion(), { cutAt: 300 }) },
);
chat(
	"fail/json-truncated-but-closed",
	{},
	{ upstream: reply(JSON.stringify(completion()).slice(0, 300)) },
);
chat("fail/empty-200", {}, { upstream: reply("") });
chat(
	"fail/empty-completion",
	{},
	{
		upstream: reply(completion({ content: "", usage: usageOf(0) })),
	},
);
chat(
	"fail/error-in-200-json",
	{},
	{ upstream: reply(errorBody("Overloaded", "overloaded", "server_error")) },
);
const failedStream = (name, upstream, options) =>
	chat(`fail/stream-${name}`, { stream: true }, { upstream, ...options });
const half = Math.floor(plainEvents.length / 2);
failedStream("cut-mid-event", stream(plainEvents, { cutAfter: half }));
failedStream(
	"cut-between-events",
	stream(plainEvents, {
		cutAfter: plainEvents.indexOf("\n\n", half) + 2,
	}),
);
failedStream(
	"cut-before-first-token",
	stream(plainEvents, { cutAfter: plainEvents.indexOf("\n\n") + 2 }),
);
failedStream("cut-before-any-event", stream(plainEvents, { cutAfter: 0 }));
const errorEvent = `data: ${JSON.stringify(errorBody("The server had an error", null, "server_error"))}\n\n`;
failedStream("error-event-first", stream(`${errorEvent}data: [DONE]\n\n`));
failedStream(
	"error-event-in-the-middle",
	stream(
		`${plainEvents.slice(0, plainEvents.indexOf("\n\n", half) + 2)}${errorEvent}data: [DONE]\n\n`,
	),
);
failedStream(
	"timeout-mid-stream",
	stream(plainEvents.slice(0, plainEvents.indexOf("\n\n", half) + 2), {
		holdMs: 6000,
	}),
	{ usesTimeout: true },
);
failure(
	"401",
	reply(errorBody("Incorrect API key provided", "invalid_api_key"), {
		status: 401,
	}),
	{ poisons: true },
);
failure(
	"403",
	reply(errorBody("Country not supported", "unsupported_country"), {
		status: 403,
	}),
	{ poisons: true },
);

// Client disconnects ---------------------------------------------------------------------------

const slowStream = pausing(
	events(chunks({ tokens: Array.from({ length: 40 }, (_, i) => ` t${i}`) })),
	2400,
);
chat(
	"disconnect/mid-stream",
	{ stream: true },
	{ upstream: slowStream, hangUpAfter: { events: 1, ms: 400 } },
);
chat(
	"disconnect/before-first-token",
	{ stream: true },
	{ upstream: silence(), hangUpAfter: { ms: 300 } },
);
chat(
	"disconnect/json-waiting",
	{},
	{ upstream: reply(completion(), { delayMs: 800 }), hangUpAfter: { ms: 300 } },
);
chat(
	"disconnect/after-last-event",
	{ stream: true },
	{ upstream: ordinary, hangUpAfter: { events: 20 } },
);

// Tenants and caches ---------------------------------------------------------------------------

for (const tenant of [
	"keylimitok",
	"projectlimit",
	"iamallow",
	"noretention",
	"hybrid",
	"byok",
	"hybridbyok",
	"enterprise",
	"pro",
	"pinnedtier",
	"orgrpm",
]) {
	chat(
		`tenant/${tenant}`,
		{},
		{ tenant, cross: ["noretention", "iamallow"].includes(tenant) },
	);
}
chat("tenant/orgrpm-reached", {}, { tenant: "orgrpm", warmUp: 1 });
both("cache/response-caching", {}, { tenant: "caching" });
chat(
	"cache/response-caching-refused",
	{},
	{
		tenant: "caching",
		headers: { "x-no-cache": "true" },
	},
);
/** Between filling the caches and the measured request, a row changes and its table is invalidated. */
const changes = (name, sql, undo, tables) =>
	chat(
		`cache/invalidate-${name}`,
		{},
		{ tenant: "invalidate", change: { sql, undo, tables } },
	);
changes(
	"organization-credits",
	`update organization set credits = 0 where id = '${orgId("invalidate")}'`,
	`update organization set credits = 100 where id = '${orgId("invalidate")}'`,
	["organization"],
);
changes(
	"api-key-disabled",
	"update api_key set status = 'inactive' where id = 'parity-key-invalidate'",
	"update api_key set status = 'active' where id = 'parity-key-invalidate'",
	["api_key"],
);
changes(
	"discount-added",
	`insert into discount (id, organization_id, provider, model, discount_percent) values ('parity-discount', '${orgId("invalidate")}', 'openai', 'gpt-4o-mini', 0.5) on conflict (id) do nothing`,
	"delete from discount where id = 'parity-discount'",
	["discount"],
);
chat(
	"cache/only-table-stamp-bumped",
	{},
	{
		tenant: "invalidate",
		change: { stampOnly: ["organization", "api_key", "project", "discount"] },
	},
);
// Tools and other parameters --------------------------------------------------------------------

const TOOL = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Weather for a city",
		parameters: {
			type: "object",
			properties: { city: { type: "string" } },
			required: ["city"],
		},
	},
};
const PIXEL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const toolCall = {
	id: "call_1",
	type: "function",
	function: { name: "get_weather", arguments: '{"city":"Rabat"}' },
};
both("defer/tools", { tools: [TOOL] });
chat(
	"defer/tool-call-answer",
	{ tools: [TOOL], tool_choice: "required" },
	{
		upstream: reply(
			completion({
				content: null,
				message: { tool_calls: [toolCall] },
				choice: { finish_reason: "tool_calls" },
			}),
		),
	},
);
chat("defer/tool-result-turn", {
	tools: [TOOL],
	messages: [
		HELLO,
		{ role: "assistant", content: null, tool_calls: [toolCall] },
		{ role: "tool", tool_call_id: "call_1", content: "21 degrees" },
	],
});
chat(
	"defer/image-part",
	say([
		{ type: "text", text: "What is this?" },
		{ type: "image_url", image_url: { url: PIXEL } },
	]),
);
chat(
	"defer/response-format-json",
	{
		response_format: { type: "json_object" },
		messages: [{ role: "user", content: "Answer in JSON." }],
	},
	{ upstream: reply(completion({ content: '{"ok":true}' })) },
);
chat(
	"defer/response-format-schema",
	{
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "answer",
				strict: true,
				schema: {
					type: "object",
					properties: { ok: { type: "boolean" } },
					required: ["ok"],
					additionalProperties: false,
				},
			},
		},
	},
	{ upstream: reply(completion({ content: '{"ok":true}' })) },
);
chat("defer/response-format-text", { response_format: { type: "text" } });
both("defer/reasoning-effort", {
	model: "openai/gpt-5.1",
	reasoning_effort: "low",
});
chat("defer/reasoning-object", {
	model: "openai/gpt-5.1",
	reasoning: { effort: "high" },
});
chat("defer/reasoning-on-plain-model", { reasoning_effort: "high" });
chat("defer/n-2", { n: 2 });
chat("defer/models-chain", { models: ["openai/gpt-4o-mini", "openai/gpt-4o"] });
chat("defer/plugins", { plugins: [{ id: "response-healing" }] });
chat("defer/web-search", { web_search: true });
chat("defer/auto-model", { model: "auto" });
for (const [name, headers] of Object.entries({
	"session-id": { "x-session-id": "session-1" },
	"session-affinity": { "x-session-affinity": "affinity-1" },
})) {
	chat(`defer/${name}`, {}, { headers });
}
const get = (name, path, options = {}) =>
	call(name, { method: "GET", path, ...options });
get("defer/v1-models", "/v1/models");
get("defer/v1-models-no-key", "/v1/models", {
	headers: { Authorization: null },
});
get("defer/v1-key", "/v1/key");
const post = (name, path, body, options = {}) =>
	call(name, { path, body, ...options });
post("defer/v1-messages", "/v1/messages", {
	model: "openai/gpt-4o-mini",
	max_tokens: 64,
	messages: [HELLO],
});
post("defer/v1-messages-stream", "/v1/messages", {
	model: "openai/gpt-4o-mini",
	max_tokens: 64,
	messages: [HELLO],
	stream: true,
});
post("defer/v1-responses", "/v1/responses", {
	model: "openai/gpt-4o-mini",
	input: "Say hello.",
});
post("defer/v1-responses-stream", "/v1/responses", {
	model: "openai/gpt-4o-mini",
	input: "Say hello.",
	stream: true,
});
post("defer/v1-embeddings", "/v1/embeddings", {
	model: "openai/text-embedding-3-small",
	input: ["a", "b"],
});
post("defer/v1-moderations-bad-body", "/v1/moderations", { nothing: true });

// HTTP -----------------------------------------------------------------------------------------

get("http/root", "/", { headers: { Authorization: null } });
get("http/livez", "/livez", { headers: { Authorization: null } });
get("http/health", "/health", { headers: { Authorization: null } });
get("http/health-deep", "/health/deep", { headers: { Authorization: null } });
get("http/unknown-path", "/nope");
get("http/unknown-v1-path", "/v1/nope");
get("http/get-on-chat", CHAT);
call("http/put-on-chat", { method: "PUT", body: { a: 1 } });
call("http/delete-on-chat", { method: "DELETE" });
call("http/head-root", { method: "HEAD", path: "/" });
call("http/head-chat", { method: "HEAD" });
call("http/options-preflight", {
	method: "OPTIONS",
	headers: {
		Authorization: null,
		Origin: "https://example.com",
		"Access-Control-Request-Method": "POST",
		"Access-Control-Request-Headers": "authorization,content-type",
	},
});
get("http/encoded-path", "/v1/chat%2Fcompletions");
get("http/dot-segments", "/v1/../livez");
get("http/double-slash", "//v1/models");

const plainBody = JSON.stringify({
	model: "openai/gpt-4o-mini",
	messages: [SYSTEM, HELLO],
});
const streamBody = JSON.stringify({
	model: "openai/gpt-4o-mini",
	messages: [SYSTEM, HELLO],
	stream: true,
});
const encoded = (name, encoding, body) =>
	call(`http/body-${name}`, {
		body,
		headers: { "Content-Encoding": encoding },
	});
encoded("gzip", "gzip", gzipSync(plainBody));
encoded("deflate", "deflate", deflateSync(plainBody));
encoded("br", "br", brotliCompressSync(plainBody));
encoded("gzip-broken", "gzip", Buffer.from("not gzip"));
encoded("encoding-identity", "identity", plainBody);
encoded("encoding-unknown", "lzma", plainBody);

/** Requests written as raw steps on one socket. */
function raw(name, methods, build, options = {}) {
	const tenant = options.tenant ?? nextTenant();
	add(`http/${name}`, { tenant, methods, steps: build(tenant), ...options });
}
const encode = (tenant, body, changes, method = "POST", path = CHAT) =>
	encodeRequest({
		method,
		path,
		headers: headersFor(tenant, body, changes),
		body,
	});
const chunkedBody = (text, size) => {
	const bytes = Buffer.from(text);
	const parts = [];
	for (let i = 0; i < bytes.length; i += size) {
		const part = bytes.subarray(i, i + size);
		parts.push(
			Buffer.from(`${part.length.toString(16)}\r\n`),
			part,
			Buffer.from("\r\n"),
		);
	}
	return Buffer.concat([...parts, Buffer.from("0\r\n\r\n")]);
};
for (const [name, body, size] of [
	["body-chunked", plainBody, 20],
	["body-chunked-stream", streamBody, 1],
	["body-chunked-refused", `{"temperature":9,${plainBody.slice(1)}`, 64],
	["body-chunked-not-json", plainBody.slice(1), 64],
	["body-chunked-handed-over", `{"n":2,${plainBody.slice(1)}`, 64],
]) {
	raw(name, ["POST", "POST"], (tenant) => {
		const head = encodeRequest({
			path: CHAT,
			headers: headersFor(tenant, body, { "Transfer-Encoding": "chunked" }),
		});
		const bytes = Buffer.concat([head, chunkedBody(body, size)]);
		return [
			{ write: bytes.subarray(0, head.length + 30) },
			{ sleep: 30 },
			{ write: bytes.subarray(head.length + 30) },
			{ expect: 1 },
			{ write: encode(tenant, plainBody) },
			{ expect: 2 },
		];
	});
}
raw("body-in-two-writes", ["POST"], (tenant) => {
	const bytes = encode(tenant, plainBody);
	return [
		{ write: bytes.subarray(0, bytes.length - 40) },
		{ sleep: 60 },
		{ write: bytes.subarray(bytes.length - 40) },
		{ expect: 1 },
	];
});
raw("headers-in-two-writes", ["POST"], (tenant) => {
	const bytes = encode(tenant, plainBody);
	return [
		{ write: bytes.subarray(0, 60) },
		{ sleep: 60 },
		{ write: bytes.subarray(60) },
		{ expect: 1 },
	];
});
raw("body-shorter-than-length", ["POST"], (tenant) => [
	{ write: encode(tenant, plainBody).subarray(0, -10) },
	{ sleep: 50 },
	{ end: true },
	{ sleep: 200 },
]);
raw("keep-alive-reuse", ["POST", "POST", "GET"], (tenant) => [
	{ write: encode(tenant, plainBody) },
	{ expect: 1 },
	{ write: encode(tenant, streamBody) },
	{ expect: 2 },
	{
		write: encode(tenant, undefined, { Authorization: null }, "GET", "/livez"),
	},
	{ expect: 3 },
]);
raw("blank-line-between", ["POST", "POST"], (tenant) => [
	{ write: encode(tenant, plainBody) },
	{ expect: 1 },
	{ write: Buffer.concat([Buffer.from("\r\n"), encode(tenant, plainBody)]) },
	{ expect: 2 },
]);
raw("keep-alive-after-refusal", ["POST", "POST"], (tenant) => [
	{ write: encode(tenant, plainBody, { "Content-Type": "text/plain" }) },
	{ expect: 1 },
	{ write: encode(tenant, plainBody) },
	{ expect: 2 },
]);
raw("pipelined-health", ["GET", "GET", "GET"], (tenant) => [
	{
		write: Buffer.concat(
			Array.from({ length: 3 }, () =>
				encode(tenant, undefined, { Authorization: null }, "GET", "/livez"),
			),
		),
	},
	{ expect: 3 },
]);
raw("pipelined-chat", ["POST", "GET"], (tenant) => [
	{
		write: Buffer.concat([
			encode(tenant, streamBody),
			encode(tenant, undefined, { Authorization: null }, "GET", "/livez"),
		]),
	},
	{ expect: 2 },
]);
raw("http-1-0", ["GET"], () => [
	{ write: Buffer.from("GET /livez HTTP/1.0\r\n\r\n") },
	{ expect: 1 },
	{ sleep: 50 },
]);
raw("no-host-header", ["GET"], () => [
	{ write: Buffer.from("GET /livez HTTP/1.1\r\n\r\n") },
	{ expect: 1 },
]);
raw("garbage-request", ["GET"], () => [
	{ write: Buffer.from("hello there\r\n\r\n") },
	{ expect: 1 },
]);
raw("length-and-chunked", ["POST"], (tenant) => {
	const head = encodeRequest({
		path: CHAT,
		headers: [
			...headersFor(tenant, plainBody, { "Transfer-Encoding": "chunked" }),
			["Content-Length", String(plainBody.length)],
		],
	});
	return [
		{ write: Buffer.concat([head, chunkedBody(plainBody, 64)]) },
		{ expect: 1 },
	];
});

// Production timeouts --------------------------------------------------------------------------

chat(
	"slow/keepalive-comment",
	{ stream: true },
	{
		slow: true,
		// The provider also keeps the body open for one gap after its last event.
		timeoutMs: 45_000,
		upstream: stream(plainEvents, { at: [half], gapMs: 16_500 }),
	},
);
