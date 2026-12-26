// Records what `realtime/connect-upstream.ts`, `client-secrets.ts` and the schema of `client-secrets-route.ts` do into
// testdata/realtime-gates.json, and the schema as rules into src/realtime_secrets_schema.blood. Needs no server: the
// WebSocket of `ws` is one that only says what it was opened with.
// The first argument is an exported catalogue with a `realtime` list.
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

import { exportSchemas } from "../zod/export.mjs";

const { WT, TESTDATA } = process.env;
process.env.NODE_ENV = "development";
process.env.LOG_LEVEL = "fatal";
delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
for (const name of Object.keys(process.env)) {
	if (name.startsWith("LLM_") || name.startsWith("REALTIME_")) {
		delete process.env[name];
	}
}

globalThis.goldenSocket = class {
	constructor(url, options) {
		new URL(url);
		globalThis.goldenOpened = { url, headers: Object.entries(options.headers) };
	}
	on(name, listener) {
		if (name === "open") {
			queueMicrotask(listener);
		}
	}
	off() {}
	pause() {}
};
registerHooks({
	resolve(specifier, context, next) {
		return specifier === "ws" && context.parentURL?.includes("connect-upstream")
			? {
					url: "data:text/javascript,export const WebSocket = globalThis.goldenSocket;",
					shortCircuit: true,
				}
			: next(specifier, context);
	},
});

const load = async (name) =>
	await import(`${WT}/apps/gateway/dist/realtime/${name}.js`);
const { connectUpstream } = await load("connect-upstream");
const secrets = await load("client-secrets");
const { realtimeClientSecretsRoute } = await load("client-secrets-route");
const catalog = await load("catalog");
const { realtime, providers } = JSON.parse(
	readFileSync(process.argv[2], "utf8"),
);

// Targets: every kind of mapping with every kind of credential.
const KEY = "key-1";
const BASES = [
	undefined,
	"",
	"/",
	"https://own.example",
	"https://own.example/v1//",
	"http://own.example:8080",
	"HTTPS://Own.Example",
	"wss://own.example",
	"https://user:pass@own.example",
	"https://localhost",
	"https://metadata",
	"https://a.internal/x",
	"https://a.local",
	"https://10.0.0.7",
	"https://0x7f.1",
	"https://2130706433",
	"https://8.8.8.8",
	"https://[::1]",
	"https://[::ffff:10.0.0.1]",
	"https://[2606:4700::1111]",
	"https://169.254.169.254",
	"https://exa mple",
	"not a url",
	"https://own.example/a?b=[",
	"https://own.example#x",
];
const row = (more) => ({
	id: "row",
	options: null,
	config: null,
	baseUrl: null,
	...more,
});
const credentials = [
	...BASES.flatMap((baseUrl) => [
		{ own: row({ baseUrl: baseUrl ?? null }) },
		{
			managed: row({
				managed: true,
				config: baseUrl === undefined ? null : { baseUrl },
			}),
		},
		{ env: baseUrl === undefined ? {} : { baseUrl } },
	]),
	{
		own: row({
			options: { azure_resource: "my-res", azure_deployment_name: "mine é/ä" },
		}),
	},
	{ own: row({ options: { azure_resource: "bad.host" } }) },
	{
		own: row({
			baseUrl: "https://own.example",
			options: { azure_resource: "my-res", azure_deployment_name: "" },
		}),
	},
	{
		managed: row({
			managed: true,
			config: { resource: "res-2" },
			options: { azure_deployment_name: "theirs" },
		}),
	},
	{ env: { resource: "res-3" } },
	{ env: { baseUrl: "https://a.example,https://b.example/" }, index: 1 },
	{
		env: { baseUrl: "https://a.example" },
		special: { baseUrl: "https://special.example/" },
		variant: "enterprise",
	},
];
const chosen = new Map();
for (const entry of realtime) {
	const kind = entry.speaks
		? entry.protocol === "live"
			? "live"
			: "realtime"
		: "transcription";
	if (!chosen.has(`${entry.providerId} ${kind}`)) {
		chosen.set(`${entry.providerId} ${kind}`, { entry, kind });
	}
}
const queries = [
	"",
	"language_code=en&model_id=other&keyterms=a%20b&keyterms=%C3%A9*~&model_id=x",
];
const targets = [];
let n = 0;
for (const { entry, kind } of chosen.values()) {
	const variables =
		providers.find((provider) => provider.id === entry.providerId)?.credentials
			?.variables ?? {};
	const match =
		catalog.findRealtimeMapping(
			`${entry.providerId}/${entry.model}`,
			undefined,
			entry.protocol,
		) ??
		catalog.findTranscriptionSessionMapping(
			`${entry.providerId}/${entry.model}`,
		);
	for (const {
		own,
		managed,
		env,
		special,
		index = 0,
		variant,
	} of credentials) {
		n += 1;
		const names = [];
		const environment = {};
		for (const [setting, value] of Object.entries(env ?? {})) {
			if (variables[setting]) {
				environment[variables[setting]] = value;
			}
		}
		for (const [setting, value] of Object.entries(special ?? {})) {
			if (variables[setting]) {
				environment[`${variables[setting]}__ENTERPRISE`] = value;
			}
		}
		for (const [name, value] of Object.entries(environment)) {
			process.env[name] = value;
			names.push(name);
		}
		const query = queries[n % 2];
		const about = {
			index: realtime.indexOf(entry),
			kind,
			query,
			usesCredits: !own,
			safetyIdentifier: n % 3 === 0 ? undefined : "org-safe",
			requestId: n % 5 === 0 ? null : "lgr_12345678901234567890",
			own,
			managed,
			environment,
			position: index,
			variant,
		};
		globalThis.goldenOpened = undefined;
		let refused;
		try {
			await connectUpstream(
				{
					match,
					sessionType: kind,
					organization: { id: "org" },
					providerKey: own,
					managedKey: managed,
					configIndex: index,
					envVariant: variant,
					upstreamToken: KEY,
					usedMode: own ? "api-keys" : "credits",
					safetyIdentifier: about.safetyIdentifier,
					upstreamClientRequestId: about.requestId,
				},
				{ query: new URLSearchParams(query) },
			);
		} catch (error) {
			refused = {
				status: error.status,
				code: error.code,
				message: error.code ? error.message : undefined,
			};
		}
		targets.push({ about, opened: globalThis.goldenOpened, refused });
		for (const name of names) {
			delete process.env[name];
		}
	}
}

// Records of client secrets.
const good = {
	v: 1,
	token: "llmgtwy_x",
	model: "openai/m",
	sessionType: "realtime",
	transcriptionModel: null,
	instructions: 'Be "kind"\n\u2028\ud83d\ude00',
	voice: "v",
	source: "app.example",
	safetyIdentifier: "u1",
	createdAt: 1_700_000_000,
	expiresAt: 1_700_000_060,
};
const without = (...keys) =>
	Object.fromEntries(
		Object.entries(good).filter(([key]) => !keys.includes(key)),
	);
const odd = [undefined, null, 1, 0, -1.5, "", "x", true, [], {}, ["a"]];
const records = [
	"",
	"null",
	"[]",
	"1",
	"{",
	'"x"',
	"{}",
	...[
		good,
		{ ...good, more: 1 },
		without("sessionType", "instructions", "voice", "safetyIdentifier"),
		...Object.keys(good).flatMap((key) => [
			without(key),
			...odd.map((value) => ({ ...good, [key]: value })),
		]),
		{ ...good, sessionType: "transcription" },
		{ ...good, sessionType: "live" },
	].map((record) => JSON.stringify(record)),
	JSON.stringify(good).replace('"v":1', '"v":1.0'),
	JSON.stringify(good).replace('"v":1', '"v":1,"v":2'),
].map((raw) => ({ raw, parsed: secrets.parseClientSecretRecord(raw) }));
const lifetimes = [
	null,
	0,
	-5,
	9.99,
	10,
	10.9,
	59.5,
	60,
	299.9,
	300,
	301,
	1e300,
].map((seconds) => [
	seconds,
	secrets.clampClientSecretTtl(seconds ?? undefined),
]);
const keys = ["", "ek_abc", "ek_é😀"].map((secret) => [
	secret,
	secrets.clientSecretRedisKey(secret),
]);

// Bodies.
const { schema } = realtimeClientSecretsRoute.openAPIRegistry.definitions.find(
	({ type }) => type === "route",
).route.request.body.content["application/json"];
writeFileSync(
	new URL("../../src/realtime_secrets_schema.blood", import.meta.url),
	exportSchemas({
		namespace: "gateway.realtime_secrets_schema",
		by: "golden/realtime/gates.mjs",
		schemas: { BODY: schema },
	}),
);
const speaking = (more) => ({
	session: { type: "realtime", model: "m", ...more },
});
const writing = (input) => ({
	session: { type: "transcription", audio: { input } },
});
const bodies = [
	...odd.filter((value) => value !== undefined),
	speaking(),
	speaking({ more: 1 }),
	{ ...speaking(), more: 1, other: 2 },
	...odd.flatMap((value) => [
		{ session: value },
		{ session: { type: value } },
		{ session: { type: "realtime", model: value } },
		speaking({ instructions: value }),
		speaking({ audio: value }),
		speaking({ audio: { input: value } }),
		speaking({ audio: { input: { transcription: value } } }),
		speaking({ audio: { input: { transcription: { model: value } } } }),
		speaking({ audio: { output: value } }),
		speaking({ audio: { output: { voice: value } } }),
		writing(value),
		writing({ transcription: value }),
		writing({ transcription: { model: value } }),
		writing({ transcription: { model: "m" }, more: value }),
		{ ...speaking(), expires_after: value },
		{ ...speaking(), expires_after: { seconds: value } },
		{ ...speaking(), expires_after: { anchor: value, seconds: 20 } },
		{ ...speaking(), safety_identifier: value },
	]),
	{ ...speaking(), expires_after: { anchor: "created_at", seconds: 1e20 } },
	{ ...speaking(), safety_identifier: "é".repeat(128) },
	{ ...speaking(), safety_identifier: "😀".repeat(65) },
	{ session: { type: "transcription", model: "m" } },
].map((body) => {
	const parsed = schema.safeParse(JSON.parse(JSON.stringify(body)));
	const issue = parsed.error?.issues[0];
	return [
		JSON.stringify(body),
		issue ? `${issue.path.join(".")}: ${issue.message}` : null,
	];
});

const used = new Set(
	targets.map(({ about }) => realtime[about.index].providerId),
);
writeFileSync(
	`${TESTDATA}/realtime-gates.json`,
	JSON.stringify({
		realtime,
		providers: providers.filter(({ id }) => used.has(id)),
		targets,
		records,
		lifetimes,
		keys,
		bodies,
	}),
);
process.exit(0);
