// Runs the compiled OAuth endpoints of the MCP server and writes down what they answer and what they leave in Redis. Only the lookup of
// the API key is made up.
import { createRequire, registerHooks } from "node:module";
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const KEY = "llmgtwy_golden-key-é";
globalThis.goldenKeys = {
	[KEY]: { status: "active", keyType: "secret" },
	dead: { status: "inactive" },
};
registerHooks({
	resolve(specifier, context, next) {
		return specifier.endsWith("lib/cached-queries.js") &&
			context.parentURL?.endsWith("/dist/mcp/oauth.js")
			? {
					url: "data:text/javascript,export const findApiKeyByToken = async (key) => globalThis.goldenKeys[key];",
					shortCircuit: true,
				}
			: next(specifier, context);
	},
});
const { registerMcpOAuthRoutes } = await import(
	`${WT}/apps/gateway/dist/mcp/oauth.js`
);
const { redisClient } = await import(`${WT}/packages/cache/dist/index.js`);
const { Hono } = createRequire(`${WT}/apps/gateway/package.json`)("hono");
const app = new Hono();
registerMcpOAuthRoutes(app);

const send = async (method, path, headers = {}, body) => {
	const response = await app.request(`http://gw.example:8080${path}`, {
		method,
		headers,
		body,
	});
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers),
		text: await response.text(),
	};
};
const json = { "content-type": "application/json" };
const form = { "content-type": "application/x-www-form-urlencoded" };
const post = async (path, value, headers = json) =>
	await send(
		"POST",
		path,
		headers,
		typeof value === "string" ? value : JSON.stringify(value),
	);
const stored = async () => {
	const found = {};
	for (const key of (await redisClient.keys("mcp-oauth:*")).sort()) {
		found[key] = {
			value: await redisClient.get(key),
			ttl: await redisClient.ttl(key),
		};
	}
	return found;
};
const strip = ({ status, headers, text }) => ({
	status,
	text,
	location: headers.location ?? null,
	cache: headers["cache-control"] ?? null,
	type: headers["content-type"] ?? null,
});
await redisClient.del(...(await redisClient.keys("mcp-oauth:*")), "none");

// --- metadata ---
const metadata = [];
for (const path of [
	"/.well-known/oauth-authorization-server",
	"/.well-known/oauth-protected-resource/mcp",
]) {
	for (const proto of [
		undefined,
		"https",
		"HTTPS , http",
		"wss",
		"",
		"http,https",
	]) {
		metadata.push([
			path,
			proto ?? null,
			(
				await send(
					"GET",
					path,
					proto === undefined ? {} : { "x-forwarded-proto": proto },
				)
			).text,
		]);
	}
}

// --- registrations ---
const REGISTERED = [
	"https://app.example/callback",
	"https://app.example",
	"http://localhost:3000/cb",
	"http://127.0.0.1/cb?x=1",
	"http://[::1]:9/other",
	"http://app.example/cb",
	"cursor://x/y",
	"nothing",
	5,
];
const BODIES = [
	{ client_name: 'c "1"', redirect_uris: REGISTERED, api_key: KEY },
	{ api_key: KEY },
	{ api_key: KEY, redirect_uris: null },
	{ api_key: KEY, redirect_uris: "https://a.example", client_name: null },
	{ api_key: KEY, redirect_uris: [], client_name: "" },
	{ api_key: "", redirect_uris: [] },
	{ api_key: null, redirect_uris: [] },
	{ redirect_uris: [] },
	{ api_key: "dead", redirect_uris: [] },
	{ api_key: "unknown", redirect_uris: [] },
	{ api_key: 5, redirect_uris: [] },
	{ api_key: KEY, client_name: 5, redirect_uris: [] },
	"{",
	"",
	"[]",
	"null",
];
const registrations = [];
let client;
for (const body of BODIES) {
	for (const authorization of [
		undefined,
		`Bearer ${encodeURIComponent("dead")}`,
	]) {
		const before = await stored();
		const answer = await post("/oauth/register", body, {
			...json,
			...(authorization ? { authorization } : {}),
		});
		const added = Object.entries(await stored()).filter(
			([key]) => !(key in before),
		);
		registrations.push({
			body: typeof body === "string" ? body : JSON.stringify(body),
			authorization: authorization ?? null,
			...strip(answer),
			added,
		});
		if (answer.status === 201) {
			client ??= JSON.parse(answer.text);
		}
	}
}

// --- authorize ---
const q = (params) => `/oauth/authorize?${new URLSearchParams(params)}`;
const pkce = {
	code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
	code_challenge_method: "S256",
};
const authorize = [];
const URIS = [
	...REGISTERED.filter((uri) => typeof uri === "string"),
	"http://localhost:4000/cb",
	"http://127.0.0.1:1/cb",
	"http://[::1]/cb",
	"http://localhost/other",
	"http://localhost/none",
	"https://localhost/cb",
	"http://LOCALHOST/cb",
	"http://localhost.example/cb",
	"https://app.example/callback/",
	"https://app.example/callback?state=1",
	"https://app.example/",
	"https://APP.example/callback",
	"javascript:alert(1)",
];
for (const redirect_uri of URIS) {
	const answer = strip(
		await send(
			"GET",
			q({ client_id: client.client_id, redirect_uri, state: "a b&c" }),
		),
	);
	authorize.push({ redirect_uri, ...answer });
}
const uri = REGISTERED[0];
const withCode = [];
for (const [name, params] of Object.entries({
	plain: { client_id: client.client_id, redirect_uri: uri, ...pkce },
	state: {
		client_id: client.client_id,
		redirect_uri: uri,
		state: "é +",
		...pkce,
	},
	"no client": { redirect_uri: uri, ...pkce },
	"no uri": { client_id: client.client_id, ...pkce },
	unknown: { client_id: "mcp_client_x", redirect_uri: uri, ...pkce },
	"plain challenge": {
		client_id: client.client_id,
		redirect_uri: uri,
		...pkce,
		code_challenge_method: "plain",
	},
	"empty challenge": {
		client_id: client.client_id,
		redirect_uri: uri,
		...pkce,
		code_challenge: "",
	},
})) {
	const before = await stored();
	const answer = strip(await send("GET", q(params)));
	const added = Object.entries(await stored()).filter(
		([key]) => !(key in before),
	);
	withCode.push({ name, params, ...answer, added });
}

// --- tokens ---
const { client_id: id, client_secret: secret } = client;
const basic = (text) => ({
	authorization: `Basic ${Buffer.from(text).toString("base64")}`,
});
const credentials = [];
for (const [authorization, params] of [
	[undefined, { client_id: id, client_secret: secret }],
	[undefined, { client_id: id }],
	[undefined, { client_id: id, client_secret: "wrong" }],
	[basic(`${id}:${secret}`).authorization, {}],
	[
		basic(`${encodeURIComponent(id)}:${secret.split("_").join("%5F")}`)
			.authorization,
		{},
	],
	[basic(`${id}:%zz`).authorization, { client_id: id, client_secret: secret }],
	[basic(`${id}:%ff`).authorization, { client_id: id, client_secret: secret }],
	[basic(`:${secret}`).authorization, { client_id: id, client_secret: secret }],
	[basic("nothing").authorization, { client_id: id, client_secret: secret }],
	[
		basic(`${id}:wrong`).authorization,
		{ client_id: id, client_secret: secret },
	],
	["Basic !!!", { client_id: id, client_secret: secret }],
	[`basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, {}],
	["Bearer x", { client_id: id, client_secret: secret }],
]) {
	const answer = await send(
		"POST",
		"/oauth/token",
		{ ...form, ...(authorization ? { authorization } : {}) },
		String(
			new URLSearchParams({ grant_type: "client_credentials", ...params }),
		),
	);
	credentials.push({
		authorization: authorization ?? null,
		params,
		status: answer.status,
		text: answer.status === 200 ? null : answer.text,
	});
}
const bodies = [];
for (const [type, body] of [
	[
		"application/x-www-form-urlencoded",
		"grant_type=a+b%26&grant_type=last&x=%C3%A9",
	],
	["application/x-www-form-urlencoded; charset=utf-8", "grant_type=odd"],
	["text/plain, application/x-www-form-urlencoded", "grant_type=odd"],
	["application/json", '{"grant_type":"odd","x":5}'],
	["application/json", '{"grant_type":5}'],
	["application/json", '["grant_type"]'],
	["application/json", "{"],
	["application/json", ""],
	["application/json", '"text"'],
	["text/x-application/json", '{"grant_type":"odd"}'],
	["text/plain", "grant_type=odd"],
	["application/x-www-form-urlencoded", ""],
	["application/x-www-form-urlencoded", "grant_type=authorization_code"],
	["application/x-www-form-urlencoded", "grant_type=authorization_code&code=x"],
	["application/x-www-form-urlencoded", "grant_type=refresh_token"],
	[
		"application/x-www-form-urlencoded",
		"grant_type=refresh_token&refresh_token=",
	],
	["application/x-www-form-urlencoded", "grant_type=client_credentials"],
]) {
	const answer = await send(
		"POST",
		"/oauth/token",
		{ "content-type": type },
		body,
	);
	bodies.push([type, body, answer.status, answer.text]);
}
// A whole life of a grant: what every step leaves behind.
const life = [];
const step = async (name, headers, params, path = "/oauth/token") => {
	const before = await stored();
	const answer = await send(
		"POST",
		path,
		{ ...form, ...headers },
		String(new URLSearchParams(params)),
	);
	const after = await stored();
	life.push({
		name,
		status: answer.status,
		text: answer.text,
		added: Object.entries(after).filter(([key]) => !(key in before)),
		gone: Object.keys(before).filter((key) => !(key in after)),
	});
	return answer.status === 200 && answer.text
		? JSON.parse(answer.text)
		: undefined;
};
const me = basic(`${id}:${secret}`);
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const codeOf = (item) => new URL(item.location).searchParams.get("code");
await step("wrong verifier", me, {
	grant_type: "authorization_code",
	code: codeOf(withCode[0]),
	code_verifier: "no",
});
const tokens = await step("exchange", me, {
	grant_type: "authorization_code",
	code: codeOf(withCode[1]),
	code_verifier: verifier,
	redirect_uri: uri,
});
await step("again", me, {
	grant_type: "authorization_code",
	code: codeOf(withCode[1]),
	code_verifier: verifier,
});
const fresh = await step("refresh", me, {
	grant_type: "refresh_token",
	refresh_token: tokens.refresh_token,
});
await step("used refresh", me, {
	grant_type: "refresh_token",
	refresh_token: tokens.refresh_token,
});
await step("revoke", me, { token: fresh.access_token }, "/oauth/revoke");
await step("revoke nothing", me, {}, "/oauth/revoke");
await step("revoke unknown", me, { token: "x" }, "/oauth/revoke");
await step("revoke as nobody", {}, { token: "x" }, "/oauth/revoke");
const removal = [
	strip(await send("DELETE", "/oauth/register/other", me)),
	strip(await send("DELETE", `/oauth/register/${id}`)),
	strip(await send("DELETE", `/oauth/register/${id}`, me)),
	strip(await send("DELETE", `/oauth/register/${id}`, me)),
];
writeFileSync(
	`${TESTDATA}/oauth.json`,
	`${JSON.stringify({ secrets: process.env.GATEWAY_API_KEY_HASH_SECRET.split(","), key: KEY, verifier, metadata, client, registrations, authorize, withCode, credentials, bodies, life, removal })}\n`,
);
console.log(
	"registrations",
	registrations.length,
	"addresses",
	authorize.length,
	"steps",
	life.length,
);
process.exit(0);
