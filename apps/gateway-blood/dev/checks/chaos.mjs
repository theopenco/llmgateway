// Throws everything a network can do at the Blood gateway and checks what must hold:
// every client that waits gets an answer, and only the one to its own question. Afterwards the process is alive,
// nothing leaked, and no rate limit slot or spend hold is left in Redis.
// Usage: bash apps/gateway-blood/dev/check.sh chaos [--seconds 30] [--clients 48] [--seed 1] [--redis-restarts]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { seedCustomers, seedVideos } from "../../bench/seed.mjs";

const { values } = parseArgs({
	options: {
		seconds: { type: "string", default: "30" },
		clients: { type: "string", default: "48" },
		seed: { type: "string", default: "1" },
		"redis-restarts": { type: "boolean", default: false },
		reactors: { type: "string", default: "1" },
	},
});
const { WT, BLOOD_BIN, BENCH_ROOT } = process.env;
const [REDIS, UPSTREAM, FALLBACK, GATEWAY] = [14290, 14291, 14292, 14293];
const dir = `${BENCH_ROOT}/chaos/run`;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const keys = readFileSync(`${BENCH_ROOT}/bench/keys.list`, "utf8")
	.trim()
	.split("\n");
let state = Number(values.seed) >>> 0;
const rnd = () => {
	state = (state + 0x6d2b79f5) >>> 0;
	let t = state;
	t = Math.imul(t ^ (t >>> 15), t | 1);
	t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(rnd() * n);
const pick = (list) => list[int(list.length)];
const chance = (p) => rnd() < p;
const counts = {};
const count = (name) => (counts[name] = (counts[name] ?? 0) + 1);

// Every question has a name, which its answer carries and no other does.
const NAME = /<q\d+>/g;
let asked = 0;
const newName = () => `<q${++asked}>`;
const nameIn = (text) => text.match(NAME)?.[0] ?? "";
const mixedUp = [];

// Some tenants have a finished video each and may ask for images: those the benchmark takes for that, too. A
// video is known by a name as well.
const [FIRST_TENANT, TENANTS] = [1899, 100];
const VIDEO_NAMES = 10_000_000;
seedCustomers(FIRST_TENANT, TENANTS);
seedVideos(FIRST_TENANT, TENANTS, "q100{n}");
const videoOf = (tenant) => `bench-video-${String(tenant).padStart(5, "0")}`;
/** Compares the names in what a client got with its questions, which are answered in their order. */
function compare(questions, answers) {
	let last = 0;
	for (const name of answers.match(NAME) ?? []) {
		const at = questions.indexOf(name);
		if (at < last) {
			mixedUp.push(`${name} in an answer to ${questions.join(", ")}`);
			return;
		}
		last = at;
	}
}

const children = [];
const start = (command, args, env = {}, stdio = "ignore") => {
	const child = spawn(command, args, {
		cwd: dir,
		env: { ...process.env, ...env },
		stdio,
	});
	children.push(child);
	return child;
};
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
const startRedis = () =>
	start("redis-server", [
		"--port",
		String(REDIS),
		"--bind",
		"127.0.0.1",
		"--save",
		"",
		"--appendonly",
		"no",
		"--dir",
		dir,
	]);
let redisProcess = startRedis();

// Upstream
const usage = () =>
	pick([
		{ prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
		{
			prompt_tokens: 20,
			completion_tokens: 5,
			total_tokens: 25,
			prompt_tokens_details: { cached_tokens: 10 },
			completion_tokens_details: { reasoning_tokens: 0 },
		},
		undefined,
		{ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
		null,
		{ prompt_tokens: -4, completion_tokens: 1e30 },
		"lots",
	]);
const words = () =>
	pick([
		"hello ",
		"wörld ",
		"🩸 ",
		"line\nbreak ",
		'quote " ',
		"\\ ",
		"\u2028",
		"",
		"x".repeat(3000),
		"\u0000",
	]);
const event = (choice, extra = {}) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: choice ? [choice] : [], ...extra })}\n\n`;
function streamText(name) {
	let out = event({
		index: 0,
		delta: { role: "assistant", content: name },
		finish_reason: null,
	});
	for (let i = int(30); i > 0; i--) {
		out += event({
			index: 0,
			delta: { content: words() },
			finish_reason: null,
		});
	}
	if (chance(0.05)) {
		out += pick([
			"data: {broken\n\n",
			": comment\n\n",
			'event: error\ndata: {"error":{"message":"no"}}\n\n',
			"data: null\n\n",
			"data: []\n\n",
			"data: 3\n\n",
			"data:\n\n",
			"\r\n\r\n",
			'data: {"choices":{}}\n\n',
			'data: {"choices":[null]}\n\n',
			'data: {"choices":[{"delta":null}]}\n\n',
			"retry: 4\n\n",
			"\xff\xfe",
		]);
	}
	if (chance(0.92)) {
		out += event({
			index: 0,
			delta: {},
			finish_reason: pick([
				"stop",
				"stop",
				"stop",
				"length",
				"content_filter",
				"error",
				"abort",
				"tool_calls",
				"weird",
				7,
			]),
		});
	}
	const u = usage();
	if (u !== undefined) {
		out += event(null, { usage: u });
	}
	return out + (chance(0.95) ? "data: [DONE]\n\n" : "");
}
/** Google's answer: the name in words, and in every third byte of a picture. */
function googleText(name, streaming) {
	const answer = (parts, finishReason) =>
		JSON.stringify({
			candidates: [
				{ content: { role: "model", parts }, finishReason, index: 0 },
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 1300,
				totalTokenCount: 1305,
			},
		});
	const data = Buffer.alloc(3 * int(200_000), "png").toString("base64");
	const picture = { inlineData: { mimeType: "image/png", data } };
	return streaming
		? `data: ${answer([{ text: name }])}\n\ndata: ${answer([picture], pick(["STOP", "STOP", "SAFETY"]))}\n\n`
		: answer([{ text: name }, picture], "STOP");
}
const jsonText = (name) =>
	chance(0.06)
		? pick([
				"",
				"null",
				"[]",
				"{",
				'{"choices":[]}',
				'{"error":{"message":"x"}}',
				"\u0000",
				'{"choices":[{}]}',
				'{"choices":[{"message":null,"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}',
			])
		: JSON.stringify({
				id: "c1",
				object: "chat.completion",
				created: 1,
				model: "m",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: name + words().repeat(1 + int(20)),
						},
						finish_reason: pick(["stop", "stop", "length", "error"]),
					},
				],
				usage: usage(),
			});
const chunked = (buffer) => {
	let out = [];
	for (let at = 0; at < buffer.length;) {
		const n = 1 + int(chance(0.3) ? 7 : 4000);
		const part = buffer.subarray(at, at + n);
		out.push(
			Buffer.from(
				`${part.length.toString(16)}${chance(0.02) ? ";ext=1" : ""}\r\n`,
			),
			part,
			Buffer.from("\r\n"),
		);
		at += n;
	}
	out.push(Buffer.from("0\r\n\r\n"));
	return Buffer.concat(out);
};
async function dribble(socket, bytes) {
	for (let at = 0; at < bytes.length && !socket.destroyed;) {
		const n = chance(0.5)
			? bytes.length
			: 1 + int(Math.max(900, bytes.length / 8));
		if (!socket.write(bytes.subarray(at, at + n))) {
			await Promise.race([
				new Promise((done) => socket.once("drain", done)),
				sleep(400),
			]);
		}
		at += n;
		if (chance(0.3)) {
			await sleep(int(12));
		}
	}
}
let upstreamSeen = 0;
net
	.createServer((socket) => {
		socket.on("error", () => {});
		let buffered = Buffer.alloc(0);
		let busy = false;
		const next = async () => {
			if (busy) {
				return;
			}
			const end = buffered.indexOf("\r\n\r\n");
			if (end < 0) {
				return;
			}
			const head = buffered.subarray(0, end).toString("latin1");
			const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
			if (buffered.length < end + 4 + length) {
				return;
			}
			busy = true;
			upstreamSeen++;
			const body = buffered
				.subarray(end + 4, end + 4 + length)
				.toString("utf8");
			buffered = buffered.subarray(end + 4 + length);
			const path = head.split(" ")[1];
			const isVideo = path.startsWith("/v1/videos/");
			const isGoogle = path.includes("enerateContent");
			const streaming = isGoogle
				? path.includes(":streamGenerateContent")
				: body.includes('"stream":true');
			if (chance(0.3)) {
				await sleep(int(30));
			}
			const name = isVideo ? `<${path.split("/")[3]}>` : nameIn(body);
			const text = isVideo
				? Buffer.alloc(1 + int(1_500_000), name)
				: Buffer.from(
						isGoogle
							? googleText(name, streaming)
							: streaming
								? streamText(name)
								: jsonText(name),
					);
			const type = isVideo
				? "video/mp4"
				: streaming
					? "text/event-stream"
					: "application/json";
			const mood = rnd();
			let bytes;
			let then = "keep";
			if (mood < 0.03) {
				bytes = Buffer.from(
					pick([
						"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\n\r\n{}",
						"HTTP/1.1 429 Too Many Requests\r\ncontent-length: 0\r\n\r\n",
						"HTTP/1.1 302 Found\r\nlocation: /\r\ncontent-length: 0\r\n\r\n",
						"HTTP/1.1 204 No Content\r\n\r\n",
						"HTTP/1.1 101 Switching Protocols\r\n\r\n",
						"HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n",
						`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: ${text.length}\r\n\r\n${text}`,
					]),
				);
			} else if (mood < 0.05) {
				bytes = Buffer.from(
					pick([
						"",
						"garbage\r\n\r\n",
						"HTTP/9.9 200 OK\r\n\r\n",
						"HTTP/1.1 200 OK\r\ncontent-length: -1\r\n\r\n",
						"HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 6\r\n\r\nhello",
						`HTTP/1.1 200 OK\r\nx: ${"y".repeat(90_000)}\r\n\r\n`,
					]),
				);
				then = pick(["close", "reset"]);
			} else {
				const framing = pick(["chunked", "chunked", "length", "close"]);
				const interim = chance(0.03) ? "HTTP/1.1 100 Continue\r\n\r\n" : "";
				const extra = `x-request-id: ${chance(0.05) ? "é".repeat(5) : "up"}\r\n`;
				const headText = (more) =>
					Buffer.from(
						`${interim}HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\n${extra}${more}\r\n`,
					);
				const isBroken = chance(0.03);
				if (framing === "chunked") {
					bytes = Buffer.concat([
						headText("transfer-encoding: chunked\r\n"),
						isBroken
							? Buffer.concat([
									chunked(text).subarray(0, 40),
									Buffer.from("ZZ\r\n"),
								])
							: chunked(text),
					]);
				} else if (framing === "length") {
					bytes = Buffer.concat([
						headText(
							`content-length: ${text.length + (isBroken ? 10 : 0)}\r\n`,
						),
						text,
					]);
				} else {
					bytes = Buffer.concat([headText("connection: close\r\n"), text]);
					then = "close";
				}
				if (isBroken && isVideo) {
					// Both gateways would wait for the rest of a video for 25 minutes.
					then = "close";
				}
			}
			if (chance(0.06)) {
				bytes = bytes.subarray(0, int(bytes.length + 1));
				then = pick(["close", "reset", "hang"]);
			}
			await dribble(socket, bytes);
			if (chance(0.02) && then === "keep") {
				// Nobody asked for this one. A server that went on after it would answer every later question with
				// the answer before.
				socket.write("HTTP/1.1 200 OK\r\ncontent-length: 1\r\n\r\nx");
				then = "close";
			}
			if (then === "close") {
				socket.end();
			}
			if (then === "reset") {
				socket.resetAndDestroy();
			}
			if (then === "hang") {
				setTimeout(() => socket.destroy(), 300 + int(2500));
			}
			busy = false;
			if (then === "keep") {
				next();
			}
		};
		socket.on("data", (data) => {
			buffered = Buffer.concat([buffered, data]);
			next();
		});
	})
	.listen(UPSTREAM, "127.0.0.1");

// Stands in for the TypeScript gateway
http
	.createServer((req, res) => {
		let question = "";
		req.on("data", (data) => (question += data));
		req.on("end", async () => {
			count("fallback served");
			if (chance(0.1)) {
				await sleep(int(40));
			}
			if (chance(0.03)) {
				return req.socket.destroy();
			}
			res.writeHead(pick([200, 200, 400, 429]), {
				"content-type": "application/json",
				"x-fallback": "1",
				...(chance(0.4) && { connection: "close" }),
			});
			const tenant = /\/bench-video-(\d+)\//.exec(req.url)?.[1];
			res.write(
				` ${tenant ? `<q${VIDEO_NAMES + Number(tenant)}>` : nameIn(question)}`,
			);
			for (let i = int(4); i > 0; i--) {
				res.write("x".repeat(int(60_000)));
				if (chance(0.3)) {
					await sleep(int(10));
				}
			}
			if (chance(0.03)) {
				return res.socket?.destroy();
			}
			res.end("{}");
		});
	})
	.listen(FALLBACK, "127.0.0.1");

await sleep(400);
const gateway = start(
	BLOOD_BIN,
	[],
	{
		GATEWAY_PORT: String(GATEWAY),
		REDIS_PORT: String(REDIS),
		GATEWAY_FALLBACK_URL: `http://127.0.0.1:${FALLBACK}`,
		LLM_OPENAI_BASE_URL: `http://127.0.0.1:${UPSTREAM}`,
		LLM_GOOGLE_AI_STUDIO_API_KEY: "bench-google",
		LLM_GOOGLE_AI_STUDIO_BASE_URL: `http://127.0.0.1:${UPSTREAM}`,
		GATEWAY_CATALOGUE: `${WT}/apps/gateway-blood/catalogue.json`,
		GATEWAY_DEBUG_PATH: "1",
		GATEWAY_REACTORS: values.reactors,
		AI_STREAMING_TIMEOUT_MS: "4000",
		AI_TIMEOUT_MS: "4000",
		GATEWAY_MAX_INFLIGHT_REQUESTS: "100000",
	},
	["ignore", "inherit", "inherit"],
);
let exited;
gateway.on("exit", (code, signal) => {
	exited = { code, signal };
});
await sleep(700);

// Clients
const requestBody = (name) => {
	const messages = [{ role: "user", content: words() + name }];
	if (chance(0.08)) {
		return JSON.stringify({
			model: "google-ai-studio/gemini-3.1-flash-image",
			messages,
			...(chance(0.5) && { stream: true }),
		});
	}
	if (chance(0.3)) {
		messages.unshift({ role: "system", content: "s".repeat(int(3000)) });
	}
	const body = {
		model: chance(0.95)
			? "openai/gpt-4o-mini"
			: pick(["gpt-4o-mini", "nope", "openai/nope", "auto", 5]),
		messages,
		...(chance(0.6) && { stream: true }),
		...(chance(0.2) && { temperature: rnd() }),
		...(chance(0.05) && { tools: [] }),
	};
	return JSON.stringify(body);
};
const brokenBody = (text) =>
	pick(["", "{", "[]", "null", text.slice(0, -1), "\u0000", "[".repeat(5000)]);
/** A question for a video of its owner's, whose name is then the one to expect. */
function videoRequest() {
	const tenant = FIRST_TENANT + int(TENANTS);
	return {
		name: `<q${VIDEO_NAMES + tenant}>`,
		path: `/v1/videos/${videoOf(tenant)}/content`,
		key: keys[tenant],
	};
}
function rawRequest(name) {
	if (chance(0.02)) {
		return Buffer.from(
			pick([
				"\r\n\r\n",
				"GET /\r\n\r\n",
				"nonsense",
				"POST /v1/chat/completions HTTP/1.1\r\ncontent-length: x\r\n\r\n",
				`GET /${"a".repeat(20_000)} HTTP/1.1\r\n\r\n`,
				"\x16\x03\x01\x02\x00\x01\x00",
			]),
		);
	}
	if (chance(0.04)) {
		return Buffer.from(
			`${pick(["GET /livez", "GET /", "HEAD /livez", "OPTIONS /v1/chat/completions", "GET /v1/models"])} HTTP/1.1\r\nhost: x\r\n\r\n`,
		);
	}
	const text = requestBody(name);
	const body = Buffer.from(chance(0.03) ? brokenBody(text) : text);
	const auth = chance(0.97)
		? `authorization: Bearer ${pick(keys)}\r\n`
		: pick([
				"",
				"authorization: Bearer nope\r\n",
				"authorization: Basic x\r\n",
			]);
	const extra = `${chance(0.05) ? "connection: close\r\n" : ""}${chance(0.05) ? "x-request-id: mine\r\n" : ""}${chance(0.03) ? "expect: 100-continue\r\n" : ""}`;
	const head = `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\nx-forwarded-for: 203.0.113.7\r\n${auth}${extra}`;
	if (chance(0.06)) {
		return Buffer.concat([
			Buffer.from(`${head}transfer-encoding: chunked\r\n\r\n`),
			chunked(body),
		]);
	}
	return Buffer.concat([
		Buffer.from(`${head}content-length: ${body.length}\r\n\r\n`),
		body,
	]);
}
const until = Date.now() + Number(values.seconds) * 1000;
async function client() {
	while (Date.now() < until && !exited) {
		const questions = [];
		let answers = "";
		const socket = net.connect(GATEWAY, "127.0.0.1");
		socket.on("error", () => {});
		const closed = new Promise((done) => socket.once("close", done));
		socket.on("data", (data) => {
			answers += data.toString("latin1");
			if (data.includes("x-gateway-path: blood")) {
				count("served natively");
			}
			if (data.includes("x-gateway-path: deferred")) {
				count("deferred");
			}
		});
		const requests = chance(0.15) ? 1 + int(4) : 1;
		for (let i = 0; i < requests; i++) {
			let bytes;
			if (chance(0.08)) {
				const { name, path, key } = videoRequest();
				questions.push(name);
				bytes = Buffer.from(
					`GET ${path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${key}\r\n\r\n`,
				);
			} else {
				questions.push(newName());
				bytes = rawRequest(questions.at(-1));
			}
			if (chance(0.15)) {
				const cut = int(bytes.length);
				socket.write(bytes.subarray(0, cut));
				await sleep(int(10));
				socket.write(bytes.subarray(cut));
			} else {
				socket.write(bytes);
			}
			count("requests");
		}
		if (chance(0.05)) {
			socket.pause();
			await sleep(int(600));
			socket.resume();
		}
		if (chance(0.12)) {
			await sleep(int(60));
			count("client left early");
			chance(0.5) ? socket.destroy() : socket.resetAndDestroy();
		} else if (chance(0.05)) {
			socket.end();
		} else {
			await Promise.race([sleep(60 + int(300)), closed]);
		}
		if (!socket.destroyed) {
			socket.destroy();
		}
		await closed;
		compare(questions, answers);
	}
}

// Longer than all timeouts, attempts and waits for Redis take together, and than the minute after which a quiet
// connection is probed. Under load macOS loses resets, so that only the probe finds out.
const PATIENCE_MS = 90_000;
const unanswered = [];
/** Asks one question after the other on the same connection and waits for each answer. */
async function patientClient() {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	while (Date.now() < until && !exited) {
		const video = chance(0.2) && videoRequest();
		const name = video ? video.name : newName();
		const body = video ? "" : requestBody(name);
		const answer = await new Promise((done) => {
			const request = http.request(
				{
					agent,
					host: "127.0.0.1",
					port: GATEWAY,
					method: video ? "GET" : "POST",
					path: video ? video.path : "/v1/chat/completions",
					headers: {
						...(!video && {
							"content-type": "application/json",
							"content-length": Buffer.byteLength(body),
						}),
						"x-forwarded-for": "203.0.113.7",
						authorization: `Bearer ${video ? video.key : pick(keys)}`,
					},
				},
				(response) => {
					let text = "";
					response.setEncoding("latin1");
					response.on("data", (data) => (text += data));
					response.on("error", () => count("answer cut off"));
					response.on("close", () => done(text));
				},
			);
			const timer = setTimeout(() => {
				unanswered.push(
					`${name} after ${PATIENCE_MS / 1000} s: ${body.slice(0, 200)}`,
				);
				request.destroy();
			}, PATIENCE_MS);
			request.on("close", () => clearTimeout(timer));
			request.on("error", (error) => {
				if (!request.res) {
					count(`no answer: ${error.code}`);
				}
				done("");
			});
			request.end(body);
		});
		count("waited for");
		compare([name], answer);
	}
	agent.destroy();
}
const redis = (...args) =>
	execFileSync("redis-cli", ["-p", String(REDIS), ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	}).trim();
const chaosMonkey = async () => {
	while (values["redis-restarts"] && Date.now() < until - 4000 && !exited) {
		await sleep(2500 + int(2500));
		redisProcess.kill("SIGKILL");
		count("redis killed");
		await sleep(int(1500));
		redisProcess = startRedis();
	}
};
await Promise.all([
	...Array.from({ length: Number(values.clients) }, client),
	...Array.from({ length: Math.ceil(values.clients / 4) }, patientClient),
	chaosMonkey(),
]);
if (!exited) {
	const socketsOf = (pid) =>
		execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP"], {
			encoding: "utf8",
		})
			.trim()
			.split("\n")
			.slice(1);
	const toClients = () =>
		socketsOf(gateway.pid).filter((line) => line.includes(`:${GATEWAY}->`));
	// Every client is gone. What it asked for may still run into a few timeouts first.
	const left = Date.now();
	await sleep(5000);
	for (let open = toClients(); open.length; open = toClients()) {
		if (Date.now() - left > 30_000) {
			console.log(open.join("\n"));
			break;
		}
		await sleep(500);
	}
	const quietAfter = ((Date.now() - left) / 1000).toFixed(1);
	const leftovers = ["*inflight*", "*concurren*", "*hold*", "*reserv*"].flatMap(
		(pattern) => redis("keys", pattern).split("\n").filter(Boolean),
	);
	let members = 0;
	for (const key of leftovers) {
		members += Number(
			redis("type", key) === "zset" ? redis("zcard", key) : redis("hlen", key),
		);
	}
	const descriptors = socketsOf(gateway.pid);
	const clients = toClients().length;
	const rss = execFileSync("ps", ["-o", "rss=", "-p", String(gateway.pid)], {
		encoding: "utf8",
	}).trim();
	const health = await fetch(`http://127.0.0.1:${GATEWAY}/livez`).then(
		(r) => r.status,
		(e) => e.message,
	);
	console.log(counts);
	console.log(
		`alive ${health === 200}, slots and holds left ${members} in ${leftovers.length} keys, client sockets left ${clients} after ${quietAfter} s, sockets ${descriptors.length}, resident ${Math.round(rss / 1024)} MB, upstream requests ${upstreamSeen}`,
	);
	console.log(
		`clients without an answer ${unanswered.length}, with the answer of another ${mixedUp.length}`,
	);
	console.log([...unanswered, ...mixedUp].slice(0, 5).join("\n"));
	const ok =
		health === 200 &&
		members === 0 &&
		clients === 0 &&
		unanswered.length === 0 &&
		mixedUp.length === 0;
	if (!ok && members) {
		console.log(
			leftovers
				.slice(0, 5)
				.map(
					(key) =>
						`${key}: ${redis("type", key) === "zset" ? redis("zrange", key, "0", "-1") : redis("hgetall", key)}`,
				)
				.join("\n"),
		);
	}
	process.exit(ok ? 0 : 1);
}
console.log(counts);
console.log("the gateway died", exited);
process.exit(1);
