// Records how the running TypeScript gateway refuses requests: the exact response bytes, the Redis
// commands of a warm request and the log row it leaves. Starts gateways of its own, because some
// limits only bind with other settings.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { seed, token } from "./tenants.mjs";

const { WT, GOLDEN_OUT, GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { Redis } = createRequire(`${WT}/packages/cache/package.json`)("ioredis");
const pg = createRequire(`${WT}/packages/db/package.json`)("pg");
const redis = new Redis(Number(REDIS_PORT));
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
await seed(db);

const say = (extra = {}) => ({
	model: "openai/gpt-4o-mini",
	messages: [{ role: "user", content: "Say hello." }],
	...extra,
});
const org = (name) => `refuse-org-${name}`;
const fill = (key, count) => async (now) => {
	await redis.del(key);
	await redis.zadd(
		key,
		...Array.from({ length: count }, (_, i) => [
			now - 40_000 + i,
			`${now - 40_000 + i}:held`,
		]).flat(),
	);
	await redis.expire(key, 1000);
};
const spend = (name, daily, monthly) => async (now) => {
	const day = new Date(now).toISOString().slice(0, 10);
	await redis.set(`spend_cap:daily:${org(name)}:${day}`, daily, "EX", 9999);
	await redis.set(
		`spend_cap:monthly:${org(name)}:${day.slice(0, 7)}`,
		monthly,
		"EX",
		9999,
	);
};
const held =
	(name, ...amounts) =>
	async (now) => {
		await redis.del(`spend_hold:${org(name)}`);
		for (const [i, amount] of amounts.entries()) {
			await redis.hset(
				`spend_hold:${org(name)}`,
				`other-${i}`,
				`${amount}|${now + 90_000}`,
			);
		}
	};
const deep = (levels) =>
	`{"model":"openai/gpt-4o-mini","x":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)},"messages":[{"role":"user","content":"hi"}]}`;
const tools = [{ type: "function", function: { name: "f", parameters: {} } }];

const format = (type) => ({
	response_format:
		type === "json_schema"
			? { type, json_schema: { name: "s", schema: { type: "object" } } }
			: { type },
});
const prefill = {
	messages: [...say().messages, { role: "assistant", content: "Hel" }],
};

/** `tenant` signs the request unless `auth` says otherwise; `body` is an object or raw text. */
const CASES = [
	// Who is calling.
	{ name: "no key", auth: [] },
	{ name: "malformed key", auth: ["authorization: Bearer a b"] },
	{ name: "unknown key", auth: ["authorization: Bearer nobody"] },
	{ name: "unknown x-api-key", auth: ["x-api-key: nobody"] },
	{
		name: "no key, own request id",
		auth: [],
		headers: ["x-request-id: mine-1"],
	},
	{ name: "no key and broken JSON", auth: [], body: "{bad" },
	{ name: "no key and bad schema", auth: [], body: { model: 1 } },
	{ name: "no key and NUL", auth: [], body: say({ user: "\u0000" }) },
	{
		name: "unknown key and bad schema",
		auth: ["x-api-key: nobody"],
		body: { model: 1 },
	},
	{
		name: "unknown key and unknown model",
		auth: ["x-api-key: nobody"],
		body: say({ model: "x" }),
	},
	...["keyoff", "keydeleted", "keyexpired"].map((tenant) => ({ tenant })),
	{ tenant: "keyoff", name: "keyoff bad schema", body: { model: 1 } },
	{ tenant: "keyoff", name: "keyoff unknown model", body: say({ model: "x" }) },
	{
		tenant: "keyexpired",
		name: "keyexpired stream",
		body: say({ stream: true }),
	},
	// What the key, project, member and organization allow.
	...[
		"keylimit",
		"keylimitzero",
		"keyperiod",
		"projectlimit",
		"projectperiod",
		"projectoff",
		"projectdeleted",
		"orgoff",
		"orgdeleted",
		"orgblocked",
		"orgreview",
		"orgreviewed",
		"orgrisk",
		"memberout",
		"developer",
		"teamout",
		"memberlimit",
		"memberperiod",
		"teamlimit",
		"teamperiod",
		"orglimit",
		"nocredits",
		"negative",
		"hybridpoor",
		"noretention",
		"apikeys",
		"iamdeny",
	].map((tenant) => ({ tenant })),
	{
		tenant: "nocredits",
		name: "nocredits stream",
		body: say({ stream: true }),
	},
	{
		tenant: "orgrisk",
		name: "orgrisk unknown model",
		body: say({ model: "x" }),
	},
	// Requests that pass every one of these checks.
	...[
		"ok",
		"keylater",
		"keylimitok",
		"keyperiodover",
		"keyperiodnew",
		"projectlimitok",
		"projectperiodok",
		"developerok",
		"teamok",
		"memberlimitok",
		"enterprise",
		"pro",
	].map((tenant) => ({ tenant })),
	// Limits.
	{
		tenant: "rpm",
		before: fill(`rate_limit:org_path:${org("rpm")}:chat_completions`, 600),
	},
	{
		tenant: "rpm",
		name: "rpm broken JSON",
		body: "{bad",
		before: fill(`rate_limit:org_path:${org("rpm")}:chat_completions`, 600),
	},
	{
		tenant: "rpm",
		name: "rpm, sampled out",
		before: async (now) => {
			await fill(
				`rate_limit:org_path:${org("rpm")}:chat_completions`,
				600,
			)(now);
			await redis.set("client_error_log:429:refuse-key-rpm", 10, "EX", 60);
		},
	},
	{
		tenant: "inflight",
		before: fill(`rate_limit:org_inflight:${org("inflight")}`, 5),
	},
	{
		tenant: "inflightraised",
		before: fill(`rate_limit:org_inflight:${org("inflightraised")}`, 10),
	},
	{
		tenant: "inflightraised",
		name: "inflightraised room",
		before: fill(`rate_limit:org_inflight:${org("inflightraised")}`, 9),
	},
	{
		tenant: "enterprisebusy",
		before: fill(`rate_limit:org_inflight:${org("enterprisebusy")}`, 2000),
	},
	{ tenant: "capdaily", before: spend("capdaily", "25", "25") },
	{ tenant: "capmonthly", before: spend("capmonthly", "99.9", "1000.5") },
	{ tenant: "hold", before: held("hold", 1_000_000, 4_600) },
	{
		tenant: "holddaily",
		before: async (now) => {
			await held("holddaily", 5_000_000)(now);
			await spend("holddaily", "20", "20")(now);
		},
	},
	{
		tenant: "holddaily",
		name: "holdmonthly",
		before: async (now) => {
			await held("holddaily", 5_000_000)(now);
			await spend("holddaily", "0", "245")(now);
		},
	},
	// The request itself.
	{ name: "no content type", type: null },
	{ name: "text content type", type: "text/plain" },
	{
		name: "content type with charset",
		type: "application/json; charset=utf-8",
	},
	{ name: "text content type, no key", type: "text/plain", auth: [] },
	{ name: "broken JSON", body: "{bad" },
	{ name: "empty body", body: "" },
	{ name: "NUL", body: say({ user: "\u0000" }) },
	{ name: "NUL in broken JSON", body: '{"a":"\\u0000' },
	{ name: "too deep", body: deep(257) },
	{ name: "too deep by far", body: deep(3000) },
	{ name: "just deep enough", body: deep(256) },
	{ name: "too deep without key", body: deep(257), auth: [] },
	{ name: "model missing", body: { messages: say().messages } },
	{ name: "model a number", body: say({ model: 4 }) },
	{ name: "messages missing", body: { model: "openai/gpt-4o-mini" } },
	{ name: "messages a text", body: say({ messages: "hi" }) },
	{
		name: "unknown role",
		body: say({ messages: [{ role: "x", content: "y" }] }),
	},
	{ name: "temperature a text", body: say({ temperature: "1", user: "u-1" }) },
	{
		name: "safety identifier",
		body: say({ temperature: "1", safety_identifier: "s-1", user: "u-1" }),
	},
	{ name: "a list", body: "[1]" },
	{ name: "a number", body: "1" },
	{ name: "unknown model", body: say({ model: "nope" }) },
	{ name: "unknown provider model", body: say({ model: "openai/nope" }) },
	{ name: "reasoning effort", body: say({ reasoning_effort: "low" }) },
	{ name: "verbosity", body: say({ verbosity: "low" }) },
	{ name: "reasoning budget", body: say({ reasoning: { max_tokens: 9 } }) },
	{ name: "reasoning mode", body: say({ reasoning: { mode: "pro" } }) },
	{
		name: "max_tokens",
		body: say({ max_tokens: 99_999, stream: true, temperature: 0.5 }),
	},
	{ name: "max_tokens odd", body: say({ max_tokens: 99_999.5 }) },
	{
		name: "routing with provider",
		body: say({ routing: "price" }),
	},
	{ name: "effort", body: say({ effort: "low" }) },
	// One model per ability it lacks, on every provider that serves it and on one of them.
	...[
		["tools", "perplexity/sonar", { tools }],
		["tool choice", "perplexity/sonar", { tool_choice: "none" }],
		["JSON", "novita/ling-3.0-flash", format("json_object")],
		["JSON schema", "openai/gpt-5.2-pro", format("json_schema")],
		["prefill", "anthropic/claude-sonnet-5-6", prefill],
		["effort", "openai/gpt-4o-mini", { reasoning_effort: "low" }],
		["verbosity", "openai/gpt-4o-mini", { verbosity: "low" }],
		["budget", "openai/gpt-4o-mini", { reasoning: { max_tokens: 1024 } }],
		["pro", "openai/gpt-4o-mini", { reasoning: { mode: "pro" } }],
		["standard", "openai/gpt-4o-mini", { reasoning: { mode: "standard" } }],
	].flatMap(([what, model, extra]) => [
		{ name: `unable ${what}`, body: say({ model, ...extra }) },
		{
			name: `unable ${what}, bare stream`,
			body: say({ model: model.split("/")[1], stream: true, ...extra }),
		},
	]),
	{
		name: "own request id",
		body: say({ temperature: "1" }),
		headers: ["x-request-id:  mine-2 ", 'user-agent: my "agent"/1.0'],
	},
	{
		name: "own request id, late",
		body: say({ max_tokens: 1e6 }),
		headers: ["x-request-id: mine-3"],
	},
	{
		name: "source, custom headers",
		body: say({ temperature: "1" }),
		headers: ["x-source: https://www.a.com/b", "x-llmgateway-team: blue"],
	},
	{
		tenant: "noretention",
		name: "noretention schema",
		body: say({ temperature: "1" }),
	},
	{ name: "closing", body: "{bad", headers: ["connection: close"] },
];

/** The same refusals for a request that names no provider and wants a stream. */
const BARE_CASES = CASES.filter(
	({ body, name }) => typeof body !== "string" && !/unable|unknown/.test(name),
).map((item) => ({
	...item,
	name: `${item.name ?? item.tenant}, bare stream`,
	body: {
		...(item.body ?? say()),
		...((item.body ?? say()).model === "openai/gpt-4o-mini" && {
			model: "gpt-4o-mini",
		}),
		stream: true,
	},
}));

/** One request over a socket of its own: the bytes that came back. */
function ask({ tenant = "ok", auth, headers = [], type, body }) {
	const payload = Buffer.from(
		typeof body === "string" ? body : JSON.stringify(body ?? say()),
	);
	const lines = [
		"POST /v1/chat/completions HTTP/1.1",
		"host: gateway",
		...(auth ?? [`authorization: Bearer ${token(tenant)}`]),
		...(type === null ? [] : [`content-type: ${type ?? "application/json"}`]),
		"x-forwarded-for: 203.0.113.7",
		...headers,
		`content-length: ${payload.length}`,
	];
	return new Promise((resolve, reject) => {
		const socket = net.connect(Number(GATEWAY_PORT), "127.0.0.1");
		let got = Buffer.alloc(0);
		const done = () => {
			socket.destroy();
			resolve({
				request: { head: lines, body: payload.toString() },
				response: got.toString("utf8"),
			});
		};
		socket.on("data", (chunk) => {
			got = Buffer.concat([got, chunk]);
			const end = got.indexOf("\r\n\r\n");
			if (end === -1) {
				return;
			}
			const head = got.subarray(0, end).toString().toLowerCase();
			const length = /content-length: (\d+)/.exec(head);
			if (
				length
					? got.length >= end + 4 + Number(length[1])
					: got.includes("\r\n0\r\n\r\n")
			) {
				done();
			}
		});
		socket.on("end", done);
		socket.setTimeout(8000, () => {
			console.log("no answer to", tenant, payload.toString().slice(0, 80));
			done();
		});
		socket.on("error", reject);
		socket.write(
			Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`), payload]),
		);
	});
}

const provider = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				id: "c",
				object: "chat.completion",
				created: 1766500000,
				model: body.model,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "Hi" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
			}),
		);
	});
});
await new Promise((resolve) =>
	provider.listen(Number(UPSTREAM_PORT), "127.0.0.1", resolve),
);

async function withGateway(env, step) {
	const gateway = spawn("node", [`${WT}/apps/gateway/dist/serve.js`], {
		env: { ...process.env, ...env },
		stdio: process.env.DEBUG ? "inherit" : "ignore",
	});
	try {
		for (let i = 0; i < 300; i++) {
			try {
				await fetch(`http://127.0.0.1:${GATEWAY_PORT}/livez`);
				break;
			} catch {
				await sleep(100);
			}
		}
		await step();
	} finally {
		gateway.kill("SIGTERM");
		await Promise.race([
			new Promise((resolve) => gateway.on("exit", resolve)),
			sleep(15_000).then(() => gateway.kill("SIGKILL")),
		]);
	}
}

/** Commands as text, without cache versions, mirrors and script sources. */
function commandOf(args) {
	return args.map((arg, i) => {
		if (args[0] === "eval" && i === 1) {
			return arg.includes("HGETALL") ? "<reserve>" : "<admit>";
		}
		return args[0] === "lpush" && i === 2
			? "<row>"
			: arg.replace(/drizzle:cache:[0-9a-f]+:/, "cache:");
	});
}

/** An entry that ran out in between is written anew; the reads are all the same. */
const isCacheWrite = ([command, key]) =>
	command !== "mget" && command !== "get" && key?.startsWith("drizzle:");

const TABLES = new Set(
	["api_key", "project", "organization", "provider_routing_settings"].map(
		(table) => `drizzle:tables:${table}`,
	),
);
/** No refusal leaves more commands than this, the release of its slot and hold included. */
const TAIL = 14;

const out = [];
/** What the cache held for the reads of the refusals, by key. */
const cached = {};
async function run(cases, warm = true) {
	for (const item of cases) {
		const name = item.name ?? item.tenant;
		if (warm) {
			await ask(item);
			await sleep(60);
		}
		await redis.del(`client_error_log:429:refuse-key-${item.tenant}`);
		await item.before?.(Date.now());
		await redis.del("log_queue_production");
		// Without this the first commands it sees can be taken for the reply to the ready check.
		const watching = redis.duplicate({ enableReadyCheck: false });
		const monitor = await watching.monitor();
		const seen = [];
		monitor.on("monitor", (_time, args, source) => {
			if (source !== "lua") {
				seen.push(args);
			}
		});
		await sleep(40);
		const { request, response } = await ask(item);
		await sleep(250);
		monitor.disconnect();
		watching.disconnect();
		// MONITOR escapes what it shows, so the row comes from the queue itself.
		const rows = await redis.lrange("log_queue_production", 0, -1);
		const served = response.startsWith("HTTP/1.1 200");
		for (const args of served ? [] : seen.slice(-TAIL)) {
			const key = /^drizzle:cache:[0-9a-f]+:(.+)$/.exec(args[1])?.[1];
			if (key && TABLES.has(args[2])) {
				const entry = JSON.parse((await redis.get(args[1])) ?? "[]");
				cached[key] = entry.data ?? entry;
			}
		}
		const commands = seen
			.filter(
				(args) =>
					!args.some((arg) => arg.startsWith("swr:v2:")) && !isCacheWrite(args),
			)
			.map(commandOf);
		if (process.env.ALL_COMMANDS) {
			console.log(commands.map((args) => `  ${args.join(" ")}`).join("\n"));
		}
		out.push({
			name,
			request,
			response: served ? "HTTP/1.1 200" : response,
			// The reads of a refused request are those of a served one, but for the last few.
			commands: served
				? []
				: commands.filter(
						(args, i) =>
							!args[1].startsWith("cache:") || i >= commands.length - TAIL,
					),
			row: served ? null : (rows.at(-1) ?? null),
			rows: rows.length,
		});
		console.log(name, response.slice(9, 12), rows.length);
	}
}

const only = process.env.ONLY;
await withGateway({ GATEWAY_SPEND_HOLD_MODE: "enforce" }, () =>
	run(
		only
			? [...CASES, ...BARE_CASES].filter((item) =>
					(item.name ?? item.tenant).includes(only),
				)
			: [...CASES, ...BARE_CASES],
	),
);
writeFileSync(
	`${GOLDEN_OUT}/refuse-answers.json`,
	`${JSON.stringify(out, null, "\t")}\n`,
);
writeFileSync(`${GOLDEN_OUT}/refuse-rows.json`, JSON.stringify(cached));
provider.close();
provider.closeAllConnections();
await db.end();
redis.disconnect();
