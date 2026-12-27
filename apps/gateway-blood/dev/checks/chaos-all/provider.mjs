// Plays every host a gateway calls, and does to most answers what networks and broken servers do.
//
// `goodAnswer` says what a healthy provider would, with the name of the question in it. `startProvider` takes that apart:
// rubbish instead of values, frames cut off, wrong lengths, resets, silence, statuses nobody expects.
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import usageAnswers from "../../../golden/mcp/usage.mjs";
import { reply } from "../../../parity/lib/answers.mjs";
import { accessToken, speak } from "../../../parity/lib/formats.mjs";
import { judge } from "../../../parity/lib/judges.mjs";
import { speakerOf } from "../../../parity/lib/realtime-providers.mjs";
import { WebSocketServer } from "../../../parity/lib/realtime-stage.mjs";
import { lastNameIn, numberOf } from "./chance.mjs";

/** A picture of one pixel, filled up to a multiple of three bytes. A name behind it does no harm. */
const PIXEL = Buffer.concat([
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	),
	Buffer.alloc(2),
]);
const pictureOf = (name) =>
	Buffer.concat([PIXEL, Buffer.from(name)]).toString("base64");

/** Collects what an answer of the comparison writes to its `res`. */
async function collect(answer, call) {
	const chunks = [];
	const collected = { status: 200, headers: {}, body: Buffer.alloc(0) };
	const res = {
		destroyed: false,
		socket: { destroy: () => (res.destroyed = true) },
		destroy: () => (res.destroyed = true),
		writeHead: (status, headers = {}) => {
			collected.status = status;
			collected.headers = { ...headers };
		},
		write: (chunk, done) => {
			chunks.push(Buffer.from(chunk));
			(typeof done === "function" ? done : () => {})();
			return true;
		},
		end: (chunk) => chunk && chunks.push(Buffer.from(chunk)),
	};
	await answer({ ...call, res, record: { body: call.body } });
	collected.body = Buffer.concat(chunks);
	delete collected.headers["content-length"];
	return res.destroyed ? null : collected;
}

const VIDEO = /\/v1\/videos\/q(\d{9})(\/content)?$/;

/** What a healthy provider says. */
function goodAnswer(call, { chance, int, pick }) {
	const { req, json, target, text, name } = call;
	const [path] = req.url.split("?");
	if (target.host === "oauth2.googleapis.com") {
		return accessToken;
	}
	if (path.startsWith("/mcp-usage/") || path.startsWith("/v1/usage")) {
		return reply(Object.values(usageAnswers)[0]);
	}
	const video = VIDEO.exec(path);
	if (video?.[2]) {
		return reply(Buffer.alloc(12 * (1 + int(60_000)), `<q${video[1]}>`), {
			headers: { "content-type": "video/mp4" },
		});
	}
	if (video) {
		return reply({
			id: `q${video[1]}`,
			object: "video",
			status: "completed",
			progress: 100,
		});
	}
	if (req.method === "GET") {
		return reply(Buffer.from(pictureOf("")), {
			headers: { "content-type": "image/png" },
		});
	}
	if (path.endsWith("/moderations") && name) {
		const flagged = text.includes("classify:harmful");
		return reply({
			id: `modr-${name}`,
			model: "omni-moderation-latest",
			results: [
				{
					flagged,
					categories: { violence: flagged },
					category_scores: { violence: 0.4 },
				},
			],
		});
	}
	const verdict = !path.endsWith("/systemone") && judge(call);
	if (verdict) {
		return verdict;
	}
	if (/\/(?:systemone|decide)$|\/decisions/.test(path)) {
		const names = Object.keys(json.questions ?? { urgent: {} });
		return reply({
			model: `jev ${name}`,
			answers: Object.fromEntries(
				names.map((key) => [
					key,
					{
						type: "choice",
						choice: name,
						probabilities: { [name]: 1 },
						confidence: 1,
					},
				]),
			),
			usage: { input_tokens: 12, output_tokens: 3 },
		});
	}
	if (/\/embeddings$|:embedContent$|:batchEmbedContents$/.test(path)) {
		const values = [numberOf(name || "<q0>") + 0.5, -0.25, 1e-7];
		return reply({
			object: "list",
			data: []
				.concat(json.input ?? "")
				.map((_, index) => ({ object: "embedding", index, embedding: values })),
			embedding: { values },
			model: "upstream-name",
			usage: { prompt_tokens: 8, total_tokens: 8 },
		});
	}
	if (/\/images\/(?:generations|edits)$/.test(path)) {
		const usage = { input_tokens: 40, output_tokens: 1100, total_tokens: 1140 };
		const b64_json = pictureOf(name);
		if (json.stream || text.includes('name="stream"')) {
			const event = {
				type: "image_generation.completed",
				b64_json,
				created_at: 1,
				usage,
			};
			return reply(
				`event: image_generation.completed\ndata: ${JSON.stringify(event)}\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		}
		return reply({ created: 1, data: [{ b64_json }], usage });
	}
	if (/\/audio\/speech$/.test(path)) {
		const sound = Buffer.alloc(12 * (1 + int(4000)), name || "sound");
		if (json.stream_format !== "sse") {
			return reply(sound, { headers: { "content-type": "audio/mpeg" } });
		}
		const events = Array.from({ length: 1 + int(6) }, () => ({
			type: "speech.audio.delta",
			audio: sound.subarray(0, 600).toString("base64"),
		}));
		events.push({
			type: "speech.audio.done",
			usage: { input_tokens: 14, output_tokens: 101, total_tokens: 115 },
		});
		return reply(
			events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	}
	if (/\/audio\/transcriptions$/.test(path)) {
		return reply({
			text: ` Hello ${name}. `,
			language: "English",
			duration: 7.25,
		});
	}
	if (/\/ocr$/.test(path)) {
		return reply({
			pages: [
				{ index: 0, markdown: `# ${name}`, images: [], dimensions: null },
			],
			model: "upstream-name",
			usage_info: { pages_processed: 3, doc_size_bytes: null },
		});
	}
	if (/rerank/i.test(path)) {
		return reply({ id: name, scores: [0.1, 0.9, 0.5], input_tokens: 23 });
	}
	if (/\/search$/.test(path)) {
		return reply({
			id: "s-1",
			results: [
				{
					title: name,
					url: "https://example.com",
					snippet: "b",
					text: "b",
					date: null,
				},
			],
			server_time: null,
		});
	}
	if (/\/video/.test(path)) {
		return reply({
			id: "meta-1",
			object: "video",
			status: "queued",
			created_at: 1_760_000_000,
		});
	}
	const searches =
		text.includes("search:") &&
		/"web_search"/.test(text) &&
		!/"(?:tool|tool_result|function_call_output)"/.test(text);
	const words = Array.from({ length: int(40) }, () =>
		pick([
			"Zürich ",
			"☀️ ",
			"line\nbreak ",
			'quote " ',
			"\\ ",
			"x".repeat(700),
			"\u2028",
			"\u0000",
		]),
	);
	return speak({
		text: [name, ...words],
		...(chance(0.2) && { reasoning: ["Let me ", "think. "] }),
		...(searches && {
			tools: [{ id: "s1", name: "web_search", input: { query: name } }],
		}),
		...((path.includes("image") || chance(0.05)) && {
			images: [{ data: pictureOf(name), type: "image/png" }],
		}),
	});
}

/** Puts something else in one place of a JSON value. */
function bend(value, chance) {
	const { int, pick } = chance;
	const places = [];
	const walk = (node) => {
		for (const key of node && typeof node === "object"
			? Object.keys(node)
			: []) {
			places.push([node, key]);
			walk(node[key]);
		}
	};
	walk(value);
	if (places.length) {
		const [node, key] = places[int(places.length)];
		if (chance.chance(0.2)) {
			delete node[key];
		} else {
			node[key] = pick([
				null,
				{},
				[],
				"",
				"x",
				-1,
				1e300,
				0.75,
				true,
				[null],
				{ a: null },
				"9".repeat(400),
				[[[]]],
				2 ** 53,
			]);
		}
	}
	return value;
}
const NOTHING_LIKE_IT = [
	"",
	"null",
	"[]",
	"{",
	"3",
	'{"choices":[]}',
	'{"error":{"message":"x"}}',
	'{"error":"x"}',
	"\u0000",
	"<html><title>Bad gateway</title></html>",
	"[".repeat(3000),
	`{"a":${"9".repeat(500)}}`,
	Buffer.from([0xff, 0xfe, 0x00]),
];
const STRANGE_LINES = [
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
	'data: {"type":"response.failed"}\n\n',
	"retry: 4\n\n",
	"\xff\xfe",
];
function spoil(body, isEvents, chance) {
	const text = body.toString("utf8");
	if (!isEvents) {
		if (chance.chance(0.4)) {
			return Buffer.from(chance.pick(NOTHING_LIKE_IT));
		}
		try {
			return Buffer.from(JSON.stringify(bend(JSON.parse(text), chance)));
		} catch {
			return body.subarray(0, chance.int(body.length + 1));
		}
	}
	const events = text.split("\n\n");
	const at = chance.int(events.length);
	const line = /^(.*data: ?)(\{.*)$/s.exec(events[at]);
	if (line && chance.chance(0.6)) {
		try {
			events[at] = line[1] + JSON.stringify(bend(JSON.parse(line[2]), chance));
		} catch {
			events[at] = line[1];
		}
	} else {
		events.splice(at, 0, chance.pick(STRANGE_LINES).trimEnd());
	}
	return Buffer.from(events.join("\n\n"));
}

function chunked(buffer, { chance, int }) {
	const out = [];
	const most = chance(0.3) ? 40 : 6000;
	for (let at = 0; at < buffer.length;) {
		const part = buffer.subarray(at, at + 1 + int(most));
		out.push(
			Buffer.from(
				`${part.length.toString(16)}${chance(0.02) ? ";ext=1" : ""}\r\n`,
			),
			part,
			Buffer.from("\r\n"),
		);
		at += part.length;
	}
	out.push(Buffer.from("0\r\n\r\n"));
	return Buffer.concat(out);
}

const ODD_ANSWERS = [
	"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 2\r\n\r\n{}",
	"HTTP/1.1 503 Service Unavailable\r\nretry-after: 1\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 429 Too Many Requests\r\nretry-after: nonsense\r\ncontent-length: 0\r\n\r\n",
	'HTTP/1.1 401 Unauthorized\r\ncontent-length: 27\r\n\r\n{"error":{"message":"no"}} ',
	'HTTP/1.1 400 Bad Request\r\ncontent-length: 27\r\n\r\n{"error":{"message":"no"}} ',
	"HTTP/1.1 302 Found\r\nlocation: /\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 307 Temporary Redirect\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 304 Not Modified\r\n\r\n",
	"HTTP/1.1 204 No Content\r\n\r\n",
	"HTTP/1.1 205 Reset Content\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 101 Switching Protocols\r\n\r\n",
	"HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 451 No\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 599 Odd\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 999 Odder\r\ncontent-length: 0\r\n\r\n",
	"HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 5\r\n\r\nhello",
	"HTTP/1.1 200 OK\r\ncontent-encoding: br\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
];
const NO_ANSWERS = [
	"",
	"garbage\r\n\r\n",
	"HTTP/9.9 200 OK\r\n\r\n",
	"HTTP/1.1 200 OK\r\ncontent-length: -1\r\n\r\n",
	"HTTP/1.1 200 OK\r\ncontent-length: 99999999999999999999\r\n\r\n",
	"HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 6\r\n\r\nhello",
	"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\nFFFFFFFFFFFFFFFFF\r\n",
	`HTTP/1.1 200 OK\r\nx: ${"y".repeat(90_000)}\r\n\r\n`,
	`HTTP/1.1 200 OK\r\n${"a: b\r\n".repeat(3000)}\r\n`,
];

/** The bytes of one answer, and what happens to the connection after them. */
function wireOf(answer, chance, isAwaited) {
	const { rnd, int, pick } = chance;
	const mood = rnd();
	if (answer === null || mood < 0.02) {
		return {
			bytes: Buffer.from(pick(NO_ANSWERS)),
			then: isAwaited ? "close" : pick(["close", "reset"]),
		};
	}
	if (mood < 0.06) {
		return { bytes: Buffer.from(pick(ODD_ANSWERS)), then: "keep" };
	}
	const type = answer.headers["content-type"] ?? "";
	const isEvents = type.includes("event-stream");
	const body = chance.chance(0.08)
		? spoil(answer.body, isEvents, chance)
		: answer.body;
	const lines = Object.entries(answer.headers).map(
		([key, value]) => `${key}: ${value}\r\n`,
	);
	const head = (more) =>
		Buffer.from(
			`${chance.chance(0.02) ? "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nlink: a\r\n\r\n" : ""}HTTP/1.1 ${answer.status} OK\r\n${lines.join("")}x-request-id: ${chance.chance(0.05) ? "é".repeat(5) : "up"}\r\n${more}\r\n`,
		);
	const isBroken = chance.chance(0.03);
	const framing = pick(["chunked", "chunked", "length", "close"]);
	let bytes;
	let then = "keep";
	if (framing === "chunked") {
		const framed = chunked(body, chance);
		bytes = Buffer.concat([
			head("transfer-encoding: chunked\r\n"),
			isBroken
				? Buffer.concat([framed.subarray(0, 40), Buffer.from("ZZ\r\n")])
				: framed,
		]);
	} else if (framing === "length") {
		bytes = Buffer.concat([
			head(`content-length: ${body.length + (isBroken ? 10 : 0)}\r\n`),
			body,
		]);
	} else {
		bytes = Buffer.concat([head("connection: close\r\n"), body]);
		then = "close";
	}
	if (isBroken) {
		then = pick(["close", "hang"]);
	}
	if (chance.chance(0.05)) {
		// Always short of something: after a whole answer the gateway keeps the connection, and that is no silence.
		bytes = bytes.subarray(0, int(bytes.length));
		then = pick(["close", "reset", "hang"]);
	}
	if (isAwaited && then !== "keep") {
		// Both gateways would wait 25 minutes for the rest of a video, five for that of a job, and one for a verdict on a
		// picture. A reset that gets lost, as on a busy macOS, is the same.
		then = "close";
	}
	return { bytes, then, isSlow: isEvents && chance.chance(0.12) };
}

/** Reads one request from the front of what a gateway has sent. None while it is not all there. */
function requestIn(buffered) {
	const end = buffered.indexOf("\r\n\r\n");
	if (end < 0) {
		return undefined;
	}
	const [first, ...lines] = buffered
		.subarray(0, end)
		.toString("latin1")
		.split("\r\n");
	const headers = {};
	for (const line of lines) {
		const colon = line.indexOf(":");
		headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
	}
	const [method, address] = first.split(" ");
	const absolute = /^(https?):\/\/([^/?]+)(.*)$/is.exec(address);
	const target = absolute
		? { scheme: absolute[1], host: absolute[2], path: absolute[3] || "/" }
		: { scheme: "http", host: headers.host ?? "", path: address };
	let at = end + 4;
	let body;
	if (/chunked/i.test(headers["transfer-encoding"] ?? "")) {
		const parts = [];
		for (;;) {
			const line = buffered.indexOf("\r\n", at);
			if (line < 0) {
				return undefined;
			}
			const size = Number.parseInt(
				buffered.subarray(at, line).toString("latin1"),
				16,
			);
			if (buffered.length < line + 2 + size + 2) {
				return undefined;
			}
			parts.push(buffered.subarray(line + 2, line + 2 + size));
			at = line + 2 + size + 2;
			if (size === 0) {
				break;
			}
		}
		body = Buffer.concat(parts);
	} else {
		const length = Number(headers["content-length"] ?? 0);
		if (buffered.length < at + length) {
			return undefined;
		}
		body = buffered.subarray(at, at + length);
		at += length;
	}
	return {
		method,
		headers,
		target,
		body,
		isUpgrade: headers.upgrade !== undefined,
		rest: buffered.subarray(at),
	};
}

const sessions = new WebSocketServer({ noServer: true });
/** One realtime session of a provider that talks, talks rubbish, falls silent or goes. */
function talk(socket, request, chance, count) {
	const { method, headers, target, rest } = request;
	const { int, pick } = chance;
	if (chance.chance(0.12)) {
		socket.end(
			pick([
				"HTTP/1.1 401 No\r\ncontent-length: 2\r\n\r\nno",
				"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
				"HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\nsec-websocket-accept: abc\r\n\r\n",
				"",
				"garbage\r\n\r\n",
			]),
		);
		return;
	}
	const url = `${target.scheme}://${target.host}${target.path}`;
	sessions.handleUpgrade({ method, headers, url }, socket, rest, (link) => {
		count("provider's sessions");
		const speaker = speakerOf(url);
		const state = {
			item: { leavesOpen: false },
			isXai: url.includes("grok"),
			open: 1,
		};
		let name = "";
		const say = (event) => {
			if (link.readyState !== 1) {
				return;
			}
			const text = JSON.stringify(
				chance.chance(0.03) ? bend(event, chance) : event,
			);
			link.send(name ? text.replaceAll('"Hel"', `"${name}"`) : text);
			if (chance.chance(0.02)) {
				link.send(
					pick(["", "null", "{", "[]", '{"type":7}', Buffer.from([1, 2, 255])]),
				);
			}
			if (chance.chance(0.01)) {
				pick([
					() => link.terminate(),
					() => socket.resetAndDestroy(),
					() => link.close(4000 + int(100), "odd"),
					() => socket.write(Buffer.from([0xff, 0xff, 0x00, 0x12])),
					() =>
						socket.write(
							Buffer.from([
								0x81, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
							]),
						),
					() => link.ping("x".repeat(125)),
				])();
			}
		};
		link.on("error", () => {});
		link.on("message", (data) => {
			const text = data.toString();
			name = lastNameIn(text) || name;
			let event;
			try {
				event = JSON.parse(text);
				speaker.answer(event, say, state);
			} catch {
				count("provider was told rubbish");
			}
		});
		for (const event of speaker.greeting ?? []) {
			say(event);
		}
	});
}

/** Starts the provider. `counters` tells how many exchanges a gateway has open, and how many sessions. */
export async function startProvider(
	port,
	chance,
	count,
	{ isHealthy = false } = {},
) {
	const { int, pick } = chance;
	const open = new Map();
	/** What became of the questions with a name, for whoever got no answer. */
	const told = new Map();
	const said = (name, from) =>
		(told.get(name) ?? [])
			.filter(({ at }) => at >= from)
			.map(({ at, what }) => `${at - from} ms later said ${what}`)
			.slice(0, 5)
			.join(", ") || "was not asked";
	const serve = (socket) => {
		let chunks = [];
		let held = 0;
		let needed = 0;
		let isBusy = false;
		socket.on("error", () => {});
		socket.on("close", () => open.delete(socket));
		// A gateway that ends its half is done with the exchange.
		socket.on("end", () => socket.end());
		const send = async (bytes, isSlow) => {
			for (let at = 0; at < bytes.length && !socket.destroyed;) {
				const n = isSlow
					? 1 + int(400)
					: chance.chance(0.5)
						? bytes.length
						: 1 + int(Math.max(900, bytes.length / 8));
				if (!socket.write(bytes.subarray(at, at + n))) {
					await Promise.race([
						new Promise((done) => socket.once("drain", done)),
						sleep(400),
					]);
				}
				at += n;
				if (isSlow || chance.chance(0.3)) {
					await sleep(int(isSlow ? 250 : 12));
				}
			}
		};
		const next = async () => {
			if (isBusy || held < needed) {
				return;
			}
			const buffered = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
			chunks = [buffered];
			const request = requestIn(buffered);
			if (!request) {
				const length = /\r\ncontent-length: (\d+)/i.exec(
					buffered.subarray(0, 8192).toString("latin1"),
				);
				needed = length
					? buffered.indexOf("\r\n\r\n") + 4 + Number(length[1])
					: 0;
				return;
			}
			needed = 0;
			chunks = [request.rest];
			held = request.rest.length;
			if (request.isUpgrade) {
				socket.removeAllListeners("data");
				socket.removeAllListeners("end");
				talk(socket, request, chance, count);
				return;
			}
			isBusy = true;
			const text = request.body.toString("latin1").includes("\u0000")
				? request.body.toString("latin1")
				: request.body.toString("utf8");
			let json = {};
			try {
				json = JSON.parse(text) ?? {};
			} catch {
				// A form, or nothing.
			}
			const { target, body, method, headers } = request;
			const call = {
				req: { method, url: target.path, headers },
				json,
				target,
				body,
				text,
				name: lastNameIn(text),
			};
			open.set(socket, `${method} ${target.host}${target.path} ${call.name}`);
			count("provider asked");
			if (!isHealthy && chance.chance(0.3)) {
				await sleep(int(chance.chance(0.05) ? 6000 : 40));
			}
			let answer;
			try {
				answer = await collect(goodAnswer(call, chance), call);
			} catch (error) {
				count(
					`provider has no answer: ${method} ${target.host}${target.path.replace(/\d{5,}/g, "N").slice(0, 60)}: ${error.message}`,
				);
				answer = null;
			}
			if (isHealthy) {
				const lines = Object.entries(answer.headers).map(
					([key, value]) => `${key}: ${value}\r\n`,
				);
				socket.write(
					Buffer.concat([
						Buffer.from(
							`HTTP/1.1 ${answer.status} OK\r\n${lines.join("")}content-length: ${answer.body.length}\r\n\r\n`,
						),
						answer.body,
					]),
				);
				open.delete(socket);
				isBusy = false;
				next();
				return;
			}
			const { bytes, then, isSlow } = wireOf(
				answer,
				chance,
				target.path.includes("/video") ||
					(target.path.endsWith("/moderations") && !call.name),
			);
			const named = VIDEO.exec(target.path)
				? `<${VIDEO.exec(target.path)[0].split("/")[3]}>`
				: call.name;
			const what = `${bytes.length} bytes, then ${then}: ${JSON.stringify(bytes.subarray(0, 200).toString("latin1"))}`;
			told.set(named, [...(told.get(named) ?? []), { at: Date.now(), what }]);
			await send(bytes, isSlow);
			if (then === "keep" && chance.chance(0.01)) {
				// Nobody asked for this one.
				socket.write("HTTP/1.1 200 OK\r\ncontent-length: 1\r\n\r\nx");
				socket.end();
			}
			if (then === "close") {
				socket.end();
			}
			if (then === "reset") {
				socket.resetAndDestroy();
			}
			if (then === "hang") {
				return;
			}
			open.delete(socket);
			isBusy = false;
			if (then === "keep") {
				next();
			}
		};
		socket.on("data", (data) => {
			chunks.push(data);
			held += data.length;
			next();
		});
	};
	// TypeScript is made to send what is meant for https two ports below, see `preload.mjs`.
	for (const at of [port, port - 2]) {
		const server = net.createServer({ allowHalfOpen: true }, serve);
		await new Promise((done) => server.listen(at, "127.0.0.1", 1024, done));
	}
	return { open, said };
}
