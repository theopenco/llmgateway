// messages/*: POST /v1/messages, Anthropic's format in front of every model: answers and streams with thinking, tools and
// documents, every refusal, providers that fail before and inside a stream, clients that leave, limits and tenants.
import { setTimeout } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { dropBeforeHeaders, reply, silence, stream } from "../lib/answers.mjs";
import {
	casesWith,
	fill,
	headersFor,
	HELLO,
	inflight,
	nextTenant,
} from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import {
	fail,
	failInside,
	sayNothing,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";

const PATH = "/v1/messages";
const { add, call } = casesWith({ env: "all", coldOnly: true });

function routeOf(provider, matches = () => true) {
	const found = textRoutes.find(
		(route) =>
			route.provider === provider &&
			route.mapping.tools &&
			matches(route.mapping, route.model),
	);
	if (!found) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${provider}/${found.model.id}`;
}

const adaptive = (mapping) => mapping.reasoningMode === "adaptive";
const budgeted = (mapping) => mapping.reasoning && !adaptive(mapping);
const CLAUDE = routeOf("anthropic", budgeted);
const ADAPTIVE = routeOf("anthropic", adaptive);
const PICKED = CLAUDE.slice(CLAUDE.indexOf("/") + 1);
const MODELS = {
	claude: CLAUDE,
	adaptive: ADAPTIVE,
	converse: routeOf(
		"aws-bedrock",
		(mapping) =>
			mapping.externalId.startsWith("anthropic.") && !mapping.apiFormat,
	),
	vertex: routeOf("vertex-anthropic"),
	openai: routeOf("openai"),
	thinker: routeOf("openai", (mapping) => mapping.reasoning),
	google: routeOf("google-ai-studio", (mapping) => mapping.reasoning),
	groq: routeOf("groq"),
};

const base = { model: CLAUDE, max_tokens: 4000, messages: [HELLO] };

function send(name, body, { headers, ...options } = {}) {
	call(`messages/${name}`, { path: PATH, body, headers, ...options });
}
/** A message, once plain and once streamed. */
function both(name, body = {}, options = {}) {
	const spoken = { upstream: speak(), ...options };
	send(name, { ...base, ...body }, spoken);
	send(`${name}-stream`, { ...base, ...body, stream: true }, spoken);
}
const say = (content) => ({ messages: [{ role: "user", content }] });

// Answers ------------------------------------------------------------------------------------------

const TOOLS = [
	{
		name: "get_weather",
		description: "Weather for a city",
		input_schema: {
			type: "object",
			properties: { city: { type: "string" }, days: { type: "integer" } },
			required: ["city"],
		},
	},
	{
		name: "get_time",
		input_schema: { type: "object", properties: {} },
		cache_control: { type: "ephemeral" },
	},
];
const FULL = { reasoning: ["Let me ", "think.\n", "→ yes."] };
for (const [name, model] of Object.entries(MODELS)) {
	both(`text-${name}`, { model }, { coldOnly: name !== "claude" });
	both(
		`tools-${name}`,
		{ model, tools: TOOLS },
		{ upstream: speak({ tools: TOOL_CALLS }) },
	);
	both(
		`everything-${name}`,
		{ model, tools: TOOLS, output_config: { effort: "medium" } },
		{ upstream: speak({ ...FULL, tools: TOOL_CALLS }, { size: 97 }) },
	);
	both(
		`only-tools-${name}`,
		{ model, tools: TOOLS },
		{ upstream: speak({ text: [], tools: TOOL_CALLS.slice(0, 1) }) },
	);
}
for (const finish of ["length", "filter"]) {
	both(`finish-${finish}`, {}, { upstream: speak({ text: ["Half"], finish }) });
	both(
		`finish-${finish}-openai`,
		{ model: MODELS.openai },
		{ upstream: speak({ text: ["Half"], finish }) },
	);
}
both("silent", {}, { upstream: sayNothing() });
both("silent-openai", { model: MODELS.openai }, { upstream: sayNothing() });
both("no-usage", {}, { upstream: speak({ usage: null }) });
both("odd-text", say('"\\ \u0001\u2028 \ud83d\ude80 \ud83d </script>'), {
	upstream: speak({ text: ['"\\\n', "\u2028 \ud83d\ude80", "", " "] }),
});
/** Half a character, and one that stands in for a half in Blood. */
for (const [name, model] of Object.entries(MODELS)) {
	const used = {
		...{ type: "tool_use", id: "toolu_1", name: "get_weather" },
		input: { city: "\u{10d800} \ud83d" },
	};
	const content = ["\u{10d800}", "Cut \ud83d"].map((text) => ({
		type: "text",
		text,
	}));
	both(
		`odd-results-${name}`,
		{
			model,
			tools: TOOLS,
			messages: [
				HELLO,
				{ role: "assistant", content: [used] },
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "toolu_1", content }],
				},
			],
		},
		{ coldOnly: true },
	);
}
both("bytes", {}, { upstream: speak(FULL, { size: 1 }) });

// Blocks only Anthropic has ------------------------------------------------------------------------

const PAGE = "https://example.com/zürich?a=1&b=2";
const SEARCHED = [
	{ type: "text", text: "I look it up." },
	{
		type: "server_tool_use",
		id: "srvtoolu_01Parity",
		name: "web_search",
		input: { query: "weather" },
	},
	{
		type: "web_search_tool_result",
		tool_use_id: "srvtoolu_01Parity",
		content: [
			{
				type: "web_search_result",
				url: PAGE,
				title: "Weather",
				encrypted_content: "EqgfCioIARgB",
				page_age: "2 days",
			},
		],
	},
	{
		type: "text",
		text: "It is fine.",
		citations: [
			{
				type: "web_search_result_location",
				cited_text: "fine",
				url: PAGE,
				title: "Weather",
				encrypted_index: "Eo8BCioIAhgB",
			},
		],
	},
];
const THOUGHT = [
	{ type: "thinking", thinking: "Hm.", signature: "EqQBSignatureOne==" },
	{ type: "redacted_thinking", data: "EmwKAhgBEgy3va3pzix" },
	{ type: "text", text: "Yes." },
];
const usage = {
	input_tokens: 21,
	cache_creation_input_tokens: 0,
	cache_read_input_tokens: 0,
	output_tokens: 30,
	server_tool_use: { web_search_requests: 1 },
};
const event = (type, data = {}) =>
	`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const DELTAS = {
	text: ({ text, citations = [] }) => [
		{ text: "" },
		...citations.map((citation) => ({ type: "citations_delta", citation })),
		{ type: "text_delta", text },
	],
	thinking: ({ thinking, signature }) => [
		{ thinking: "", signature: "" },
		{ type: "thinking_delta", thinking },
		{ type: "signature_delta", signature },
	],
	server_tool_use: ({ input }) => [
		{ input: {} },
		{ type: "input_json_delta", partial_json: JSON.stringify(input) },
	],
};
/** Anthropic's answer with exactly these blocks. */
const blocks = (content, extra = {}) => {
	const message = {
		id: "msg_01ParityBlocks",
		type: "message",
		role: "assistant",
		model: "claude",
		stop_reason: null,
		stop_sequence: null,
	};
	return (ask) => {
		if (!ask.json.stream) {
			return reply({
				...message,
				content,
				stop_reason: "end_turn",
				usage,
				...extra,
			})(ask);
		}
		return stream(
			[
				event("message_start", { message: { ...message, content: [], usage } }),
				...content.flatMap((block, index) => {
					const [start, ...deltas] = DELTAS[block.type]?.(block) ?? [{}];
					const { citations: _, ...plain } = block;
					return [
						event("content_block_start", {
							index,
							content_block: { ...plain, ...start },
						}),
						...deltas.map((delta) =>
							event("content_block_delta", { index, delta }),
						),
						event("content_block_stop", { index }),
					];
				}),
				event("message_delta", {
					delta: { stop_reason: "end_turn", stop_sequence: null, ...extra },
					usage,
				}),
				event("message_stop"),
			].join(""),
		)(ask);
	};
};
const SEARCH_TOOL = {
	type: "web_search_20250305",
	name: "web_search",
	max_uses: 3,
};
both("blocks-search", { tools: [SEARCH_TOOL] }, { upstream: blocks(SEARCHED) });
both(
	"blocks-thinking",
	{ thinking: { type: "enabled", budget_tokens: 2000 } },
	{ upstream: blocks(THOUGHT) },
);
both(
	"blocks-stop-sequence",
	{ stop_sequences: ["END", "\n\n"] },
	{
		upstream: blocks(SEARCHED.slice(0, 1), {
			stop_reason: "stop_sequence",
			stop_sequence: "END",
		}),
	},
);
both(
	"blocks-paused",
	{ tools: [SEARCH_TOOL] },
	{ upstream: blocks(SEARCHED.slice(0, 3), { stop_reason: "pause_turn" }) },
);

// Requests -----------------------------------------------------------------------------------------

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const picture = {
	type: "image",
	source: { type: "base64", media_type: "image/png", data: PNG },
};
const pdf = {
	type: "document",
	source: {
		type: "base64",
		media_type: "application/pdf",
		data: "JVBERi0xLjQKJSVFT0Y=",
	},
	title: "Paper",
};
const used = (content, more = {}) => ({
	tools: TOOLS,
	messages: [
		HELLO,
		{
			role: "assistant",
			content: [
				THOUGHT[0],
				{ type: "text", text: "I ask." },
				{
					type: "tool_use",
					id: "toolu_1",
					name: "get_weather",
					input: { city: "Zürich" },
				},
			],
		},
		{
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_1", content, ...more },
				{ type: "text", text: "And now?" },
			],
		},
	],
});
const REQUESTS = {
	system: { system: "Be brief." },
	"system-blocks": {
		system: [
			{ type: "text", text: "Be brief." },
			{ type: "text", text: "And kind." },
		],
	},
	"system-cached": {
		system: [
			{
				type: "text",
				text: "Be brief.",
				cache_control: { type: "ephemeral", ttl: "1h" },
			},
		],
	},
	cached: say([
		{ type: "text", text: "Hello.", cache_control: { type: "ephemeral" } },
	]),
	knobs: {
		temperature: 0.3,
		top_p: 0.9,
		top_k: 40,
		stop_sequences: ["END"],
	},
	"tool-result": used("21 °C"),
	"tool-result-error": used("No such city", { is_error: true }),
	"tool-result-picture": used([{ type: "text", text: "Look:" }, picture]),
	"tool-result-empty": used([]),
	"choice-any": { tools: TOOLS, tool_choice: { type: "any" } },
	"choice-tool": {
		tools: TOOLS,
		tool_choice: {
			type: "tool",
			name: "get_time",
			disable_parallel_tool_use: true,
		},
	},
	"choice-none": { tools: TOOLS, tool_choice: { type: "none" } },
	picture: say([picture, { type: "text", text: "What is it?" }]),
	document: say([pdf, { type: "text", text: "Sum it up." }]),
	"document-text": say([
		{
			type: "document",
			source: { type: "text", media_type: "text/plain", data: "A text." },
		},
	]),
	format: {
		output_config: {
			format: {
				type: "json_schema",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					required: ["a"],
					additionalProperties: false,
				},
			},
		},
	},
	history: {
		messages: [
			HELLO,
			{ role: "assistant", content: SEARCHED },
			{ role: "user", content: "Sure?" },
			{ role: "assistant", content: THOUGHT },
			HELLO,
		],
	},
	metadata: {
		metadata: {
			user_id:
				"user_0f_account_1a_session_9b2c7f3e-1111-4222-8333-444455556666",
		},
	},
	"openai-extras": { response_format: { type: "text" }, n: 2, stop: "x" },
};
for (const [name, body] of Object.entries(REQUESTS)) {
	both(`request-${name}`, body);
	send(
		`request-${name}-openai`,
		{ ...base, model: MODELS.openai, ...body },
		{ upstream: speak() },
	);
}
for (const [name, body] of Object.entries({
	budget: { thinking: { type: "enabled", budget_tokens: 2000 } },
	disabled: { thinking: { type: "disabled" } },
	adaptive: { thinking: { type: "adaptive" } },
	effort: { output_config: { effort: "low" } },
	"effort-max": {
		thinking: { type: "adaptive" },
		output_config: { effort: "max" },
	},
})) {
	for (const model of ["claude", "adaptive", "thinker", "google"]) {
		send(
			`thinking-${name}-${model}`,
			{ ...base, model: MODELS[model], ...body },
			{ upstream: speak(FULL) },
		);
	}
}

// Headers and agents -------------------------------------------------------------------------------

const AGENTS = {
	"claude-code": {
		"User-Agent": "claude-cli/2.1.4 (external, cli)",
		"x-app": "cli",
		"anthropic-version": "2023-06-01",
		"anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
	},
	opencode: { "User-Agent": "opencode/1.0.2", "x-session-affinity": "ses_a" },
	named: { "x-source": "my-app.dev", "HTTP-Referer": "https://app.example" },
	"bad-source": { "x-source": "no spaces please" },
	session: { "x-session-id": " s-1 ", "session-id": "s-2" },
	"no-fallback": { "x-no-fallback": "" },
	debug: { "x-debug": "true" },
	"request-id": { "x-request-id": "client-chosen-7" },
	custom: { "X-LLMGateway-Team": "a b", "x-llmgateway-user-id": "u-7" },
	"forged-origin": {
		"x-llmgateway-api-origin": "responses",
		"x-llmgateway-thinking-type": "enabled",
	},
	"key-header": { Authorization: null, "x-api-key": "parity-token-t03" },
	origin: { Origin: "https://app.example" },
	expect: { Expect: "100-continue" },
	trace: { traceparent: `00-${"a1".repeat(16)}-${"b2".repeat(8)}-01` },
};
for (const [name, headers] of Object.entries(AGENTS)) {
	both(
		`header-${name}`,
		{},
		{ headers, ...(name === "key-header" && { tenant: "t03" }) },
	);
}
both(
	"sticky",
	{ model: PICKED, metadata: REQUESTS.metadata.metadata },
	{ warmUp: 1 },
);
for (const [name, type] of [
	["none", null],
	["text", "text/plain"],
	["charset", "application/json; charset=utf-8"],
	["bare-parameter", "application/json; charset"],
	["problem", "application/problem+json"],
]) {
	send(`type-${name}`, base, {
		headers: { "Content-Type": type },
		upstream: speak(),
	});
}
{
	const tenant = nextTenant();
	const zipped = gzipSync(JSON.stringify(base));
	send("gzip", zipped, {
		tenant,
		headers: { "Content-Encoding": "gzip" },
		upstream: speak(),
	});
}
{
	const tenant = nextTenant();
	const request = (body) =>
		encodeRequest({
			method: "POST",
			path: PATH,
			headers: headersFor(tenant, body),
			body,
		});
	const plain = JSON.stringify(base);
	const streamed = JSON.stringify({ ...base, stream: true });
	add("messages/kept-connection", {
		tenant,
		methods: ["POST", "POST", "POST"],
		upstream: speak(),
		steps: [
			{ write: request(plain) },
			{ expect: 1 },
			{ write: request(streamed) },
			{ expect: 2 },
			{ write: request(plain) },
			{ expect: 3 },
		],
	});
}
for (const [name, options] of Object.entries({
	get: { method: "GET" },
	head: { method: "HEAD" },
	put: { method: "PUT", body: base },
	"trailing-slash": { path: `${PATH}/`, body: base },
	count: { path: `${PATH}/count_tokens`, body: base },
	batches: { path: `${PATH}/batches`, body: { requests: [] } },
	query: { path: `${PATH}?beta=true`, body: base, upstream: speak() },
	encoded: { path: "/v1/%6dessages", body: base, upstream: speak() },
	preflight: {
		method: "OPTIONS",
		headers: {
			Origin: "https://app.example",
			"Access-Control-Request-Method": "POST",
			"Access-Control-Request-Headers": "x-api-key,anthropic-version",
		},
	},
})) {
	call(`messages/path-${name}`, { path: PATH, ...options });
}

// Refusals -----------------------------------------------------------------------------------------

const REFUSED = {
	"no-model": { ...base, model: undefined },
	"no-tokens": { ...base, max_tokens: undefined },
	"odd-tokens": { ...base, max_tokens: 0.5 },
	"negative-tokens": { ...base, max_tokens: -1 },
	"too-many-tokens": { ...base, max_tokens: 90_000_000 },
	"no-messages": { ...base, messages: [] },
	list: [base],
	number: 7,
	"unknown-model": { ...base, model: "no-such-model" },
	"half-a-character": { ...base, model: "nobody-\ud83d" },
	"unknown-provider": { ...base, model: "nobody/no-such-model" },
	"openai-tools": {
		...base,
		tools: [{ type: "function", function: { name: "a", parameters: {} } }],
	},
	"openai-content": {
		...base,
		messages: [
			{
				role: "user",
				content: [{ type: "image_url", image_url: { url: "x" } }],
			},
			{ role: "assistant", content: null },
		],
	},
	"with-user": {
		...base,
		max_tokens: "many",
		metadata: { user_id: "user-7" },
	},
	halves: {
		...base,
		max_tokens: "many",
		messages: [{ role: "user", content: "half \ud83d and \ude80" }],
	},
	nul: { ...base, messages: [{ role: "user", content: "nul \u0000" }] },
	"document-url": {
		...base,
		...say([
			{
				type: "document",
				source: { type: "url", url: "https://example.com/a.pdf" },
			},
		]),
	},
	"document-file": {
		...base,
		...say([{ type: "document", source: { type: "file", file_id: "file_1" } }]),
	},
	"document-empty": {
		...base,
		...say([{ ...pdf, source: { ...pdf.source, data: "" } }]),
	},
	"document-kind": {
		...base,
		...say([
			{ ...pdf, source: { ...pdf.source, media_type: "application/zip" } },
		]),
	},
	"many-issues": {
		model: 1,
		max_tokens: "x",
		messages: Array.from({ length: 20 }, () => ({ role: "nobody" })),
	},
};
for (const [name, body] of Object.entries(REFUSED)) {
	send(`refused-${name}`, body);
	if (!Array.isArray(body) && typeof body === "object") {
		send(`refused-${name}-stream`, { ...body, stream: true });
	}
}
for (const [name, text] of Object.entries({
	broken: '{"model":',
	empty: "",
	mark: `\ufeff${JSON.stringify(base)}`,
	deep: `${"[".repeat(3000)}${"]".repeat(3000)}`,
	utf8: Buffer.concat([
		Buffer.from('{"model":"'),
		Buffer.from([0xff, 0xc3]),
		Buffer.from('","max_tokens":5,"messages":[{"role":"user","content":"a"}]}'),
	]),
	twice: `{"model":"no-such-model",${JSON.stringify(base).slice(1)}`,
})) {
	send(`body-${name}`, text, { upstream: speak() });
}
for (const [name, headers] of Object.entries({
	"no-key": { Authorization: null },
	"wrong-key": { Authorization: "Bearer nobody" },
	"wrong-key-bad-body": { Authorization: "Bearer nobody" },
})) {
	send(
		`refused-${name}`,
		name.endsWith("body") ? { model: 1 } : { ...base, stream: true },
		{ headers },
	);
}
for (const tenant of [
	"nocredits",
	"negative",
	"keyoff",
	"keydeleted",
	"orgoff",
	"orgdeleted",
	"projectoff",
	"projectdeleted",
	"keylimit",
	"keyperiod",
	"projectspent",
	"memberspent",
	"outsider",
	"apikeysmode",
	"iam_key_allow_providers_stops",
]) {
	send(`tenant-${tenant}`, base, { tenant, upstream: speak() });
}
for (const tenant of ["orgoff", "keyoff", "noretention"]) {
	send(`tenant-${tenant}-bad-body`, { ...base, max_tokens: "x" }, { tenant });
}
for (const tenant of [
	"noretention",
	"enterprise",
	"pro",
	"hybrid",
	"byok_several",
	"hybrid_several",
	"dev_fresh",
	"dev_spent",
	"chat_plus",
	"lowcredits",
]) {
	send(
		`tenant-${tenant}-serves`,
		{ ...base, model: PICKED, stream: true },
		{
			tenant,
			headers: AGENTS["claude-code"],
			upstream: speak(FULL),
			coldOnly: tenant !== "noretention",
			cross: tenant === "noretention",
		},
	);
}
both("cache", {}, { tenant: "caching", coldOnly: false });
both("cache-replay", {}, { tenant: "caching", warmUp: 1 });
both(
	"cache-refused",
	{},
	{ tenant: "caching", warmUp: 1, headers: { "x-no-cache": "true" } },
);

// Limits -------------------------------------------------------------------------------------------

const pathWindow = (tenant) => `rate_limit:org_path:${orgId(tenant)}:messages`;
for (const [name, tenant, count, before] of [
	["path", "t05", 600, fill(pathWindow("t05"), 600, 10_400)],
	["path-later", "t09", 6000, fill(pathWindow("t09"), 6000, 10_400)],
	["inflight", "t21", 5, fill(inflight("t21"), 5, 5_000)],
	["inflight-later", "t10", 5, fill(inflight("t10"), 500, 5_000)],
]) {
	send(
		`limit-${name}-${count}`,
		{ ...base, stream: true },
		{
			tenant,
			before,
			upstream: speak(),
			leavesHeld: name.startsWith("inflight"),
		},
	);
}

// Providers that fail ------------------------------------------------------------------------------

for (const status of [400, 404, 408, 413, 422, 429, 500, 503, 529]) {
	both(`fail-${status}`, {}, { upstream: fail(status, `It says ${status}.`) });
}
for (const status of [401, 403]) {
	both(`fail-${status}`, {}, { upstream: fail(status), poisons: true });
}
both(
	"fail-openai-400",
	{ model: MODELS.openai },
	{ upstream: fail(400, "Bad argument.") },
);
both(
	"fail-details",
	{},
	{
		upstream: reply(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "The check is retired.",
					details: { error_code: "auto_mode_gateway_check_retired", a: [1] },
				},
			},
			{ status: 400 },
		),
	},
);
both("fail-inside-400", {}, { upstream: failInside(400) });
both("fail-inside-429", {}, { upstream: failInside(429) });
both("fail-inside-529", {}, { upstream: failInside(529) });
both(
	"fail-then-next",
	{ model: PICKED },
	{ upstream: [fail(500), speak(FULL)] },
);
both(
	"fail-then-next-limit",
	{ model: PICKED },
	{ upstream: [fail(429), fail(503), speak()] },
);
both(
	"fail-pinned",
	{ model: PICKED },
	{ upstream: fail(500), headers: { "x-no-fallback": "true" } },
);
both("fail-dropped", {}, { upstream: dropBeforeHeaders() });
both("fail-empty", {}, { upstream: reply("") });
both("fail-page", {}, { upstream: reply("<html>no</html>", { status: 502 }) });
both("fail-silent", {}, { upstream: silence(), usesTimeout: true });
for (const after of [1, 4, 8]) {
	send(
		`break-event-${after}`,
		{ ...base, stream: true },
		{
			upstream: speak(FULL, {
				breakWith: { after, status: 529, message: "Overloaded" },
			}),
		},
	);
	send(
		`break-event-${after}-400`,
		{ ...base, stream: true },
		{
			upstream: speak(FULL, {
				breakWith: { after, status: 400, message: "Refused" },
			}),
		},
	);
}
for (const cutAfter of [0, 200, 900, 1800]) {
	send(
		`break-cut-${cutAfter}`,
		{ ...base, stream: true, tools: TOOLS },
		{ upstream: speak({ ...FULL, tools: TOOL_CALLS }, { cutAfter }) },
	);
	send(
		`break-cut-${cutAfter}-openai`,
		{ ...base, model: MODELS.openai, stream: true, tools: TOOLS },
		{ upstream: speak({ tools: TOOL_CALLS }, { cutAfter }) },
	);
}
send(
	"break-held",
	{ ...base, stream: true },
	{
		upstream: speak(FULL, { cutAfter: 1500, holdMs: 6000 }),
		usesTimeout: true,
	},
);

// Clients that leave: the chat goes on and is billed -----------------------------------------------

const late = (ms, answer) => async (ask) => {
	await setTimeout(ms);
	return await answer(ask);
};
const slowly = speak(
	{ text: Array.from({ length: 30 }, (_, i) => ` word${i}`) },
	{ size: 150, gapMs: 25 },
);
for (const [name, body, options] of [
	[
		"stream",
		{ stream: true },
		{ upstream: slowly, hangUpAfter: { events: 5 } },
	],
	[
		"stream-before-first",
		{ stream: true },
		{ upstream: late(1600, speak()), hangUpAfter: { ms: 1000 } },
	],
	["plain", {}, { upstream: late(1600, speak()), hangUpAfter: { ms: 1000 } }],
	[
		"fails-later",
		{ stream: true },
		{
			upstream: speak(
				{ text: Array.from({ length: 30 }, (_, i) => ` word${i}`) },
				{ size: 150, gapMs: 25, cutAfter: 3000 },
			),
			hangUpAfter: { events: 4 },
		},
	],
]) {
	send(`leaves-${name}`, { ...base, ...body }, { settleMs: 3000, ...options });
}

// Production timeouts ------------------------------------------------------------------------------

send(
	"slow-comments",
	{ ...base, stream: true },
	{
		slow: true,
		timeoutMs: 60_000,
		upstream: speak(FULL, { at: [900], gapMs: 16_500 }),
	},
);
send(
	"slow-first-event",
	{ ...base, stream: true },
	{
		slow: true,
		timeoutMs: 60_000,
		upstream: speak(FULL, { at: [1], gapMs: 12_000 }),
	},
);
