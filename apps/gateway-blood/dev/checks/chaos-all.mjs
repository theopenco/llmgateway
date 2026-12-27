// What `chaos.mjs` does to chats and downloads, done to every endpoint at once: clients that leave, cut, crawl and pipeline,
// a provider that answers rubbish or not at all, realtime sessions, Redis killed, connections to Postgres ended.
// Afterwards every client that waited has heard the answer to its own question, and the gateway is as empty as before.
// Usage: PARITY_SLOT=7 CHECK_PORTS=22100 bash apps/gateway-blood/dev/check.sh chaos-all [--seconds 60] [--clients 40] [--seed 1]
//        [--redis-restarts] [--postgres-cuts] [--stop-in-burst] [--verbose]
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { WebSocket } from "../../parity/lib/realtime-stage.mjs";
import { chanceOf, namesIn } from "./chaos-all/chance.mjs";
import { startProvider } from "./chaos-all/provider.mjs";
import {
	database,
	gateway as startGateway,
	PORTS,
	redisAt,
} from "./chaos-all/stage.mjs";
import { trafficOf } from "./chaos-all/traffic.mjs";

const { values } = parseArgs({
	options: {
		seconds: { type: "string", default: "60" },
		clients: { type: "string", default: "40" },
		seed: { type: "string", default: "1" },
		"redis-restarts": { type: "boolean", default: false },
		"postgres-cuts": { type: "boolean", default: false },
		/** Tells the gateway to stop while many threads are being started. */
		"stop-in-burst": { type: "boolean", default: false },
		verbose: { type: "boolean", default: false },
		/** Only these kinds of requests, with commas, to find out what one of them does. */
		kinds: { type: "string" },
		/** `ts` shows what the TypeScript gateway makes of the same. */
		gateway: { type: "string", default: "blood" },
	},
});
const chance = chanceOf(Number(values.seed));
const { int, pick } = chance;
const counts = {};
const count = (name) => (counts[name] = (counts[name] ?? 0) + 1);
/** How often each kind of request was answered with which status. */
const statuses = {};
const wrongs = [];
const complain = (text) => wrongs.push(text);

const { any, learn, stories, newName, someone, tokenOf } = trafficOf(
	chance,
	values.kinds?.split(","),
);
const redis = redisAt(PORTS.redis);
const storage = redisAt(PORTS.storage);
const db = await database();
const provider = await startProvider(PORTS.provider, chance, count);
const gateway = await startGateway(values.gateway, db.url);

/** What each port of a rude client asked, for when its connection is left over. */
const callers = new Map();
const told = (requests) =>
	requests
		? `${requests.map(({ kind, names }) => `${kind} ${names}`).join(", ")} (${requests.left ?? "stayed"})`
		: "somebody";

/** Everything that was asked, to find out who left a slot behind. */
const history = [];
const around = (key, member) => {
	const at = Number(/^\d{13}/.exec(member)?.[0]);
	const near = history.filter(
		({ at: from, request }) =>
			key.endsWith(`-${request.tenant}`) && from <= at + 50 && from > at - 1500,
	);
	return near
		.map(
			({ at: from, request, by }) =>
				`${by} ${request.kind} ${request.path} ${at - from} ms before`,
		)
		.join(", ");
};

/** Compares the names in what a connection brought with its requests, which are answered in their order. */
function compare(requests, answers) {
	let last = 0;
	for (const name of namesIn(answers)) {
		const at = requests.findIndex(
			({ names }, index) => index >= last && names.includes(name),
		);
		if (at < 0) {
			complain(`${name} in an answer to ${told(requests)}`);
			return;
		}
		last = at;
	}
}

// Clients ------------------------------------------------------------------------------------------

function chunked(body) {
	const out = [];
	for (let at = 0; at < body.length;) {
		const part = body.subarray(at, at + 1 + int(8000));
		out.push(
			Buffer.from(`${part.length.toString(16)}\r\n`),
			part,
			Buffer.from("\r\n"),
		);
		at += part.length;
	}
	return Buffer.concat([...out, Buffer.from("0\r\n\r\n")]);
}
const NONSENSE = [
	"\r\n\r\n",
	"GET /\r\n\r\n",
	"nonsense",
	"POST /v1/messages HTTP/1.1\r\ncontent-length: x\r\n\r\n",
	"POST /v1/responses HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\nZZ\r\n",
	`GET /v1/${"a".repeat(20_000)} HTTP/1.1\r\n\r\n`,
	"\x16\x03\x01\x02\x00\x01\x00",
	"GET /v1/realtime?model=gpt-realtime HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n",
];
function encode({ method, path, headers, body }) {
	const more = `${chance.chance(0.05) ? "connection: close\r\n" : ""}${chance.chance(0.03) ? "expect: 100-continue\r\n" : ""}`;
	const lines = Object.entries(headers).map(
		([key, value]) => `${key}: ${value}\r\n`,
	);
	const head = `${method} ${path} HTTP/1.1\r\nhost: x\r\n${lines.join("")}${more}`;
	if (method === "GET" || method === "HEAD" || method === "DELETE") {
		return Buffer.from(`${head}\r\n`);
	}
	return chance.chance(0.06)
		? Buffer.concat([
				Buffer.from(`${head}transfer-encoding: chunked\r\n\r\n`),
				chunked(body),
			])
		: Buffer.concat([
				Buffer.from(`${head}content-length: ${body.length}\r\n\r\n`),
				body,
			]);
}

const until = Date.now() + Number(values.seconds) * 1000;
const goesOn = () => Date.now() < until && !gateway.child.end;

/** Writes what it wants, in pieces, several questions at once, and leaves when it likes. */
async function rudeClient() {
	while (goesOn()) {
		const requests = [];
		const answers = [];
		const socket = net.connect(PORTS.gateway, "127.0.0.1");
		socket.on("error", () => {});
		const closed = new Promise((done) => socket.once("close", done));
		socket.once("connect", () => callers.set(socket.localPort, requests));
		socket.on("data", (data) => answers.push(data));
		let isInside = false;
		for (let i = chance.chance(0.15) ? 1 + int(4) : 1; i > 0; i--) {
			const request = any();
			requests.push(request);
			history.push({ at: Date.now(), request, by: "rude" });
			const bytes = chance.chance(0.02)
				? Buffer.from(pick(NONSENSE), "latin1")
				: encode(request);
			if (chance.chance(0.15)) {
				const cut = int(bytes.length);
				socket.write(bytes.subarray(0, cut));
				await sleep(int(20));
				if (chance.chance(0.3)) {
					count("clients that left inside a request");
					isInside = true;
					break;
				}
				socket.write(bytes.subarray(cut));
			} else {
				socket.write(bytes);
			}
			count("rude requests");
		}
		if (chance.chance(0.06)) {
			socket.pause();
			await sleep(int(900));
			socket.resume();
		}
		if (chance.chance(0.2)) {
			await sleep(int(80));
			count("clients that left early");
			// macOS loses some resets that come in the middle of a body, and like Node.js the gateway waits for the rest for minutes.
			const isSent =
				!isInside && requests.every(({ body }) => (body?.length ?? 0) < 65_536);
			const resets = isSent && chance.chance(0.5);
			requests.left = `${resets ? "reset" : "closed"} with ${socket.writableLength} bytes unsent`;
			resets ? socket.resetAndDestroy() : socket.destroy();
		} else if (chance.chance(0.05)) {
			socket.end();
			await Promise.race([sleep(2000), closed]);
		} else {
			await Promise.race([
				sleep(60 + int(chance.chance(0.1) ? 5000 : 500)),
				closed,
			]);
		}
		socket.destroy();
		await closed;
		compare(requests, Buffer.concat(answers).toString("latin1"));
	}
}

// Longer than all timeouts, attempts and waits for Redis take together, and than the minute after which a quiet connection is
// probed. Under load macOS loses resets, so that only the probe finds out.
const PATIENCE_MS = 100_000;
const QUIET_WITHIN_MS = 90_000;
/** What takes longer than this is shown. */
const LONG_MS = 16_000;
function patientAsk(agent) {
	let before;
	return async (request) => {
		const from = Date.now();
		history.push({ at: from, request, by: "patient" });
		const answer = await new Promise((done) => {
			const { method, path, headers, body } = request;
			const asked = http.request(
				{
					agent,
					host: "127.0.0.1",
					port: PORTS.gateway,
					method,
					path,
					headers: {
						...headers,
						...(body.length && { "content-length": body.length }),
					},
				},
				(response) => {
					const chunks = [];
					response.on("data", (data) => chunks.push(data));
					response.on("error", () => count("answers cut off"));
					response.on("close", () =>
						done({
							status: response.statusCode,
							headers: response.headers,
							text: Buffer.concat(chunks).toString("latin1"),
						}),
					);
				},
			);
			const timer = setTimeout(() => {
				complain(
					`no answer after ${PATIENCE_MS / 1000} s: ${method} ${path} ${request.names} ${body.subarray(0, 200)}; the provider ${provider.said(request.names[0], from)}`,
				);
				asked.destroy();
			}, PATIENCE_MS);
			asked.on("close", () => clearTimeout(timer));
			asked.on("error", (error) => {
				if (!asked.res && error.syscall === "connect") {
					// The door was closed already, or more than the 128 macOS allows stood before it. The gateway never saw them.
					count("clients the system did not let in");
					done({ status: 0, text: "" });
				} else if (!asked.res) {
					complain(
						`hung up on without an answer (${error.message}, after ${Date.now() - from} ms, ${asked.reusedSocket ? `on the connection of ${before}` : "on a new connection"}): ${method} ${path} ${request.names}; the provider ${provider.said(request.names[0], from)}`,
					);
					done({ status: 0, text: "" });
				}
			});
			asked.end(body);
		});
		const byStatus = (statuses[request.kind] ??= { slowest: 0 });
		byStatus[answer.status] = (byStatus[answer.status] ?? 0) + 1;
		const took = Date.now() - from;
		byStatus.slowest = Math.max(byStatus.slowest, took);
		if (took > LONG_MS) {
			console.log(
				`${request.kind} ${answer.status} took ${took} ms: ${request.path} ${request.names} ${request.body.subarray(0, 300)} | ${answer.text.slice(0, 200)} | the provider ${provider.said(request.names[0], from)}`,
			);
		}
		if (values.verbose && answer.status >= 400) {
			const cause =
				answer.status === 500
					? ` ${request.body.subarray(0, 200)}; the provider ${provider.said(request.names[0], from)}`
					: "";
			console.log(
				`! ${request.kind} ${answer.status} ${answer.text.slice(0, 300)}${cause}`,
			);
		}
		before = `${request.kind} ${answer.status}`;
		compare([request], answer.text);
		learn(request, answer.status, answer.text);
		return answer;
	};
}
/** Waits for every answer, and does what needs several requests. */
async function patientClient() {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const ask = patientAsk(agent);
	while (goesOn()) {
		await (!values.kinds && chance.chance(0.2)
			? pick(stories)(ask, complain)
			: ask(any()));
	}
	agent.destroy();
}

const MODELS = [
	"/v1/realtime?model=gpt-realtime",
	"/v1/realtime?model=gpt-realtime",
	"/v1/realtime?model=grok-voice-3-0",
	"/v1/realtime?model=gemini-3.1-flash-live-preview",
	"/v1/live/sessions?model=gpt-live-1.2",
	"/v1/realtime?model=scribe-v3-live",
	"/v1/realtime?model=nope",
];
const RUBBISH = [
	"",
	"{",
	"null",
	"[]",
	'{"type":5}',
	Buffer.from([0, 255]),
	"[".repeat(3000),
	`{"type":"${"x".repeat(100_000)}"}`,
];
const FRAMES = [
	Buffer.from([0xff, 0xff, 0x00, 0x12]),
	Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]),
	Buffer.from([
		0x81, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4,
	]),
	Buffer.from([0x89, 0xfe, 0x01, 0x00, 1, 2, 3, 4]),
	Buffer.from([0x01, 0x81, 1, 2, 3, 4, 0x41]),
];
/** Holds realtime sessions, in good and bad manners. */
async function speakingClient() {
	while (goesOn()) {
		const path = pick(MODELS);
		const names = [];
		const heard = [];
		const odd = [];
		const link = new WebSocket(`ws://127.0.0.1:${PORTS.gateway}${path}`, {
			headers: {
				authorization: `Bearer ${chance.chance(0.97) ? tokenOf(someone()) : "nope"}`,
				"x-forwarded-for": "203.0.113.7",
			},
		});
		count("sessions asked for");
		link.on("error", () => {});
		link.on("message", (data) => heard.push(data.toString("latin1")));
		const closed = new Promise((done) => link.once("close", done));
		const opened = new Promise((done) => link.once("open", () => done(true)));
		const isOpen = await Promise.race([
			opened,
			closed,
			sleep(30_000).then(() => "late"),
		]);
		if (isOpen === "late") {
			complain(`a session neither opened nor was refused: ${path}`);
		}
		if (isOpen === true) {
			count("sessions opened");
			const say = (event) =>
				link.readyState === 1 &&
				link.send(
					typeof event === "string" || Buffer.isBuffer(event)
						? event
						: JSON.stringify(event),
				);
			if (path.includes("gemini")) {
				say({ setup: { generationConfig: { responseModalities: ["AUDIO"] } } });
			}
			if (path.includes("live-1")) {
				say({ type: "session.start", session: { voice: "marin" } });
			}
			for (let turn = int(8); turn > 0 && link.readyState === 1; turn--) {
				const name = newName();
				names.push(name);
				if (path.includes("gemini")) {
					say({
						clientContent: {
							turns: [{ role: "user", parts: [{ text: name }] }],
							turnComplete: true,
						},
					});
				} else if (path.includes("live-1")) {
					say({
						type: "session.input_audio.append",
						audio: "AAAA".repeat(int(2000)),
					});
				} else if (chance.chance(0.4)) {
					say({
						type: "input_audio_buffer.append",
						audio: "AAAA".repeat(int(5000)),
					});
					say({ type: "input_audio_buffer.commit" });
				} else {
					say({
						type: "conversation.item.create",
						item: {
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: name }],
						},
					});
					say({ type: "response.create" });
				}
				if (chance.chance(0.06)) {
					const rubbish = pick(RUBBISH);
					odd.push(rubbish.slice(0, 20));
					say(rubbish);
				}
				if (chance.chance(0.03)) {
					const frame = pick(FRAMES);
					odd.push(frame.toString("hex"));
					link._socket.write(frame);
				}
				await Promise.race([sleep(int(700)), closed]);
			}
			const manner = pick(["close", "close", "terminate", "reset", "end"]);
			const state = link.readyState;
			({
				close: () => link.close(1000, "done"),
				terminate: () => link.terminate(), // Node.js never tells the end of a socket that is reset while it is being closed.
				reset: () =>
					state === 1 ? link._socket.resetAndDestroy() : link.terminate(),
				end: () => link._socket?.end(),
			})[manner]();
			// After a broken frame both gateways say goodbye and wait half a minute for the client, whose answer they no longer read.
			if (
				(await Promise.race([closed.then(() => true), sleep(45_000)])) !== true
			) {
				complain(
					`a session did not end by ${manner} in state ${state}, now ${link.readyState}: ${path} ${names}, it did ${odd.join(", ")} and heard ${heard.length}, last ${heard.at(-1)?.slice(0, 300)}`,
				);
			}
		}
		link.terminate();
		compare([{ kind: `session ${path}`, names }], heard.join("\n"));
	}
}

const trouble = async () => {
	while (
		(values["redis-restarts"] || values["postgres-cuts"]) &&
		Date.now() < until - 6000 &&
		goesOn()
	) {
		await sleep(2500 + int(2500));
		if (values["postgres-cuts"]) {
			await db.cut(0.3 + chance.rnd());
			count("cuts of Postgres");
		}
		if (values["redis-restarts"]) {
			count("restarts of Redis");
			await pick([redis, storage]).restart(int(1500));
		}
	}
};

/** So many at once that threads have to be started for them. */
const BURST = 250;
function burst() {
	count("bursts");
	// macOS lets no more than 128 wait to be accepted.
	return Array.from({ length: BURST }, async (_, index) => {
		await sleep(Math.floor(index / 80) * 15);
		return await patientAsk(new http.Agent())(any());
	});
}
const bursts = async () => {
	const answers = [];
	while (!values.kinds && Date.now() < until - 10_000 && goesOn()) {
		await sleep(5000 + int(5000));
		answers.push(...burst());
	}
	await Promise.all(answers);
};

// ----------------------------------------------------------------------------------------------------

const atFirst = gateway.resident();
const threadsAtFirst = gateway.threads();
let [most, mostThreads] = [0, 0];
const watch = setInterval(() => {
	if (!gateway.child.end) {
		most = Math.max(most, gateway.resident());
		mostThreads = Math.max(mostThreads, gateway.threads());
	}
}, 1000);
const clients = Number(values.clients);
await Promise.all([
	...Array.from({ length: clients }, rudeClient),
	...Array.from({ length: Math.ceil(clients / 2) }, patientClient),
	...Array.from(
		{ length: values.kinds ? 0 : Math.ceil(clients / 8) },
		speakingClient,
	),
	trouble(),
	bursts(),
]);
clearInterval(watch);

const table = Object.entries(statuses)
	.sort(([a], [b]) => a.localeCompare(b))
	.map(
		([kind, { slowest, ...all }]) =>
			`${kind.padEnd(22)} ${Object.entries(all)
				.map(([status, times]) => `${status}: ${times}`)
				.join(", ")}, slowest ${(slowest / 1000).toFixed(1)} s`,
	);
console.log(table.join("\n"));
console.log(counts);

if (gateway.child.end) {
	complain(
		`the gateway died: ${JSON.stringify(gateway.child.end)}\n${gateway.journal().slice(-2000)}`,
	);
} else {
	const quietFrom = Date.now();
	const toClients = () => {
		const lines = gateway.sockets().map((line) => line.replace(/^.*TCP /, ""));
		const portOf = (line) => Number(/->.*:(\d+)/.exec(line)?.[1]);
		// The tools of the MCP server ask the gateway itself, on connections it keeps.
		const own = new Set(
			lines
				.filter((line) => line.includes(`:${PORTS.gateway} `))
				.map((line) => Number(/:(\d+)->/.exec(line)?.[1])),
		);
		return lines
			.filter(
				(line) =>
					line.includes(`:${PORTS.gateway}->`) && !own.has(portOf(line)),
			)
			.map((line) => `${line} ${told(callers.get(portOf(line)))}`);
	};
	const gauge = async (name) =>
		Number(
			new RegExp(`^${name}(?:\\{[^}]*\\})? (\\S+)$`, "m").exec(
				await gateway.metrics(),
			)?.[1],
		);
	const members = () =>
		["*inflight*", "*concurren*", "*hold*", "*reserv*"]
			.flatMap((pattern) =>
				redis.ask("keys", pattern).split("\n").filter(Boolean),
			)
			.flatMap((key) =>
				(redis.ask("type", key) === "zset"
					? redis.ask("zrange", key, "0", "-1")
					: redis.ask("hkeys", key)
				)
					.split("\n")
					.filter(Boolean)
					.map((member) => `${key} ${member} ${around(key, member)}`),
			)
			// What a log row costs is held from a wallet until the worker has booked it, and nobody works here.
			.filter((member) => !/ (?:balance|log:\S+) /.test(member));
	const left = async () => ({
		"client sockets": toClients(),
		"exchanges with the provider": [...provider.open]
			.filter(([{ remotePort }]) =>
				gateway.sockets().some((line) => line.includes(`:${remotePort}->`)),
			)
			.map(([, what]) => what),
		"requests in flight": Array(
			(await gauge("gateway_inflight_requests")) || 0,
		).fill("one"),
		"holds of this process": Array(
			(await gauge("gateway_spend_holds_active")) || 0,
		).fill("one"),
		"slots and holds in Redis": members(),
	});
	let rest = await left();
	while (
		Object.values(rest).some((list) => list.length) &&
		Date.now() - quietFrom < QUIET_WITHIN_MS
	) {
		await sleep(1000);
		rest = await left();
	}
	const quietAfter = (Date.now() - quietFrom) / 1000;
	if (
		Object.values(rest).some((list) => list.length) &&
		process.platform === "darwin"
	) {
		gateway.sample();
	}
	for (const [what, list] of Object.entries(rest)) {
		if (list.length) {
			complain(`${list.length} ${what} left: ${list.slice(0, 4).join(" | ")}`);
		}
	}
	const answer = await fetch(`http://127.0.0.1:${PORTS.gateway}/livez`).then(
		(r) => r.status,
		(e) => e.message,
	);
	if (answer !== 200) {
		complain(`/livez says ${answer}`);
	}
	const resident = gateway.resident();
	const last = values["stop-in-burst"] ? burst() : [];
	await sleep(last.length && 60);
	// Whoever is still busy keeps the process from ending at once.
	const stopFrom = Date.now();
	gateway.child.kill("SIGTERM");
	const end = await Promise.race([gateway.child.ended, sleep(60_000)]);
	const stopped = (Date.now() - stopFrom) / 1000;
	await Promise.all(last);
	if (end?.code !== 0 || stopped > (last.length ? 40 : 5)) {
		complain(
			`after the signal to stop it took ${stopped} s and ended with ${JSON.stringify(end)}`,
		);
	}
	const shaken = values["redis-restarts"] || values["postgres-cuts"];
	const causes = {};
	let copied = 0;
	for (const line of gateway.journal().split("\n")) {
		// Where TypeScript stumbles over what it is sent and answers 500, so does the copy, on purpose and in these words.
		if (line.includes('"message":"Internal Server Error"')) {
			copied++;
		} else if (
			/Unhandled error|Uncaught exception|Trap\b/.test(line) &&
			!(shaken && /Redis|Postgres|ECONN|connection/i.test(line))
		) {
			const cause = line
				.replace(
					/"(?:time|timestamp|request_?id|requestId|trace_?id|span_?id|pid)":\s*("[^"]*"|\d+),?/gi,
					"",
				)
				.slice(0, 600);
			causes[cause] = (causes[cause] ?? 0) + 1;
		}
	}
	for (const [cause, times] of Object.entries(causes)) {
		complain(`in the log ${times} times: ${cause}`);
	}
	console.log(
		`quiet after ${quietAfter.toFixed(1)} s, stopped in ${stopped} s, resident ${atFirst} MB at first, ${most} MB at most, ${resident} MB in the end, threads ${threadsAtFirst} at first and ${mostThreads} at most, ${copied} times 500 as in TypeScript`,
	);
}
await db.drop();
console.log(`seed ${values.seed}: ${wrongs.length} wrong`);
const alike = Map.groupBy(wrongs, (text) =>
	text.replace(/(?:after )?\d+(?: ms)?/g, "").slice(0, 120),
);
for (const [first, ...others] of alike.values()) {
	console.log(`${others.length + 1} times: ${first}`);
}
process.exit(wrongs.length ? 1 : 0);
