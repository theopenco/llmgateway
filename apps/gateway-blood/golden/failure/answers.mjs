// Runs a private copy of the TypeScript gateway against a provider that fails in every way it can, and
// records what the client gets and what the last log row says. Run through generate.sh.
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { bodies, openings } from "./bodies.mjs";

const { WT, GOLDEN_OUT, GATEWAY_PORT, UPSTREAM_PORT, REDIS_PORT } = process.env;
const { models, isStealthProvider } = await import(
	`${WT}/packages/models/dist/index.js`
);

// --- The provider ---
// A script is what the provider does (`act`) and what the attempt is to the gateway (`how`).
const cut = (socket) => socket.end();
const reset = (socket) => setTimeout(() => socket.resetAndDestroy(), 60);
const raw = (how, text, after) => ({
	how,
	act: (_res, socket) => {
		socket.write(text);
		after?.(socket);
	},
});
const answer = (status, body) => ({
	how: {
		kind: "status",
		status,
		statusText: http.STATUS_CODES[status] ?? "unknown",
		body,
	},
	act: (res) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(body);
	},
});
const events = (chunks) => ({
	how: { kind: "opening", body: chunks.join("") },
	act: async (res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const chunk of chunks) {
			res.write(chunk);
			await sleep(15);
		}
		res.end();
	},
});
const fine = {
	act: (res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				id: "c",
				object: "chat.completion",
				created: 1766500000,
				model: "m",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "Hi" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
			}),
		);
	},
};
/** What happens to calls with an `api-key` header, which only azure gets, and to the others. */
let azure = fine;
let others = fine;
http
	.createServer((req, res) => {
		const { socket } = req;
		req.resume();
		req.on("end", async () => {
			await (req.headers["api-key"] ? azure : others).act(res, socket);
		});
	})
	.listen(Number(UPSTREAM_PORT), "127.0.0.1");
const listen = (onConnection) =>
	new Promise((resolve) => {
		const server = net.createServer(onConnection);
		server.listen(0, "127.0.0.1", () => resolve(server));
	});
const closer = await listen((socket) => {
	socket.on("error", () => {});
	socket.once("data", () => socket.end());
});
const free = await listen(() => {});
const closed = free.address().port;
await new Promise((resolve) => {
	free.close(resolve);
});

// --- The gateway ---
const CONNECT_TIMEOUT = 300;
const PATIENCE = "2500";
const here = `http://127.0.0.1:${UPSTREAM_PORT}`;
const elsewhere = {
	anthropic: ["LLM_ANTHROPIC", `http://127.0.0.1:${closed}`],
	"google-ai-studio": ["LLM_GOOGLE_AI_STUDIO", "http://no-such-host.invalid"],
	"aws-mantle": ["LLM_AWS_MANTLE", "http://10.255.255.1"],
	xiaomi: ["LLM_XIAOMI", `https://127.0.0.1:${closer.address().port}`],
	azure: ["LLM_AZURE", here],
	quartz: ["LLM_QUARTZ", here],
};
const guard = new URL("guard.mjs", import.meta.url).href;
const serve = `${WT}/apps/gateway/dist/serve.js`;
const gateway = spawn(process.execPath, ["--import", guard, serve], {
	stdio: "ignore",
	env: {
		...process.env,
		GUARD_HOSTS: "127.0.0.1,no-such-host.invalid,10.255.255.1",
		GATEWAY_RATE_LIMITS_ENABLED: "false",
		SAME_KEY_MAX_RETRIES: "0",
		AI_TIMEOUT_MS: PATIENCE,
		AI_STREAMING_TIMEOUT_MS: PATIENCE,
		UPSTREAM_CONNECT_TIMEOUT_MS: String(CONNECT_TIMEOUT),
		LLM_AZURE_RESOURCE: "bench-resource",
		LLM_QUARTZ_PROJECT: "bench-project",
		...Object.fromEntries(
			Object.entries(elsewhere).flatMap(([id, [name, url]]) => [
				[`${name}_API_KEY`, `sk-bench-${id}`],
				[`${name}_BASE_URL`, url],
			]),
		),
	},
});
process.on("exit", () => gateway.kill("SIGKILL"));
const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
const post = async (model, stream, id, token = "test-token") => {
	const response = await fetch(
		`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"x-request-id": id,
			},
			body: JSON.stringify({
				model,
				stream,
				messages: [{ role: "user", content: "Say hello." }],
			}),
		},
	);
	return { status: response.status, client: await response.text() };
};
const PINNED = "openai/gpt-4o-mini";
for (let attempt = 0; ; attempt++) {
	try {
		if ((await post(PINNED, false, "warm")).status === 200) {
			break;
		}
	} catch {}
	if (attempt > 60) {
		throw new Error("gateway did not start");
	}
	await sleep(500);
}

let count = 0;
/** One request, for which `last` is what the last attempt meets. */
const ask = async (name, model, stream, last, options = {}) => {
	const id = `failure-${count++}`;
	azure = options.azure ?? last;
	others = options.others ?? last;
	redis("del", "log_queue_production");
	const response = await post(model, stream, id, options.token);
	// The second chunk of a stream may be a millisecond younger than the first.
	const [born] = /chatcmpl-\d+/.exec(response.client) ?? [];
	const created = `"created":${Math.floor(Number(born?.slice(9)) / 1000)}`;
	if (born && response.client.includes('"finish_reason":"content_filter"')) {
		response.client = response.client
			.replaceAll(/chatcmpl-\d+/g, born)
			.replaceAll(/"created":\d+/g, created);
	}
	await sleep(25);
	const row = redis("lrange", "log_queue_production", "0", "-1")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.find((entry) => entry.requestId === id);
	if (!row) {
		throw new Error(`${name}: no row, ${response.status} ${response.client}`);
	}
	const attempt = row.routingMetadata.routing.at(-1);
	const at =
		/chatcmpl-(\d+)/.exec(response.client)?.[1] ??
		/timestamp\\":\\"([^\\]+)/.exec(JSON.stringify(row.errorDetails))?.[1];
	return {
		name,
		how: last.how,
		stream,
		provider: row.usedProvider,
		usedModel: row.usedModel.split(/[/:]/)[1],
		label: row.usedModel,
		requestedModel: model,
		requestedProvider: row.requestedProvider,
		stealth: isStealthProvider(row.usedProvider) || undefined,
		moved: name.startsWith("moved") || undefined,
		exhausted: name === "nobody left" || undefined,
		...(at && { requestId: id, now: new Date(Number(at) || at).getTime() }),
		...response,
		row: {
			finishReason: row.finishReason,
			responseSize: row.responseSize,
			errorType: attempt.error_type,
			statusCode: attempt.status_code,
			// As text, because the order of the keys counts.
			errorDetails: JSON.stringify(row.errorDetails),
			internalErrorDetails: JSON.stringify(row.internalErrorDetails),
		},
	};
};
const cases = [];
const run = async (...args) => {
	cases.push(await ask(...args));
};
const BOTH = [false, true];

// Error answers of a named provider, and of one whose name for things is kept to ourselves.
const isActive = (mapping) =>
	!(mapping.deactivatedAt && mapping.deactivatedAt < new Date());
const texts = models.filter((model) =>
	(model.output ?? ["text"]).every((kind) => kind === "text"),
);
const modelOf = (test) => {
	for (const model of texts) {
		const mapping = model.providers.find(
			(found) => isActive(found) && test(found.providerId),
		);
		if (mapping) {
			return `${mapping.providerId}/${model.id}`;
		}
	}
	throw new Error("no such model");
};
const hidden = modelOf(isStealthProvider);
const long = JSON.stringify({ error: { message: `é${"x".repeat(12_000)}` } });
for (const [at, [status, body]] of [...bodies, [400, long]].entries()) {
	// The words are the same in a stream, so a part of them will do.
	for (const stream of at % 4 === 0 ? BOTH : [false]) {
		await run(`answer ${at}`, PINNED, stream, answer(status, body));
		if (at % 7 === 0) {
			await run(`hidden ${at}`, hidden, stream, answer(status, body));
		}
	}
}
for (const statusText of ['Kaputt "x"', ""]) {
	const how = { kind: "status", status: 500, statusText, body: "no" };
	const text = `HTTP/1.1 500 ${statusText}\r\ncontent-length: 2\r\n\r\nno`;
	await run("reason phrase", PINNED, false, raw(how, text, cut));
}

// Connections that fail.
const HEAD = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n";
const inChunk = (text) =>
	`${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
const PING = inChunk('data: {"type":"ping"}\n\n');
const unconnected = (cause) => ({ kind: "unconnected", cause });
const half = "content-length: 50\r\n\r\nhalf";
const unread = (status, statusText, timedOut) => ({
	kind: "unread",
	status,
	statusText,
	timedOut,
});
const broken = {
	closed: raw(unconnected("Closed"), "", cut),
	"reset at once": raw(unconnected("Reset"), "", (socket) =>
		socket.resetAndDestroy(),
	),
	"closed in the head": raw(
		unconnected("Closed"),
		"HTTP/1.1 200 OK\r\ncontent-ty",
		cut,
	),
	"no HTTP": raw(unconnected("Garbled"), "SSH-2.0-OpenSSH\r\n", cut),
	silent: raw(unconnected("TimedOut"), ""),
	"error body cut": raw(
		unread(503, "Busy", false),
		`HTTP/1.1 503 Busy\r\n${half}`,
		cut,
	),
	"error body silent": raw(
		unread(400, "Bad", true),
		`HTTP/1.1 400 Bad\r\n${half}`,
	),
	redirect: raw(
		{ kind: "redirect" },
		"HTTP/1.1 302 Found\r\nlocation: /x\r\ncontent-length: 0\r\n\r\n",
		cut,
	),
};
/** A body that breaks off: the same for the provider, but not for a stream and a whole answer. */
const bodyBroken = (cause, text, after) => ({
	false: raw({ kind: "unfinished", status: 200, cause }, text, after),
	true: raw({ kind: "unopened", cause }, text, after),
});
const bodyCut = {
	"body cut": bodyBroken("Closed", HEAD + PING, cut),
	"body reset": bodyBroken("Reset", HEAD + PING, reset),
	"body silent": bodyBroken("TimedOut", HEAD + PING),
	"body garbled": bodyBroken("Garbled", `${HEAD}zz\r\n`, cut),
};
for (const [name, script] of Object.entries({ ...broken, ...bodyCut })) {
	for (const stream of BOTH) {
		await run(name, PINNED, stream, script[stream] ?? script);
		if (["closed", "silent", "body cut"].includes(name)) {
			await run(`hidden ${name}`, hidden, stream, script[stream] ?? script);
		}
	}
}
await run(
	"no content",
	PINNED,
	true,
	raw({ kind: "missing" }, "HTTP/1.1 204 No Content\r\n\r\n", cut),
);
for (const [id, how] of Object.entries({
	anthropic: { cause: "Refused", address: "127.0.0.1", port: closed },
	"google-ai-studio": { cause: "Unresolved", host: "no-such-host.invalid" },
	"aws-mantle": {
		cause: "Unanswered",
		address: "10.255.255.1",
		port: 80,
		connectTimeout: CONNECT_TIMEOUT,
	},
	xiaomi: { cause: "Unsecured" },
})) {
	for (const stream of BOTH) {
		const model = modelOf((found) => found === id);
		const script = { ...fine, how: { kind: "unconnected", ...how } };
		await run(`unreachable ${id}`, model, stream, script);
	}
}

// Streams that begin with an error. Only those log what they got as the size of the answer; the
// others in the list begin well, whatever becomes of them.
for (const [at, chunks] of openings.entries()) {
	if (chunks.join("").length < 9000) {
		const found = await ask(`opening ${at}`, PINNED, true, events(chunks));
		if (found.client.startsWith("event: error") && found.row.responseSize) {
			cases.push(found);
		}
	}
}

// Several attempts: both providers of a model fail.
const BARE = "gpt-4o-mini";
const down = answer(500, '{"error":{"message":"down"}}');
const busy = answer(429, '{"error":{"message":"busy"}}');
const wrong = answer(400, '{"error":{"message":"wrong"}}');
for (const stream of BOTH) {
	await run("down twice", BARE, stream, down);
	await run("down, then busy", BARE, stream, busy, { others: down });
	await run("down, then wrong", BARE, stream, wrong, { others: down });
	await run("down, then closed", BARE, stream, broken.closed, { others: down });
	await run("closed, then down", BARE, stream, down, {
		others: broken.closed,
	});
}
// This tenant may call openai/gpt-4o-mini once a minute. Its second call is moved to the other
// provider, and errors then speak of the one that was asked for.
const token = "parity-token-orgrpm";
redis("flushall");
others = fine;
await post(PINNED, false, "first", token);
for (const stream of BOTH) {
	await run("moved, down", PINNED, stream, down, { token });
	await run("moved, wrong", PINNED, stream, wrong, { token });
	await run("moved, closed", PINNED, stream, broken.closed, { token });
	await run("moved, silent", PINNED, stream, broken.silent, { token });
}
for (const error of [
	{ message: "m", details: { a: 1 } },
	{ message: "m", type: "invalid_request_error" },
]) {
	const script = events([`data: ${JSON.stringify({ error })}\n\n`]);
	await run("moved, opening", PINNED, true, script, { token });
}
await run("moved, body cut", PINNED, false, bodyCut["body cut"].false, {
	token,
});
// The call that uses up the minute happens while the other provider is still working on its failure.
for (const stream of BOTH) {
	redis("flushall");
	redis(
		"set",
		"preferred_provider:parity-org-orgrpm:gpt-4o-mini",
		'{"providerId":"azure"}',
	);
	const slow = {
		how: down.how,
		act: async (res) => {
			await post(PINNED, false, "between", token);
			down.act(res);
		},
	};
	await run("nobody left", BARE, stream, slow, { others: fine, token });
}

// Streams that break off after their first event.
const FIRST = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1766500000, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] })}\n\n`;
const trailing = [
	{ error: { message: "trailing", code: 503 } },
	{ error: { message: "trailing", code: "busy" } },
	{ error: { message: "" } },
	{ error: "text" },
].map((error) => JSON.stringify(error));
const late = [];
for (const [cause, rest, after] of [
	["Closed", "", cut],
	["Reset", "", reset],
	["TimedOut", ""],
	["Garbled", "", (socket) => socket.end("zz\r\n")],
	["Closed", 'data: {"id":', cut],
	...trailing.map((text) => ["Closed", text, cut]),
]) {
	const text = HEAD + inChunk(FIRST) + (rest && inChunk(rest));
	const { how, now, ...found } = await ask(
		`${cause} after ${rest}`,
		PINNED,
		true,
		raw({}, text, after),
	);
	late.push({ ...found, cause, body: FIRST + rest, timedOutAt: now });
}

writeFileSync(
	`${GOLDEN_OUT}/failure-answers.json`,
	`${JSON.stringify({ cases, late })}\n`,
);
process.exit(0);
