// airside/*: the internal endpoint through which the worker asks carriers, with an envelope sealed for every run.
import { pathToFileURL } from "node:url";

import {
	completion,
	cut,
	dropBeforeHeaders,
	reply,
	silence,
	stream,
	usageOf,
} from "../lib/answers.mjs";
import { casesWith, headersFor } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { ciphertextOf, orgId, SECRET, token, upsert } from "../lib/seed.mjs";
import { WORKTREE } from "../lib/stack.mjs";
import { REQUESTED } from "./refused.mjs";

const { add } = casesWith({ env: "all" });
const PATH = "/v1/internal/airside/inference";
const KEY = "carrier-secret-0123456789";
const actions = async () => {
	process.env.GATEWAY_API_KEY_HASH_SECRET ??= SECRET;
	return await import(
		pathToFileURL(`${WORKTREE}/packages/actions/dist/index.js`).href
	);
};

const ask = {
	model: "x-1",
	messages: [{ role: "user", content: "Say hello." }],
};
const PAYLOAD = {
	runId: "parity-run",
	target: {
		providerId: "openai",
		modelName: "unlisted-model",
		externalId: "x-1",
		streaming: true,
		reasoning: false,
		vision: false,
	},
	pricing: {
		inputPrice: "0.000001",
		outputPrice: "0.000002",
		cachedInputPrice: "5e-7",
		requestPrice: "0.001",
	},
	endpoint: "https://carrier.example/v1/chat/completions",
	headers: {
		Authorization: `Bearer ${KEY}`,
		"content-type": "application/json",
	},
	body: JSON.stringify(ask),
};
/** `changes` go over the payload, `target` and `pricing` over what is in them. */
const payloadOf = ({ target, pricing, ...changes } = {}) => ({
	...PAYLOAD,
	...changes,
	target: target === null ? null : { ...PAYLOAD.target, ...target },
	pricing: { ...PAYLOAD.pricing, ...pricing },
});

/**
 * One call. `change` makes another body of the envelope, `times` sends it again. Both gateways get the same envelope, each pair of
 * runs a new one, because an envelope is good for one call and a few minutes.
 */
function call(
	name,
	{
		tenant = "respond",
		payload,
		change = (it) => it,
		headers,
		times = 1,
		hangUpAfter,
		before,
		asked,
		chunked,
		...rest
	} = {},
) {
	let runs = 0;
	let sent;
	const write = () => {
		if (!chunked) {
			return encodeRequest({
				path: PATH,
				headers: headersFor(tenant, sent, headers),
				body: sent,
			});
		}
		const head = encodeRequest({
			path: PATH,
			headers: headersFor(tenant, sent, {
				...headers,
				"Transfer-Encoding": "chunked",
			}),
		});
		const size = Buffer.byteLength(sent).toString(16);
		return Buffer.concat([
			head,
			Buffer.from(`${size}\r\n${sent}\r\n0\r\n\r\n`),
		]);
	};
	add(`airside/${name}`, {
		tenant,
		methods: Array.from({ length: times }, () => "POST"),
		steps: [
			...Array.from({ length: times }, (_, i) => [
				{ write },
				...(hangUpAfter ? [] : [{ expect: i + 1 }]),
			]).flat(),
			...(hangUpAfter ? [{ hangUpAfter }] : []),
		],
		before: async (redis, database, ...more) => {
			await before?.(redis, database, ...more);
			if (runs++ % 2 === 0) {
				const made = asked ? await asked() : payloadOf(payload);
				const { sealAirsideInference } = await actions();
				const body = change(sealAirsideInference(made, token(tenant)));
				sent = typeof body === "string" ? body : JSON.stringify(body);
			}
		},
		upstream: reply(completion()),
		...rest,
	});
}

// Who may ask -----------------------------------------------------------------------------------

call("refused/no-key", { expect: 401, headers: { Authorization: null } });
call("refused/unknown-key", {
	expect: 401,
	headers: { Authorization: "Bearer nobody" },
});
call("refused/x-api-key", {
	expect: 200,
	headers: { Authorization: null, "x-api-key": token("respond") },
});
for (const [tenant, expect] of Object.entries({
	...{ keyoff: 401, keydeleted: 401, keyexpired: 401, keylimit: 401 },
	...{ projectdeleted: 403, orgoff: 200, orgdeleted: 410, projectspent: 401 },
	...{ memberspent: 403, teamspent: 403, outsider: 403, teamout: 403 },
	...{
		nocredits: 402,
		negative: 402,
		dev_hybrid: 403,
		dev_legacy: 403,
		guest_paying: 403,
	},
})) {
	call(`refused/tenant-${tenant}`, { tenant, expect, coldOnly: true });
}
for (const tenant of [
	"iamprovider",
	"iamdeny",
	"iamallow",
	"odd_price",
	"noretention",
	"respondzdr",
	"enterprise",
	"apikeysmode",
	"byok",
]) {
	call(`tenant/${tenant}`, { tenant, coldOnly: true });
}

// Envelopes -------------------------------------------------------------------------------------

const wrong = (name, change, options = {}) =>
	call(`envelope/${name}`, { change, expect: 403, coldOnly: true, ...options });
wrong("run", (it) => ({ ...it, runId: "other" }));
wrong("nonce", (it) => ({
	...it,
	nonce: it.nonce.replace(/^./, (c) => (c === "a" ? "b" : "a")),
}));
wrong("expired", (it) => ({ ...it, expiresAt: Date.now() - 1 }));
wrong("later", (it) => ({ ...it, expiresAt: it.expiresAt + 1 }));
wrong("signature", (it) => ({ ...it, signature: "0".repeat(64) }));
wrong("ciphertext", (it) => ({ ...it, ciphertext: `${it.ciphertext}A` }));
wrong("nothing", () => ({}));
wrong("list", () => []);
wrong("null", () => "null");
wrong("no-json", () => "{");
wrong("empty", () => "");
wrong("no-type", (it) => it, {
	expect: 415,
	headers: { "Content-Type": null },
});
wrong("plain-type", (it) => it, {
	expect: 415,
	headers: { "Content-Type": "text/plain" },
});
wrong("chunked", (it) => it, { expect: 200, chunked: true });
wrong("large", (it) => ({ ...it, more: "x".repeat(200_000) }), { expect: 200 });
wrong("too-large", (it) => ({ ...it, more: "x".repeat(33_554_432) }), {
	expect: 413,
});
wrong("too-large-chunked", (it) => ({ ...it, more: "x".repeat(33_554_432) }), {
	expect: 413,
	chunked: true,
});
wrong("too-large-no-key", () => "x".repeat(70_000), {
	expect: 401,
	headers: { Authorization: "Bearer nobody" },
});
call("envelope/twice", { times: 2 });

// Payloads --------------------------------------------------------------------------------------

const odd = (name, payload, options = {}) =>
	call(`payload/${name}`, { payload, expect: 400, coldOnly: true, ...options });
odd("no-target", { target: null });
odd("no-model", { target: { modelName: "" } });
odd("price", { pricing: { inputPrice: "-1" } });
odd("endpoint", { endpoint: "carrier.example" });
odd("format", { responseFormat: "other" });
odd("body-is-no-json", { body: "not json" }, { expect: 500 });
odd("body-is-a-list", { body: "[1]" }, { expect: 200 });
odd(
	"half-a-character",
	{ body: '{"messages":[{"content":"a \ud83d b"}]}' },
	{ expect: 200 },
);
odd("decisions", { target: { decisions: true } }, { expect: 200 });
odd("place", { target: { region: "eu-west-1" } }, { expect: 200 });
odd("no-place", { target: { region: null } }, { expect: 200 });
odd("unknown-provider", { target: { providerId: "nobody" } }, { expect: 200 });

// The key it names ------------------------------------------------------------------------------

const KEY_ID = "parity-airside-key";
const keyRow = async (row = {}) =>
	upsert("provider_key", {
		id: KEY_ID,
		...{
			provider: "openai",
			managed: true,
			status: "inactive",
			token_masked: "sk-•",
			token_hash: "hash-airside",
		},
		token_ciphertext: await ciphertextOf(KEY_ID),
		...{ created_at: "2026-01-02 03:00:00", updated_at: "2026-01-02 03:00:00" },
		...{
			organization_id: null,
			config: null,
			region: null,
			allowed_models: null,
			options: null,
			base_url: null,
		},
		...row,
	});
const dropKey = async (_redis, database) => {
	await database.query("delete from provider_key where id = $1", [KEY_ID]);
};
const named = (name, row, options = {}) =>
	call(`key/${name}`, {
		payload: { providerKeyId: KEY_ID },
		before: async (_redis, database) => {
			await database.query(await keyRow(row));
		},
		after: dropKey,
		coldOnly: true,
		...options,
	});
named("good", {}, { expect: 200 });
named("deleted", { status: "deleted" }, { expect: 403 });
named("leaving", { status: "pending_deletion" }, { expect: 403 });
named("other-provider", { provider: "groq" }, { expect: 403 });
named(
	"not-ours",
	{ managed: false, organization_id: orgId("respond") },
	{ expect: 403 },
);
call("key/unknown", {
	payload: { providerKeyId: "nothing" },
	expect: 403,
	coldOnly: true,
});

// Limits ----------------------------------------------------------------------------------------

for (const tenant of ["limit_first", "limit_all", "limit_lax", "limit_soft"]) {
	call(`limit/${tenant}`, {
		tenant,
		asked: () =>
			payloadOf({
				target: { providerId: tenant === "limit_first" ? "groq" : "openai" },
			}),
		coldOnly: true,
	});
}

// Answers ---------------------------------------------------------------------------------------

const answers = (name, upstream, options = {}) =>
	call(`answer/${name}`, { upstream, ...options });
const usage = usageOf(9, {
	prompt_tokens: 400,
	total_tokens: 409,
	prompt_tokens_details: {
		cached_tokens: 100,
		audio_tokens: 50,
		image_tokens: 20,
		cached_tokens_details: { audio_tokens: 10 },
	},
	completion_tokens_details: { reasoning_tokens: 4 },
});
answers("good", reply(completion()), { expect: 200 });
answers("usage", reply({ ...completion(), usage }), {
	expect: 200,
	payload: {
		pricing: {
			inputAudioPrice: "0.00001",
			imageInputPrice: "0.0002",
			webSearchPrice: "0.01",
		},
	},
});
answers(
	"no-usage",
	reply({
		choices: [
			{
				message: {
					content: "Nine words are in this answer, or about that.",
					reasoning_content: "Hm.",
					tool_calls: [{ function: { arguments: '{"a":1}' } }],
				},
			},
		],
	}),
);
answers(
	"tells-the-key",
	reply({ said: `${KEY} Bearer ${KEY}` }, { status: 401 }),
);
answers("error-400", reply({ error: { message: "no" } }, { status: 400 }));
answers("error-500-empty", reply("", { status: 500 }));
answers("error-in-200", reply({ error: { message: "no", code: 500 } }));
answers(
	"failed-response",
	reply({ type: "response.failed", response: { error: { message: "x" } } }),
);
answers(
	"no-json",
	reply("hello", { headers: { "content-type": "text/plain" } }),
);
answers("created", reply(completion(), { status: 201 }));
answers(
	"own-headers",
	reply(completion(), {
		headers: {
			"x-private": "1",
			"x-request-id": "theirs",
			"x-a-proof-id": "p",
		},
	}),
);
for (const status of [204, 205, 304]) {
	answers(`nothing-${status}`, async ({ res }) => res.writeHead(status).end());
}
answers("no-type", async ({ res }) => res.writeHead(200).end("{}"));
answers("byte-order-mark", reply(`\ufeff${JSON.stringify(completion())}`));
answers("not-utf8", reply(Buffer.from([0x22, 0xff, 0xe2, 0x82, 0x22])));
answers("redirect", async ({ res }) =>
	res.writeHead(302, { location: "https://elsewhere.example/" }).end(),
);
answers(
	"events-of-an-error",
	reply('data: {"error":{"message":"x"}}\n\n', {
		status: 500,
		headers: { "content-type": "text/event-stream" },
	}),
);
answers(
	"large-error",
	reply("e".repeat(1_100_000), {
		status: 500,
		headers: { "content-type": "text/plain" },
	}),
	{ coldOnly: true },
);
answers(
	"too-large",
	reply("x".repeat(33_600_000), { headers: { "content-type": "text/plain" } }),
	{ coldOnly: true, expect: 503, timeoutMs: 60_000 },
);
answers(
	"declared-too-large",
	async ({ res, record }) => {
		res.writeHead(200, {
			"content-type": "application/json",
			"content-length": 200_000_000,
		});
		res.write("x");
		setTimeout(() => cut(record, res), 500);
	},
	{ coldOnly: true },
);
answers("cut", reply(completion(), { cutAt: 40 }), { expect: 502 });
answers("dropped", dropBeforeHeaders(), { expect: 502 });
call("answer/nobody-there", { refuseUpstream: {}, expect: 502 });
call("answer/client-leaves", { upstream: silence(), hangUpAfter: { ms: 300 } });
call("answer/client-leaves-in-the-middle", {
	upstream: async ({ res }) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.write('{"a":');
	},
	hangUpAfter: { ms: 300 },
});

// What it sends ---------------------------------------------------------------------------------

const sends = (name, payload, options = {}) =>
	call(`sent/${name}`, { payload, coldOnly: true, ...options });
sends("headers", {
	headers: {
		"X-B": "1",
		"x-a": " 2 ",
		"x-b": "3",
		Cookie: "c",
		Host: "other",
		"X-Forwarded-For": "9.9.9.9",
		Connection: "close",
		"Content-Length": "1",
		"user-agent": "worker",
		"accept-encoding": "identity",
	},
});
sends("header-value", { headers: { "x-api-key": "a\nb" } }, { expect: 502 });
sends("header-name", { headers: { "a b": "c" } }, { expect: 502 });
sends("header-wide", { headers: { "x-a": "\u03bb" } }, { expect: 502 });
sends("header-latin", { headers: { "x-a": "\u00e9" } });
// Once undici has refused one of these, the next call of the TypeScript gateway over TLS hangs.
for (const name of ["keep-alive", "upgrade", "expect"]) {
	sends(
		`header-${name}`,
		{ headers: { [name]: "x" } },
		{ expect: 502, poisons: true },
	);
}
sends(
	"query",
	{ endpoint: `https://carrier.example/v1?key=${KEY}&b=%20#part` },
	{ upstream: reply({ url: `?key=${KEY}` }) },
);
sends(
	"credentials",
	{ endpoint: "https://me:secret@carrier.example/v1" },
	{ expect: 502 },
);
sends("scheme", { endpoint: "ftp://carrier.example/v1" }, { expect: 502 });
sends("port", { endpoint: "https://carrier.example:6000/v1" }, { expect: 502 });
sends("plain-http", { endpoint: "http://carrier.example/v1" });
sends(
	"large",
	{ body: JSON.stringify({ messages: [{ content: "w ".repeat(400_000) }] }) },
	{ upstream: reply({ choices: [] }) },
);

// What it costs ---------------------------------------------------------------------------------

const rates = (n) => ({ inputPrice: `0.00000${n}`, outputPrice: `0.0000${n}` });
const costs = (name, payload, options = {}) =>
	call(`cost/${name}`, {
		payload,
		upstream: reply({ ...completion(), usage }),
		coldOnly: true,
		...options,
	});
costs("peak", {
	pricing: {
		peakPricing: { peak: rates(1), offPeak: rates(2), hoursUtc: [[0, 24]] },
	},
});
costs("off-peak-day", {
	pricing: {
		peakPricing: {
			peak: rates(1),
			offPeak: rates(2),
			hoursUtc: [[0, 24]],
			offPeakDaysUtc: [0, 1, 2, 3, 4, 5, 6],
		},
	},
});
costs("tiers", {
	pricing: {
		pricingTiers: [
			{ name: "short", upToTokens: 399, ...rates(1) },
			{ name: "long", upToTokens: 1e9, ...rates(3) },
		],
	},
});
costs("pictures", {
	pricing: {
		imageInputPrice: "0.00001",
		imageInputTokensByResolution: { default: 258 },
	},
	body: JSON.stringify({
		messages: [
			{
				content: [
					{ type: "image_url", image_url: { url: "https://a.example/a.png" } },
					{ type: "text", text: "What?", cache_control: { type: "ephemeral" } },
				],
			},
		],
	}),
});
costs(
	"nothing",
	{ pricing: { requestPrice: undefined } },
	{
		upstream: reply({ choices: [{ message: { content: "" } }] }),
		asked: () =>
			payloadOf({ pricing: { requestPrice: undefined }, body: "{}" }),
	},
);
costs(
	"discount",
	{},
	{
		before: async (_redis, database) => {
			await database.query(
				upsert("discount", {
					id: "parity-airside-discount",
					organization_id: orgId("respond"),
					provider: "openai",
					model: "unlisted-model",
					discount_percent: "0.25",
				}),
			);
		},
		after: async (_redis, database) => {
			await database.query(
				"delete from discount where id = 'parity-airside-discount'",
			);
		},
	},
);
const anthropic = {
	...{
		type: "message",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Hm." },
			{ type: "text", text: "Hi" },
			{ type: "tool_use", input: { a: 1 } },
		],
	},
	usage: {
		input_tokens: 10,
		output_tokens: 7,
		cache_read_input_tokens: 5,
		cache_creation_input_tokens: 8,
		cache_creation: {
			ephemeral_5m_input_tokens: 3,
			ephemeral_1h_input_tokens: 5,
		},
		server_tool_use: { web_search_requests: 2 },
	},
};
costs(
	"anthropic",
	{
		target: { apiFormat: "anthropic-messages" },
		pricing: {
			cacheWriteInputPrice: "0.000003",
			cacheWriteInputPrice1h: "0.000005",
			webSearchPrice: "0.01",
		},
	},
	{ upstream: reply(anthropic) },
);

// Streams ---------------------------------------------------------------------------------------

const events = (list) =>
	list
		.map(
			(it) => `data: ${typeof it === "string" ? it : JSON.stringify(it)}\n\n`,
		)
		.join("");
const chunk = (delta, more = {}) => ({
	id: "c-1",
	object: "chat.completion.chunk",
	created: 1,
	model: "x-1",
	choices: [{ index: 0, delta, finish_reason: null }],
	...more,
});
const CHAT = events([
	chunk({ role: "assistant", content: "" }),
	chunk({ reasoning_content: "Hm. \u{1f6f9}" }),
	chunk({ content: "Hello " }),
	chunk({
		content: "there.",
		tool_calls: [
			{
				index: 0,
				id: "t",
				type: "function",
				function: { name: "f", arguments: "{}" },
			},
		],
	}),
	{ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	{ ...chunk({}), choices: [], usage },
	"[DONE]",
]);
const MESSAGES = [
	{
		type: "message_start",
		message: {
			id: "m",
			usage: { input_tokens: 9, cache_read_input_tokens: 2, output_tokens: 1 },
		},
	},
	{
		type: "content_block_start",
		index: 0,
		content_block: { type: "thinking", thinking: "" },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "thinking_delta", thinking: "Hm." },
	},
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "signature_delta", signature: "s" },
	},
	{ type: "content_block_stop", index: 0 },
	{
		type: "content_block_start",
		index: 1,
		content_block: { type: "tool_use", id: "t", name: "f", input: {} },
	},
	{
		type: "content_block_delta",
		index: 1,
		delta: { type: "input_json_delta", partial_json: '{"a":1}' },
	},
	{
		type: "message_delta",
		delta: { stop_reason: "tool_use" },
		usage: { output_tokens: 12 },
	},
	{ type: "message_stop" },
]
	.map((it) => `event: ${it.type}\ndata: ${JSON.stringify(it)}\n\n`)
	.join("");
const GOOGLE = events([
	{ candidates: [{ content: { parts: [{ text: "Hm.", thought: true }] } }] },
	{
		candidates: [
			{
				content: {
					parts: [
						{
							functionCall: { name: "get_time", args: { a: 1 } },
							thoughtSignature: "s",
						},
					],
				},
			},
		],
	},
	{
		candidates: [
			{ content: { parts: [{ text: "Hi" }] }, finishReason: "STOP" },
		],
		usageMetadata: {
			promptTokenCount: 5,
			candidatesTokenCount: 3,
			thoughtsTokenCount: 2,
			totalTokenCount: 10,
		},
	},
]);
const RESPONSES = [
	{ type: "response.created", response: { id: "r" } },
	{ type: "response.output_text.delta", delta: "Hello" },
	{ type: "response.web_search_call.completed" },
	{
		type: "response.completed",
		response: {
			id: "r",
			usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
		},
	},
]
	.map((it) => `event: ${it.type}\ndata: ${JSON.stringify(it)}\n\n`)
	.join("");
/** Once as it is, and once as chunks of chat completions. */
const streams = (name, upstream, { payload, ...options } = {}) => {
	call(`stream/${name}`, { upstream, payload, ...options });
	call(`stream/${name}-normalized`, {
		upstream,
		payload: { ...payload, responseFormat: "openai-chat-completions" },
		...options,
	});
};
streams("chat", stream(CHAT), { expect: 200 });
streams("messages", stream(MESSAGES), {
	payload: { target: { providerId: "anthropic", reasoning: true } },
});
streams("google", stream(GOOGLE), {
	payload: { target: { apiFormat: "google-vertex", reasoning: true } },
});
streams("responses", stream(RESPONSES), {
	payload: {
		target: { apiFormat: "openai-responses" },
		pricing: { webSearchPrice: "0.01" },
	},
});
streams("unknown-provider", stream(CHAT), {
	payload: { target: { providerId: "nobody" } },
	coldOnly: true,
});
streams("returns", stream(CHAT.replaceAll("\n", "\r\n"), { size: 7 }), {
	coldOnly: true,
});
streams("returns-only", stream(CHAT.replaceAll("\n", "\r"), { size: 3 }), {
	coldOnly: true,
});
streams("small-pieces", stream(CHAT, { size: 1 }), { coldOnly: true });
streams(
	"no-usage",
	stream(events([chunk({ content: "About five words here." })])),
	{ coldOnly: true },
);
streams("no-last-line", stream(CHAT.slice(0, -2)), { coldOnly: true });
streams("empty", stream(""), { coldOnly: true });
streams("comments", stream(`: ping\n\n${CHAT}`), { coldOnly: true });
streams("tells-the-key", stream(events([chunk({ content: KEY })])), {
	coldOnly: true,
});
streams(
	"error",
	stream(
		`${events([chunk({ content: "a" })])}event: error\ndata: {"error":{"message":"${KEY} broke"}}\n\n`,
	),
	{ coldOnly: true },
);
streams(
	"error-event",
	stream(events([{ error: { message: "x", code: 500 } }])),
	{ coldOnly: true },
);
streams("no-json", stream(events(["{", chunk({ content: "a" })])), {
	coldOnly: true,
});
streams("number", stream(events(["5"])), { coldOnly: true });
streams("odd-choices", stream(events([{ choices: [null] }])), {
	coldOnly: true,
});
streams("cut", stream(CHAT, { cutAfter: 700 }), { coldOnly: true });
streams("cut-in-a-frame", stream(CHAT, { cutAfter: 30 }), { coldOnly: true });
streams(
	"frame-too-long",
	stream(`${events([chunk({ content: "a" })])}data: ${"x".repeat(1_100_000)}`),
	{ coldOnly: true },
);
streams(
	"long-frame",
	stream(events([chunk({ content: "a" }, { pad: "x".repeat(900_000) })])),
	{ coldOnly: true },
);
streams(
	"much-text",
	stream(
		events(
			Array.from({ length: 5 }, () =>
				chunk({
					content: "y".repeat(3_000),
					reasoning_content: "z".repeat(3_000),
				}),
			),
		),
	),
	{ coldOnly: true },
);
streams("created", stream(CHAT, { status: 201 }), { coldOnly: true });
streams("client-leaves", stream(CHAT, { size: 200, gapMs: 100 }), {
	hangUpAfter: { events: 2 },
	coldOnly: true,
});
call("stream/keeps-nothing", { tenant: "respondzdr", upstream: stream(CHAT) });

// Proofs ----------------------------------------------------------------------------------------

const COMPANY = "parity-airside-company";
const PROOF_KEY = {
	...{
		id: KEY_ID,
		provider: "openai",
		config: null,
		region: null,
		variant: "default",
	},
	...{
		allowedModels: null,
		options: { a: { x: [1.5, null] }, b: 1 },
		baseUrl: null,
	},
};
/** What a deployment needs to be proven, with `rows` over it. */
const deployment = async (database, rows) => {
	const day = 90 * 60_000;
	const inTime = new Date(Math.floor(Date.now() / day) * day + 1).toISOString();
	const all = {
		company: ["provider_company", { id: COMPANY, name: "Parity Air" }],
		key: ["provider_key", {}],
		claim: [
			"provider_claim",
			{
				id: "parity-airside-claim",
				provider_company_id: COMPANY,
				provider_id: "openai",
				matched_domain: "air.example",
				status: "active",
				provider_key_id: KEY_ID,
				custom_base_url: null,
			},
		],
		draft: [
			"provider_draft_model",
			{
				id: "parity-airside-draft",
				provider_company_id: COMPANY,
				provider_id: "openai",
				model_name: "unlisted-model",
				external_id: "x-1",
				status: "active",
				paused_at: null,
			},
		],
		provider: [
			"provider",
			{ id: "openai", name: "OpenAI", description: "", status: "active" },
		],
		model: [
			"model",
			{
				id: "unlisted-model",
				name: "Unlisted",
				family: "parity",
				status: "active",
				output: JSON.stringify(["text"]),
			},
		],
		mapping: [
			"model_provider_mapping",
			{
				id: "parity-airside-mapping",
				model_id: "unlisted-model",
				provider_id: "openai",
				external_id: "x-1",
				source: "airside",
				status: "active",
				api_format: null,
				decisions: false,
				deactivated_at: null,
			},
		],
		proof: [
			"provider_inference_proof",
			{
				id: PAYLOAD.runId,
				draft_model_id: "parity-airside-draft",
				checkpoint: "c",
				commitment: "c",
				probe_count: 0,
				status: "pending",
				created_at: inTime,
			},
		],
	};
	for (const [name, [table, row]] of Object.entries(all)) {
		if (table === "provider_key") {
			await database.query(
				await keyRow({
					status: "active",
					options: JSON.stringify(PROOF_KEY.options),
					...rows[name],
				}),
			);
		} else {
			await database.query(upsert(table, { ...row, ...rows[name] }));
		}
	}
};
const undone = async (_redis, database) => {
	await database.query("delete from provider_company where id = $1", [COMPANY]);
	await database.query(
		"delete from model_provider_mapping where id = 'parity-airside-mapping'",
	);
	await database.query("delete from model where id = 'unlisted-model'");
	await dropKey(_redis, database);
};
const SEED = "a".repeat(64);
const proves = (
	name,
	{ rows = {}, payload = {}, proofHeaders = {}, ...options } = {},
) =>
	call(`proof/${name}`, {
		before: async (_redis, database) => await deployment(database, rows),
		after: undone,
		inspect: async (database) =>
			(
				await database.query(
					"select probe_count, status from provider_inference_proof where id = $1",
					[PAYLOAD.runId],
				)
			).rows,
		asked: async () => {
			const { providerVerificationCredentialFingerprint } = await actions();
			const credentialFingerprint = providerVerificationCredentialFingerprint(
				{ ...PROOF_KEY, tokenCiphertext: await ciphertextOf(KEY_ID) },
				null,
			);
			return payloadOf({
				...{
					providerKeyId: KEY_ID,
					proofMappingId: "parity-airside-mapping",
					responseFormat: "airside-proof-token-ids",
				},
				body: JSON.stringify({
					model: "x-1",
					prompt: [1, 2, 3, 4],
					return_token_ids: true,
				}),
				...payload,
				target: { credentialFingerprint, ...payload.target },
				headers: {
					...PAYLOAD.headers,
					"x-llmgateway-prove": "1",
					"x-llmgateway-proof-seed": SEED,
					"x-llmgateway-proof-index": "0",
					...proofHeaders,
				},
			});
		},
		upstream: reply(
			{ choices: [{ token_ids: [5, 6, 7], text: "x" }] },
			{ headers: { "x-air-proof-id": "batch_2", "x-private": "1" } },
		),
		coldOnly: true,
		...options,
	});
proves("good", { expect: 200 });
proves("next", {
	expect: 200,
	rows: { proof: { probe_count: 7 } },
	proofHeaders: { "x-llmgateway-proof-index": "7" },
});
proves("bad-handle", {
	expect: 200,
	upstream: reply(
		{ choices: [{ token_ids: [5] }] },
		{ headers: { "x-air-proof-id": "a b" } },
	),
});
proves("error", {
	expect: 500,
	upstream: reply(
		{ error: { message: "x" } },
		{ status: 500, headers: { "x-air-proof-id": "a" } },
	),
});
proves("dropped", { expect: 502, upstream: dropBeforeHeaders() });
proves("client-leaves-after-the-head", {
	upstream: async ({ res }) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.write('{"choices":[');
		setTimeout(() => res.end('{"token_ids":[1,2]}]}'), 700);
	},
	hangUpAfter: { ms: 300 },
	settleMs: 900,
});
proves("client-leaves-before-the-head", {
	upstream: silence(),
	hangUpAfter: { ms: 300 },
});
proves("stream", { upstream: stream(CHAT) });
const inactive = { expect: 409 };
proves("counted-already", { ...inactive, rows: { proof: { probe_count: 1 } } });
proves("too-old", {
	...inactive,
	rows: { proof: { created_at: "2026-01-01 00:00:00" } },
});
proves("over", { ...inactive, rows: { proof: { status: "passed" } } });
proves("paused", {
	...inactive,
	rows: { draft: { paused_at: "2026-01-01 00:00:00" } },
});
proves("deactivated", {
	...inactive,
	rows: { mapping: { deactivated_at: "2026-01-01 00:00:00" } },
});
proves("other-format", {
	...inactive,
	rows: { mapping: { api_format: "anthropic-messages" } },
});
proves("same-format", {
	expect: 200,
	rows: { mapping: { api_format: "openai-chat-completions" } },
});
proves("no-text", {
	...inactive,
	rows: { model: { output: JSON.stringify(["image"]) } },
});
proves("key-inactive", { ...inactive, rows: { key: { status: "inactive" } } });
proves("key-changed", {
	...inactive,
	rows: { key: { base_url: "https://other.example" } },
});
proves("fingerprint", {
	...inactive,
	payload: { target: { credentialFingerprint: "0" } },
});
proves("no-fingerprint", {
	...inactive,
	payload: { target: { credentialFingerprint: undefined } },
});
proves("index", {
	...inactive,
	proofHeaders: { "x-llmgateway-proof-index": "00" },
});
proves("index-too-high", {
	...inactive,
	proofHeaders: { "x-llmgateway-proof-index": "32" },
});
proves("seed", {
	...inactive,
	proofHeaders: { "x-llmgateway-proof-seed": "A" },
});
proves("not-asked", {
	...inactive,
	proofHeaders: { "x-llmgateway-prove": "0" },
});
proves("no-format", { ...inactive, payload: { responseFormat: undefined } });
proves("no-mapping", { ...inactive, payload: { proofMappingId: undefined } });

// Addresses nobody may go to --------------------------------------------------------------------

for (const [place, origin] of Object.entries(REQUESTED)) {
	call(`guarded/${place}`, {
		env: "guarded",
		payload: { endpoint: `${origin}/v1/chat/completions` },
		expect: 502,
		coldOnly: true,
	});
}

// In the EU -------------------------------------------------------------------------------------

const european = (name, payload, options = {}) =>
	call(`eu/${name}`, { env: "europe", payload, coldOnly: true, ...options });
european("elsewhere", {}, { expect: 400 });
european("other-host", { target: { providerId: "mistral" } }, { expect: 400 });
european("good", {
	target: { providerId: "mistral" },
	endpoint: "https://api.mistral.ai/v1/chat/completions",
});
