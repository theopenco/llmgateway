// Opens realtime sessions, runs their jobs and makes client secrets in TypeScript and in Blood over one database, and
// compares what the client is told, what the provider would get, what they ask Redis and the rows they write.
//   PARITY_WORKTREE=… PARITY_SLOT=… PROBE=<build of gateway.realtime_probe> GATEWAY_CATALOGUE=… node golden/realtime/live.mjs [part of a name]
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { IncomingMessage } from "node:http";
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
/** What a provider reports: the same as in src/realtime_probe.blood. */
const ANSWER = {
	...{ total_tokens: 1500, input_tokens: 1000, output_tokens: 500 },
	input_token_details: {
		...{ text_tokens: 300, audio_tokens: 700, cached_tokens: 130 },
		cached_tokens_details: { text_tokens: 30, audio_tokens: 100 },
	},
	output_token_details: { text_tokens: 123, audio_tokens: 377 },
};
const HEARD = {
	...{
		type: "tokens",
		total_tokens: 111,
		input_tokens: 100,
		output_tokens: 11,
	},
	input_token_details: { text_tokens: 1, audio_tokens: 99 },
};

import { Monitor } from "../../parity/lib/monitor.mjs";
import {
	connectDatabase,
	LIMIT_TENANTS,
	orgId,
	SECRET,
	seed,
	token,
	upsert,
} from "../../parity/lib/seed.mjs";
import {
	connectRedis,
	portsOf,
	privateDatabase,
	WORKTREE,
} from "../../parity/lib/stack.mjs";
import {
	at,
	REALTIME_TENANTS,
	withdrawGrant,
} from "../../parity/lib/realtime-tenants.mjs";

const only = process.argv[2] ?? "";
const [TYPESCRIPT, BLOOD, NOWHERE] = [901, 902, 903].map(
	(port) => port + portsOf(0).redis.main - 521,
);
const IP = "203.0.113.7";
const ENVIRONMENT = {
	NODE_ENV: "production",
	HOSTED: "true",
	CLIENT_IP_HEADER: "x-forwarded-for",
	GATEWAY_API_KEY_HASH_SECRET: SECRET,
	REDIS_HOST: "127.0.0.1",
	STORAGE_REDIS_HOST: "127.0.0.1",
	LOG_LEVEL: "fatal",
	TZ: "UTC",
	REALTIME_INLINE: "true",
	REALTIME_MAX_SESSIONS_PER_ORG: "3",
	REALTIME_MAX_SESSIONS_PER_KEY: "2",
	LLM_OPENAI_API_KEY: "sk-one,sk-two",
	LLM_AZURE_API_KEY: "sk-azure",
	LLM_AZURE_RESOURCE: "res-1",
	LLM_GOOGLE_AI_STUDIO_API_KEY: "sk-google",
	LLM_X_AI_API_KEY: "sk-xai",
	LLM_ELEVENLABS_API_KEY: "sk-eleven",
};
Object.assign(process.env, ENVIRONMENT, {
	REDIS_PORT: String(TYPESCRIPT),
	STORAGE_REDIS_PORT: String(TYPESCRIPT),
});
const failures = [];
const started = [];
let clean = async () => {};
try {
	await main();
} finally {
	await clean();
	for (const child of started) {
		child.kill();
	}
}
console.log(
	failures.length ? `${failures.length} differences` : "no difference",
);
process.exit(failures.length ? 1 : 0);

async function redisOn(port) {
	const flags = [
		"--port",
		port,
		"--bind",
		"127.0.0.1",
		"--save",
		"",
		"--appendonly",
		"no",
	];
	const server = spawn("redis-server", flags.map(String), { stdio: "ignore" });
	started.push(server);
	const client = connectRedis(port);
	client.on("error", () => {});
	for (let i = 0; i < 100; i++) {
		if ((await client.ping().catch(() => "")) === "PONG") {
			const monitor = new Monitor(port);
			await monitor.start();
			monitor.ignore(client.stream.localPort);
			return { client, monitor };
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`no Redis on port ${port}`);
}

/** The program built from `src/realtime_probe.blood`, as a function. */
function probe(environment) {
	const child = spawn(process.env.PROBE, {
		env: { ...process.env, ...environment },
		stdio: ["pipe", "pipe", "pipe"],
	});
	started.push(child);
	let errors = "";
	child.stderr.on("data", (text) => {
		errors += text;
		if (process.env.SHOW) {
			process.stderr.write(text);
		}
	});
	child.once("exit", (code) => {
		if (code) {
			console.log(`probe: ${code} ${errors.slice(-2000)}`);
			process.exit(1);
		}
	});
	const lines = createInterface({ input: child.stdout });
	return async (request) => {
		const answer = once(lines, "line");
		child.stdin.write(`${JSON.stringify(request)}\n`);
		return JSON.parse((await answer)[0]);
	};
}

/** Ids and times are new every time. */
function settled(text, session) {
	let found = String(text);
	if (session) {
		found = found.replaceAll(session, "SESSION");
	}
	return found
		.replace(/lgr_\w{20}/g, "lgr_ID")
		.replace(/SESSION:\w{12}\b/g, "SESSION:ID")
		.replace(/\b1[789]\d{11}(\.\d+)?\b/g, "MS")
		.replace(/\b1[789]\d{8}\b/g, "S")
		.replace(/ek_[\w-]{43}/g, "ek_SECRET")
		.replace(/client-secrets:[0-9a-f]{64}/g, "client-secrets:HASH")
		.replace(
			/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
			"UUID",
		)
		.replace(/(x-request-id: |"requestId":")\w{40}\b/g, "$1NEW")
		.replace(/"timestamp":\w+/g, '"timestamp":T')
		.replace(/"id":"\w{20}"/g, '"id":"ID"')
		.replace(/"(createdAt|updatedAt)":"[^"]+"/g, '"$1":"T"');
}

/** Commands that decide something, without the copies for a database that is away. */
function shown(monitor, session) {
	return monitor
		.take()
		.map(({ args }) => [args[0].toLowerCase(), ...args.slice(1)])
		.filter(
			([name, ...rest]) =>
				!["info", "ping", "client", "select", "hello"].includes(name) &&
				!rest.some((text) => text.startsWith("swr:v2:")),
		)
		.map((args) => settled(args.join(" "), session))
		.sort();
}

async function main() {
	const { url, lock } = await privateDatabase(9);
	const db = await connectDatabase(url);
	clean = async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	};
	await seed(db, 1, { isPrivate: true, more: REALTIME_TENANTS });
	await withdrawGrant(db);
	for (const [table, row] of [
		[
			"discount",
			{
				id: "live-discount",
				organization_id: orgId("t02"),
				provider: "openai",
				model: "gpt-realtime",
				discount_percent: "0.25",
			},
		],
		[
			"discount",
			{
				id: "live-discount-late",
				organization_id: orgId("t03"),
				provider: "openai",
				model: "gpt-realtime",
				discount_percent: "0.5",
				expires_at: at(-1),
			},
		],
		["provider_company", { id: "live-company", name: "Company" }],
		[
			"provider_routing_settings",
			{
				id: "live-carrier",
				provider_company_id: "live-company",
				provider_id: "openai",
				model_id: "gpt-realtime",
				discount_percent: "0.05",
				margin_percent: "0.125",
			},
		],
	]) {
		await db.query(upsert(table, row));
	}

	process.env.DATABASE_URL = url;
	const ts = await redisOn(TYPESCRIPT);
	const blood = await redisOn(BLOOD);
	// The platform's stored keys: one for everybody and one for an organization alone.
	const { encryptProviderKey } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
			.href
	);
	for (const [id, row] of Object.entries({
		"live-managed-gemini": {
			...{ provider: "google-ai-studio", forward_safety_identifier: false },
			config: JSON.stringify({ baseUrl: "https://gemini.example/" }),
		},
		"live-managed-own": {
			...{ provider: "openai", forward_safety_identifier: false },
			...{
				dedicated_organization_ids: [orgId("rtmanaged")],
				allowed_models: ["gpt-realtime", "gpt-transcribe"],
			},
		},
	})) {
		const key = {
			id,
			managed: true,
			token_masked: "none",
			token_hash: `hash-${id}`,
			...row,
		};
		key.token_ciphertext = encryptProviderKey(
			`sk-${id}`,
			id,
			"llmgateway:managed",
		);
		await db.query(upsert("provider_key", key));
	}
	const reach = {
		...{ DATABASE_URL: url, REDIS_PORT: String(BLOOD) },
		STORAGE_REDIS_PORT: String(BLOOD),
	};
	/** TypeScript reads its variables anew all the time, Blood when it starts. */
	const probes = new Map();
	const handler = await typescript();
	const ask = {
		typescript: async (request) => {
			const before = { ...process.env };
			Object.assign(process.env, request.env);
			const said = await handler(request);
			for (const name of Object.keys(request.env ?? {})) {
				delete process.env[name];
				if (before[name] !== undefined) {
					process.env[name] = before[name];
				}
			}
			return said;
		},
		blood: async (request) => {
			const name = JSON.stringify(request.env ?? {});
			if (!probes.has(name)) {
				probes.set(name, probe({ ...reach, ...request.env }));
			}
			return await probes.get(name)(request);
		},
	};
	const compare = (what, ours, theirs) => {
		if (JSON.stringify(ours) === JSON.stringify(theirs)) {
			return;
		}
		failures.push(what);
		console.log(what);
		const mine = ours.filter((line) => !theirs.includes(line));
		const missing = theirs.filter((line) => !ours.includes(line));
		if (!mine.length && !missing.length) {
			console.log("  the same lines in another order or number");
		}
		const most = process.env.WIDE ? 5000 : 500;
		for (const line of mine) {
			console.log(`  Blood      ${line.slice(0, most)}`);
		}
		for (const line of missing) {
			console.log(`  TypeScript ${line.slice(0, most)}`);
		}
	};
	let count = 0;
	const answers = new Set();
	const taken = {};
	for (const request of requests()) {
		if (!request.name.includes(only)) {
			continue;
		}
		count++;
		await Promise.all([ts.client.flushall(), blood.client.flushall()]);
		for (const state of request.work || request.end
			? ["cold"]
			: ["cold", "warm"]) {
			const outcome = {};
			for (const [side, { client, monitor }] of [
				["typescript", ts],
				["blood", blood],
			]) {
				if (state === "cold") {
					for (const command of request.before ?? []) {
						await client.call(
							...command.map((part) =>
								typeof part === "function" ? part() : part,
							),
						);
					}
				}
				monitor.take();
				const since = performance.now();
				const said = await ask[side](request);
				(taken[`${side}, ${state}${request.work ? ", every job" : ""}`] ??=
					[]).push(performance.now() - since);
				await new Promise((resolve) => setTimeout(resolve, 25));
				const { rows: logs } = await db.query("delete from log returning *");
				const { rows: sessions } = await db.query(
					"delete from realtime_session returning *",
				);
				await db.query("delete from guardrail_violation");
				const session = sessions[0]?.id;
				const show = (row) =>
					settled(
						JSON.stringify(row, (key, value) =>
							value !== null && /(_at)$/.test(key) ? "T" : value,
						),
						session,
					);
				outcome[side] = {
					said: said.map((line) => settled(line, session)),
					redis: shown(monitor, session),
					rows: [...sessions, ...logs].map(show).sort(),
				};
			}
			const what = `${request.name} ${state}`;
			compare(`${what} says`, outcome.blood.said, outcome.typescript.said);
			compare(
				`${what} asks Redis`,
				outcome.blood.redis,
				outcome.typescript.redis,
			);
			compare(`${what} writes`, outcome.blood.rows, outcome.typescript.rows);
			for (const line of outcome.typescript.said) {
				answers.add(line.replace(/\S*parity-\S*/g, "…").slice(0, 400));
			}
			if (process.env.SHOW) {
				console.log(what, outcome.typescript);
			}
		}
	}
	console.log(`${count} requests, ${answers.size} different lines`);
	for (const [who, times] of Object.entries(taken)) {
		times.sort((a, b) => a - b);
		console.log(
			`${who}: ${times[times.length >> 1].toFixed(2)} ms in the middle`,
		);
	}

	// Without Postgres and with nothing remembered.
	const alone = probe({
		...{ DATABASE_URL: `postgres://postgres@127.0.0.1:${NOWHERE}/none` },
		...{ REDIS_PORT: String(BLOOD), STORAGE_REDIS_PORT: String(BLOOD) },
	});
	await blood.client.flushall();
	const [answer] = await alone(
		open("away", "?model=gpt-realtime", { token: token("t01") }),
	);
	compare(
		"no Postgres",
		[answer.replace(/x-request-id: \S+/, "x-request-id: ID")],
		[
			`refused: HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nx-request-id: ID\r\nContent-Length: 114\r\nConnection: close\r\n\r\n{"error":{"message":"Internal server error","type":"api_error","param":null,"code":"internal_error"}}`.replace(
				"114",
				"101",
			),
		],
	);
}

/** A WebSocket request. */
function open(
	name,
	query,
	{ token: key, headers = [], path = "/v1/realtime", ...more } = {},
) {
	return {
		...{ name, path, query },
		headers: [
			["host", "gateway.example"],
			["x-forwarded-for", `${IP}, 10.0.0.1`],
			["x-request-id", `req-${name.replace(/[^\w]/g, "-")}`],
			["user-agent", "probe/1"],
			...(key ? [["Authorization", `Bearer ${key}`]] : []),
			...headers,
		],
		...more,
	};
}

function mint(
	name,
	body,
	{ token: key = token("t01"), headers = [], ...more } = {},
) {
	return {
		...{ name: `mint ${name}`, path: "/v1/realtime/client_secrets", query: "" },
		headers: [
			["x-forwarded-for", IP],
			...(key ? [["x-api-key", key]] : []),
			...headers,
		],
		body: typeof body === "string" ? body : JSON.stringify(body),
		...more,
	};
}

function requests() {
	const found = [];
	const key = { token: token("t01") };
	const live = "/v1/live/sessions";
	// The head of the request.
	found.push(
		open("other path", "?model=gpt-realtime", { ...key, path: "/v1/other" }),
		open("no path", "", { path: "/" }),
		open("dots in the path", "?model=gpt-realtime", {
			...key,
			path: "/v1/x/../realtime",
		}),
		open("a host in the path", "?model=nobody", {
			...key,
			path: "//elsewhere/v1/realtime",
		}),
		open("closed", "?model=gpt-realtime", { ...key, closed: true }),
		open("a zero byte", "?model=gpt-realtime%00", key),
		open("nobody", "?model=gpt-realtime"),
		open("an unknown key", "?model=gpt-realtime", { token: "nobody-has-this" }),
		open("a malformed key", "?model=gpt-realtime", {
			headers: [["authorization", "Bearer a b"]],
		}),
		open("two keys", "?model=gpt-realtime", {
			token: token("t01"),
			headers: [
				["authorization", "Bearer other"],
				["x-api-key", "other"],
			],
		}),
		open("a key of its own header", "?model=gpt-realtime", {
			headers: [["X-API-Key", token("t02")]],
		}),
		...["token", "client_secret", "api_key"].map((name) =>
			open(`${name} in the query`, `?model=gpt-realtime&${name}=`, key),
		),
		open("a request id of its own", "?model=nobody", {
			...key,
			headers: [["x-request-id", " spaced id "]],
		}),
		open("headers", "?model=nobody&user=u%201", {
			...key,
			headers: [
				...[
					["X-Source", "https://www.app.example/x"],
					["x-llmgateway-Team", "a"],
					["X-LLMGateway-kind", "b"],
				],
				...[
					["x-llmgateway-team", "c"],
					["user-agent", "second"],
					["referer", "https://ref.example"],
				],
			],
		}),
		open("a bad source", "?model=nobody", {
			...key,
			headers: [["x-source", "a b"]],
		}),
		open("an agent as source", "?model=gpt-realtime", {
			...key,
			headers: [["x-source", "https://cursor.com"]],
			work: 1,
		}),
		open("names of users", "?model=gpt-realtime&safety_identifier=&user=u1", {
			...key,
			work: 1,
		}),
		open(
			"a long name of a user",
			`?model=gpt-realtime&safety_identifier=${"x".repeat(129)}&user=u1`,
			key,
		),
		open(
			"a name of a user",
			`?model=gpt-realtime&safety_identifier=${"%F0%9F%98%80".repeat(128)}&user=u1`,
			{ ...key, work: 1 },
		),
	);
	// Models.
	for (const [name, query, path] of [
		["no model", ""],
		["an empty model", "?model="],
		["no live model", "", live],
		["no transcription model", "?intent=transcription"],
		["another intent", "?model=gpt-realtime&intent=other"],
		["an empty intent", "?model=gpt-realtime&intent="],
		["an intent for live", "?model=gpt-live-1.2&intent=transcription", live],
		["an unknown model", "?model=nobody%2Fx"],
		["an unknown live model", "?model=gpt-realtime", live],
		["a live model elsewhere", "?model=openai%2Fgpt-live-1.2"],
		[
			"a realtime model that writes",
			"?intent=transcription&model=gpt-realtime",
		],
		["a chat model", "?model=gpt-4o"],
		["the provider named", "?model=openai/gpt-realtime"],
		["azure", "?model=azure/gpt-realtime"],
		["azure writing", "?intent=transcription&model=azure/gpt-4o-transcribe"],
		["mini", "?model=gpt-realtime-mini"],
		["live", "?model=gpt-live-1.2", live],
		["writing", "?model=gpt-live-transcribe"],
		["writing by intent", "?model=gpt-4o-transcribe&intent=transcription"],
		["gemini", "?model=gemini-3.1-flash-live-preview"],
		["xai", "?model=grok-voice-3-0"],
		["elevenlabs", "?model=scribe-v3-live&no_verbatim=true"],
		["elevenlabs with a bad setting", "?model=scribe-v3-live&diarize=true"],
	]) {
		found.push(open(name, query, { ...key, path }));
	}
	for (const [name, query, path] of [
		["jobs of realtime", "?model=gpt-realtime"],
		["jobs of azure", "?model=azure/gpt-realtime"],
		["jobs of live", "?model=gpt-live-1.2", live],
		["jobs of writing", "?model=gpt-4o-transcribe&intent=transcription"],
		["jobs of gemini", "?model=gemini-3.1-flash-live-preview"],
		["jobs of xai", "?model=grok-voice-3-0"],
	]) {
		found.push(open(name, query, { ...key, path, work: 1 }));
	}
	// Tenants.
	for (const name of [
		...[
			"t02",
			"t03",
			"nocredits",
			"negative",
			"lowcredits",
			"keyoff",
			"keydeleted",
			"keyexpired",
			"orgoff",
			"orgdeleted",
		],
		...[
			"projectoff",
			"projectdeleted",
			"keylimit",
			"keylimitok",
			"keyperiod",
			"projectspent",
			"projectperiod",
			"projectperiodok",
		],
		...[
			"memberspent",
			"memberperiod",
			"teamspent",
			"developerspent",
			"enterprise",
			"pro",
			"hybrid",
			"apikeysmode",
			"byok",
		],
		...[
			"unicode",
			"iamallow",
			"iamprovider",
			...Object.keys(LIMIT_TENANTS).slice(0, 2),
			...Object.keys(REALTIME_TENANTS),
		],
	]) {
		found.push(
			open(`tenant ${name}`, "?model=gpt-realtime", {
				token: token(name),
				work: 1,
			}),
		);
	}
	for (const name of [
		"rtownazure",
		"rtownazureurl",
		"rthybrid",
		"policyopenai",
		"rtown",
	]) {
		for (const model of ["azure/gpt-realtime", "grok-voice-3-0"]) {
			found.push(
				open(`tenant ${name} with ${model}`, `?model=${model}`, {
					token: token(name),
					work: 1,
				}),
			);
		}
	}
	found.push(
		open("an address the rules allow", "?model=gpt-realtime", {
			token: token("rtip"),
			headers: [],
			work: 1,
		}),
	);
	found.at(-1).headers = found
		.at(-1)
		.headers.map(([name, value]) => [
			name,
			name === "x-forwarded-for" ? "198.51.100.9" : value,
		]);
	// An account that changed while the session was open: the jobs are those of another tenant.
	for (const swap of [
		...[
			"nobody",
			"keyoff",
			"keydeleted",
			"keyexpired",
			"keylimit",
			"keyperiod",
			"orgdeleted",
			"childsafety",
			"risky",
			"projectdeleted",
		],
		...[
			"rtdeny",
			"rtprovider",
			"rtip",
			"restricted",
			"policyopenai",
			"policylists",
			"ungranted",
			"memberspent",
			"teamspent",
			"projectspent",
		],
		...["platform", "nocredits", "devpass", "rtlimit"],
	]) {
		found.push(
			open(`changed to ${swap}`, "?model=gpt-realtime", {
				...key,
				swap,
				work: 1,
			}),
		);
	}
	for (const [name, env, query, path] of [
		["switched off", { REALTIME_DISABLED: "true" }, "?model=gpt-realtime"],
		["not enabled", { REALTIME_ENABLED: "false" }, "?model=gpt-realtime"],
		[
			"without Gemini",
			{ REALTIME_GEMINI_DISABLED: "true" },
			"?model=gemini-3.1-flash-live-preview",
		],
		["without a key", { LLM_X_AI_API_KEY: "" }, "?model=grok-voice-3-0"],
		[
			"with another address",
			{ LLM_X_AI_BASE_URL: "http://xai.example//" },
			"?model=grok-voice-3-0",
		],
		[
			"for Live elsewhere",
			{
				LLM_OPENAI_BASE_URL: "https://openai.example",
				LLM_OPENAI_API_KEY: "sk-one",
			},
			"?model=gpt-live-1.2",
			live,
		],
	]) {
		found.push(open(name, query, { ...key, env, path }));
		const model = query.slice("?model=".length);
		found.push(mint(name, { session: { type: "realtime", model } }, { env }));
	}
	found.push(
		mint(
			"where no session is served",
			{ session: { type: "realtime", model: "gpt-realtime" } },
			{ env: { REALTIME_INLINE: "", LLM_OPENAI_API_KEY: "sk-one" } },
		),
		mint(
			"where others serve sessions",
			{ session: { type: "realtime", model: "gpt-realtime" } },
			{
				env: {
					REALTIME_INLINE: "",
					REALTIME_ENABLED: "yes",
					LLM_OPENAI_API_KEY: "sk-one",
				},
			},
		),
	);
	// Spent, and leases of others.
	const day = new Date().toISOString().slice(0, 10);
	found.push(
		open("a cap reached", "?model=gpt-realtime", {
			token: token("rtcapped"),
			work: 1,
			before: [
				["set", `spend_cap:daily:${orgId("rtcapped")}:${day}`, "1000000"],
			],
		}),
		open("a cap of the month reached", "?model=gpt-realtime", {
			token: token("rtcapped"),
			work: 1,
			before: [
				[
					"set",
					`spend_cap:monthly:${orgId("rtcapped")}:${day.slice(0, 7)}`,
					"1000000",
				],
			],
		}),
	);
	const soon = () => String(Date.now() + 60_000);
	const lease = (set, member, time = soon) => [
		"zadd",
		`realtime:leases:${set}`,
		time,
		member,
	];
	const organization = `org:${orgId("t01")}`;
	const own = "key:parity-key-t01";
	found.push(
		open("sessions of others", "?model=gpt-realtime", {
			...key,
			before: [
				lease(organization, "a"),
				lease(organization, "b"),
				lease(own, "a"),
				lease(own, "z", () => "5"),
			],
		}),
		open("too many of the organization", "?model=gpt-realtime", {
			...key,
			before: ["a", "b", "c"].map((name) => lease(organization, name)),
		}),
		open("too many of the key", "?model=gpt-realtime", {
			...key,
			before: ["a", "b"].map((name) => lease(own, name)),
		}),
		open("too many, and too many rows", "?model=gpt-realtime", {
			...key,
			before: [
				...["a", "b"].map((name) => lease(own, name)),
				["set", "client_error_log:429:parity-key-t01", "10"],
			],
		}),
		open("leases that are none", "?model=gpt-realtime", {
			...key,
			before: [["set", `realtime:leases:${own}`, "x"]],
		}),
		open("a provider that fails", "?model=gpt-realtime", {
			...key,
			end: "failed",
		}),
		open("a handshake that fails", "?model=gpt-realtime", {
			...key,
			end: "upgrade_aborted",
		}),
	);
	// Client secrets.
	const now = Math.floor(Date.now() / 1000);
	const record = (more) => ({
		...{
			v: 1,
			token: token("t01"),
			model: "openai/gpt-realtime",
			sessionType: "realtime",
			transcriptionModel: null,
		},
		...{
			instructions: null,
			voice: null,
			source: null,
			safetyIdentifier: null,
			createdAt: now,
			expiresAt: now + 3000,
		},
		...more,
	});
	const with_ = (
		name,
		query,
		more,
		{ prefix = "openai-insecure-api-key.", secret = "ek_known", ...rest } = {},
	) =>
		open(`secret ${name}`, query, {
			headers: [["Sec-WebSocket-Protocol", `realtime, ${prefix}${secret}`]],
			before:
				more === undefined
					? []
					: [
							[
								"set",
								() => `realtime:client-secrets:${digest(secret)}`,
								typeof more === "string" ? more : JSON.stringify(record(more)),
							],
						],
			...rest,
		});
	found.push(
		with_("plain", "", {}),
		with_(
			"of the other name",
			"?model=gpt-realtime",
			{},
			{ prefix: "llmgateway-insecure-api-key." },
		),
		with_(
			"with everything",
			"?model=openai/gpt-realtime&user=me",
			{
				transcriptionModel: "openai/gpt-4o-transcribe",
				instructions: "Be kind é",
				voice: "marin",
				source: "app.example",
				safetyIdentifier: "them",
			},
			{ work: 1 },
		),
		with_("with a user of the query", "?user=me", {}, { work: 1 }),
		with_("for another model", "?model=gpt-realtime-mini", {}),
		with_("for another provider", "?model=azure/gpt-realtime", {}),
		with_("with another intent", "?intent=transcription", {}),
		with_("for writing", "?intent=transcription&model=gpt-4o-transcribe", {
			sessionType: "transcription",
			model: "openai/gpt-4o-transcribe",
		}),
		with_("for writing, without the intent", "", {
			sessionType: "transcription",
			model: "openai/gpt-4o-transcribe",
		}),
		with_("that is over", "", { expiresAt: now - 1 }),
		with_("that is broken", "", '{"v":1'),
		with_("nobody knows", "", undefined),
		with_("of another kind", "", {}, { secret: "sk-something" }),
		with_("that is empty", "?model=gpt-realtime", undefined, { secret: "" }),
		with_(
			"and a key",
			"",
			{},
			{
				headers: [
					["Sec-WebSocket-Protocol", "openai-insecure-api-key.ek_known"],
					["x-api-key", token("t01")],
				],
			},
		),
		with_("for live", "?model=gpt-live-1.2", {}, { path: live }),
		with_("whose transcription model is gone", "", {
			transcriptionModel: "openai/gone",
		}),
		with_("whose transcription model is forbidden", "", {
			token: token("rtdenyheard"),
			transcriptionModel: "openai/gpt-4o-transcribe",
		}),
		with_("of a key that is off", "", {
			token: token("keyoff"),
			source: "app.example",
			safetyIdentifier: "them",
		}),
	);
	// Making them.
	const speaking = (more) => ({
		session: { type: "realtime", model: "gpt-realtime", ...more },
	});
	const hearing = (model) => ({
		audio: { input: { transcription: model === null ? null : { model } } },
	});
	const writing = (model) => ({
		session: {
			type: "transcription",
			audio: { input: { transcription: { model } } },
		},
	});
	found.push(
		mint("plain", speaking()),
		mint(
			"with everything",
			{
				...speaking({
					instructions: "Be kind é😀",
					audio: {
						output: { voice: "marin" },
						input: { transcription: { model: "gpt-4o-transcribe" } },
					},
				}),
				expires_after: { anchor: "created_at", seconds: 120 },
				safety_identifier: "them",
			},
			{ headers: [["x-source", "https://www.app.example"]] },
		),
		mint("for a day", { ...speaking(), expires_after: { seconds: 86_400 } }),
		mint("for azure", speaking({ model: "azure/gpt-realtime" })),
		mint("for gemini", speaking({ model: "gemini-3.1-flash-live-preview" })),
		mint("for writing", writing("gpt-4o-transcribe")),
		mint("for writing with a model that speaks", writing("gpt-realtime")),
		mint("for a model that writes", speaking({ model: "gpt-4o-transcribe" })),
		mint("for live", speaking({ model: "gpt-live-1.2" })),
		mint("with no model that writes", speaking(hearing(null))),
		mint("with an unknown model that writes", speaking(hearing("whisper-1"))),
		mint(
			"with a forbidden model that writes",
			speaking(hearing("gpt-4o-transcribe")),
			{ token: token("rtdenyheard") },
		),
		mint(
			"with another voice",
			speaking({ audio: { output: { voice: "nobody" } } }),
		),
		mint(
			"with long instructions",
			speaking({ instructions: "é".repeat(65_537) }),
		),
		mint(
			"with instructions that just fit",
			speaking({ instructions: "x".repeat(65_537) }),
		),
		mint("with instructions nobody keeps", speaking({ instructions: "x" }), {
			token: token("policyzero"),
		}),
		mint("without instructions nobody keeps", speaking(), {
			token: token("policyzero"),
		}),
		mint("of no JSON", "{"),
		mint("of nothing", ""),
		mint("of another shape", { session: { type: "other" } }),
		mint("with a source of the page", speaking(), {
			headers: [["http-referer", "https://ref.example"]],
		}),
		mint("with a page that is no source", speaking(), {
			headers: [["http-referer", "a b"]],
		}),
		...[
			"nobody",
			"nocredits",
			"keyoff",
			"orgdeleted",
			"risky",
			"memberspent",
			"keylimit",
			"devpass",
			"apikeysmode",
			"rtdeny",
			"policyopenai",
			"rtownurl",
			"ungranted",
			"rtown",
		].map((name) => mint(`by ${name}`, speaking(), { token: token(name) })),
	);
	return found;
}

function digest(secret) {
	return process
		.getBuiltinModule("node:crypto")
		.createHash("sha256")
		.update(secret)
		.digest("hex");
}

/** The compiled handler with sockets that only say what they were opened with, and sessions that do nothing. */
async function typescript() {
	globalThis.goldenSocket = class extends EventEmitter {
		constructor(url, options) {
			super();
			globalThis.golden.target = {
				url,
				headers: Object.entries(options.headers),
			};
			queueMicrotask(() =>
				globalThis.golden.end === "failed"
					? this.emit("error", new Error("refused"))
					: this.emit("open"),
			);
		}
		pause() {}
		resume() {}
		terminate() {}
	};
	globalThis.goldenServer = class {
		handleUpgrade(_request, _socket, _head, done) {
			if (globalThis.golden.end !== "upgrade_aborted") {
				done(new EventEmitter());
			}
		}
	};
	const named = (name) =>
		`export const ${name} = class { constructor(options) { globalThis.golden.session = options; globalThis.golden.done(); } };`;
	const CLASSES = {
		"./session.js": "RealtimeProxySession",
		"./gemini-session.js": "GeminiRealtimeProxySession",
		"./live-session.js": "LiveProxySession",
		"./elevenlabs-session.js": "ElevenLabsRealtimeProxySession",
	};
	registerHooks({
		resolve(specifier, context, next) {
			const from = context.parentURL ?? "";
			const source =
				from.includes("/realtime/connect-upstream.js") && specifier === "ws"
					? "export const WebSocket = globalThis.goldenSocket;"
					: from.includes("/realtime/server.js")
						? specifier === "ws"
							? "export const WebSocketServer = globalThis.goldenServer;"
							: CLASSES[specifier] && named(CLASSES[specifier])
						: undefined;
			return source
				? {
						url: `data:text/javascript,${encodeURIComponent(source)}`,
						shortCircuit: true,
					}
				: next(specifier, context);
		},
	});
	const load = async (path) =>
		await import(pathToFileURL(`${WORKTREE}/${path}`).href);
	const realtime = (name) => load(`apps/gateway/dist/realtime/${name}.js`);
	const { attachRealtimeServer } = await realtime("server");
	const { resolveUpstreamTarget } = await realtime("connect-upstream");
	const { realtimeClientSecretsRoute } = await realtime("client-secrets-route");
	const { releaseRealtimeLease } = await realtime("leases");
	const jobs = await jobsOf(load, realtime);
	const [http, closed] = [new EventEmitter(), new EventEmitter()];
	attachRealtimeServer(http);
	attachRealtimeServer(closed).stopAccepting();

	return async (request) => {
		if (request.body !== undefined) {
			const headers = new Headers(request.headers);
			const answer = await realtimeClientSecretsRoute.request(
				"/client_secrets",
				{
					...{ method: "POST", headers, body: request.body },
				},
			);
			return [`${answer.status} ${await answer.text()}`];
		}
		const message = new IncomingMessage(null);
		message.method = "GET";
		message.url = `${request.path}${request.query}`;
		const flat = request.headers.flat();
		message._addHeaderLines(flat, flat.length);
		const over = Promise.withResolvers();
		globalThis.golden = { end: request.end, done: over.resolve };
		const socket = new EventEmitter();
		let text;
		socket.destroy = () => {};
		socket.end = (answer) => {
			text = answer;
			over.resolve();
		};
		(request.closed ? closed : http).emit(
			"upgrade",
			message,
			socket,
			Buffer.alloc(0),
		);
		if (request.end === "upgrade_aborted") {
			await new Promise((resolve) => setTimeout(resolve, 400));
			return ["aborted"];
		}
		await over.promise;
		if (text !== undefined) {
			return [`${request.end ?? "refused"}: ${text}`];
		}
		const s = globalThis.golden.session;
		const p = s.preflight;
		const show = (value) =>
			value === undefined || value === null ? "-" : `'${value}'`;
		const label = (match) =>
			`${match.mapping.providerId}/${match.modelId}${match.mapping.region ? `:${match.mapping.region}` : ""}`;
		const kind = p.sessionType[0].toUpperCase() + p.sessionType.slice(1);
		// ElevenLabs opens its socket later, with these settings and its own.
		const target =
			globalThis.golden.target ??
			resolveUpstreamTarget(p, { query: s.extensionQuery });
		const headers =
			target.headers.length === undefined
				? Object.entries(target.headers)
				: target.headers;
		const pinned =
			s.allowedTranscription ??
			(p.sessionType === "transcription" ? p.match : null);
		const said = [
			`session: ${kind} ${s.gatewayToken} ${s.requestedModel} ${label(p.match)} ${p.match.mapping.externalId} ${p.project.organizationId} ${p.project.id} ${p.project.mode} ${p.apiKey.id} ${p.usedMode} source ${show(s.source)} agent ${show(s.userAgent)} ip ${show(p.clientIp)} user ${show(p.clientSafetyIdentifier)} key ${show(p.trackedKeyHealthId)} pinned ${show(pinned && label(pinned))} ${show(s.pinnedInstructions)} ${show(s.pinnedVoice)} allowed ${p.allowedTranscriptionModelIds.join(",")}`,
			`target: ${target.url}${headers.map(([name, value]) => ` ${name}=${value}`).join("")}`,
		];
		if (request.work) {
			const { swap } = request;
			await jobs(
				swap
					? {
							...{ ...s, gatewayToken: token(swap) },
							preflight: {
								...p,
								project: {
									...p.project,
									id: `parity-project-${swap}`,
									organizationId: orgId(swap),
								},
							},
						}
					: s,
				said,
				Boolean(swap),
			);
		}
		await releaseRealtimeLease(s.lease);
		return said;
	};
}

/** Every job of a session, in the order of `work` in src/realtime_probe.blood. */
async function jobsOf(load, realtime) {
	const { authorizeAccount, availableCredits } = await realtime("account-gate");
	const billing = await realtime("billing");
	const catalog = await realtime("catalog");
	const pricing = await realtime("pricing");
	const heard = await realtime("transcription");
	const live = await realtime("live-pricing");
	const { renewRealtimeLease } = await realtime("leases");
	const { logRealtimeTurnDenial } = await realtime("turn-denial-log");
	const { checkProviderRateLimit } = await load(
		"apps/gateway/dist/lib/provider-rate-limit.js",
	);
	const { getEffectiveDiscount } = await load("packages/db/dist/index.js");
	const { createRequire } = await import("node:module");
	const { Decimal } = createRequire(`${WORKTREE}/apps/gateway/package.json`)(
		"decimal.js",
	);
	const share = new Decimal("0.1");
	return async (s, said, onlyAccount) => {
		const p = s.preflight;
		const organizationId = p.project.organizationId;
		const { providerId } = p.match.mapping;
		const step = async (name, run) => {
			try {
				said.push(`${name}: ${(await run()) ?? "done"}`);
			} catch {
				said.push(`${name}: failed`);
			}
		};
		const account = async (match) => {
			const result = await authorizeAccount({
				...{
					preflight: p,
					gatewayToken: s.gatewayToken,
					requestedModel: s.requestedModel,
					match,
				},
			});
			return result.ok
				? `allowed ${result.organization.credits ?? "0"}`
				: `refused ${result.code} | ${result.message} | ${result.severity[0].toUpperCase()}${result.severity.slice(1)} ${result.keyExpired ?? false}`;
		};
		const rate = async () => {
			const result = await checkProviderRateLimit(
				organizationId,
				providerId,
				p.match.modelId,
			);
			return `${result.allowed} ${(!result.allowed && result.retryAfter) || 0}`;
		};
		const about = {
			...{
				preflight: p,
				sessionId: s.sessionRecordId,
				source: s.source,
				userAgent: s.userAgent,
				discount: 0.1,
			},
		};
		const [transcriber] = catalog.listRealtimeTranscriptionMappings(providerId);
		await step("account", () => account(p.match));
		await step("rate", rate);
		await step("rate again", rate);
		await step("discount", async () =>
			String(
				Number(
					(
						await getEffectiveDiscount(
							organizationId,
							providerId,
							p.match.modelId,
						)
					).discount,
				),
			),
		);
		if (transcriber) {
			await step("transcriber", () => account(transcriber));
		}
		// The rows need an account that exists.
		if (onlyAccount) {
			return;
		}
		const { usage } = pricing.normalizeRealtimeUsage(ANSWER);
		const prices = pricing.buildRealtimePriceSnapshot(p.match.mapping);
		const priced = pricing.priceRealtimeUsage(usage, prices);
		if (priced.ok) {
			for (const [id, status] of [
				...[
					["resp_1", "completed"],
					["resp_1", "completed"],
					["resp_2", "failed"],
				],
				...[
					["resp_3", "cancelled"],
					["resp_4", "incomplete"],
					["resp_5", "odd"],
				],
			]) {
				await step(`${id} ${status}`, async () => {
					const { inserted } = await billing.recordRealtimeResponse({
						...{
							...about,
							requestedModel: s.requestedModel,
							responseId: id,
							responseStatus: status,
						},
						...{
							durationMs: 1234,
							responseSizeBytes: 99,
							usage,
							pricingSnapshot: prices,
						},
						costs: pricing.applyRealtimeDiscount(priced.costs, share),
					});
					return String(inserted);
				});
			}
		}
		if (transcriber) {
			const counted = heard.normalizeTranscriptionUsage(HEARD);
			const rates = heard.buildTranscriptionPriceSnapshot(transcriber.mapping);
			const cost = heard.priceTranscriptionUsage(counted.usage, rates);
			if (cost.ok) {
				await step("transcript", async () => {
					const { inserted } = await billing.recordRealtimeTranscription({
						...{
							...about,
							transcription: transcriber,
							requestedModel: "heard-as",
							itemId: "item_1",
						},
						...{
							contentIndex: 0,
							responseSizeBytes: 77,
							usage: counted.usage,
							pricingSnapshot: rates,
						},
						costs: heard.applyTranscriptionDiscount(cost.costs, share),
					});
					return String(inserted);
				});
			}
		}
		if (p.sessionType === "live") {
			const total = { seconds: 90, activeSeconds: 60, pausedSeconds: 30 };
			const increment = live.liveUsageIncrement(total, {
				seconds: 30,
				activeSeconds: 30,
				pausedSeconds: 0,
			});
			const rates = live.buildLivePriceSnapshot(p.match.mapping);
			const cost = live.priceLiveUsage(increment, rates);
			await step("live", async () => {
				const { inserted } = await billing.recordLiveUsage({
					...{
						...about,
						requestedModel: s.requestedModel,
						usage: total,
						increment,
						status: "reported",
					},
					...{
						pricingSnapshot: rates,
						totalCost: cost.totalCost.times(new Decimal(1).minus(share)),
					},
				});
				return String(inserted);
			});
		}
		await step("credits", async () => {
			const left = await availableCredits(organizationId, { credits: "10.5" });
			return left ? `left ${left}` : "left unknown";
		});
		await step("mark", () =>
			billing.markRealtimeSessionUpstream(s.sessionRecordId, "sess_up"),
		);
		for (const code of [
			"rate_limit_exceeded",
			"gate_unavailable",
			"insufficient_credits",
			"model_access_denied",
		]) {
			await step("denied", () =>
				logRealtimeTurnDenial({
					...{
						gatewayToken: s.gatewayToken,
						sessionRecordId: s.sessionRecordId,
						requestedModel: s.requestedModel,
					},
					...{
						source: s.source,
						userAgent: s.userAgent,
						clientSafetyIdentifier: p.clientSafetyIdentifier,
					},
					...{ code, message: `No: ${code}` },
				}),
			);
		}
		await step("renew", () => renewRealtimeLease(s.lease));
		await step("close", () =>
			billing.closeRealtimeSessionRecord(
				s.sessionRecordId,
				"closed",
				"client_closed",
				{ bytesIn: 5, bytesOut: 6 },
			),
		);
	};
}
