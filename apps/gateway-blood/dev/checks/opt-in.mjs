// The way of a customer who is opted in: client, TypeScript gateway, Blood gateway, provider. Chats and realtime sessions
// are served and logged once, also when Blood dies in between, comes back, or the master switch goes off.
// Usage: bash apps/gateway-blood/dev/check.sh opt-in
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH, REDIS_PORT, PGPORT_BENCH, CHECK_PORTS } =
	process.env;
const { WebSocket, WebSocketServer } = createRequire(
	`${WT}/apps/gateway/package.json`,
)("ws");
const [TS, BLOOD, PROVIDER, TS_METRICS, BLOOD_METRICS] = [1, 2, 3, 4, 5].map(
	(n) => Number(CHECK_PORTS) + n,
);
const DB = "gateway_blood_opt_in";
const ORGANIZATION = "test-org-id";
const KEY = "Bearer test-token";
const PG = ["-h", "127.0.0.1", "-p", PGPORT_BENCH, "-U", "postgres"];
const run = (command, args) =>
	execFileSync(command, args, { encoding: "utf8" }).trim();
const sql = (text, db = DB) => run("psql", [...PG, "-Atqc", text, db]);

const calls = [];
const links = new Set();
let open = 0;
const usage = { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 };

/** Plays OpenAI. A question that begins with "slow" gets a long answer. */
async function answer(req, res) {
	const chunks = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	const sent = Buffer.concat(chunks);
	const body = JSON.parse(sent.toString() || "{}");
	const call = { bytes: sent.length, isCutOff: false };
	calls.push(call);
	open++;
	res.on("close", () => {
		open--;
		call.isCutOff = !res.writableEnded;
	});
	const base = { id: "c1", created: 1, model: body.model };
	const isSlow = String(body.messages?.at(-1)?.content).startsWith("slow");
	if (!body.stream) {
		await wait(isSlow ? 700 : 0);
		res.writeHead(200, { "content-type": "application/json" });
		const message = { role: "assistant", content: "hello" };
		const choices = [{ index: 0, message, finish_reason: "stop" }];
		res.end(
			JSON.stringify({ ...base, object: "chat.completion", choices, usage }),
		);
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	const say = (delta, finish_reason = null, more = {}) =>
		res.write(
			`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...more })}\n\n`,
		);
	say({ role: "assistant", content: "" });
	for (let i = 0; i < (isSlow ? 200 : 5) && !res.destroyed; i++) {
		await wait(60);
		say({ content: `word ${i} ` });
	}
	say({}, "stop");
	say({}, null, { choices: [], usage });
	res.end("data: [DONE]\n\n");
}

/** Plays OpenAI's side of a realtime session. */
function talk(link) {
	links.add(link);
	link.on("close", () => links.delete(link));
	const say = (event) => link.send(JSON.stringify(event));
	const id = "resp_1";
	say({ type: "session.created", session: { id: "sess_1" } });
	link.on("message", (data) => {
		if (JSON.parse(data.toString()).type !== "response.create") {
			return;
		}
		say({ type: "response.created", response: { id, status: "in_progress" } });
		say({ type: "response.output_text.delta", response_id: id, delta: "hi" });
		// Without the details neither gateway can price the answer, and both hang up.
		const spent = {
			input_tokens: 10,
			output_tokens: 6,
			total_tokens: 16,
			input_token_details: { text_tokens: 10, audio_tokens: 0 },
			output_token_details: { text_tokens: 6, audio_tokens: 0 },
		};
		const response = { id, status: "completed", output: [], usage: spent };
		say({ type: "response.done", response });
	});
}

const provider = createServer((req, res) => void answer(req, res));
const sockets = new WebSocketServer({ noServer: true });
provider.on("upgrade", (req, socket, head) =>
	sockets.handleUpgrade(req, socket, head, talk),
);
await new Promise((resolve) => {
	provider.listen(PROVIDER, "127.0.0.1", resolve);
});

sql(`drop database if exists ${DB} with (force)`, "postgres");
sql(`create database ${DB}`, "postgres");
const dump = `${SCRATCH}/db.dump`;
run("pg_dump", [...PG, "-Fc", "-f", dump, "db"]);
run("pg_restore", [...PG, "-d", DB, "--no-owner", dump]);
sql(
	`update organization set credits = 1000, plan = 'enterprise' where id = '${ORGANIZATION}'`,
);
sql(`delete from provider_key where organization_id = '${ORGANIZATION}'`);

function start(name, command, args, more) {
	const child = spawn(command, args, {
		cwd: SCRATCH,
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			LOG_LEVEL: "warn",
			DATABASE_URL: `postgres://postgres@127.0.0.1:${PGPORT_BENCH}/${DB}`,
			LLM_OPENAI_BASE_URL: `http://127.0.0.1:${PROVIDER}`,
			REALTIME_INLINE: "true",
			...more,
		},
	});
	const log = createWriteStream(`${SCRATCH}/${name}.log`);
	child.stdout.pipe(log);
	child.stderr.pipe(log);
	return child;
}
const startBlood = () =>
	start("blood", BLOOD_BIN, [], {
		GATEWAY_PORT: String(BLOOD),
		METRICS_PORT: String(BLOOD_METRICS),
		GATEWAY_CATALOGUE:
			process.env.GATEWAY_CATALOGUE ??
			`${WT}/apps/gateway-blood/catalogue.json`,
	});
async function isReady(port) {
	for (let i = 0; i < 300; i++) {
		const health = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
		if (health?.status === 200) {
			return;
		}
		await wait(200);
	}
	throw new Error(`nothing answers on port ${port}`);
}

const results = [];
function check(name, isRight, detail) {
	results.push(isRight);
	const said = typeof detail === "string" ? detail : JSON.stringify(detail);
	console.log(`${isRight ? "ok  " : "FAIL"} ${name}: ${said}`);
}

/** Chats are logged through the queue, sessions in the database at once. */
const rows = () =>
	Number(run("redis-cli", ["-p", REDIS_PORT, "llen", "log_queue_production"])) +
	Number(
		sql(`select count(*) from log where organization_id = '${ORGANIZATION}'`),
	);
const servedBy = (headers) =>
	(headers.get?.("x-llmgateway-gateway") ?? headers["x-llmgateway-gateway"]) ||
	"typescript";
const ask = (path, body, more = {}) =>
	fetch(`http://127.0.0.1:${TS}${path}`, {
		method: body ? "POST" : "GET",
		body: body && JSON.stringify(body),
		signal: more.signal,
		headers: {
			authorization: KEY,
			"x-forwarded-for": "203.0.113.7",
			...(body && { "content-type": "application/json" }),
		},
	});
const chat = (content, more = {}) => ({
	model: "openai/gpt-4o-mini",
	messages: [{ role: "user", content }],
	...more,
});

/** What an action answers, and the calls and rows it made once all has settled. */
async function weigh(act) {
	const before = [calls.length, rows()];
	const value = await act();
	await wait(800);
	return {
		...value,
		calls: calls.length - before[0],
		rows: rows() - before[1],
	};
}
const isOnce = (seen, by) =>
	seen.status === 200 && seen.by === by && seen.calls === 1 && seen.rows === 1;
const small = () =>
	weigh(async () => {
		const res = await ask("/v1/chat/completions", chat("hi"));
		await res.text();
		return { status: res.status, by: servedBy(res.headers) };
	});

/** One session that asks once. It `stays` open for the caller, or is closed. */
async function session({ secret, stays } = {}) {
	const before = rows();
	const seen = { status: 0, by: "", events: [], code: 0 };
	const socket = new WebSocket(
		`ws://127.0.0.1:${TS}/v1/realtime?model=gpt-realtime`,
		secret ? ["realtime", `openai-insecure-api-key.${secret}`] : [],
		{
			headers: {
				"x-forwarded-for": "203.0.113.7",
				...(!secret && { authorization: KEY }),
			},
		},
	);
	const isOver = new Promise((resolve) => {
		socket.on("close", (code) => {
			seen.code = code;
			resolve();
		});
	});
	socket.on("error", (error) => {
		seen.error = error.message;
	});
	socket.on("upgrade", ({ statusCode, headers }) => {
		seen.status = statusCode;
		seen.by = servedBy(headers);
	});
	const hasAnswer = new Promise((resolve) => {
		socket.on("message", (data) => {
			const { type } = JSON.parse(data.toString());
			seen.events.push(type);
			if (type === "session.created") {
				socket.send(JSON.stringify({ type: "response.create" }));
			} else if (type === "response.done") {
				resolve();
			}
		});
	});
	await Promise.race([hasAnswer, isOver, wait(8000)]);
	if (stays) {
		return { socket, seen, isOver };
	}
	await wait(300);
	socket.close(1000);
	await Promise.race([isOver, wait(3000)]);
	await wait(800);
	return { ...seen, rows: rows() - before, left: links.size };
}
const isWhole = (seen, by) =>
	seen.status === 101 &&
	seen.by === by &&
	seen.events.join() ===
		"session.created,response.created,response.output_text.delta,response.done" &&
	seen.rows === 1 &&
	seen.left === 0;

/** Asks until `gateway` answers. A change of the list is read every ten seconds. */
async function until(gateway) {
	const from = Date.now();
	while (Date.now() - from < 45_000) {
		const res = await ask("/v1/chat/completions", chat("hi"));
		await res.text();
		if (servedBy(res.headers) === gateway) {
			await wait(800);
			return `after ${((Date.now() - from) / 1000).toFixed(1)} s`;
		}
		await wait(250);
	}
	return "";
}

const gateway = start(
	"typescript",
	process.execPath,
	["--enable-source-maps", `${WT}/apps/gateway/dist/serve.js`],
	{
		GATEWAY_PORT: String(TS),
		METRICS_PORT: String(TS_METRICS),
		BLOOD_GATEWAY_URL: `http://127.0.0.1:${BLOOD}`,
	},
);
let blood = startBlood();
try {
	await Promise.all([isReady(TS), isReady(BLOOD)]);
	let seen = await small();
	check(
		"nobody is opted in: TypeScript serves chats",
		isOnce(seen, "typescript"),
		seen,
	);
	seen = await session();
	check("and sessions", isWhole(seen, "typescript"), seen);

	sql(
		`update organization set blood_gateway_enabled = true where id = '${ORGANIZATION}'`,
	);
	const since = await until("blood");
	check("opted in: requests go to Blood", since !== "", since);
	seen = await small();
	check("a chat is served and logged once", isOnce(seen, "blood"), seen);

	seen = await weigh(async () => {
		const res = await ask("/v1/chat/completions", chat("hi", { stream: true }));
		const times = [];
		let text = "";
		for await (const part of res.body) {
			times.push(Date.now());
			text += Buffer.from(part).toString();
		}
		return {
			status: res.status,
			by: servedBy(res.headers),
			pieces: times.length,
			ms: times.at(-1) - times[0],
			isWhole: text.includes("data: [DONE]"),
		};
	});
	check(
		"a stream arrives piece by piece",
		isOnce(seen, "blood") && seen.pieces > 3 && seen.ms > 200 && seen.isWhole,
		seen,
	);

	seen = await weigh(async () => {
		const stop = new AbortController();
		const res = await ask(
			"/v1/chat/completions",
			chat("slow", { stream: true }),
			{ signal: stop.signal },
		);
		await res.body.getReader().read();
		const from = Date.now();
		stop.abort();
		const call = calls.at(-1);
		while (!call.isCutOff && Date.now() - from < 5000) {
			await wait(5);
		}
		return {
			status: res.status,
			by: servedBy(res.headers),
			ms: Date.now() - from,
			isCutOff: call.isCutOff,
		};
	});
	check(
		"a client that leaves ends the call to the provider",
		isOnce(seen, "blood") && seen.isCutOff && seen.ms < 1000,
		seen,
	);

	for (const [path, body] of [
		["/v1/messages", { ...chat("hi"), max_tokens: 20 }],
		["/v1/responses", { model: "openai/gpt-4o-mini", input: "hi" }],
	]) {
		seen = await weigh(async () => {
			const res = await ask(path, body);
			await res.text();
			return { status: res.status, by: servedBy(res.headers) };
		});
		check(path, isOnce(seen, "blood"), seen);
	}

	seen = await weigh(async () => {
		const res = await ask("/v1/chat/completions", chat("x".repeat(6_000_000)));
		await res.text();
		return {
			status: res.status,
			by: servedBy(res.headers),
			bytes: calls.at(-1).bytes,
		};
	});
	check(
		"a body of 6 MB is passed on whole",
		isOnce(seen, "blood") && seen.bytes > 6_000_000,
		seen,
	);

	seen = await weigh(async () => {
		const answers = await Promise.all(
			Array.from({ length: 100 }, async (_, i) => {
				const body = chat(`slow ${i}`, { stream: i % 2 === 0 });
				const res = await ask("/v1/chat/completions", body);
				if (i % 2) {
					await res.text();
				} else {
					const reader = res.body.getReader();
					await reader.read();
					await reader.cancel();
				}
				return res.status === 200 && servedBy(res.headers) === "blood";
			}),
		);
		await wait(1500);
		return { right: answers.filter(Boolean).length, open };
	});
	check(
		"100 at once, half of them leave",
		seen.right === 100 &&
			seen.calls === 100 &&
			seen.rows === 100 &&
			seen.open === 0,
		seen,
	);

	seen = await session();
	check("a session is served and billed once", isWhole(seen, "blood"), seen);
	const made = await ask("/v1/realtime/client_secrets", {
		session: { type: "realtime", model: "gpt-realtime" },
	});
	const { value } = await made.json();
	check(
		"a client secret is made",
		made.status === 200 && servedBy(made.headers) === "blood" && !!value,
		{ status: made.status, by: servedBy(made.headers) },
	);
	seen = await session({ secret: value });
	check("a session opens with it", isWhole(seen, "blood"), seen);

	const cut = await session({ stays: true });
	blood.kill("SIGKILL");
	await Promise.race([cut.isOver, wait(5000)]);
	check(
		"Blood dies: the client of an open session hears of it",
		cut.seen.code !== 0,
		{ code: cut.seen.code },
	);
	seen = await small();
	check("TypeScript serves chats", isOnce(seen, "typescript"), seen);
	seen = await session();
	check("and sessions", isWhole(seen, "typescript"), seen);

	blood = startBlood();
	await isReady(BLOOD);
	const back = await until("blood");
	check("Blood is back: requests go there again", back !== "", back);

	sql(
		"insert into system_setting (id, enabled) values ('blood_gateway', false) on conflict (id) do update set enabled = false",
	);
	const off = await until("typescript");
	check("the master switch is off: TypeScript serves", off !== "", off);
} catch (error) {
	check("the check itself", false, String(error?.stack ?? error));
} finally {
	blood.kill("SIGKILL");
	gateway.kill("SIGKILL");
	for (const link of links) {
		link.terminate();
	}
	provider.closeAllConnections();
	provider.close();
	sql(`drop database if exists ${DB} with (force)`, "postgres");
}
const passed = results.filter(Boolean).length;
console.log(`${passed} of ${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
