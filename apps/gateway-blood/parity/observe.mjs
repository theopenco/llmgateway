// What operators see: spans, metrics, events for PostHog and the process log. Each case starts the TypeScript gateway and Blood
// anew, sends both the same requests and compares what a stand-in collector was given and what they wrote.
//   PARITY_WORKTREE=… PARITY_SCRATCH=… PARITY_SLOT=… GATEWAY_BLOOD_BIN=… GATEWAY_CATALOGUE=… node parity/observe.mjs [part of a name]
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { connectDatabase, SECRET, seed, token } from "./lib/seed.mjs";
import {
	connectRedis,
	portsOf,
	privateDatabase,
	WORKTREE,
} from "./lib/stack.mjs";
import { PREMIUM } from "./corpus/plans.mjs";

const only = process.argv[2] ?? "";
const first = portsOf(0).redis.main - 521 + 950;
const PORTS = {
	...{ redis: first, provider: first + 1 },
	...{ gateway: first + 2, metrics: first + 3 },
};
const SCRATCH = process.env.PARITY_SCRATCH;
const PRELOAD = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"lib/collect-spans.mjs",
);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const base = `http://127.0.0.1:${PORTS.provider}`;
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
/** The spans of callers, 123456789 in decimal the second one. */
const CALLERS = ["00f067aa0ba902b7", "00000000075bcd15"];

/** Nothing of the shell's own environment gets in: it may name real credentials. */
const ENVIRONMENT = {
	PATH: process.env.PATH,
	HOME: SCRATCH,
	NODE_ENV: "production",
	HOSTED: "true",
	CLIENT_IP_HEADER: "x-forwarded-for",
	GATEWAY_API_KEY_HASH_SECRET: SECRET,
	REDIS_HOST: "127.0.0.1",
	STORAGE_REDIS_HOST: "127.0.0.1",
	REDIS_PORT: String(PORTS.redis),
	STORAGE_REDIS_PORT: String(PORTS.redis),
	TZ: "UTC",
	APP_VERSION: "v1.2.3",
	EXPLORATION_RATE: "0",
	ALLOW_INSECURE_PROVIDER_URLS: "true",
	LLM_OPENAI_API_KEY: "sk-one",
	LLM_OPENAI_BASE_URL: base,
	GATEWAY_PORT: String(PORTS.gateway),
	METRICS_PORT: String(PORTS.metrics),
	GOOGLE_CLOUD_PROJECT: "stand-in",
	SPAN_COLLECTOR: base,
	GATEWAY_TRACE_URL: base,
	PARITY_WORKTREE: WORKTREE,
	GATEWAY_CATALOGUE: process.env.GATEWAY_CATALOGUE,
};

const usage = { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 };
const chunkOf = (delta, finish = null, more = {}) =>
	`data: ${JSON.stringify({
		...{ id: "c1", object: "chat.completion.chunk", created: 1, model: "m" },
		choices: [{ index: 0, delta, finish_reason: finish }],
		...more,
	})}\n\n`;

/** The provider, the collector of spans and PostHog in one server. */
function standIns() {
	const seen = { batches: [], events: [], calls: [] };
	const server = http.createServer((req, res) => {
		const parts = [];
		req.on("data", (part) => parts.push(part));
		req.on("end", async () => {
			const raw = Buffer.concat(parts);
			const bytes =
				req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
			const body = bytes.length > 0 ? JSON.parse(bytes.toString("utf8")) : {};
			const json = (status, value) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(value));
			};
			if (req.url.endsWith("traces:batchWrite")) {
				seen.batches.push({ url: req.url, headers: req.headers, body });
				json(200, {});
				return;
			}
			if (req.url === "/batch/") {
				seen.events.push({ headers: req.headers, body });
				json(200, { status: 1 });
				return;
			}
			seen.calls.push({ url: req.url, headers: req.headers });
			if (req.url.endsWith("/embeddings")) {
				json(200, {
					...{
						object: "list",
						model: "m",
						usage: { prompt_tokens: 3, total_tokens: 3 },
					},
					data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
				});
				return;
			}
			const said = String(body.messages?.at(-1).content ?? "");
			if (said.startsWith("wait")) {
				await pause(800);
			}
			if (said.startsWith("fail")) {
				json(Number(said.split(" ")[1]), {
					error: { message: "no", type: "t" },
				});
				return;
			}
			if (body.stream) {
				// A first token that comes at once is not counted.
				await pause(20);
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					`${chunkOf({ role: "assistant", content: "hello" })}${chunkOf({}, "stop")}${chunkOf({}, null, { choices: [], usage })}data: [DONE]\n\n`,
				);
				return;
			}
			json(200, {
				...{
					id: "c1",
					object: "chat.completion",
					created: 1,
					model: "m",
					usage,
				},
				choices: [
					{
						...{ index: 0, finish_reason: "stop" },
						message: { role: "assistant", content: "hello" },
					},
				],
			});
		});
	});
	server.listen(PORTS.provider, "127.0.0.1");
	seen.close = () => {
		server.close();
		server.closeAllConnections();
	};
	return seen;
}

const ask = (
	target,
	{
		body,
		raw,
		port = PORTS.gateway,
		method,
		tenant = "t01",
		headers = {},
		leavesAfter,
		isUnsent = false,
	} = {},
) =>
	new Promise((resolve) => {
		const request = http.request(
			{
				...{ host: "127.0.0.1", port, path: target, agent: false },
				method: method ?? (body || raw ? "POST" : "GET"),
				headers: {
					"x-forwarded-for": "203.0.113.7",
					"user-agent": "observer/1",
					...((body || raw) && {
						"content-type": "application/json",
						authorization: `Bearer ${token(tenant)}`,
					}),
					...headers,
				},
			},
			(res) => {
				let text = "";
				res.on("data", (part) => {
					text += part;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode, headers: res.headers, text }),
				);
				res.on("error", () => resolve({ status: 0, headers: {}, text }));
			},
		);
		request.on("error", () => resolve({ status: 0, headers: {}, text: "" }));
		if (leavesAfter !== undefined) {
			setTimeout(() => request.destroy(), leavesAfter);
		}
		if (isUnsent) {
			// The head says how much would come, and that is all.
			request.on("response", (res) => res.on("end", () => request.destroy()));
			request.flushHeaders();
			return;
		}
		request.end(raw ?? (body && JSON.stringify(body)));
	});

const chat = (content, more = {}) => ({
	model: "openai/gpt-4o-mini",
	messages: [{ role: "user", content }],
	...more,
});

/** The requests of a case, one after the other, each in its own words. */
const ASKED = {
	livez: ["/livez"],
	chat: ["/v1/chat/completions?a=b", { body: chat("hi") }],
	stream: ["/v1/chat/completions", { body: chat("hi", { stream: true }) }],
	"w3c parent": [
		"/v1/chat/completions",
		{
			body: chat("hi"),
			headers: { traceparent: `00-${TRACE}-00f067aa0ba902b7-01` },
		},
	],
	"google parent": [
		"/v1/chat/completions",
		{
			body: chat("hi"),
			headers: { "x-cloud-trace-context": `${TRACE}/123456789;o=0` },
		},
	],
	forced: [
		"/v1/chat/completions",
		{ body: chat("hi"), headers: { "x-force-trace": "true" } },
	],
	"responses refused": ["/v1/responses", { body: { model: 1 } }],
	"bad request": ["/v1/chat/completions", { body: { model: 1 } }],
	"provider refuses": ["/v1/chat/completions", { body: chat("fail 400") }],
	"provider fails": ["/v1/chat/completions", { body: chat("fail 500") }],
	"no key": [
		"/v1/chat/completions",
		{ body: chat("hi"), headers: { authorization: "Bearer nobody" } },
	],
	unknown: ["/v1/nothing"],
	models: ["/v1/models"],
	embeddings: [
		"/v1/embeddings",
		{ body: { model: "openai/text-embedding-3-small", input: "hi" } },
	],
	"embeddings refused": [
		"/v1/embeddings",
		{ body: { model: "openai/text-embedding-3-small" } },
	],
	"embeddings without a key": [
		"/v1/embeddings",
		{
			body: { model: "openai/text-embedding-3-small", input: "hi" },
			headers: { authorization: "Bearer nobody" },
		},
	],
	"not JSON": [
		"/v1/chat/completions",
		{ body: "{", headers: { "content-type": "text/plain" } },
	],
	"no such model": [
		"/v1/chat/completions",
		{ body: { ...chat("hi"), model: "nobody/nothing" } },
	],
	"stream fails": [
		"/v1/chat/completions",
		{ body: chat("fail 500", { stream: true }) },
	],
	"messages refused": [
		"/v1/messages",
		{ body: { model: "openai/gpt-4o-mini" } },
	],
	"messages fail": [
		"/v1/messages",
		{
			body: {
				...{ model: "openai/gpt-4o-mini", max_tokens: 20 },
				messages: [{ role: "user", content: "fail 500" }],
			},
		},
	],
	responses: [
		"/v1/responses",
		{ body: { model: "openai/gpt-4o-mini", input: "hi" } },
	],
	"no address": ["/v1/models", { headers: { "x-forwarded-for": "" } }],
	"own key": [
		"/v1/key",
		{ headers: { authorization: `Bearer ${token("t01")}` } },
	],
	preflight: [
		"/v1/chat/completions",
		{ method: "OPTIONS", headers: { origin: "https://a.example" } },
	],
	messages: [
		"/v1/messages",
		{
			body: {
				...{ model: "openai/gpt-4o-mini", max_tokens: 20 },
				messages: [{ role: "user", content: "hi" }],
			},
		},
	],
};

const MANY_WORDS = "word ".repeat(30_000);
const NOBODY = { authorization: "Bearer nobody" };
const packed = (body) => gzipSync(JSON.stringify(body));
const form = (name) =>
	[
		"--b",
		`content-disposition: form-data; name="${name}"`,
		"",
		"batch",
		"--b",
		'content-disposition: form-data; name="file"; filename="a.jsonl"',
		"content-type: application/jsonl",
		"",
		"{}",
		"--b--",
		"",
	].join("\r\n");
/** Requests whose bodies count, or do not: by what, and how large they are. */
const BODIES = Object.fromEntries(
	[
		["chat", "/v1/chat/completions", chat],
		[
			"message",
			"/v1/messages",
			(content) => ({ ...chat(content), max_tokens: 20 }),
		],
		[
			"response",
			"/v1/responses",
			(input) => ({ model: "openai/gpt-4o-mini", input }),
		],
		[
			"embedding",
			"/v1/embeddings",
			(input) => ({ model: "openai/text-embedding-3-small", input }),
		],
	].flatMap(([kind, target, of]) =>
		Object.entries({
			short: { body: of("hi") },
			long: { body: of(MANY_WORDS) },
			"long without a key": { body: of(MANY_WORDS), headers: NOBODY },
			"short without a key": { body: of("hi"), headers: NOBODY },
			packed: {
				raw: packed(of(MANY_WORDS)),
				headers: { "content-encoding": "gzip" },
			},
			"packed very tightly": {
				raw: packed(of(MANY_WORDS.repeat(12))),
				headers: { "content-encoding": "gzip" },
			},
			"packed without a key": {
				raw: packed(of("hi")),
				headers: { "content-encoding": "gzip", ...NOBODY },
			},
			"not packed at all": {
				raw: "nonsense",
				headers: { "content-encoding": "gzip" },
			},
			"packed strangely": {
				raw: "nonsense",
				headers: { "content-encoding": "lzma" },
			},
			"in chunks": {
				body: of("hi"),
				headers: { "transfer-encoding": "chunked" },
			},
			"long and in chunks": {
				body: of(MANY_WORDS),
				headers: { "transfer-encoding": "chunked" },
			},
			"packed and in chunks": {
				raw: packed(of("hi")),
				headers: { "content-encoding": "gzip", "transfer-encoding": "chunked" },
			},
			"too long": {
				raw: "x",
				isUnsent: true,
				headers: { "content-length": String(100 * 1024 * 1024 + 1) },
			},
			"of another type": {
				raw: "hi",
				headers: { "content-type": "text/plain" },
			},
			"no JSON": { raw: "{" },
			empty: {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": "0",
					authorization: `Bearer ${token("t01")}`,
				},
			},
			"given up": { body: of("wait"), leavesAfter: 300 },
		}).map(([how, options]) => [`${kind} ${how}`, [target, options]]),
	),
);
/** What there is to work on while a request waits for its answer. */
const meanwhile = (target, options) => async () => {
	const waiting = ask(target, options);
	await pause(400);
	const { text } = await ask("/metrics", { port: PORTS.metrics });
	await waiting;
	await pause(100);
	return {
		status: 200,
		headers: {},
		text: text
			.split("\n")
			.filter((line) => line.startsWith("gateway_request_body_inflight_bytes"))
			.join("\n"),
	};
};
const COUNTED = {
	...BODIES,
	"a file": [
		"/v1/files",
		{
			raw: form("purpose"),
			headers: { "content-type": "multipart/form-data; boundary=b" },
		},
	],
	"a form without a file": [
		"/v1/audio/transcriptions",
		{
			raw: form("model"),
			headers: { "content-type": "multipart/form-data; boundary=b" },
		},
	],
	"nothing there": ["/v1/nothing", { body: { a: 1 } }],
	"a body to delete with": [
		"/v1/conversations/conv_1",
		{ method: "DELETE", body: { a: 1 } },
	],
	"a body to look with": ["/v1/models", { method: "GET", raw: "{}" }],
	"a NUL in the address": ["/v1/chat/completions%00", { body: chat("hi") }],
	"while a chat waits": meanwhile("/v1/chat/completions", {
		body: chat("wait"),
	}),
	"while a stream waits": meanwhile("/v1/chat/completions", {
		body: chat("wait", { stream: true }),
	}),
	"while a message waits": meanwhile("/v1/messages", {
		body: { ...chat("wait"), max_tokens: 20 },
	}),
	"while a packed chat waits": meanwhile("/v1/chat/completions", {
		raw: packed(chat(`wait ${MANY_WORDS}`)),
		headers: { "content-encoding": "gzip" },
	}),
};

const CASES = {
	"every trace": { asked: ASKED },
	"bodies of requests": { env: { OTEL_SAMPLE_RATE: "0" }, asked: COUNTED },
	"only errors": {
		env: { OTEL_SAMPLE_RATE: "0", OTEL_ERROR_SAMPLE_RATE: "1" },
		asked: ASKED,
	},
	"no trace": {
		env: { OTEL_SAMPLE_RATE: "0" },
		asked: {
			chat: ASKED.chat,
			forced: ASKED.forced,
			"no key": ASKED["no key"],
		},
	},
	"a machine with a name": {
		env: {
			OTEL_RESOURCE_ATTRIBUTES:
				"k8s.cluster.name=c,k8s.pod.name=p%2F1,k8s.namespace.name=n,k8s.container.name=gateway,cloud.region=eu",
			OTEL_SAMPLE_RATE: "often",
			OTEL_ERROR_SAMPLE_RATE: "7",
		},
		asked: { livez: ASKED.livez },
	},
	/** Redis refuses all commands of requests but the one that keeps their log rows. */
	"redis refuses": {
		env: { OTEL_SAMPLE_RATE: "0", LOG_LEVEL: "warn" },
		refuses: ["-@read", "-@write", "-@scripting", "+lpush"],
		asked: {
			chat: ASKED.chat,
			stream: ASKED.stream,
			"in a session": [
				"/v1/chat/completions",
				{
					body: { ...chat("hi"), model: "gpt-4o-mini" },
					headers: { "x-session-id": "s1" },
				},
			],
			"provider fails": ASKED["provider fails"],
			messages: ASKED.messages,
			embeddings: ASKED.embeddings,
		},
	},
	"spent plans": {
		env: { POSTHOG_KEY: "phc_stand_in", POSTHOG_HOST: base },
		// TypeScript loses events that still wait at its end: it has closed the connections they need by then.
		rest: 11_000,
		asked: {
			day: ["/v1/chat/completions", { body: chat("hi"), tenant: "dev_day" }],
			week: [
				"/v1/chat/completions",
				{ body: { ...chat("hi"), model: PREMIUM }, tenant: "dev_week" },
			],
		},
	},
};

const started = [];
let clean = async () => {};

async function until(check, most) {
	const end = Date.now() + most;
	while (!(await check())) {
		if (Date.now() > end) {
			throw new Error("waited too long");
		}
		await pause(100);
	}
}

/** Lines only one of the two can write: how it holds its connections, and what it has read at its start. */
const OWN_LINES = ["Catalogue read"];
/** Fields that say when something was, how long it took, or which trace it belongs to. */
const MOVING = [
	"time",
	"durationMs",
	"logging.googleapis.com/trace",
	"logging.googleapis.com/spanId",
	"traceId",
	"spanId",
];
/** Spans about sockets, which only the libraries of Node.js have. */
const OWN_SPANS = /^(?:tcp|tls|ipc)\.connect$/;

const sorted = (value) =>
	value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, sorted(value[key])]),
			)
		: value;

/** What a run has told operators, without what differs from run to run: lists of texts to compare, one for each kind. */
function told({ answers, seen, written }, refuses) {
	const lines = [];
	const refused = new Set();
	for (const text of `${written.out}\n${written.err}`.split("\n")) {
		if (text === "") {
			continue;
		}
		let line;
		try {
			line = JSON.parse(text);
		} catch {
			lines.push(`no JSON: ${text}`);
			continue;
		}
		if (OWN_LINES.includes(line.msg)) {
			continue;
		}
		if (refuses && line.err) {
			// Which steps go on without Redis. How many lookups there are, and in what words Redis refuses, differs.
			refused.add(`${line.level} ${line.msg}`);
			continue;
		}
		if (line.err) {
			// Blood has no stack to tell.
			line.err = { type: line.err.type, message: line.err.message };
		}
		for (const key of MOVING) {
			if (key in line) {
				line[key] = typeof line[key];
			}
		}
		lines.push(JSON.stringify(line));
	}
	// TypeScript gives a hold back a few times, and says so when its process ends before that.
	refused.delete("50 Giving up releasing spend hold; its lease will expire");
	lines.push(...refused);
	// What Node.js says about itself, among it which bodies wait for its garbage collector.
	const metrics = (answers.metrics?.text ?? "")
		.split("\n")
		.filter(
			(line) =>
				line !== "" &&
				!/_seconds_(?:sum|bucket)|_ttft_ms_(?:sum|bucket)|db_pool|gateway_blood_forwards|nodejs_|process_resident|body_uncollected/.test(
					line,
				),
		);
	for (const [name, answer] of Object.entries(answers)) {
		if (name.startsWith("while ")) {
			metrics.push(`${name}: ${answer.text}`);
		}
	}
	const spans = seen.batches.flatMap(({ body }) => body.spans);
	const names = new Map(
		spans.map((span) => [span.spanId, span.displayName.value]),
	);
	const owners = new Map(
		Object.entries(answers).map(([name, answer]) => [
			answer?.headers?.["x-trace-id"],
			name,
		]),
	);
	const flat = (value) =>
		value.stringValue?.value ?? value.intValue ?? value.boolValue;
	const shown = spans
		.filter((span) => !OWN_SPANS.test(span.displayName.value))
		.map((span) => {
			const facts = Object.fromEntries(
				Object.entries(span.attributes.attributeMap).map(([key, value]) => [
					key,
					flat(value),
				]),
			);
			for (const key of Object.keys(facts)) {
				if (
					/^lifecycle\.(?:start_time|end_time|duration_ms)$|node_id$/.test(key)
				) {
					facts[key] = "";
				}
			}
			return `${owners.get(span.name.split("/")[3]) ?? "nobody"}: ${span.displayName.value} in ${names.get(span.parentSpanId) ?? (span.parentSpanId ? (CALLERS.includes(span.parentSpanId) ? span.parentSpanId : "one that was not kept") : "nothing")} ${JSON.stringify(sorted({ kind: { 1: "INTERNAL", 2: "SERVER", 3: "CLIENT" }[span.spanKind] ?? span.spanKind, status: span.status, ...facts }))}`;
		});
	const events = seen.events.flatMap(({ body }) =>
		body.batch.map((event) =>
			JSON.stringify(
				sorted({
					...event,
					uuid: "",
					timestamp: "",
					properties: { ...event.properties, msUntilReset: "" },
				}),
			),
		),
	);
	// How often a gateway is asked whether it is ready depends on how fast it starts.
	// Settings of the whole process are read by whichever request comes first in TypeScript, and by a thread of its own here.
	const counted = shown.filter(
		(text) =>
			!/^(?:nobody: GET \/ (?:- lifecycle )?in |[^:]+: drizzle\.select in .*"system_setting)/.test(
				text.replaceAll("\\", ""),
			),
	);
	return { lines, metrics, spans: counted, events };
}

/** Prints what only one side has told. True when there is nothing. */
function compare(name, [ts, own]) {
	let isSame = true;
	for (const kind of Object.keys(ts)) {
		const rest = [...own[kind]];
		const missing = ts[kind].filter((text) => {
			const at = rest.indexOf(text);
			if (at >= 0) {
				rest.splice(at, 1);
			}
			return at < 0;
		});
		isSame &&= missing.length + rest.length === 0;
		console.log(
			`${missing.length + rest.length === 0 ? "same     " : "DIFFERENT"} ${name}: ${kind} (${ts[kind].length} and ${own[kind].length})`,
		);
		for (const [side, texts] of [
			["TypeScript", missing],
			["Blood     ", rest],
		]) {
			for (const text of texts) {
				console.log(`  ${side} ${text.slice(0, 900)}`);
			}
		}
	}
	return isSame;
}

async function play({ env = {}, asked, refuses, rest = 0 }, side, url, redis) {
	const seen = standIns();
	await redis.acl("SETUSER", "default", "+@all");
	await redis.flushall();
	const [command, args] =
		side === 0
			? [
					process.execPath,
					[
						"--enable-source-maps",
						"--import",
						PRELOAD,
						`${WORKTREE}/apps/gateway/dist/serve.js`,
					],
				]
			: [process.env.GATEWAY_BLOOD_BIN, []];
	const child = spawn(command, args, {
		cwd: `${SCRATCH}/run`,
		env: { ...ENVIRONMENT, DATABASE_URL: url, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	started.push(child);
	const written = { out: "", err: "" };
	child.stdout.on("data", (data) => {
		written.out += data;
	});
	child.stderr.on("data", (data) => {
		written.err += data;
	});
	const ended = new Promise((resolve) => {
		child.on("exit", (code, signal) => resolve(signal ?? code));
	});
	const answers = {};
	try {
		await until(async () => (await ask("/")).status === 200, 60_000);
		if (refuses) {
			await redis.acl("SETUSER", "default", ...refuses);
		}
		for (const [name, what] of Object.entries(asked)) {
			answers[name] = await (typeof what === "function"
				? what()
				: ask(...what));
			await pause(50);
		}
		await pause(300 + rest);
		answers.metrics = await ask("/metrics", { port: PORTS.metrics });
		child.kill("SIGTERM");
		answers.exit = await Promise.race([
			ended,
			pause(20_000).then(() => "never"),
		]);
	} finally {
		child.kill("SIGKILL");
		seen.close();
	}
	return { answers, seen, written };
}

async function main() {
	const { url, lock } = await privateDatabase(8);
	const db = await connectDatabase(url);
	clean = async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	};
	await seed(db, 1, { isPrivate: true });
	started.push(
		spawn(
			"redis-server",
			[
				"--port",
				String(PORTS.redis),
				"--bind",
				"127.0.0.1",
				"--save",
				"",
				"--appendonly",
				"no",
			],
			{ stdio: "ignore" },
		),
	);
	const redis = connectRedis(PORTS.redis);
	redis.on("error", () => {});
	await until(
		() =>
			redis.ping().then(
				() => true,
				() => false,
			),
		5_000,
	);
	for (const [name, item] of Object.entries(CASES)) {
		if (!name.includes(only)) {
			continue;
		}
		const runs = [];
		for (const side of process.env.SIDE ? [Number(process.env.SIDE)] : [0, 1]) {
			const run = await play(item, side, url, redis);
			writeFileSync(
				`${SCRATCH}/seen-${side}.json`,
				JSON.stringify(run, null, 1),
			);
			runs.push(told(run, item.refuses));
		}
		if (runs.length === 2 && !compare(name, runs)) {
			code = 1;
		}
	}
	redis.disconnect();
}

let code = 0;
try {
	await main();
} catch (error) {
	code = 1;
	console.error(error);
} finally {
	for (const child of started) {
		child.kill("SIGKILL");
	}
	await clean();
}
process.exit(code);
