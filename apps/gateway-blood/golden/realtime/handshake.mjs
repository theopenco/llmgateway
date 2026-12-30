// Records how the `ws` of the gateway opens connections, as a server and as a client, over sound and broken requests and
// answers, into testdata/realtime-handshake.json. Needs WT, a checkout with a built gateway.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";

const { WT, TESTDATA } = process.env;
const { WebSocket, WebSocketServer } = createRequire(
	`${WT}/apps/gateway/package.json`,
)("ws");

const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const wss = new WebSocketServer({
	noServer: true,
	// As in realtime/server.ts.
	handleProtocols: (protocols) =>
		protocols.has("realtime") ? "realtime" : false,
});

const served = [];
const serve = (method, headers) => {
	const socket = new PassThrough();
	const parts = [];
	const end = socket.end.bind(socket);
	socket.write = (data) => parts.push(data);
	socket.end = (data) => {
		if (data) {
			parts.push(data);
		}
		end();
	};
	socket.setTimeout = () => {};
	socket.setNoDelay = () => {};
	// Node.js joins the values of headers with one name.
	const joined = {};
	for (const [name, value] of headers) {
		const key = name.toLowerCase();
		joined[key] = key in joined ? `${joined[key]}, ${value}` : value;
	}
	let isOpen = false;
	wss.handleUpgrade(
		{ method, headers: joined, url: "/v1/realtime" },
		socket,
		Buffer.alloc(0),
		() => {
			isOpen = true;
		},
	);
	served.push({ method, headers, is_open: isOpen, answer: parts.join("") });
};

const sound = [
	["Host", "x"],
	["Upgrade", "websocket"],
	["Connection", "Upgrade"],
	["Sec-WebSocket-Key", KEY],
	["Sec-WebSocket-Version", "13"],
];
const but = (name, ...values) => [
	...sound.filter(([known]) => known.toLowerCase() !== name.toLowerCase()),
	...values.map((value) => [name, value]),
];
serve("GET", sound);
for (const method of ["POST", "HEAD", "OPTIONS"]) {
	serve(method, sound);
}
for (const value of ["WebSocket", "h2c", "websocket, h2c", ""]) {
	serve("GET", but("upgrade", value));
}
serve("GET", but("Upgrade"));
serve("GET", but("Upgrade", "websocket", "websocket"));
for (const value of [
	...["", "abc", KEY.slice(1), `${KEY}=`, "dGhlIHNhbXBsZSBub25jZ!==", "="],
	...["dGhlIHNhbXBsZSBub25jZQ=a", "+/+/+/+/+/+/+/+/+/+/+/==", `${KEY}\n`],
]) {
	serve("GET", but("sec-websocket-key", value));
}
serve("GET", but("sec-websocket-key"));
serve("GET", but("sec-websocket-key", KEY, KEY));
for (const value of [
	...["8", "7", "14", "", "13.0", "0xd", "1.3e1", "abc", "13, 8", "013"],
]) {
	serve("GET", but("sec-websocket-version", value));
}
serve("GET", but("sec-websocket-version"));
serve("GET", but("sec-websocket-version", "13", "13"));
const offered = [
	...["realtime", "realtime, openai-insecure-api-key.ek_abc", "a", "a,b , c"],
	...["openai-insecure-api-key.ek_abc,realtime", "a,realtime,\tb", ""],
	...[" a", "a ", "a,", ",a", "a,,b", "a, ,b", "a b", "a;b", "a/b", "é", "a,a"],
	...["realtime,realtime", "Realtime", "a,\t realtime", ",", "a\t,realtime"],
	...["realtime;q=1", 'a"b', "x@y", "realtime ,x", "a, b,c ,d,realtime,"],
];
for (const value of offered) {
	serve("GET", but("sec-websocket-protocol", value));
}
serve("GET", but("sec-websocket-protocol", "a", "realtime"));
serve("GET", but("sec-websocket-protocol", "a", "a"));
serve("GET", but("sec-websocket-extensions", "permessage-deflate"));

// The side of the client: what it sends, and what it makes of each answer.
let answer = "";
let asked = "";
const provider = createServer((socket) => {
	socket.on("error", () => {});
	let got = "";
	socket.on("data", (data) => {
		got += data.toString("latin1");
		if (!got.includes("\r\n\r\n") || asked) {
			return;
		}
		asked = got;
		const key = /Sec-WebSocket-Key: (.*)\r\n/.exec(got)[1];
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(answer.replace("ACCEPT", accept));
	});
});
await new Promise((resolve) => {
	provider.listen(0, "127.0.0.1", resolve);
});
const { port } = provider.address();
const opened = [];
const open = async (lines) => {
	asked = "";
	answer = `HTTP/1.1 101 Switching Protocols\r\n${lines.map((line) => `${line}\r\n`).join("")}\r\n`;
	const socket = new WebSocket(
		`ws://127.0.0.1:${port}/v1/realtime?model=a%20b`,
		{
			headers: { Authorization: "Bearer k", "X-Client-Request-Id": "r 1" },
		},
	);
	const outcome = await new Promise((resolve) => {
		socket.on("open", () => {
			const deflate = socket._extensions["permessage-deflate"];
			resolve({
				deflate: deflate
					? Boolean(deflate.params.server_no_context_takeover)
					: null,
			});
		});
		socket.on("error", (error) => resolve({ error: error.message }));
	});
	socket.on("error", () => {});
	socket.terminate();
	opened.push({ lines, ...outcome });
};
const good = [
	"Upgrade: websocket",
	"Connection: Upgrade",
	"Sec-WebSocket-Accept: ACCEPT",
];
await open(good);
const request = asked;
await open([
	"upgrade: WebSocket",
	"connection: keep-alive, upgrade",
	good[2],
	"x-request-id: 1",
]);
await open(["Upgrade: h2c", good[1], good[2]]);
await open([good[0], good[1]]);
await open([good[0], good[1], "Sec-WebSocket-Accept: abc"]);
await open([good[0], good[1], good[2], good[2]]);
await open([...good, "Sec-WebSocket-Protocol: realtime"]);
await open([...good, "Sec-WebSocket-Protocol:"]);
const name = "permessage-deflate";
for (const value of [
	...["", name, ` ${name}`, `${name} `, `${name},${name}`, `${name}, other`],
	...["other", `${name};`, `${name};;a`, `${name}; server_no_context_takeover`],
	`${name}; client_no_context_takeover; server_no_context_takeover`,
	`${name}; client_no_context_takeover=1`,
	`${name}; server_no_context_takeover; server_no_context_takeover`,
	`${name}; server_max_window_bits=15`,
	`${name}; server_max_window_bits=7`,
	`${name}; server_max_window_bits=16`,
	`${name}; server_max_window_bits=9.5`,
	`${name}; server_max_window_bits`,
	`${name}; client_max_window_bits=12; server_max_window_bits=8`,
	`${name}; client_max_window_bits`,
	`${name}; client_max_window_bits="1\\2"`,
	`${name}; client_max_window_bits="12"  ; server_no_context_takeover`,
	`${name}; client_max_window_bits=""`,
	`${name}; client_max_window_bits="12`,
	`${name}; client_max_window_bits="12\\`,
	`${name}; client_max_window_bits="12"x`,
	`${name}; client_max_window_bits= 12`,
	`${name}; client_max_window_bits =12`,
	`${name}; client_max_window_bits=12=1`,
	`${name}; client_max_window_bits=1 2`,
	`${name}; unknown`,
	`${name}=1`,
	`${name} ,\t${name};server_no_context_takeover`,
	`${name};server_no_context_takeover,${name}`,
	`${name}; é`,
]) {
	await open([...good, `Sec-WebSocket-Extensions: ${value}`]);
}
provider.close();

writeFileSync(
	`${TESTDATA}/realtime-handshake.json`,
	JSON.stringify({
		served,
		opened,
		request: request
			.replace(/Sec-WebSocket-Key: .*\r\n/, `Sec-WebSocket-Key: ${KEY}\r\n`)
			.replaceAll(`:${port}`, ":80"),
	}),
);
process.exit(0);
