/**
 * Makes the same calls with fetch, as the TypeScript gateway sets it up, and with gateway.desk.fetch, against servers that
 * behave well and badly, and compares what came of them: the answer, or the error with its cause as log rows have it.
 * Needs a built apps/gateway in `WT` and the Node.js of `.tool-versions`.
 *
 * Usage: dev/wire/build.sh /tmp/wire && WT=<checkout> node dev/wire/check.mjs /tmp/wire [--only <part of a name>]
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

const [program, ...rest] = process.argv.slice(2);
const folder = process.env.WIRE_FOLDER ?? mkdtempSync(join(tmpdir(), "wire-"));
if (!process.env.WIRE_FOLDER) {
	// Node.js reads the extra authorities when it starts.
	const openssl = (...args) =>
		execFileSync("openssl", args, {
			cwd: folder,
			stdio: ["ignore", "ignore", "pipe"],
		});
	const ec = [
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
	];
	openssl(
		"req",
		"-x509",
		...ec,
		"-days",
		"30",
		"-keyout",
		"ca.key",
		"-out",
		"ca.pem",
		"-subj",
		"/CN=wire CA",
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
	);
	const leaf = (name, names, ...life) => {
		const by = name === "stranger" ? "nobody" : "ca";
		writeFileSync(
			join(folder, "ext"),
			`subjectAltName=${names}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`,
		);
		openssl(
			"req",
			...ec,
			"-keyout",
			`${name}.key`,
			"-out",
			"csr",
			"-subj",
			`/CN=${name}`,
		);
		openssl(
			"x509",
			"-req",
			"-in",
			"csr",
			"-CA",
			`${by}.pem`,
			"-CAkey",
			`${by}.key`,
			"-CAcreateserial",
			...(life.length > 0 ? life : ["-days", "30"]),
			"-extfile",
			"ext",
			"-out",
			`${name}.pem`,
		);
	};
	openssl(
		"req",
		"-x509",
		...ec,
		"-days",
		"30",
		"-keyout",
		"nobody.key",
		"-out",
		"nobody.pem",
		"-subj",
		"/CN=nobody CA",
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
	);
	leaf("good", "DNS:localhost");
	leaf("stranger", "DNS:localhost");
	writeFileSync(
		join(folder, "rooted.pem"),
		readFileSync(join(folder, "stranger.pem"), "utf8") +
			readFileSync(join(folder, "nobody.pem"), "utf8"),
	);
	writeFileSync(
		join(folder, "rooted.key"),
		readFileSync(join(folder, "stranger.key")),
	);
	leaf("other", "DNS:elsewhere.test,DNS:*.elsewhere.test");
	leaf(
		"old",
		"DNS:localhost",
		"-not_before",
		"20200101000000Z",
		"-not_after",
		"20200201000000Z",
	);
	leaf(
		"early",
		"DNS:localhost",
		"-not_before",
		"20400101000000Z",
		"-not_after",
		"20410101000000Z",
	);
	openssl(
		"req",
		"-x509",
		...ec,
		"-days",
		"30",
		"-keyout",
		"self.key",
		"-out",
		"self.pem",
		"-subj",
		"/CN=self",
		"-addext",
		"subjectAltName=DNS:localhost",
	);
	const child = spawn(process.execPath, process.argv.slice(1), {
		stdio: "inherit",
		env: {
			...process.env,
			WIRE_FOLDER: folder,
			NODE_EXTRA_CA_CERTS: join(folder, "ca.pem"),
			LOG_LEVEL: "fatal",
		},
	});
	const code = await new Promise((done) => child.on("exit", done));
	rmSync(folder, { recursive: true });
	process.exit(code ?? 1);
}

const only = rest.includes("--only") ? rest[rest.indexOf("--only") + 1] : "";
const dist = (path) => import(pathToFileURL(`${process.env.WT}/${path}`));
const { installUpstreamDispatcher } = await dist(
	"apps/gateway/dist/lib/upstream-dispatcher.js",
);
const { fetchProvider } = await dist("apps/gateway/dist/lib/fetch-provider.js");
const { extractErrorCause } = await dist(
	"apps/gateway/dist/chat/tools/extract-error-cause.js",
);
const { fetchSafeUserUrl } = await dist(
	"packages/shared/dist/url-safety-node.js",
);
installUpstreamDispatcher();

const TEXT = "The quick brown fox jumps over the lazy dog. ".repeat(40);
const head = (lines, body = "") =>
	Buffer.concat([
		Buffer.from(`HTTP/1.1 ${lines.join("\r\n")}\r\n\r\n`, "latin1"),
		Buffer.from(body),
	]);
const sized = (body, ...lines) =>
	head(["200 OK", ...lines, `content-length: ${body.length}`], body);
const chunk = (body) =>
	Buffer.concat([
		Buffer.from(`${body.length.toString(16)}\r\n`),
		body,
		Buffer.from("\r\n"),
	]);

/** Sends two halves half a second apart, compressed by `make` and flushed after the first. */
const halves = (coding, make) => async (socket) => {
	socket.write(
		head([
			"200 OK",
			"content-type: text/event-stream",
			`content-encoding: ${coding}`,
			"transfer-encoding: chunked",
		]),
	);
	const stream = make();
	stream.on("data", (data) => socket.write(chunk(data)));
	stream.write("data: first\n\n");
	stream.flush();
	await sleep(500);
	stream.end("data: second\n\n");
	await new Promise((done) => stream.on("end", done));
	socket.write("0\r\n\r\n");
};

/** What the server at `/name` does with a socket once it has a request. */
const answers = {
	plain: sized(TEXT, "content-type: text/plain", "x-two: a", "x-two: b"),
	created: head(["201 Made It", "content-length: 0"]),
	"no reason": head(["200 ", "content-length: 2"], "ok"),
	"no reason at all": head(["200", "content-length: 2"], "ok"),
	"odd reason": head(["429 Zu viele Anfr\xe4ge", "content-length: 2"], "no"),
	"no content": head(["204 No Content"]),
	"old version": Buffer.from(`HTTP/1.0 200 OK\r\n\r\n${TEXT}`),
	"until close": (socket) =>
		socket.end(head(["200 OK", "connection: close"], TEXT)),
	"early hints": Buffer.concat([
		head(["103 Early Hints", "link: </a>"]),
		sized("after"),
	]),
	"continue unasked": Buffer.concat([head(["100 Continue"]), sized("after")]),
	"marked text": sized("\ufeffwith a mark"),
	gzip: sized(zlib.gzipSync(TEXT), "content-encoding: gzip"),
	"x-gzip": sized(zlib.gzipSync(TEXT), "content-encoding: X-GZIP"),
	deflate: sized(zlib.deflateSync(TEXT), "content-encoding: deflate"),
	"deflate raw": sized(zlib.deflateRawSync(TEXT), "content-encoding: deflate"),
	br: sized(zlib.brotliCompressSync(TEXT), "content-encoding: br"),
	zstd: sized(zlib.zstdCompressSync(TEXT), "content-encoding: zstd"),
	"two codings": sized(
		zlib.brotliCompressSync(zlib.gzipSync(TEXT)),
		"content-encoding: gzip, br",
	),
	"unknown coding": sized(TEXT, "content-encoding: secret"),
	"identity coding": sized(TEXT, "content-encoding: identity"),
	"known and unknown coding": sized(TEXT, "content-encoding: gzip, secret"),
	"empty gzip": sized("", "content-encoding: gzip"),
	"gzip in two members": sized(
		Buffer.concat([zlib.gzipSync("one "), zlib.gzipSync("two")]),
		"content-encoding: gzip",
	),
	"gzip cut short": sized(
		zlib.gzipSync(TEXT).subarray(0, 60),
		"content-encoding: gzip",
	),
	"deflate cut short": sized(
		zlib.deflateSync(TEXT).subarray(0, 60),
		"content-encoding: deflate",
	),
	"br cut short": sized(
		zlib.brotliCompressSync(TEXT).subarray(0, 50),
		"content-encoding: br",
	),
	"not gzip": sized(TEXT, "content-encoding: gzip"),
	"not deflate": sized(TEXT, "content-encoding: deflate"),
	"not br": sized(TEXT, "content-encoding: br"),
	"not zstd": sized(TEXT, "content-encoding: zstd"),
	"gzip in halves": halves("gzip", () => zlib.createGzip()),
	"deflate in halves": halves("deflate", () => zlib.createDeflate()),
	"br in halves": halves("br", () => zlib.createBrotliCompress()),
	"zstd in halves": halves("zstd", () => zlib.createZstdCompress()),
	"cut in the head": (socket) => socket.end("HTTP/1.1 200 OK\r\ncontent-le"),
	"cut in the body": (socket) =>
		socket.end(head(["200 OK", "content-length: 100"], "half")),
	"cut in a chunk": (socket) =>
		socket.end(head(["200 OK", "transfer-encoding: chunked"], "a\r\nhalf")),
	"cut between chunks": (socket) =>
		socket.end(head(["200 OK", "transfer-encoding: chunked"], "4\r\nhalf\r\n")),
	"bad chunk": head(
		["200 OK", "transfer-encoding: chunked"],
		"4\r\nhalf\r\nzz\r\n",
	),
	"no answer": (socket) => socket.end(),
	"reset at once": (socket) => socket.resetAndDestroy(),
	"reset in the body": async (socket) => {
		socket.write(head(["200 OK", "content-length: 100"], "half"));
		await sleep(100);
		socket.resetAndDestroy();
	},
	"no http": Buffer.from("SSH-2.0-OpenSSH_9.9\r\n"),
	"large head": head([
		"200 OK",
		`x-large: ${"x".repeat(20_000)}`,
		"content-length: 0",
	]),
	"never answers": () => {},
	"stops in the body": head(["200 OK", "content-length: 100"], "half"),
	proxied: head(
		["407 Proxy Authentication Required", "content-length: 2"],
		"no",
	),
	"moved nowhere": head(["302 Found", "content-length: 0"]),
	"moved once": head(["302 Found", "location: /plain", "content-length: 0"]),
	"moved for ever": head([
		"302 Found",
		"location: moved%20for%20ever",
		"content-length: 0",
	]),
	"moved, same method": head([
		"307 Temporary Redirect",
		"location: ./echo",
		"content-length: 0",
	]),
	"moved, see other": head([
		"303 See Other",
		"location: /echo?x=1#there",
		"content-length: 0",
	]),
	"moved to ftp": head([
		"302 Found",
		"location: ftp://localhost/",
		"content-length: 0",
	]),
	"moved to another": () => {},
	"not modified": head(["304 Not Modified"]),
	"too many choices": head(
		["300 Multiple Choices", "location: /plain", "content-length: 2"],
		"or",
	),
};

/** Reads requests off a socket and answers each one by its path. */
const serve = (socket) => {
	socket.on("error", () => {});
	let seen = Buffer.alloc(0);
	socket.on("data", async (data) => {
		seen = Buffer.concat([seen, data]);
		const end = seen.indexOf("\r\n\r\n");
		if (end < 0) {
			return;
		}
		const request = seen.toString("latin1");
		const length = Number(/\r\ncontent-length: (\d+)/i.exec(request)?.[1] ?? 0);
		if (seen.length < end + 4 + length) {
			return;
		}
		seen = Buffer.alloc(0);
		const name = decodeURIComponent(
			new URL(request.split(" ")[1], "http://x").pathname.slice(1),
		);
		if (name === "echo") {
			socket.write(
				sized(request.replace(/localhost:\d+|127\.0\.0\.1:\d+/g, "HOST")),
			);
		} else if (name === "moved to another") {
			socket.write(
				head([
					"302 Found",
					`location: http://localhost:${plainPort}/echo`,
					"content-length: 0",
				]),
			);
		} else if (typeof answers[name] === "function") {
			await answers[name](socket);
		} else {
			socket.write(
				answers[name] ?? head(["404 Not Found", "content-length: 0"]),
			);
		}
	});
};
const listen = (server) =>
	new Promise((done) =>
		server.listen(0, "127.0.0.1", () => done(server.address().port)),
	);
const plainPort = await listen(net.createServer(serve));
const secure = async (name, options = {}) => {
	const server = tls.createServer(
		{
			key: readFileSync(join(folder, `${name}.key`)),
			cert: readFileSync(join(folder, `${name}.pem`)),
			ALPNProtocols: ["http/1.1"],
			...options,
		},
		serve,
	);
	server.on("tlsClientError", () => {});
	return await listen(server);
};
const ports = {
	good: await secure("good"),
	two: await secure("good", { maxVersion: "TLSv1.2" }),
	other: await secure("other"),
	old: await secure("old"),
	early: await secure("early"),
	self: await secure("self"),
	ancient: await secure("good", {
		minVersion: "TLSv1",
		maxVersion: "TLSv1.1",
		ciphers: "DEFAULT@SECLEVEL=0",
	}),
	h2: await secure("good", { ALPNProtocols: ["h9"] }),
	refusing: await listen(
		net.createServer((socket) =>
			socket
				.on("error", () => {})
				.once("data", () => socket.end(Buffer.from([21, 3, 3, 0, 2, 2, 40]))),
		),
	),
	impatient: await listen(
		net.createServer((socket) =>
			socket
				.on("error", () => {})
				.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")),
		),
	),
	stranger: await secure("stranger"),
	rooted: await secure("rooted"),
	closing: await listen(
		net.createServer((socket) =>
			socket.on("error", () => {}).once("data", () => socket.end()),
		),
	),
};
/** Keeps a connection for one answer only, and hangs up when the next request comes (or `after` a while). */
const fickle = async (after) =>
	await listen(
		net.createServer((socket) => {
			let isKnown = false;
			socket.on("error", () => {});
			socket.on("data", () => {
				if (isKnown) {
					socket.end();
					return;
				}
				isKnown = true;
				socket.write(sized("once"));
				if (after) {
					setTimeout(() => socket.end(), after);
				}
			});
		}),
	);
const fickleUrl = `http://127.0.0.1:${await fickle(0)}/`;
const briefUrl = `http://127.0.0.1:${await fickle(100)}/`;
const nobody = net.createServer();
const nobodyPort = await listen(nobody);
nobody.close();

const plainUrl = (name) =>
	`http://127.0.0.1:${plainPort}/${encodeURIComponent(name)}`;
const calls = [
	...Object.keys(answers)
		.filter(
			(name) =>
				!name.startsWith("moved") &&
				!["never answers", "stops in the body"].includes(name),
		)
		.map((name) => ({ name, url: plainUrl(name) })),
	{ name: "kept", url: fickleUrl, method: "POST", body: "one" },
	{
		name: "kept, but hangs up at the next",
		url: fickleUrl,
		method: "POST",
		body: "two",
	},
	{ name: "kept anew", url: fickleUrl },
	{ name: "kept, but hangs up at the next, get", url: fickleUrl },
	{ name: "kept for a moment", url: briefUrl, method: "POST", body: "one" },
	{ name: "never answers", url: plainUrl("never answers"), total_ms: 700 },
	{
		name: "closed in the meantime",
		url: briefUrl,
		method: "POST",
		body: "two",
	},
	{
		name: "stops in the body",
		url: plainUrl("stops in the body"),
		total_ms: 700,
	},
	...["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].map(
		(method) => ({
			name: `echo ${method}`,
			url: `${plainUrl("echo")}?a=b c&d=%20`,
			method,
			headers: [
				["X-Mine", "1"],
				["Authorization", "Bearer k"],
			],
		}),
	),
	{
		name: "echo with a body",
		url: plainUrl("echo"),
		method: "POST",
		headers: [
			["Content-Type", "application/json"],
			["Accept", "text/event-stream"],
			["User-Agent", "me"],
			["Accept-Encoding", "identity"],
		],
		body: '{"a":"ü"}',
	},
	{ name: "head of gzip", url: plainUrl("gzip"), method: "HEAD" },
	...Object.keys(answers)
		.filter(
			(name) =>
				name.startsWith("moved") ||
				name === "not modified" ||
				name === "too many choices",
		)
		.flatMap((name) =>
			["error", "follow", "manual"].map((redirect) => ({
				name: `${name}, ${redirect}`,
				url: plainUrl(name),
				redirect,
				method: "POST",
				body: "question",
				headers: [
					["Authorization", "Bearer k"],
					["Content-Type", "text/plain"],
					["Cookie", "a=b"],
				],
			})),
		),
	{ name: "over tls", url: `https://localhost:${ports.good}/echo` },
	{ name: "over tls 1.2", url: `https://localhost:${ports.two}/echo` },
	{
		name: "over tls again",
		url: `https://localhost:${ports.good}/br%20in%20halves`,
	},
	{
		name: "certificate of another",
		url: `https://localhost:${ports.other}/echo`,
	},
	{ name: "certificate too old", url: `https://localhost:${ports.old}/echo` },
	{
		name: "certificate too early",
		url: `https://localhost:${ports.early}/echo`,
	},
	{
		name: "certificate of its own",
		url: `https://localhost:${ports.self}/echo`,
	},
	{ name: "tls 1.1", url: `https://localhost:${ports.ancient}/echo` },
	{ name: "no protocol in common", url: `https://localhost:${ports.h2}/echo` },
	{ name: "tls to a plain server", url: `https://localhost:${plainPort}/echo` },
	{
		name: "hangs up while shaking hands",
		url: `https://localhost:${ports.closing}/echo`,
	},
	{
		name: "refuses to shake hands",
		url: `https://localhost:${ports.refusing}/echo`,
	},
	{
		name: "tls to an impatient server",
		url: `https://localhost:${ports.impatient}/echo`,
	},
	{
		name: "certificate of a stranger",
		url: `https://localhost:${ports.stranger}/echo`,
	},
	{
		name: "certificate of a stranger with its root",
		url: `https://localhost:${ports.rooted}/echo`,
	},
	{ name: "nobody there", url: `http://127.0.0.1:${nobodyPort}/` },
	{ name: "nobody at localhost", url: `http://localhost:${nobodyPort}/` },
	{ name: "no such host", url: "http://nobody.invalid/" },
	{
		name: "tenant at localhost",
		url: `http://localhost:${plainPort}/plain`,
		guard: "tenant",
	},
	{
		name: "tenant without a host",
		url: "https://nobody.invalid/",
		guard: "tenant",
	},
	{
		name: "content without a host",
		url: "https://nobody.invalid/",
		guard: "content",
	},
	{ name: "good after all that", url: plainUrl("plain") },
]
	.map((one) => ({
		method: "GET",
		headers: [],
		redirect: "error",
		guard: "provider",
		total_ms: 5_000,
		...one,
	}))
	.filter(({ name }) => name.includes(only));

const theirs = async ({
	name,
	method,
	url,
	headers,
	body,
	redirect,
	guard,
	total_ms,
}) => {
	const init = {
		method,
		headers,
		body,
		redirect,
		signal: AbortSignal.timeout(total_ms),
	};
	const said = { name };
	let response;
	try {
		response =
			guard === "content"
				? await fetchSafeUserUrl(url, init)
				: redirect === "error"
					? await fetchProvider(url, init, guard === "tenant" ? url : null)
					: await fetch(url, init);
		said.status = String(response.status);
		said.reason = response.statusText;
		// An answer of our own has no URL.
		said.url = (response.url || url).replace(/#.*/, "");
		said.headers = [...response.headers]
			.map(([key, value]) => `${key}: ${value}\n`)
			.join("");
		const parts = [];
		let first = 0;
		for await (const part of response.body ?? []) {
			first ||= Date.now();
			parts.push(part);
		}
		if (first > 0 && Date.now() > first + 250) {
			said.early = "yes";
		}
		const all = Buffer.concat(parts);
		said.length = String(all.length);
		said.body = all.subarray(0, 400).toString();
	} catch (error) {
		said.error = error.message;
		said.cause = extractErrorCause(error) ?? "";
		if (response) {
			said.in = "body";
		}
	}
	return said;
};

writeFileSync(join(folder, "calls.json"), JSON.stringify(calls));
const node = [];
for (const call of calls) {
	// A connection is free a moment after its answer has been read, and until then undici opens another.
	await sleep(20);
	node.push(await theirs(call));
}
const child = spawn(
	program,
	[join(folder, "calls.json"), join(folder, "ca.pem")],
	{ stdio: ["ignore", "pipe", "inherit"] },
);
let out = "";
child.stdout.on("data", (data) => (out += data));
const code = await new Promise((done) => child.on("close", done));
const blood = new Map(
	out
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.map((said) => [said.name, said]),
);

/** Headers sorted, repeated ones joined, as `Headers` has them. */
const joined = (text = "") => {
	const all = {};
	for (const line of text.split("\n").filter(Boolean)) {
		const at = line.indexOf(": ");
		const key = at < 0 ? line.slice(0, -1) : line.slice(0, at);
		all[key] =
			key in all ? `${all[key]}, ${line.slice(at + 2)}` : line.slice(at + 2);
	}
	return JSON.stringify(
		Object.entries(all).toSorted(([a], [b]) => (a < b ? -1 : 1)),
	);
};
/** What OpenSSL says of itself in an error: a thread, a file and a line. */
const bare = (text = "") =>
	text
		.replace(/[0-9A-F]{8,}:error/, "error")
		.replace(/:[^:]*\.c:\d+:/, "::")
		.replace("(::1)", "(127.0.0.1)");
const ACCEPTED = new Map([
	[
		"br cut short",
		"the decoder of brotli gives nothing of a block that has not arrived whole",
	],
	[
		"not br",
		"the code of the error names a state inside the decoder of Google",
	],
]);
let good = 0;
let bad = 0;
for (const expected of node) {
	const got = blood.get(expected.name) ?? {};
	const wrong = [];
	for (const key of [
		"status",
		"reason",
		"url",
		"headers",
		"length",
		"body",
		"early",
		"error",
		"cause",
		"in",
	]) {
		const [a, b] =
			key === "headers"
				? [joined(expected[key]), joined(got[key])]
				: [bare(expected[key]), bare(got[key])];
		if (a !== b) {
			wrong.push(
				`\n    ${key}\n      node  ${JSON.stringify(a).slice(0, 460)}\n      blood ${JSON.stringify(b).slice(0, 460)}`,
			);
		}
	}
	if (wrong.length > 0 && ACCEPTED.has(expected.name)) {
		process.stdout.write(
			`accepted ${expected.name}: ${ACCEPTED.get(expected.name)}\n`,
		);
	} else if (wrong.length > 0) {
		bad++;
		process.stdout.write(`DIFFERS ${expected.name}${wrong.join("")}\n`);
	} else {
		good++;
	}
}
process.stdout.write(
	`${good} the same, ${bad} not (program ended with ${code})\n`,
);
process.exit(bad === 0 ? 0 : 1);
