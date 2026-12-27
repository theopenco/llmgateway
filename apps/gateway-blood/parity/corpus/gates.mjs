// What runs around every handler: addresses, limits by path, bodies nobody wants, browsers and keys that are tried.
// No endpoint has the paths with `nope`, but the limits of the one above them count, so a request for one goes through
// everything and ends with 404.
import { gzipSync } from "node:zlib";

import {
	casesWith,
	CHAT,
	fill,
	headersFor,
	HELLO,
	inflight,
	nextTenant,
} from "../lib/cases.mjs";
import { encodeRequest, HOST_HEADER } from "../lib/client.mjs";
import { orgId } from "../lib/seed.mjs";

const MODEL = "openai/gpt-4o-mini";
const { add, call } = casesWith({ model: MODEL, env: "openai" });
const ask = { model: MODEL, input: "Hello", user: "someone" };
const NOPE = "/v1/embeddings/nope";
const missing = { expect: 404 };
/** A header list without a key, or with this one. */
const keyed = (key) => ({ Authorization: key ? `Bearer ${key}` : null });

// Paths and methods ------------------------------------------------------------------------------
for (const [name, path] of [
	["root", "/nope"],
	["v1", "/v1/nope"],
	["below-chat", `${CHAT}/nope`],
	["beside-chat", `${CHAT}x`],
	["slash", "/v1/embeddings/"],
	["messages", "/v1/messages/nope"],
	["status", "/v4/credits"],
	["query", "/v1/nope?a=1#b"],
]) {
	call(`gates/path-${name}`, { method: "GET", path });
	call(`gates/path-${name}-posted`, { path, body: ask });
	call(`gates/path-${name}-head`, { method: "HEAD", path });
}
for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
	call(`gates/method-${method.toLowerCase()}`, { method, path: NOPE });
	call(`gates/method-${method.toLowerCase()}-chat`, { method, path: CHAT });
	call(`gates/method-${method.toLowerCase()}-body`, {
		method,
		path: NOPE,
		body: ask,
	});
}
for (const [name, path] of [
	["encoded", "/v1/%65mbeddings/nope"],
	["encoded-slash", "/v1%2Fembeddings/nope"],
	["dots", "/v1/x/../embeddings/nope"],
	["double-slash", "//v1/embeddings/nope"],
	["backslash", "/v1\\embeddings"],
	["broken-escape", "/v1/embeddings/%E2%82"],
	["stray-sign", "/v1/embeddings/100%"],
	["nul", "/v1/embeddings/%00"],
	["nul-query", `${NOPE}?x=%00`],
	["quotes", '/v1/embeddings/"a"'],
	["absolute", "http://other.example/v1/embeddings/nope"],
	["no-slash", "v1/embeddings/nope"],
]) {
	call(`gates/address-${name}`, { path, body: ask });
}
for (const [name, host] of [
	["port", "localhost:4001"],
	["letters", "API.Example.com"],
	["space", "a b"],
	["user", "a@b"],
	["empty", ""],
	["ipv6", "[::1]:4001"],
]) {
	call(`gates/host-${name}`, {
		path: NOPE,
		body: ask,
		headers: { Host: host },
	});
}

// Keys --------------------------------------------------------------------------------------------
for (const tenant of [
	"keyoff",
	"keydeleted",
	"keyexpired",
	"orgoff",
	"projectoff",
	"projectdeleted",
	"enterprise",
	"pinnedtier",
	"nocredits",
	"noretention",
]) {
	call(`gates/tenant-${tenant}`, { path: NOPE, body: ask, tenant });
}
call("gates/no-key", { path: NOPE, body: ask, headers: keyed() });
call("gates/unknown-key", { path: NOPE, body: ask, headers: keyed("nobody") });
call("gates/x-api-key", {
	path: NOPE,
	body: ask,
	headers: { ...keyed(), "x-api-key": "nobody" },
});

// Limits of the organization -----------------------------------------------------------------------
const windowOf = (tenant, key) => `rate_limit:org_path:${orgId(tenant)}:${key}`;
const slotsOf = (tenant, media) =>
	`rate_limit:org_inflight_${media}:${orgId(tenant)}`;
const limited = (name, path, tenant, before, options = {}) =>
	call(`gates/limit-${name}`, {
		path,
		body: ask,
		tenant,
		before,
		// The slots that are taken before the request stay taken.
		leavesHeld: true,
		...options,
	});
limited(
	"window",
	"/v1/files/nope",
	"t01",
	fill(windowOf("t01", "files_upload"), 600, 9_000),
	{ expect: 429 },
);
limited(
	"window-read",
	"/v1/files/nope",
	"t05",
	fill(windowOf("t05", "files"), 6_000, 9_000),
	{
		method: "GET",
		body: undefined,
		expect: 429,
	},
);
limited(
	"window-messages",
	"/v1/messages/nope",
	"t02",
	fill(windowOf("t02", "messages"), 12_000, 9_000),
	{ expect: 429 },
);
limited(
	"window-logged",
	NOPE,
	"t03",
	fill(windowOf("t03", "embeddings"), 24_000, 9_000),
	{ expect: 429 },
);
limited(
	"window-old",
	"/v1/files/nope",
	"t04",
	fill(windowOf("t04", "files_upload"), 600, 61_000),
);
limited(
	"window-enterprise",
	"/v1/files/nope",
	"enterprise",
	fill(windowOf("enterprise", "files_upload"), 600, 9_000),
);
for (const tenant of ["t01", "t02", "t03", "t04", "pinnedtier", "enterprise"]) {
	for (const [held, name] of [
		[5, "some"],
		[2_000, "full"],
	]) {
		limited(
			`slots-${name}-${tenant}`,
			NOPE,
			tenant,
			fill(inflight(tenant), held, 5_000),
		);
	}
	for (const media of ["images", "videos"]) {
		for (const [held, name] of [
			[1, "one"],
			[500, "full"],
		]) {
			limited(
				`${media}-${name}-${tenant}`,
				`/v1/${media}/nope`,
				tenant,
				fill(slotsOf(tenant, media), held, 5_000),
			);
		}
	}
}
limited(
	"slots-messages",
	"/v1/messages/nope",
	"t01",
	fill(inflight("t01"), 2_000, 5_000),
	{ expect: 429 },
);
limited("slots-stale", NOPE, "t01", fill(inflight("t01"), 2_000, 3_600_000));
for (const path of [
	"/v1/images/nope",
	"/v1/videos/nope",
	"/v2/ai/nope",
	"/v1/files/nope",
	"/v1/realtime/nope",
	"/v1/batches/nope",
	"/v1/responses/nope",
	"/v1/audio/speech/nope",
]) {
	const name = path.split("/").slice(1, -1).join("-");
	call(`gates/endpoint-${name}`, { path, body: ask, ...missing });
	call(`gates/endpoint-${name}-read`, {
		method: "GET",
		path,
		...(path !== "/v1/responses/nope" &&
			path !== "/v1/batches/nope" &&
			path !== "/v1/files/nope" &&
			path !== "/v1/videos/nope" &&
			missing),
	});
}

// Bodies --------------------------------------------------------------------------------------------
const body = JSON.stringify(ask);
const large = (size) => JSON.stringify({ ...ask, input: "x".repeat(size) });
const sent = (name, payload, headers = {}, options = {}) => {
	call(`gates/body-${name}`, {
		path: NOPE,
		body: payload,
		headers,
		...options,
	});
	call(`gates/body-${name}-unknown-key`, {
		path: NOPE,
		body: payload,
		headers: { ...headers, ...keyed("nobody") },
		...options,
	});
};
sent("large", large(70_000));
sent("larger", large(3_000_000));
sent("type-none", body, { "Content-Type": null });
sent("type-text", body, { "Content-Type": "text/plain" });
sent("type-mentioned", body, {
	"Content-Type": "text/plain; application/json",
});
sent("gzip", gzipSync(body), { "Content-Encoding": "gzip" });
sent("gzip-broken", "not gzip", { "Content-Encoding": "gzip" });
sent("coding-unknown", body, { "Content-Encoding": "gzip, lzma" });
sent("coding-identity", body, { "Content-Encoding": "identity" });
sent("nul", '{"input":"\\u0000"}');
sent("nul-escaped", '{"input":"\\\\u0000"}');
sent(
	"deep",
	`{"model":"${MODEL}","input":${"[".repeat(256)}${"]".repeat(256)}}`,
);
sent("not-json", "{");
sent("empty", "");
call("gates/body-form", {
	path: "/oauth/nope",
	body: "a=%00",
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
});
call("gates/body-form-good", {
	path: "/oauth/nope",
	body: "a=1",
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
});
call("gates/body-multipart", {
	path: "/v1/images/nope",
	body: '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n\0\r\n--x--\r\n',
	headers: { "Content-Type": "multipart/form-data; boundary=x" },
});

const pieces = (text, size) => {
	const parts = [];
	for (let i = 0; i < text.length; i += size) {
		const part = text.slice(i, i + size);
		parts.push(`${part.length.toString(16)}\r\n${part}\r\n`);
	}
	return `${parts.join("")}0\r\n\r\n`;
};
/** Requests in pieces, and another one behind each on the same connection. */
const inPieces = (name, text, headers = {}, method = "POST") => {
	const tenant = nextTenant();
	const head = encodeRequest({
		method,
		path: NOPE,
		headers: headersFor(tenant, text, {
			"Transfer-Encoding": "chunked",
			...headers,
		}),
	});
	const next = encodeRequest({
		method: "GET",
		path: "/nope",
		headers: headersFor(tenant),
	});
	add(`gates/chunked-${name}`, {
		tenant,
		methods: [method, "GET"],
		steps: [
			{ write: head },
			{ write: pieces(text, 4_000) },
			{ expect: 1 },
			{ write: next },
			{ expect: 2 },
		],
	});
};
inPieces("small", body);
inPieces("small-unknown-key", body, keyed("nobody"));
inPieces("large", large(70_000));
inPieces("large-unknown-key", large(70_000), keyed("nobody"));
inPieces("wrong-type", body, { "Content-Type": "text/plain" });
inPieces("put", body, {}, "PUT");

/** What is written, piece by piece, for one tenant. */
const script = (name, methods, build, options = {}) => {
	const tenant = nextTenant();
	add(`gates/${name}`, { tenant, methods, steps: build(tenant), ...options });
};
script("unwanted-body-read", ["POST", "GET"], (tenant) => [
	{
		write: encodeRequest({
			path: NOPE,
			headers: headersFor(tenant, large(100_000), {
				"Content-Type": "text/plain",
			}),
			body: large(100_000),
		}),
	},
	{ expect: 1 },
	{
		write: encodeRequest({
			method: "GET",
			path: "/nope",
			headers: headersFor(tenant),
		}),
	},
	{ expect: 2 },
]);
script("expect-continue", ["POST"], (tenant) => [
	{
		write: encodeRequest({
			path: NOPE,
			headers: headersFor(tenant, body, { Expect: "100-continue" }),
		}),
	},
	{ sleep: 100 },
	{ write: body },
	{ expect: 1 },
]);
script(
	"client-leaves-in-body",
	["POST"],
	(tenant) => [
		{
			write: Buffer.from(
				encodeRequest({ path: NOPE, headers: headersFor(tenant, body), body }),
			).subarray(0, -20),
		},
		{ sleep: 100 },
		{ hangUpAfter: { ms: 0 } },
	],
	{ settleMs: 300 },
);

// Ids and traces ------------------------------------------------------------------------------------
for (const [name, headers] of [
	["id", { "x-request-id": " my-id " }],
	["id-long", { "x-request-id": "i".repeat(3_000) }],
	[
		"trace",
		{ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
	],
	[
		"cloud-trace",
		{ "x-cloud-trace-context": "105445aa7843bc8bf206b12000100000/1;o=1" },
	],
	["agent", { "User-Agent": "K\u00f6ln".repeat(80) }],
]) {
	call(`gates/header-${name}`, { path: NOPE, body: "{", headers });
	call(`gates/header-${name}-refused`, {
		path: NOPE,
		body: large(70_000),
		headers: { ...headers, "Content-Type": "text/plain" },
	});
}

// Browsers and keys that are tried --------------------------------------------------------------------
const guarded = casesWith({ model: MODEL, env: "browsers" });
const SITES = {
	allowed: "https://app.example.com",
	below: "https://a.chat.example",
	foreign: "https://evil.example",
	none: null,
};
for (const [name, Origin] of Object.entries(SITES)) {
	const headers = Origin ? { Origin } : {};
	guarded.chat(`gates/site-${name}-chat`, {}, { headers });
	guarded.chat(`gates/site-${name}-chat-stream`, { stream: true }, { headers });
	guarded.chat(
		`gates/site-${name}-chat-refused`,
		{ temperature: 9 },
		{ headers },
	);
	guarded.chat(
		`gates/site-${name}-chat-unknown-key`,
		{},
		{ headers: { ...headers, ...keyed("nobody") } },
	);
	guarded.call(`gates/site-${name}-missing`, {
		path: NOPE,
		body: ask,
		headers,
	});
	guarded.call(`gates/site-${name}-read`, {
		method: "GET",
		path: "/v1/nope",
		headers,
	});
	guarded.call(`gates/site-${name}-livez`, {
		method: "GET",
		path: "/livez",
		headers,
	});
	guarded.call(`gates/site-${name}-health`, {
		method: "GET",
		path: "/health/deep",
		headers,
	});
	for (const path of [CHAT, NOPE, "/v1/key"]) {
		guarded.call(`gates/site-${name}-preflight${path.replaceAll("/", "-")}`, {
			method: "OPTIONS",
			path,
			headers: {
				...headers,
				Authorization: null,
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers":
					"authorization, x-llmgateway-team, X-LLMGateway-A_b",
			},
		});
	}
}
guarded.call("gates/site-type-refused", {
	path: NOPE,
	body: "{}",
	headers: { Origin: SITES.allowed, "Content-Type": "text/plain" },
});

const IP = "203.0.113.77";
const failed = (ip) => `rate_limit:key_status:failed_ip:${ip}`;
for (const [name, path, method] of [
	["status", "/v2/credits", "GET"],
	["other", "/v1/nope", "GET"],
	["posted", "/v1/nope", "POST"],
	["inference", NOPE, "POST"],
]) {
	for (const [who, headers] of [
		["unknown", { ...keyed("nobody"), "x-forwarded-for": IP }],
		["known", { "x-forwarded-for": IP }],
		["none", { ...keyed(), "x-forwarded-for": IP }],
	]) {
		const options = {
			method,
			path,
			headers,
			...(method === "POST" && { body: ask }),
		};
		guarded.call(`gates/tried-${name}-${who}`, options);
		guarded.call(`gates/tried-${name}-${who}-often`, {
			...options,
			before: fill(failed(IP), 2, 5_000),
		});
	}
}
guarded.call("gates/tried-ipv6", {
	method: "GET",
	path: "/v1/nope",
	headers: { ...keyed("nobody"), "x-forwarded-for": "2001:db8:1:2:3::4" },
	before: fill(failed("2001:db8:1:2::/64"), 2, 5_000),
	expect: 429,
});
guarded.call("gates/tried-no-address", {
	method: "GET",
	path: "/v1/nope",
	headers: keyed("nobody"),
});

// The gateway of the EU ------------------------------------------------------------------------------
const eu = casesWith({ model: MODEL, env: "eu" });
for (const path of [
	"/v1/videos/nope",
	"/v1/search",
	"/v1/files",
	"/v1/batches/a/cancel",
	"/v1/searches",
	NOPE,
	"/nope",
	"/v1/realtimes",
]) {
	eu.call(`gates/eu${path.replaceAll("/", "-")}`, { path, body: ask });
	eu.call(`gates/eu${path.replaceAll("/", "-")}-read`, {
		method: "GET",
		path: `${path}/nope`,
	});
}
eu.call("gates/eu-livez", { method: "GET", path: "/livez" });
eu.call("gates/eu-health", {
	method: "GET",
	path: "/health/deep",
	headers: { Host: HOST_HEADER },
});
eu.chat("gates/eu-chat", { messages: [HELLO] });
