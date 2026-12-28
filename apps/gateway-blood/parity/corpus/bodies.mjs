// Requests no client library writes: headers given twice or outside ASCII, content types of every kind,
// compressed and large bodies, and JSON that JavaScript reads in a way of its own.
import {
	brotliCompressSync,
	deflateRawSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

import {
	casesWith,
	CHAT,
	headersFor,
	HELLO,
	nextTenant,
} from "../lib/cases.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { reply } from "../lib/answers.mjs";
import { fail, speak } from "../lib/formats.mjs";

const { call } = casesWith({ model: "openai/gpt-4o-mini", env: "openai" });
const plain = JSON.stringify({
	model: "openai/gpt-4o-mini",
	messages: [HELLO],
});
/** The same request with `text` as JSON behind it. */
const with_ = (text) => `${plain.slice(0, -1)},${text}}`;
const saying = (json) =>
	`{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":${json}}]}`;

// Headers --------------------------------------------------------------------------------------
const headed = (name, extra, body = plain, changes = {}) => {
	const tenant = nextTenant();
	call(`bodies/header-${name}`, {
		tenant,
		body,
		headers: [...headersFor(tenant, body, changes), ...extra],
	});
};
headed("user-agent-twice", [["user-agent", "second/2.0"]]);
headed("source-twice", [
	["X-Source", "one"],
	["x-source", "two"],
]);
headed("session-twice", [
	["x-session-id", "a"],
	["X-Session-Id", "b"],
]);
headed("own-twice", [
	["X-LLMGateway-Team", "a"],
	["x-llmgateway-team", "b"],
	["x-llmgateway-10", "ten"],
	["x-llmgateway-9", "nine"],
	["x-llmgateway-abc", ""],
]);
headed("authorization-twice", [["Authorization", "Bearer other"]]);
headed("type-twice", [["Content-Type", "application/json"]]);
headed("title-latin", [["X-Title", Buffer.from("K\u00f6ln").toString()]]);
headed("own-latin", [["x-llmgateway-city", "K\u00f6ln \u00a0"]]);
headed("own-tab", [["x-llmgateway-tab", "a\tb"]]);
for (const [name, type] of [
	["none", null],
	["empty", ""],
	["problem", "application/problem+json"],
	["parameter", "application/json; charset=utf-8; x=1"],
	["bare-parameter", "application/json; charset"],
	["space", "application/json charset=utf-8"],
	["mentioned", "text/plain; type=application/json"],
]) {
	headed(`type-${name}`, [], plain, { "Content-Type": type });
}
const mentioned = { "Content-Type": "text/plain; type=application/json" };
headed("mentioned-broken", [], plain.slice(1), mentioned);
headed("mentioned-shape", [], with_('"temperature":"1"'), mentioned);

// Compression and size --------------------------------------------------------------------------
const packed = (name, encoding, body, options = {}) =>
	call(`bodies/packed-${name}`, {
		body,
		headers: { "Content-Encoding": encoding },
		...options,
	});
packed("zstd", "zstd", zstdCompressSync(plain));
packed("raw-deflate", "deflate", deflateRawSync(plain));
packed("x-gzip", "X-GZip, identity", gzipSync(plain));
packed("twice", "br, gzip", gzipSync(brotliCompressSync(plain)));
packed("unknown-two", "gzip, lzma, compress", plain);
packed("truncated", "gzip", gzipSync(plain).subarray(0, 40));
packed("members", "gzip", Buffer.concat([gzipSync(plain), gzipSync("  ")]));
packed("refused", "gzip", gzipSync(with_('"temperature":"1"')));
packed("not-json", "zstd", zstdCompressSync(plain.slice(1)));
packed("empty", "gzip", Buffer.alloc(0));
const stranger = {
	Authorization: "Bearer nobody",
	"Content-Encoding": "gzip",
};
packed("stranger", "gzip", gzipSync(plain), { headers: stranger });
const large = saying(JSON.stringify("word ".repeat(20_000)));
call("bodies/large", { body: large });
call("bodies/large-stranger", {
	body: large,
	headers: { Authorization: "Bearer nobody" },
});
call("bodies/large-no-key", { body: large, headers: { Authorization: null } });

// Only Z.ai has heard of it.
const checking = { sensitive_word_check: { status: "DISABLE" } };
const { model: checked } = textRoutes.find(
	({ provider }) => provider === "zai",
);
casesWith({ env: "all", model: `zai/${checked.id}` }).both(
	"bodies/word-check/zai",
	checking,
);

// Longer than anybody waits for ----------------------------------------------------------------
const padded = (size) => with_(`"extra":"${"x".repeat(size)}"`);
call("bodies/huge", { body: padded(40_000_000), coldOnly: true });
call("bodies/too-huge", { body: padded(105_000_000), coldOnly: true });
call("bodies/too-huge-stranger", {
	body: padded(105_000_000),
	headers: { Authorization: "Bearer nobody" },
	coldOnly: true,
});
packed("huge", "gzip", gzipSync(padded(40_000_000)), { coldOnly: true });
packed("longer-than-it-looks", "zstd", zstdCompressSync(padded(3_000_000)));
packed("too-huge", "br", brotliCompressSync(padded(105_000_000)), {
	coldOnly: true,
});
packed(
	"huge-layer",
	"zstd, gzip",
	gzipSync(zstdCompressSync(padded(3_000_000))),
);
packed("huge-not-json", "gzip", gzipSync("x".repeat(3_000_000)));

const slow = nextTenant();
const longer = padded(200_000);
const sent = encodeRequest({
	path: CHAT,
	headers: headersFor(slow, longer),
	body: longer,
});
casesWith({ env: "openai" }).add("bodies/slow", {
	tenant: slow,
	methods: ["POST"],
	steps: [
		{ write: sent.subarray(0, 90_000) },
		{ sleep: 150 },
		{ write: sent.subarray(90_000) },
		{ expect: 1 },
	],
});
const named = { headers: { "X-Request-Id": "K\u00f6ln-2" } };
for (const [name, path, body, options] of [
	["failed", CHAT, plain, { upstream: fail(400) }],
	["broken", CHAT, plain, { upstream: fail(500), poisons: true }],
	["messages", "/v1/messages", with_('"max_tokens":9')],
	["messages-stream", "/v1/messages", with_('"max_tokens":9,"stream":true')],
	["messages-refused", "/v1/messages", plain],
	["embeddings-refused", "/v1/embeddings", "{}"],
	["models", "/v1/models/none", undefined, { method: "GET" }],
]) {
	call(`bodies/id-elsewhere/${name}`, { path, body, ...named, ...options });
}

// Ids outside ASCII -----------------------------------------------------------------------------
for (const [name, id] of [
	["latin", "K\u00f6ln-1"],
	["tab", "a\tb"],
	["long", "\u00e9".repeat(3_000)],
]) {
	headed(`id-${name}`, [["X-Request-Id", id]]);
	headed(`id-${name}-stream`, [["X-Request-Id", id]], with_('"stream":true'));
	headed(`id-${name}-refused`, [["X-Request-Id", id]], with_('"n":0'));
}

casesWith({ env: "openai", model: "openai/gpt-4o-mini" }).chat(
	"bodies/word-check/openai",
	checking,
);

// JSON ------------------------------------------------------------------------------------------
for (const [name, body] of [
	[
		"mark",
		Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(plain)]),
	],
	["broken-utf8", Buffer.from(saying('"a\u00ff\u00e2\u0082b"'), "latin1")],
	["keys-twice", with_('"model":"openai/gpt-4o","temperature":0.5')],
	["message-keys-twice", saying('"x","content":"y"')],
	[
		"number-keys",
		with_(
			'"response_format":{"type":"json_schema","json_schema":{"name":"n","schema":{"b":1,"2":2,"1":{"z":0,"0":1},"__proto__":3}}}',
		),
	],
	[
		"many-keys",
		with_(
			Array.from({ length: 90 }, (_, index) => `"k${index}":${index}`).join(),
		),
	],
	["half", saying('"broken \\ud83d end"')],
	["halves-apart", saying('[{"type":"text","text":"\\ude00 \\ud83d"}]')],
	["half-user", with_('"user":"u\\ud83d"')],
	["private-plane", saying('"\u{10d83d}"')],
	["private-plane-escaped", saying('"\\udbf6\\udc3d"')],
	["private-plane-and-half", saying('"\u{10d83d} \\ud83d"')],
	["infinite", with_('"temperature":1e999')],
	["deep", with_(`"extra":${"[".repeat(250)}${"]".repeat(250)}`)],
	["deepest", with_(`"extra":${"[".repeat(255)}${"]".repeat(255)}`)],
	["one-too-deep", with_(`"extra":${"[".repeat(256)}${"]".repeat(256)}`)],
	["too-deep", with_(`"extra":${"[".repeat(257)}${"]".repeat(257)}`)],
	["nul", saying('"a\\u0000b"')],
	["escaped-nul", saying('"a\\\\u0000b"')],
	["list", "[]"],
	["null", "null"],
	["text", '"x"'],
]) {
	call(`bodies/json-${name}`, { body });
}
// Halves of characters in parts beside the text, with less text than halves.
const HALF = "\ud83d";
const everywhere = casesWith({ env: "all", upstream: speak(), coldOnly: true });
const SIDES = ["openai", "anthropic", "google-ai-studio", "aws-bedrock"].map(
	(provider) =>
		textRoutes.find(
			(route) => route.provider === provider && route.mapping.vision,
		),
);
for (const { provider, model } of SIDES) {
	const spoken = `${provider}/${model.id}`;
	for (const [name, content] of Object.entries({
		picture: [{ type: "image_url", image_url: { url: HALF } }],
		"many-pictures": Array.from({ length: 4 }, () => ({
			type: "image_url",
			image_url: { url: `https://pictures.example/${HALF}${HALF}` },
		})),
		"picture-and-text": [
			{ type: "text", text: "a" },
			{
				type: "image_url",
				image_url: { url: `data:image/png;base64,${HALF}` },
			},
		],
		sound: [
			{ type: "input_audio", input_audio: { data: HALF, format: "wav" } },
		],
		file: [
			{
				type: "file",
				file: {
					filename: `${HALF}.txt`,
					file_data: "data:text/plain;base64,YQ==",
				},
			},
		],
		signature: [
			{
				type: "text",
				text: "",
				extra_content: { google: { thought_signature: HALF.repeat(3) } },
			},
		],
	})) {
		everywhere.chat(`bodies/half-beside/${provider}/${name}`, {
			model: spoken,
			messages: [{ role: "user", content }],
		});
	}
	for (const marks of [1, 2, 3, 40]) {
		everywhere.chat(
			`bodies/marks-in-answer/${provider}/${marks}`,
			{ model: spoken },
			{ upstream: speak({}, { marks }) },
		);
	}
	everywhere.chat(
		`bodies/marks-in-refusal/${provider}`,
		{ model: spoken },
		{
			upstream: reply(
				{ error: { message: "This model does not do that", type: "invalid" } },
				{ status: 400, marks: 2 },
			),
		},
	);
}

// How many byte order marks in front of a body are none of it: what reads a request is not what reads an answer.
const ask = { role: "user", content: "a" };
const MARKED = {
	chat: [CHAT, { model: "openai/gpt-4o-mini", messages: [ask] }],
	messages: [
		"/v1/messages",
		{ model: "openai/gpt-4o-mini", max_tokens: 9, messages: [ask] },
	],
	responses: ["/v1/responses", { model: "openai/gpt-4o-mini", input: "a" }],
	embeddings: [
		"/v1/embeddings",
		{ model: "openai/text-embedding-3-small", input: "a" },
	],
	moderations: ["/v1/moderations", { input: "a" }],
	speech: [
		"/v1/audio/speech",
		{ model: "openai/tts-1", input: "a", voice: "alloy" },
	],
	conversations: ["/v1/conversations", { metadata: { a: "b" } }],
	refused: [CHAT, { model: "openai/gpt-4o-mini", messages: [ask], stream: 0 }],
};
for (const [name, [path, body]] of Object.entries(MARKED)) {
	for (const marks of [1, 2, 3]) {
		call(`bodies/marks-in-request/${name}/${marks}`, {
			path,
			body: "\ufeff".repeat(marks) + JSON.stringify(body),
		});
	}
}
for (const marks of [1, 2]) {
	call(`bodies/marks-in-answer/embeddings/${marks}`, {
		path: "/v1/embeddings",
		body: MARKED.embeddings[1],
		upstream: reply(
			{
				object: "list",
				model: "text-embedding-3-small",
				data: [{ object: "embedding", index: 0, embedding: [0.5, 0.25] }],
				usage: { prompt_tokens: 3, total_tokens: 3 },
			},
			{ marks },
		),
	});
}

// Conversations only the schema allows ----------------------------------------------------------
const deep = (levels) => `${'{"a":['.repeat(levels)}1${"]}".repeat(levels)}`;
for (const [name, messages, more = ""] of [
	["none", "[]"],
	["nothing-said", '[{"role":"user"}]'],
	["null-said", '[{"role":"user","content":null}]'],
	["no-parts", '[{"role":"system","content":[]},{"role":"user","content":[]}]'],
	[
		"function",
		'[{"role":"user","content":"a"},{"role":"assistant","content":null,"tool_calls":[{"id":"1","type":"function","function":{"name":"f","arguments":"{}"}}]},{"role":"function","name":"f","content":"b"}]',
	],
	[
		"unnamed-call",
		'[{"role":"user","content":"a"},{"role":"assistant","content":"b","tool_calls":[{"id":"1","type":"function","function":{"name":" ","arguments":"{}"}},{"id":"2","type":"function","function":{"name":"f","arguments":"{}"}}]},{"role":"tool","tool_call_id":"1","content":"c"},{"role":"tool","tool_call_id":"2","content":"d"}]',
	],
	[
		"only-unnamed-call",
		'[{"role":"user","content":"a"},{"role":"assistant","content":null,"tool_calls":[{"id":"","type":"function","function":{"name":"","arguments":""}}]},{"role":"tool","tool_call_id":"","content":"c"}]',
	],
	[
		"lost-result",
		'[{"role":"user","content":"a"},{"role":"tool","content":"b"}]',
	],
	[
		"deep-tool",
		'[{"role":"user","content":"a"}]',
		`,"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","default":${deep(120)}}}}]`,
	],
	[
		"two-efforts",
		'[{"role":"user","content":"a"}]',
		',"reasoning_effort":"low","reasoning":{"effort":"low"}',
	],
]) {
	call(`bodies/turns-${name}`, {
		body: `{"model":"openai/gpt-4o-mini","messages":${messages}${more}}`,
	});
}

call("bodies/json-half-stream", {
	body: `${saying('"broken \\ud83d end"').slice(0, -1)},"stream":true}`,
});
