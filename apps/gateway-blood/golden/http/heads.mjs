// What the HTTP server of Node.js makes of the bytes of a request: heads, framing, bodies in chunks, and the answers it
// gives itself. Writes [bytes, what happened] pairs, bytes as Latin-1, for src/heads_tests.blood. `text*n` between U+E000
// and U+E001 stands for n times that text. FULL=1 keeps every byte.
//   node golden/http/heads.mjs <out.json>          with the Node.js that production runs
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Duplex } from "node:stream";

let seen;
const server = createServer((req, res) => {
	const one = {
		req,
		keeps: res.shouldKeepAlive,
		parts: [],
		isWhole: false,
	};
	seen.push(one);
	req.on("data", (part) => one.parts.push(part));
	req.on("end", () => (one.isWhole = true));
	req.on("error", () => {});
});
server.keepAliveTimeout = 620_000;
server.headersTimeout = 625_000;

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** Says in one line what became of the first request in `input`. */
async function ask(input) {
	seen = [];
	const out = [];
	const socket = new Duplex({
		read() {},
		write(part, _, done) {
			out.push(part);
			done();
		},
	});
	socket.setTimeout = () => socket;
	socket.setNoDelay = () => socket;
	socket.setKeepAlive = () => socket;
	socket.on("error", () => {});
	server.emit("connection", socket);
	socket.push(Buffer.from(input, "latin1"));
	for (let i = 0; i < 4; i++) {
		await turn();
	}
	const said = Buffer.concat(out)
		.toString("latin1")
		.replace(/^Date: .*\r\n/m, "");
	const isGone = socket.destroyed;
	socket.destroy();
	const goes = said.startsWith("HTTP/1.1 100 Continue\r\n\r\n");
	const status = /^HTTP\/1\.1 (\d+)/.exec(goes ? said.slice(25) : said)?.[1];
	const [first] = seen;
	if (!first) {
		if (status) {
			return `refused ${status}${said.includes("Transfer-Encoding") ? " by the server" : ""}`;
		}
		return isGone ? "hung up" : "more";
	}
	const { req, keeps, parts, isWhole } = first;
	const body = Buffer.concat(parts).toString("latin1");
	const lines = [];
	for (let i = 0; i < req.rawHeaders.length; i += 2) {
		lines.push(`${req.rawHeaders[i]}=${req.rawHeaders[i + 1]}`);
	}
	const headers =
		lines.length > 40 ? `${lines.length} headers` : lines.join("|");
	const end = isWhole ? "whole" : status ? `broken ${status}` : "more";
	return `${req.method} ${req.url} ${req.httpVersion}${keeps ? " keeps" : ""}${goes ? " waits" : ""} [${headers}] ${end} ${body.length > 100 ? body.length : body}${seen.length > 1 ? " and another" : ""}${isWhole && status ? ` then ${status}` : ""}`;
}

const cases = new Set();
const add = (...inputs) => {
	for (const input of inputs) {
		cases.add(input);
	}
};
const NEXT = "GET /next HTTP/1.1\r\nHost: a\r\n\r\n";
const head = (line, ...lines) =>
	`${[line, ...lines].map((one) => `${one}\r\n`).join("")}\r\n`;
const POST = "POST /a HTTP/1.1";
const HOST = "Host: a";

// Every byte in every place that has a meaning.
const every = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i));
const places = new Map();
const probe = (c, ...inputs) => {
	for (const [place, input] of inputs.entries()) {
		places.set(input, [place, c]);
	}
	add(...inputs);
};
for (const c of every) {
	probe(
		c,
		`${c}${head("GET /a HTTP/1.1", HOST)}`,
		head(`G${c}T /a HTTP/1.1`, HOST),
		head(`GET${c}/a HTTP/1.1`, HOST),
		head(`GET ${c} HTTP/1.1`, HOST),
		head(`GET /${c}b HTTP/1.1`, HOST),
		head(`GET /b?${c}c HTTP/1.1`, HOST),
		head(`GET /b#${c}c HTTP/1.1`, HOST),
		head(`GET http${c}//g/b HTTP/1.1`, HOST),
		head(`GET http://g${c}h/b HTTP/1.1`, HOST),
		head(`GET /a${c}HTTP/1.1`, HOST),
		head(`GET /a HTTP/1.${c}`, HOST),
		head(`GET /a HTTP/${c}.1`, HOST),
		head(`GET /a HTTP/1.1${c}`, HOST),
		`GET /a HTTP/1.1\r${c}Host: a\r\n\r\n`,
		head("GET /a HTTP/1.1", HOST, `x${c}y: 1`),
		head("GET /a HTTP/1.1", HOST, `${c}x: 1`),
		head("GET /a HTTP/1.1", HOST, `x${c}`),
		head("GET /a HTTP/1.1", HOST, `x:${c}y`),
		head("GET /a HTTP/1.1", HOST, `x: a${c}b`),
		head("GET /a HTTP/1.1", HOST, `x: a${c}`),
		`GET /a HTTP/1.1\r\nHost: a\r${c}\r\n\r\n`,
		`GET /a HTTP/1.1\r\nHost: a\r\n\r${c}`,
		head(POST, HOST, `Content-Length: 1${c}`) + "xyz",
		head(POST, HOST, `Content-Length:${c}1`) + "xyz",
		head(POST, HOST, `Transfer-Encoding: chunked${c}`) + "1\r\nx\r\n0\r\n\r\n",
		head(POST, HOST, `Transfer-Encoding: ${c}chunked`) + "1\r\nx\r\n0\r\n\r\n",
		head(POST, HOST, `Connection: close${c}`),
		head(POST, HOST, `Connection: ${c}close`),
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1${c}\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}${c}1\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;${c}\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a${c}b\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a=${c}\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a=b${c}c\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a="${c}"\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a="b"${c}\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a="\\${c}"\r\nx\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r${c}x\r\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx${c}\n0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx\r${c}0\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx\r\n0\r\n${c}\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx\r\n0\r\na${c}b: c\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx\r\n0\r\na: ${c}\r\n\r\n`,
		`${head(POST, HOST, "Transfer-Encoding: chunked")}1\r\nx\r\n0\r\n\r${c}`,
		head("GET /a HTTP/1.1", `Host:${c}`),
	);
}

const METHODS =
	"GET HEAD POST PUT DELETE PATCH OPTIONS CONNECT TRACE QUERY COPY LOCK MKCOL MOVE PROPFIND PROPPATCH SEARCH UNLOCK BIND REBIND UNBIND ACL REPORT MKACTIVITY CHECKOUT MERGE M-SEARCH NOTIFY SUBSCRIBE UNSUBSCRIBE PURGE MKCALENDAR LINK UNLINK SOURCE PRI DESCRIBE ANNOUNCE SETUP PLAY PAUSE TEARDOWN GET_PARAMETER SET_PARAMETER REDIRECT RECORD FLUSH BREW get Post GETT GE POS P".split(
		" ",
	);
const TARGETS =
	"/ * a a:1 a:443 [::1]:443 http://a http://a/ http://a/b?c#d http://a?b HTTP://a/b https://u:p@a/b http:// http:/a http:a ws://a/b ftp://a/b http://[::1]/b http://a@b@c/d http://a:b/c //a /a//b /../a /a?b?c /a#b#c ? # a/b a.b/c x://y http://a%/b /%".split(
		" ",
	);
for (const method of METHODS) {
	add(
		head(`${method} /a HTTP/1.1`, HOST) + NEXT,
		head(`${method} /a HTTP/1.1`, HOST, "Content-Length: 2") + "xy" + NEXT,
		head(`${method} /a HTTP/1.1`, HOST, "Transfer-Encoding: chunked") +
			"1\r\nx\r\n0\r\n\r\n" +
			NEXT,
		head(`${method} a:443 HTTP/1.1`, HOST),
		head(`${method} * HTTP/1.1`, HOST),
		`${method}`,
		`${method} `,
		`${method}\r\n`,
	);
}
for (const target of TARGETS) {
	for (const method of ["GET", "OPTIONS", "CONNECT"]) {
		add(
			head(`${method} ${target} HTTP/1.1`, HOST),
			head(`${method} ${target} HTTP/1.0`),
			`${method} ${target}\r\n\r\n`,
			`${method} ${target}`,
		);
	}
}
for (const version of "HTTP/0.9 HTTP/1.0 HTTP/1.1 HTTP/1.2 HTTP/1.9 HTTP/2.0 HTTP/2 HTTP/1 HTTP/11.1 HTTP/1.10 http/1.1 HTTPS/1.1 RTSP/1.0 RTSP/1.1 ICE/1.0 HTTP/ HTTP H".split(
	" ",
)) {
	const isKnown = /^(HTTP\/1\.1|HTTP\/0\.9|RTSP\/1\.0|ICE\/1\.0)$/.test(
		version,
	);
	for (const method of isKnown
		? METHODS
		: ["GET", "POST", "SOURCE", "PLAY", "OPTIONS", "CONNECT", "PRI"]) {
		add(head(`${method} /a ${version}`, HOST) + NEXT);
	}
}
add(
	head("GET  /a HTTP/1.1", HOST),
	head("GET   /a   HTTP/1.1", HOST),
	head("GET /a HTTP/1.1 ", HOST),
	head("GET\t/a HTTP/1.1", HOST),
	head("GET /a", HOST),
	"GET /a\r\n",
	"\r\n\r\n\n\r" + head("GET /a HTTP/1.1", HOST),
	"\n",
	"",
	"\r",
	`GET /a HTTP/1.1\nHost: a\n\n`,
	`GET /a HTTP/1.1\r\nHost: a\n\r\n`,
	`GET /a HTTP/1.1\r\nHost: a\r\n\n`,
	`GET /a HTTP/1.1\r\n\r\n`,
	`GET /a HTTP/1.0\r\n\r\n`,
	`POST /a HTTP/1.1\r\n\r\n`,
);

// Headers that work together.
const CONNECTIONS = [
	null,
	"close",
	"keep-alive",
	"Close",
	"KEEP-ALIVE",
	"upgrade",
	"Upgrade, keep-alive",
	"close, keep-alive",
	"keep-alive, close",
	"closed",
	"close ",
	"clos",
	"x, close",
	"x,close,y",
	"close x",
	"x close",
	"content-length",
	"host",
	",",
	"",
	"close,",
	",close",
	"upgrades",
	"te, trailers",
	"(",
	"clo se",
	"keep-alive;q=1",
];
const FRAMES = [
	[[], ""],
	[["Content-Length: 2"], "xy"],
	[["Content-Length: 0"], ""],
	[["Transfer-Encoding: chunked"], "1\r\nx\r\n0\r\n\r\n"],
];
for (const version of ["1.0", "1.1"]) {
	for (const connection of CONNECTIONS) {
		for (const name of ["Connection", "Proxy-Connection"]) {
			for (const upgrade of [[], ["Upgrade: websocket"]]) {
				for (const [lines, body] of name === "Connection" &&
				/^(null|close|upgrade)$/.test(connection)
					? FRAMES
					: FRAMES.slice(0, 1)) {
					add(
						head(
							`POST /a HTTP/${version}`,
							HOST,
							...(connection === null ? [] : [`${name}: ${connection}`]),
							...upgrade,
							...lines,
						) +
							body +
							NEXT,
					);
				}
			}
		}
	}
	for (const upgrade of ["h2c", "", "websocket", "\x80"]) {
		for (const method of ["GET", "POST", "CONNECT", "HEAD"]) {
			for (const [lines, body] of FRAMES) {
				add(
					head(
						`${method} /a HTTP/${version}`,
						HOST,
						"Connection: Upgrade",
						`Upgrade: ${upgrade}`,
						...lines,
					) +
						body +
						NEXT,
				);
			}
		}
	}
	for (const expect of [
		"100-continue",
		"100-Continue",
		" 100-continue ",
		"100-continue, x",
		"x, 100-continue",
		"x100-continue",
		"100-continuex",
		"200-ok",
		"",
		"100",
	]) {
		add(
			head(`POST /a HTTP/${version}`, HOST, `Expect: ${expect}`),
			head(
				`POST /a HTTP/${version}`,
				HOST,
				`Expect: ${expect}`,
				"Content-Length: 1",
			) + "x",
			head(`GET /a HTTP/${version}`, `Expect: ${expect}`),
		);
	}
	add(
		head(
			`POST /a HTTP/${version}`,
			HOST,
			"Expect: 100-continue",
			"Expect: 100-continue",
		),
		head(`POST /a HTTP/${version}`, HOST, "Expect: x", "Expect: 100-continue"),
		head(`POST /a HTTP/${version}`, HOST, "Host: b"),
		head(`POST /a HTTP/${version}`, "Host:", "Host: b"),
		head(`POST /a HTTP/${version}`, "Host:"),
	);
	const CODINGS = [
		"chunked",
		"gzip, chunked",
		"chunked, gzip",
		"chunked, chunked",
		"identity",
		"xchunked",
		"chunkedx",
		"CHUNKED",
		"chunked,",
		",chunked",
		"chunked;q=1",
		"gzip",
		"",
		"gzip;a=b, chunked",
		"gzip chunked",
		"chunked chunked",
		"chunked\t",
		"\tchunked",
	];
	for (const coding of CODINGS) {
		for (const method of version === "1.1" ? ["GET", "POST"] : ["POST"]) {
			const line = `${method} /a HTTP/${version}`;
			const chunks = "1\r\nx\r\n0\r\n\r\n";
			const te = `Transfer-Encoding: ${coding}`;
			add(
				head(line, HOST, te) + chunks + NEXT,
				head(line, HOST, te, "Content-Length: 11") + chunks,
				head(line, HOST, "Content-Length: 11", te) + chunks,
				head(line, HOST, te, "Transfer-Encoding: chunked") + chunks,
				head(line, HOST, "Transfer-Encoding: chunked", te) + chunks,
				head(line, HOST, "Transfer-Encoding: gzip", te) + chunks,
			);
		}
	}
	for (const length of [
		"0",
		"00",
		"3",
		"003",
		"+3",
		"-3",
		"0x3",
		"3 ",
		" 3",
		"3, 3",
		"3 3",
		"3,",
		"",
		"3.0",
		"3x",
		"18446744073709551615",
		"18446744073709551616",
		"18446744073709551609",
		"9223372036854775807",
		"9223372036854775808",
		"1844674407370955161500",
		"9007199254740993",
	]) {
		for (const method of version === "1.1" ? ["GET", "POST"] : ["POST"]) {
			add(
				head(
					`${method} /a HTTP/${version}`,
					HOST,
					`Content-Length: ${length}`,
				) +
					"xyz" +
					NEXT,
				head(
					`${method} /a HTTP/${version}`,
					HOST,
					`Content-Length: ${length}`,
					`content-length: ${length}`,
				) + "xyz",
			);
		}
	}
}

// Chunks.
const chunked = (text) => head(POST, HOST, "Transfer-Encoding: chunked") + text;
for (const text of [
	"",
	"1",
	"1\r",
	"1\r\n",
	"1\r\nx",
	"1\r\nx\r",
	"1\r\nx\r\n",
	"1\r\nx\r\n0",
	"1\r\nx\r\n0\r\n",
	"1\r\nx\r\n0\r\n\r",
	"0\r\n\r\n",
	"00\r\n\r\n",
	"01\r\nx\r\n0\r\n\r\n",
	"0000000000000000001\r\nx\r\n0\r\n\r\n",
	"A\r\n0123456789\r\n0\r\n\r\n",
	"a\r\n0123456789\r\n0\r\n\r\n",
	"\r\nx\r\n0\r\n\r\n",
	"ffffffffffffffff\r\nx",
	"fffffffffffffffff\r\nx",
	"10000000000000000\r\nx",
	"7fffffffffffffff\r\nx",
	"0x1\r\nx\r\n0\r\n\r\n",
	"1 \r\nx\r\n0\r\n\r\n",
	"1 ;a\r\nx\r\n0\r\n\r\n",
	"1; a\r\nx\r\n0\r\n\r\n",
	"1;\r\nx\r\n0\r\n\r\n",
	"1;;\r\nx\r\n0\r\n\r\n",
	'1;a;b=c;d="e;f";g\r\nx\r\n0\r\n\r\n',
	'1;a="b\r\nx\r\n0\r\n\r\n',
	'1;a="b\\"c"\r\nx\r\n0\r\n\r\n',
	"1;=\r\nx\r\n0\r\n\r\n",
	"1;=a\r\nx\r\n0\r\n\r\n",
	"1;==a\r\nx\r\n0\r\n\r\n",
	"1;=a=b\r\nx\r\n0\r\n\r\n",
	"1;=;a\r\nx\r\n0\r\n\r\n",
	'1;="a"\r\nx\r\n0\r\n\r\n',
	'1;a="b"c\r\nx\r\n0\r\n\r\n',
	"1;a;b=c\r\nx\r\n0\r\n\r\n",
	"1;a=\r\nx\r\n0\r\n\r\n",
	"1;a==b\r\nx\r\n0\r\n\r\n",
	"1\nx\n0\n\n",
	"1\r\nx\n0\r\n\r\n",
	"1\r\nxy\r\n0\r\n\r\n",
	"2\r\nx\r\n0\r\n\r\n",
	"0;a=b\r\n\r\n",
	"0\r\na: b\r\n\r\n",
	"0\r\na: b\r\nc: d\r\n\r\n",
	"0\r\na: b",
	"0\r\na b: c\r\n\r\n",
	"0\r\na\r\n\r\n",
	"0\r\n: a\r\n\r\n",
	"0\r\na : b\r\n\r\n",
	"0\r\na: b\r\n c\r\n\r\n",
	"0\r\ncontent-length: 5\r\n\r\n",
	"0\r\ncontent-length: x\r\n\r\n",
	"0\r\ntransfer-encoding: gzip\r\n\r\n",
	"0\r\ntransfer-encoding: chunked\r\n\r\n",
	"0\r\nhost: b\r\n\r\n",
	"0\r\nupgrade: b\r\nconnection: upgrade\r\n\r\n",
]) {
	add(chunked(text));
}
for (const n of [16_000, 16_300, 16_383, 16_384, 16_385, 17_000]) {
	add(
		chunked(`1;${"a".repeat(n)}\r\nx\r\n0\r\n\r\n`),
		chunked(`1;a=${"a".repeat(n - 2)}\r\nx\r\n0\r\n\r\n`),
		chunked(
			`1;${"a".repeat(n / 2)}\r\nx\r\n1;${"a".repeat(n - n / 2)}\r\nx\r\n0\r\n\r\n`,
		),
		chunked(`1\r\nx\r\n0\r\na: ${"a".repeat(n - 1)}\r\n\r\n`),
		chunked(`1\r\nx\r\n0\r\n${"a: b\r\n".repeat(n / 2)}\r\n`),
	);
}

// Heads that are long: what counts are the address, the names and the values.
for (const n of [16_380, 16_382, 16_383, 16_384, 16_385, 16_386, 17_000]) {
	add(
		head(`GET /${"a".repeat(n - 1)} HTTP/1.1`, HOST),
		head(`GET /${"a".repeat(n - 6)} HTTP/1.1`, HOST),
		head("GET /a HTTP/1.1", HOST, `x: ${"a".repeat(n - 8)}`),
		head("GET /a HTTP/1.1", HOST, `x: ${"a".repeat(n - 9)}`),
		head("GET /a HTTP/1.1", HOST, `x: ${"a".repeat(n)}`),
		head("GET /a HTTP/1.1", HOST, `${"x".repeat(n - 8)}: a`),
		head("GET /a HTTP/1.1", HOST, `x:${" ".repeat(n)}a`),
		head("GET /a HTTP/1.1", HOST, `x: a${" ".repeat(n - 9)}`),
		head("GET /a HTTP/1.1", HOST, `x: a${" ".repeat(n - 8)}`),
		`GET /a HTTP/1.1\r\nHost: a\r\nx: ${"a".repeat(n - 8)}`,
		`GET /${"a".repeat(n - 1)}`,
	);
}
for (const n of [31, 32, 33, 63, 64, 65, 1000, 1001, 1999, 2000, 2001, 3500]) {
	add(
		head("GET /a HTTP/1.1", HOST, ...Array(n - 1).fill("a:")),
		head("GET /a HTTP/1.1", ...Array(n - 1).fill("a:b"), HOST),
	);
}
add(
	`${"\r\n".repeat(20_000)}${head("GET /a HTTP/1.1", HOST)}`,
	head(`GET ${" ".repeat(20_000)}/a HTTP/1.1`, HOST),
);

// A request that ends at every byte.
for (const whole of [
	head("GET /a?b HTTP/1.1", HOST, "x: y "),
	`${head(POST, HOST, "Transfer-Encoding: chunked")}1;a="b"\r\nx\r\n0\r\nc: d\r\n\r\n`,
]) {
	for (let i = 0; i <= whole.length; i++) {
		add(whole.slice(0, i));
	}
}

add(
	"GET /a\nHost: a\r\n\r\n",
	"GET /a\r\nHost: a\r\n\r\n",
	`GET /a\r\nHost: a\r\nConnection: keep-alive\r\n\r\n${NEXT}`,
	"GET /a \r\n\r\n",
	"GET http://a@@b/ HTTP/1.1\r\nHost: a\r\n\r\n",
	"GET ab",
	"GET ab:",
	"GET ab:/",
	"GET ab:x",
	"GET ab1",
	"GET /a HTTP/1.1\r\nHost: a\r\nx: y\r\n z\r\n\r\n",
	"GET /a HTTP/1.1\r\nHost: a\r\nx:\r\n z\r\n\r\n",
	"GET /a HTTP/1.1\r\nHost: a\r\nx: \t y \t \r\n\r\n",
	"GET /a HTTP/1.1\r\nHost: a\r\nHost: b\r\nhost : c\r\n\r\n",
	"GET /a HTTP/1.1\r\nx: y\r\n\r\nz",
	"CONNECT /a HTTP/1.1\r\n\r\n",
	"CONNECT /a HTTP/1.1\r\nHost: a\r\n",
	"POST /a HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n",
	"POST /a HTTP/1.1\r\nHost: a\r\nExpect: x\r\nTransfer-Encoding: gzip\r\n\r\n",
	`POST /a HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n\r\n\n${NEXT}`,
	"POST /a HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n\r\n\n",
	"POST /a HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 1\r\n\r\nxy",
);
for (const n of [997, 998, 999, 1000, 1001]) {
	add(
		chunked(`1\r\nx\r\n0\r\n${"a:b\r\n".repeat(n)}\r\n`),
		head("GET /a HTTP/1.1", HOST, ...Array(n).fill("a:b")),
	);
}

const asked = new Map();
for (const input of cases) {
	asked.set(input, await ask(input));
}
// Of the bytes that do the same in one place the first and the last are enough.
const kinds = new Map();
for (const [input, [place, c]] of places) {
	const output = asked.get(input);
	const how = /(\d\.\d(?: keeps)?(?: waits)?) \[.*\] (.*)$/s.exec(output);
	kinds.set(
		`${place} ${c.charCodeAt(0)}`,
		how ? `${how[1]} ${how[2].replace(c, "")}` : output,
	);
}
const isAlike = (input) => {
	if (!places.has(input) || process.env.FULL) {
		return false;
	}
	const [place, c] = places.get(input);
	const at = c.charCodeAt(0);
	const kind = (code) => kinds.get(`${place} ${code}`);
	return kind(at) === kind(at - 1) && kind(at) === kind(at + 1);
};
const packed = (text) =>
	text.replace(
		/([^]{1,6}?)\1{29,}/g,
		(run, one) => `\uE000${one}*${run.length / one.length}\uE001`,
	);
const out = [...asked]
	.filter(([input]) => !isAlike(input))
	.map(([input, output]) => [packed(input), packed(output)]);
writeFileSync(process.argv[2], `${JSON.stringify(out)}\n`);
console.log(process.version, out.length, "cases");
process.exit(0);
