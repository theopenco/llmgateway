// HTTP as clients rarely write it, sent as raw bytes and compared as raw bytes: cases of process.mjs (`http-…`).
// golden/http/heads.mjs has what Node.js reads out of the bytes; here it is what the whole gateway answers.
import net from "node:net";
import { gunzipSync } from "node:zlib";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends `parts` as Latin-1, numbers are pauses in milliseconds, and collects the answer until nothing came for `quiet`
 * milliseconds or the connection is over. With `half` the client says that it sends no more.
 */
export const raw = (port, parts, { quiet = 1_200, half = false } = {}) =>
	new Promise((resolve) => {
		const got = [];
		const began = performance.now();
		const socket = net.connect({
			port,
			host: "127.0.0.1",
			allowHalfOpen: true,
		});
		let timer;
		const done = (how) => {
			clearTimeout(timer);
			socket.destroy();
			resolve({
				how,
				bytes: Buffer.concat(got),
				ms: performance.now() - began,
			});
		};
		const arm = () => {
			clearTimeout(timer);
			// Most requests are followed by one to /livez. Hardly anything comes behind its answer.
			const last = got.at(-1)?.toString("latin1") ?? "";
			const isLast = last.endsWith('{"status":"ok"}');
			// Who is refused before the body is there is hung up on: by TypeScript after half a second, by Blood when it next looks, once a second.
			const isEarly = /^HTTP\/1\.1 (?:401|413)/m.test(last);
			timer = setTimeout(
				() => done("open"),
				isLast
					? Math.max(200, quiet - 1_000)
					: isEarly
						? Math.max(4_000, quiet)
						: quiet,
			);
		};
		socket.on("connect", async () => {
			arm();
			for (const part of [parts].flat()) {
				if (typeof part === "number") {
					await pause(part);
				} else {
					socket.write(Buffer.from(part, "latin1"));
				}
			}
			if (half) {
				socket.end();
			}
			arm();
		});
		socket.on("data", (data) => {
			got.push(data);
			arm();
		});
		socket.on("end", () => done("closed"));
		socket.on("error", (error) =>
			done(
				error.code === "ECONNRESET" || error.code === "EPIPE"
					? "closed"
					: error.code,
			),
		);
	});

/** Cuts what came into its answers: heads as they are, bodies without their chunks. */
function answersIn(bytes) {
	const text = bytes.toString("latin1");
	const out = [];
	let at = 0;
	while (at < text.length) {
		const end = text.indexOf("\r\n\r\n", at);
		if (!text.startsWith("HTTP/1.1 ", at) || end === -1) {
			out.push(`rest: ${text.slice(at)}`);
			break;
		}
		const head = text.slice(at, end);
		at = end + 4;
		let body = "";
		const length = /^content-length: (\d+)$/im.exec(head)?.[1];
		if (/^HTTP\/1\.1 1/.test(head)) {
			body = "";
		} else if (/^transfer-encoding: chunked$/im.test(head)) {
			for (;;) {
				const line = text.indexOf("\r\n", at);
				const size =
					line === -1 ? Number.NaN : Number.parseInt(text.slice(at, line), 16);
				if (Number.isNaN(size)) {
					body += " <cut off>";
					at = text.length;
					break;
				}
				body += text.slice(line + 2, line + 2 + size);
				at = line + 2 + size + 2;
				if (size === 0) {
					break;
				}
			}
		} else if (length !== undefined && !text.startsWith("HTTP/1.1 ", at)) {
			body = text.slice(at, at + Number(length));
			at += Number(length);
		} else if (length === undefined && !text.startsWith("HTTP/1.1 ", at)) {
			body = text.slice(at);
			at = text.length;
		}
		if (/^content-encoding: gzip$/im.test(head)) {
			body = gunzipSync(Buffer.from(body, "latin1")).toString("latin1");
		}
		out.push(`${head}\r\n\r\n${body}`);
	}
	return out;
}

/** What differs from one answer to the next anyway. */
const tidy = (text) =>
	text
		.replace(
			/^(date|x-trace-id|x-cloud-trace-context|(?:x-)?ratelimit-[a-z-]*(?:remaining|reset)[a-z-]*): .*$/gim,
			"$1: …",
		)
		.replace(/^(ratelimit: .*;r=)\d+;t=\d+$/gim, "$1…")
		.replace(/^(x-request-id: )[A-Za-z0-9]{40}$/gim, "$1…")
		.replace(
			/"(logId|log_id|requestId|request_id|id|item_id)":"(?!c1")[^"]*"/g,
			'"$1":"…"',
		)
		.replace(/"(created|created_at|completed_at|expires_at)":\d+/g, '"$1":0')
		.replaceAll("\r\n", "⏎")
		.replaceAll("\n", "↵");

const show = ({ how, bytes }, most = 700) => {
	const all = answersIn(bytes).map(tidy);
	return `${how} ${all.map((one) => (one.length > most ? `${one.slice(0, most)}… ${one.length}` : one)).join(" ┃ ")}`;
};

/** The same body with more blanks than a small one may have. */
const LARGE = (body) => `${" ".repeat(200_000)}${body}`;

/** The requests of all groups: `token` is a key that works. */
function requests(token) {
	const MODEL = "openai/gpt-4o-mini";
	const chat = (more = {}) =>
		JSON.stringify({
			model: MODEL,
			messages: [{ role: "user", content: "pieces 2 5" }],
			...more,
		});
	const head = (line, lines, body = "") =>
		`${line}\r\nHost: g.test\r\nx-forwarded-for: 203.0.113.7\r\nauthorization: Bearer ${token}\r\n${lines.map((one) => `${one}\r\n`).join("")}\r\n${body}`;
	const JSON_TYPE = "content-type: application/json";
	const post = (
		path,
		body,
		{ version = "1.1", lines = [], length = true, method = "POST" } = {},
	) =>
		head(
			`${method} ${path} HTTP/${version}`,
			[
				JSON_TYPE,
				...lines,
				...(length ? [`content-length: ${body.length}`] : []),
			],
			body,
		);
	const get = (path, { version = "1.1", lines = [], method = "GET" } = {}) =>
		head(`${method} ${path} HTTP/${version}`, lines);
	const chunks = (body) =>
		`${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;
	/** One request for each way an answer is made: the reactor, the desk, a ride, the ferry. */
	const WAYS = {
		chat: ["/v1/chat/completions", chat()],
		stream: ["/v1/chat/completions", chat({ stream: true })],
		message: ["/v1/messages", chat({ max_tokens: 9 })],
		"message stream": ["/v1/messages", chat({ max_tokens: 9, stream: true })],
		response: [
			"/v1/responses",
			JSON.stringify({ model: MODEL, input: "pieces 2 5" }),
		],
		"response stream": [
			"/v1/responses",
			JSON.stringify({ model: MODEL, input: "pieces 2 5", stream: true }),
		],
		embedding: [
			"/v1/embeddings",
			JSON.stringify({ model: "openai/text-embedding-3-small", input: "x" }),
		],
		speech: [
			"/v1/audio/speech",
			JSON.stringify({ model: "openai/tts-1", input: "x", voice: "alloy" }),
		],
		refusal: ["/v1/chat/completions", chat({ model: "openai/nope" })],
		"refusal of the desk": [
			"/v1/embeddings",
			JSON.stringify({ model: "openai/nope", input: "x" }),
		],
		"unknown path": ["/v1/nope", "{}"],
	};
	const PAGES = [
		"/",
		"/livez",
		"/v1/key",
		"/v1/models",
		"/nope",
		"/health/deep",
	];
	const next = get("/livez");
	return { MODEL, chat, head, post, get, chunks, WAYS, PAGES, next, JSON_TYPE };
}

/** `[name, parts, options]` of each group. */
const GROUPS = {
	/** Clients that speak HTTP/1.0 or older. */
	old: ({ post, get, WAYS, PAGES, next, chunks }) => {
		const all = [];
		for (const [name, [path, body]] of Object.entries(WAYS)) {
			for (const [how, lines] of [
				["", []],
				[" that stays", ["connection: keep-alive"]],
			]) {
				all.push([
					`${name}${how}`,
					post(path, body, { version: "1.0", lines }),
				]);
			}
			all.push([
				`${name} that stays, then another`,
				post(path, body, {
					version: "1.0",
					lines: ["connection: Keep-Alive"],
				}) + next,
			]);
			all.push([
				`${name}, then another`,
				post(path, body, { version: "1.0" }) + next,
			]);
			all.push([
				`${name}, the last one of HTTP/1.1`,
				post(path, body, { lines: ["connection: close"] }),
			]);
			// Many clients send the head by itself.
			all.push([
				`${name}, the head first`,
				[
					post(path, body, { version: "1.0" }).slice(0, -body.length),
					50,
					body.slice(0, 20),
					50,
					body.slice(20),
				],
			]);
			all.push([
				`${name}, the last one of HTTP/1.1, the head first`,
				[
					post(path, body, { lines: ["connection: close"] }).slice(
						0,
						-body.length,
					),
					50,
					body.slice(0, 20),
					50,
					body.slice(20),
				],
			]);
		}
		for (const path of PAGES) {
			for (const method of ["GET", "HEAD", "OPTIONS"]) {
				all.push([`${method} ${path}`, get(path, { version: "1.0", method })]);
				all.push([
					`${method} ${path} that stays`,
					get(path, {
						version: "1.0",
						method,
						lines: ["connection: keep-alive"],
					}),
				]);
			}
		}
		const [path, body] = WAYS.chat;
		all.push(
			[
				"no Host",
				get("/livez", { version: "1.0" }).replace("Host: g.test\r\n", ""),
			],
			[
				"no Host at the desk",
				get("/v1/key", { version: "1.0" }).replace("Host: g.test\r\n", ""),
			],
			[
				"no Host that stays",
				get("/v1/key", {
					version: "1.0",
					lines: ["connection: keep-alive"],
				}).replace("Host: g.test\r\n", ""),
			],
			[
				"no Host, a chat",
				post(path, body, { version: "1.0" }).replace("Host: g.test\r\n", ""),
			],
			[
				"no Host in an absolute address",
				get("http://x.test/v1/key", { version: "1.0" }).replace(
					"Host: g.test\r\n",
					"",
				),
			],
			[
				"expects",
				post(path, body, { version: "1.0", lines: ["expect: 100-continue"] }),
			],
			[
				"expects something else",
				post(path, body, { version: "1.0", lines: ["expect: x"] }),
			],
			[
				"chunks",
				post(path, chunks(body), {
					version: "1.0",
					length: false,
					lines: ["transfer-encoding: chunked"],
				}),
			],
			["HTTP/2.0", post(path, body, { version: "2.0" })],
			["HTTP/0.9", post(path, body, { version: "0.9" })],
			["no version", get("/livez").replace(" HTTP/1.1", "")],
			["no version, no Host", "GET /livez\r\n\r\n"],
			["no version at the desk", get("/v1/key").replace(" HTTP/1.1", "")],
		);
		return all;
	},
	/** `Expect`. */
	expect: ({ post, get, WAYS, next, chunks }) => {
		const all = [];
		for (const name of [
			"chat",
			"stream",
			"embedding",
			"refusal of the desk",
			"unknown path",
		]) {
			const [path, body] = WAYS[name];
			const expects = (value, more = []) =>
				post(path, body, { lines: [`expect: ${value}`, ...more] });
			const cut = (text) => [text.slice(0, -body.length), 150, body];
			all.push(
				[`${name}`, cut(expects("100-continue"))],
				[`${name}, all at once`, expects("100-continue") + next],
				[
					`${name} in chunks`,
					[
						post(path, "", {
							length: false,
							lines: ["expect: 100-continue", "transfer-encoding: chunked"],
						}),
						150,
						chunks(body) + next,
					],
				],
				[
					`${name} without a body`,
					post(path, "", { lines: ["expect: 100-continue"] }) + next,
				],
				[
					`${name} without a key`,
					[
						cut(expects("100-continue"))[0].replace(/authorization.*\r\n/, ""),
						150,
						body,
					],
				],
				[
					`${name} without a type`,
					[
						cut(expects("100-continue"))[0].replace(/content-type.*\r\n/, ""),
						150,
						body,
					],
				],
				[
					`${name}, too large`,
					[
						post(path, "", {
							length: false,
							lines: ["expect: 100-continue", "content-length: 200000000"],
						}),
					],
				],
				[
					`${name}, large without a key`,
					[
						post(path, "", {
							length: false,
							lines: ["expect: 100-continue", "content-length: 90000"],
						}).replace(/authorization.*\r\n/, ""),
					],
				],
				[`${name}, something else`, expects("200-ok") + next],
				[
					`${name}, something else, the body later`,
					[...cut(expects("200-ok")), next],
				],
				[
					`${name}, something else, the last one`,
					expects("x", ["connection: close"]) + next,
				],
				[`${name}, nothing`, expects("") + next],
				[`${name}, two things`, expects("x, 100-continue") + next],
				[`${name} twice`, expects("x", ["Expect: 100-Continue"]) + next],
			);
		}
		all.push(
			["GET", get("/v1/key", { lines: ["expect: 100-continue"] }) + next],
			["GET, something else", get("/v1/key", { lines: ["expect: x"] }) + next],
			[
				"HEAD, something else",
				get("/v1/key", { method: "HEAD", lines: ["expect: x"] }) + next,
			],
			["livez", get("/livez", { lines: ["expect: 100-continue"] }) + next],
			["livez, something else", get("/livez", { lines: ["expect: x"] }) + next],
		);
		return all;
	},
	/** Upgrades nobody has asked this process to take. */
	upgrade: ({ post, get, WAYS, next, chunks }) => {
		const all = [];
		const H2C = [
			"connection: upgrade, http2-settings",
			"upgrade: h2c",
			"http2-settings: AAMAAABkAARAAAAAAAIAAAAA",
		];
		const WS = [
			"connection: Upgrade",
			"upgrade: websocket",
			"sec-websocket-version: 13",
			"sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
		];
		for (const [kind, lines] of Object.entries({ h2c: H2C, websocket: WS })) {
			for (const name of ["chat", "stream", "embedding", "unknown path"]) {
				const [path, body] = WAYS[name];
				all.push(
					[`${kind} ${name}`, post(path, body, { lines })],
					[`${kind} ${name}, then another`, post(path, body, { lines }) + next],
					[
						`${kind} ${name}, then another later`,
						[post(path, body, { lines }), 400, next],
					],
					[
						`${kind} ${name} in pieces`,
						[
							post(path, body, { lines }).slice(0, -5),
							100,
							body.slice(-5),
							400,
							next,
						],
					],
					[
						`${kind} ${name} in chunks`,
						post(path, chunks(body), {
							length: false,
							lines: [...lines, "transfer-encoding: chunked"],
						}) + next,
					],
				);
			}
			for (const path of [
				"/",
				"/livez",
				"/v1/key",
				"/nope",
				"/v1/realtime?model=openai/gpt-realtime",
				"/v1/chat/completions",
			]) {
				all.push(
					[`${kind} GET ${path}`, [get(path, { lines }) + next, 300, next]],
					[
						`${kind} GET ${path} HTTP/1.0`,
						get(path, { version: "1.0", lines }),
					],
				);
			}
			all.push([
				`${kind} close`,
				get("/v1/key", {
					lines: [...lines.slice(1), "connection: upgrade, close"],
				}) + next,
			]);
			all.push([
				`${kind} without connection`,
				get("/v1/key", { lines: lines.slice(1) }) + next,
			]);
			all.push([
				`${kind} garbage behind it`,
				get("/v1/key", { lines }) + "\x00\x01",
			]);
		}
		all.push(["CONNECT", get("g.test:443", { method: "CONNECT" }) + next]);
		all.push([
			"CONNECT with a path",
			get("/v1/key", { method: "CONNECT" }) + next,
		]);
		return all;
	},
	/** What stands in heads. */
	heads: ({ post, get, head, WAYS, PAGES, next, JSON_TYPE }) => {
		const all = [];
		for (const name of ["chat", "embedding", "refusal of the desk"]) {
			const [path, body] = WAYS[name];
			const one = (lines) => post(path, body, { lines });
			all.push(
				[`${name}, x-request-id above 127`, one(["x-request-id: caf\xe9\xff"])],
				[`${name}, x-request-id in UTF-8`, one(["x-request-id: caf\xc3\xa9"])],
				[
					`${name}, x-request-id twice`,
					one(["x-request-id: a", "x-request-id: b"]),
				],
				[`${name}, x-request-id empty`, one(["x-request-id:"])],
				[
					`${name}, x-request-id long`,
					one([`x-request-id: ${"\xe9".repeat(400)}`]),
				],
				[`${name}, origin above 127`, one(["origin: https://\xe9.test"])],
				[`${name}, source above 127`, one(["x-source: caf\xe9.test"])],
				[`${name}, user agent above 127`, one(["user-agent: caf\xe9"])],
				[
					`${name}, custom above 127`,
					one(["x-llmgateway-a: \xe9", "x-llmgateway-a: b", "X-LLMGateway-B:"]),
				],
				[`${name}, two types`, one(["content-type: text/plain"])],
				[`${name}, two keys`, one(["authorization: Bearer x"])],
				[
					`${name}, a key above 127`,
					one([]).replace(/Bearer .*\r\n/, "Bearer caf\xe9\r\n"),
				],
				[`${name}, an empty key`, one([]).replace(/Bearer .*\r\n/, "\r\n")],
				[
					`${name}, blanks around the key`,
					one([]).replace(
						/authorization: (.*)\r\n/,
						"authorization: \t $1 \t \r\n",
					),
				],
				[`${name}, x-api-key beside it`, one(["x-api-key: x"])],
				[`${name}, an empty type`, one([]).replace(JSON_TYPE, "content-type:")],
				[
					`${name}, two trace contexts`,
					one([
						"traceparent: x",
						"traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
					]),
				],
				[`${name}, two addresses`, one(["x-forwarded-for: 198.51.100.7"])],
				[`${name}, two Hosts`, one(["Host: other.test"])],
				[
					`${name}, an empty Host first`,
					one(["Host: g.test"]).replace("Host: g.test", "Host:"),
				],
				[`${name}, an empty Host`, one([]).replace("Host: g.test", "Host:")],
				[
					`${name}, an odd Host`,
					one([]).replace("Host: g.test", "Host: g test"),
				],
				[
					`${name}, a Host above 127`,
					one([]).replace("Host: g.test", "Host: caf\xe9"),
				],
				[
					`${name}, a Host with a port`,
					one([]).replace("Host: g.test", "Host: g.test:0"),
				],
				[
					`${name}, a Host of brackets`,
					one([]).replace("Host: g.test", "Host: [::1]:80"),
				],
				[`${name}, no Host`, one([]).replace("Host: g.test\r\n", "") + next],
				[
					`${name}, 990 headers`,
					one(Array.from({ length: 990 }, (_, i) => `a${i}: b`)) + next,
				],
				[
					`${name}, 1001 headers`,
					one(Array.from({ length: 1001 }, (_, i) => `a${i}: b`)) + next,
				],
				[
					`${name}, a head of 16,000 bytes`,
					one([`x-a: ${"a".repeat(15_700)}`]) + next,
				],
				[
					`${name}, a head that is too long`,
					one([`x-a: ${"a".repeat(16_400)}`]) + next,
				],
				[`${name}, 30,000 blanks`, one([`x-a: ${" ".repeat(30_000)}b`]) + next],
				[`${name}, folded`, one(["x-a: b\r\n c"]) + next],
				[`${name}, a control sign`, one(["x-a: b\x01"]) + next],
				[`${name}, an odd name`, one(["x(a: b"]) + next],
				[
					`${name}, two spaces`,
					one([]).replace(" ", "  ").replace(" HTTP", "   HTTP") + next,
				],
				[`${name}, line ends before it`, `\r\n\r\n${one([])}\r\n\r\n${next}`],
				[`${name}, bare line ends`, one([]).replaceAll("\r\n", "\n") + next],
				[
					`${name}, only one`,
					one([]).replace("Host: g.test\r\n", "Host: g.test\n") + next,
				],
			);
			for (const address of [
				...[
					"PATH?",
					"PATH?a",
					"PATH#a",
					"PATH?#",
					"/PATH",
					"PATH/",
					"/v1/../PATH",
					"/.PATH",
					"/./PATH",
					"/%2e%2ePATH",
					"http://other.testPATH",
					"https://other.testPATH",
					"HTTP://other.testPATH",
				],
				...[
					"ftp://other.testPATH",
					"http://PATH",
					"http://u:p@other.testPATH",
					"http://other.test:99999PATH",
					"*",
					"PATH%",
					"PATH%zz",
					"PATH%00",
					"PATH?a=%00",
					"PATH\\",
					"PATH?\\",
					'PATH"',
					"PATH{}",
					"PATH|",
					"PATH\xe9",
					"PATH?\xe9",
					"?",
				],
			]) {
				all.push([
					`${name} at ${address}`,
					post(address.replace("PATH", path), body) + next,
				]);
			}
			for (const method of "GET HEAD PUT DELETE PATCH OPTIONS TRACE QUERY PROPFIND M-SEARCH SOURCE BREW post DESCRIBE".split(
				" ",
			)) {
				all.push(
					[`${method} ${name}`, get(path, { method }) + next],
					[
						`${method} ${name} with a body`,
						post(path, body, { method }) + next,
					],
				);
			}
		}
		for (const path of [
			...PAGES,
			"/v1/files/file-1",
			"/v1/realtime",
			"/mcp",
			"/docs",
			"/openapi.json",
			"/metrics",
			"/v1/videos/x",
			"/v1/credits",
		]) {
			for (const method of [
				"HEAD",
				"OPTIONS",
				"TRACE",
				"PUT",
				"PROPFIND",
				"GET",
			]) {
				all.push([`${method} ${path}`, get(path, { method }) + next]);
			}
		}
		all.push(
			["an address that is too long", get(`/${"a".repeat(16_400)}`) + next],
			["an address that never ends", `GET /${"a".repeat(16_400)}`],
			["a long address", get(`/${"a".repeat(16_000)}`) + next],
			[
				"OPTIONS with an origin",
				get("/v1/key", {
					method: "OPTIONS",
					lines: [
						"origin: https://a.test",
						"access-control-request-method: POST",
					],
				}) + next,
			],
			["OPTIONS *", head("OPTIONS * HTTP/1.1", []) + next],
			["TLS", "\x16\x03\x01\x02\x00\x01\x00"],
			["HTTP/2", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"],
			["RTSP", get("/livez").replace("HTTP/1.1", "RTSP/1.1") + next],
			["HTTP/1.2", get("/livez", { version: "1.2" }) + next],
			["nothing but line ends", ["\r\n\r\n", 100, next]],
		);
		return all.map(([what, parts]) => [
			what,
			typeof parts === "string" && parts.endsWith("}") && !parts.endsWith(next)
				? parts + next
				: parts,
		]);
	},
	/** Where bodies end. */
	bodies: ({ post, WAYS, next, chunks, get }) => {
		const all = [];
		for (const name of ["chat", "embedding", "unknown path"]) {
			const [path, body] = WAYS[name];
			const n = body.length;
			const one = (lines, text = body) =>
				post(path, text, { length: false, lines }) + next;
			const inChunks = (text) => one(["transfer-encoding: chunked"], text);
			const size = n.toString(16);
			all.push(
				...[
					[
						"two equal lengths",
						[`content-length: ${n}`, `content-length: ${n}`],
					],
					["two lengths", [`content-length: ${n}`, `content-length: ${n + 1}`]],
					["a list", [`content-length: ${n}, ${n}`]],
				].map(([what, lines]) => [`${name}, ${what}`, one(lines)]),
				...[
					["a plus", `+${n}`],
					["zeros", `000${n}`],
					["blanks", `  ${n}\t `],
					["2^64 - 1", "18446744073709551615"],
					["2^63", "9223372036854775808"],
					["more", "99999999999999999999"],
					["nothing", ""],
				].map(([what, value]) => [
					`${name}, length with ${what}`,
					one([`content-length: ${value}`]),
				]),
				...[
					"gzip, chunked",
					"chunked, gzip",
					"chunked, chunked",
					"identity",
					"gzip",
					"CHUNKED",
					"chunked ",
					"chunked\t",
					"",
				].map((coding) => [
					`${name}, coding ${JSON.stringify(coding)}`,
					one([`transfer-encoding: ${coding}`], chunks(body)),
				]),
				[
					`${name}, both`,
					one(
						[`content-length: ${n}`, "transfer-encoding: chunked"],
						chunks(body),
					),
				],
				[
					`${name}, chunked twice`,
					one(
						["transfer-encoding: chunked", "transfer-encoding: chunked"],
						chunks(body),
					),
				],
				[
					`${name}, gzip and chunked`,
					one(
						["transfer-encoding: gzip", "transfer-encoding: chunked"],
						chunks(body),
					),
				],
				[
					`${name}, extras`,
					inChunks(`${size};a=b;c="d;e"\r\n${body}\r\n0;x\r\n\r\n`),
				],
				[`${name}, bad extras`, inChunks(`${size}; a\r\n${body}\r\n0\r\n\r\n`)],
				[
					`${name}, long extras`,
					inChunks(`${size};${"a".repeat(17_000)}\r\n${body}\r\n0\r\n\r\n`),
				],
				[
					`${name}, a size with a blank`,
					inChunks(`${size} \r\n${body}\r\n0\r\n\r\n`),
				],
				[`${name}, a size that is none`, inChunks(`x\r\n${body}\r\n0\r\n\r\n`)],
				[
					`${name}, a size of 2^64 - 1`,
					inChunks(`ffffffffffffffff\r\n${body}\r\n0\r\n\r\n`),
				],
				[
					`${name}, a size beyond`,
					inChunks(`10000000000000000\r\n${body}\r\n0\r\n\r\n`),
				],
				[`${name}, bare line ends`, inChunks(`${size}\n${body}\n0\n\n`)],
				[`${name}, more than said`, inChunks(`2\r\n${body}\r\n0\r\n\r\n`)],
				[
					`${name}, trailers`,
					inChunks(`${size}\r\n${body}\r\n0\r\nx-t: 1\r\n\r\n`),
				],
				[
					`${name}, a length behind it`,
					inChunks(`${size}\r\n${body}\r\n0\r\ncontent-length: 5\r\n\r\n`),
				],
				[
					`${name}, bad trailers`,
					inChunks(`${size}\r\n${body}\r\n0\r\nx t\r\n\r\n`),
				],
				[
					`${name}, long trailers`,
					inChunks(
						`${size}\r\n${body}\r\n0\r\nx-t: ${"a".repeat(17_000)}\r\n\r\n`,
					),
				],
				[
					`${name}, a bad chunk later`,
					[
						one(["transfer-encoding: chunked"], `${size}\r\n${body}`).slice(
							0,
							-next.length,
						),
						200,
						"x",
					],
				],
				[
					`${name}, the last one, then another`,
					one([`content-length: ${n}`, "connection: close"]),
				],
				[
					`${name}, the last one, then line ends`,
					one([`content-length: ${n}`, "connection: close"]).slice(
						0,
						-next.length,
					) + "\r\n\r\n",
				],
				[
					`${name}, the last one by another name`,
					one([`content-length: ${n}`, "proxy-connection: close"]),
				],
				[
					`${name}, connection names the length`,
					one([`content-length: ${n}`, "connection: content-length"]),
				],
				[
					`${name}, in pieces`,
					[
						...(post(path, body) + next)
							.match(/[^]{1,90}/g)
							.flatMap((part) => [part, 5]),
					],
				],
				[
					`${name}, in chunks and pieces`,
					[
						...one(["transfer-encoding: chunked"], chunks(body))
							.match(/[^]{1,70}/g)
							.flatMap((part) => [part, 5]),
					],
				],
				[
					`${name}, the last one in chunks and pieces`,
					[
						...one(
							["transfer-encoding: chunked", "connection: close"],
							chunks(body),
						)
							.slice(0, -next.length)
							.match(/[^]{1,70}/g)
							.flatMap((part) => [part, 5]),
					],
				],
				[
					`${name}, a large last one in chunks`,
					[
						one(
							["transfer-encoding: chunked", "connection: close"],
							chunks(LARGE(body)).slice(0, -5),
						).slice(0, -next.length),
						100,
						"0\r\n\r\n",
					],
				],
				[
					`${name}, a large last one`,
					[
						one(
							[`content-length: ${LARGE(body).length}`, "connection: close"],
							LARGE(body).slice(0, -5),
						).slice(0, -next.length),
						100,
						LARGE(body).slice(-5),
					],
				],
				[
					`${name}, no more after half a head`,
					post(path, body).slice(0, 60),
					{ half: true },
				],
				[
					`${name}, no more after half a body`,
					post(path, body).slice(0, -5),
					{ half: true },
				],
				[
					`${name}, no more after half a chunk`,
					one(["transfer-encoding: chunked"], chunks(body)).slice(
						0,
						-next.length - 12,
					),
					{ half: true },
				],
			);
			if (name !== "unknown path") {
				// What is answered at once is a race between the answer and the end for TypeScript.
				all.push([
					`${name}, no more after it`,
					post(path, body),
					{ half: true },
				]);
			}
		}
		all.push(
			["GET with a body", post("/v1/key", "abcd", { method: "GET" }) + next],
			[
				"GET with chunks",
				post("/v1/key", chunks("abcd"), {
					method: "GET",
					length: false,
					lines: ["transfer-encoding: chunked"],
				}) + next,
			],
			[
				"GET with bad chunks",
				post("/v1/key", "x\r\n", {
					method: "GET",
					length: false,
					lines: ["transfer-encoding: chunked"],
				}) + next,
			],
			[
				"GET with a body that does not end",
				[
					post("/v1/key", "ab", {
						method: "GET",
						length: false,
						lines: ["content-length: 4"],
					}),
					300,
					`cd${next}`,
				],
			],
			[
				"five in one packet",
				next.repeat(2) + get("/v1/key") + get("/nope") + next,
			],
			[
				"chats in one packet",
				post(...WAYS.chat) +
					post(...WAYS.stream) +
					post(...WAYS.embedding) +
					post(...WAYS.chat),
			],
			["nothing at all", [], { half: true }],
		);
		// While others have left TypeScript with a body that broke off, there is no room for a chat that waits for ever.
		const waits = ([what]) => Number(what.endsWith("a size of 2^64 - 1"));
		return all.sort((a, b) => waits(b) - waits(a));
	},
};

/**
 * So many requests wait for their answer at the same time: fewer than the organization may have, since TypeScript counts
 * one whose body never ends until long after its client is gone.
 */
const AT_ONCE = 3;

/** The cases of process.mjs, which gives the port and keys of several organizations, who take turns. */
export function httpCases(port, tokens) {
	const cases = {};
	const each = tokens.map(requests);
	const [all] = each;
	const run =
		(name) =>
		async ({ see }) => {
			const only = process.env.HTTP_ONLY;
			const groups = each.map((of) => GROUPS[name](of));
			const left = groups[0]
				.map((_, i) => groups[i % groups.length][i])
				.filter(([what]) => !only || what.includes(only))
				.map(([what, parts, options], i) => ({ what, parts, options, i }));
			const said = [];
			const work = async () => {
				for (let one = left.shift(); one; one = left.shift()) {
					said[one.i] =
						`${one.what}: ${show(await raw(port, one.parts, one.options), Number(process.env.WIDE ?? 700))}`;
				}
			};
			await Promise.all(Array.from({ length: AT_ONCE }, work));
			said.forEach(see);
		};
	for (const name of Object.keys(GROUPS)) {
		cases[`http-${name}`] = { run: run(name) };
	}
	/** Clients that never finish. `limits` says for each how many seconds it has; Node.js looks every 30. */
	const wait = async (see, limits) => {
		const said = await Promise.all(
			limits.map(async ([what, parts, limit, grace = 32]) => {
				const answer = await raw(port, parts, {
					quiet: (limit + grace + 5) * 1_000,
				});
				const seconds = answer.ms / 1_000;
				const isInTime = seconds >= limit - 0.5 && seconds <= limit + grace;
				return `${what}: ${isInTime ? "in time" : `after ${seconds.toFixed(1)} s`} ${show(answer)}`;
			}),
		);
		said.forEach(see);
	};
	const [chatPath, chatBody] = all.WAYS.chat;
	const [deskPath, deskBody] = all.WAYS.embedding;
	cases["http-slow"] = {
		// A head has five seconds more than an unused connection.
		env: { KEEP_ALIVE_TIMEOUT_S: "2" },
		run: async ({ see }) => {
			const slowly = (text) => [...text].flatMap((c) => [c, 1_000]);
			await wait(see, [
				["says nothing", [], 7],
				["only line ends", ["\r\n\r\n"], 7],
				["half a line", ["GET /li"], 7],
				["half a head", [all.next.slice(0, -2)], 7],
				[
					"a byte a second",
					slowly("GET /livez HTTP/1.1\r\nHost: g.test\r\nx-a: bbbbbbbbbbbb"),
					7,
				],
				["half a head after an answer", [`${all.next}GET /li`], 3, 3],
				["nothing after an answer", [all.next], 3, 3],
				["nothing after an answer of the desk", [all.get("/v1/key")], 3, 3],
				["nothing after a chat", [all.post(chatPath, chatBody)], 3, 4],
				["line ends after an answer", [`${all.next}\r\n`], 3, 3],
			]);
		},
	};
	cases["http-slower"] = {
		env: { KEEP_ALIVE_TIMEOUT_S: "2" },
		run: async ({ see }) => {
			if (!process.env.HTTP_LONG) {
				see("not without HTTP_LONG, it takes ten minutes");
				return;
			}
			await wait(see, [
				["half a chat", [all.post(chatPath, chatBody).slice(0, -5)], 300],
				[
					"half a body for the desk",
					[all.post(deskPath, deskBody).slice(0, -5)],
					300,
				],
				[
					"half a chunk",
					[
						all
							.post(chatPath, all.chunks(chatBody), {
								length: false,
								lines: ["transfer-encoding: chunked"],
							})
							.slice(0, -20),
					],
					300,
				],
			]);
		},
	};
	/** With these settings a head has the 300 seconds of Node.js, and the whole request five more. */
	cases["http-slowest"] = {
		env: { KEEP_ALIVE_TIMEOUT_S: "340" },
		run: async ({ see }) => {
			if (!process.env.HTTP_LONG) {
				see("not without HTTP_LONG, it takes ten minutes");
				return;
			}
			await wait(see, [
				["half a head", [all.next.slice(0, -2)], 300],
				["half a chat", [all.post(chatPath, chatBody).slice(0, -5)], 345],
				[
					"half a body for the desk",
					[all.post(deskPath, deskBody).slice(0, -5)],
					345,
				],
			]);
		},
	};
	cases["http-upgrade-inline"] = {
		env: { REALTIME_INLINE: "true" },
		run: run("upgrade"),
	};
	return cases;
}
