// Requests nobody means well, whole and in pieces, one after the other and on top of each other, most of them without a key.
// Whatever they are answered, the process has to be there afterwards and to serve everybody else: a trap in a reactor would end it.
// Usage: bash apps/gateway-blood/dev/check.sh nonsense [--connections 20000] [--seed 1]
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const { values: args } = parseArgs({
	options: {
		connections: { type: "string", default: "20000" },
		seed: { type: "string", default: "1" },
	},
});
const CONNECTIONS = Number(args.connections);
const PORT = 14272;
const PROVIDER = 14270;

let state = Number(args.seed);
const random = () => {
	state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
	return (state >>> 8) / 16_777_216;
};
const below = (n) => Math.floor(random() * n);
const pick = (list) => list[below(list.length)];

const HALF = "\ud83d";
const part = (type, value) => [{ type, [type]: value }];
/** Values where others are expected. */
const ODD = [
	...[
		HALF,
		HALF.repeat(3),
		"\ude00",
		"",
		"\u0000",
		"\u2028",
		"😀",
		"1",
		"a".repeat(70_000),
	],
	...[
		null,
		true,
		0,
		-1,
		1e308,
		5e-324,
		2 ** 53,
		[],
		{},
		[null],
		[[]],
		{ text: 5 },
	],
	...["data:image/png;base64,", "data:;base64,A", "https://a", "::"],
	...[part("text", HALF), part("image_url", { url: HALF })],
	...[part("input_audio", { data: HALF, format: "wav" })],
	...[part("file", { file_data: HALF, filename: HALF }), [{ type: "text" }]],
];
const CALL = {
	id: "a",
	type: "function",
	function: { name: "f", arguments: "{}" },
};
const SIGNED = {
	type: "reasoning.text",
	format: "google-gemini-v1",
	signature: "s",
	google_part: {
		thought: false,
		text_offset: 0,
		text_length: 1,
		text_hash: "h",
	},
};
const FUNCTION = {
	name: "f",
	parameters: {
		type: "object",
		properties: { a: { $ref: "#/$defs/b" } },
		$defs: { b: {} },
	},
};
const model = "openai/gpt-4o-mini";
const BODIES = [
	{ model, messages: [{ role: "user", content: "u" }] },
	{
		model,
		messages: [
			{
				role: "user",
				content: [
					...part("image_url", { url: "u" }),
					...part("input_audio", { data: "AAAA", format: "wav" }),
				],
			},
		],
	},
	{
		model,
		stream: true,
		messages: [
			{
				role: "assistant",
				content: null,
				tool_calls: [CALL],
				reasoning_details: [SIGNED],
			},
			{ role: "tool", tool_call_id: "a", content: "r" },
		],
		tools: [{ type: "function", function: FUNCTION }],
	},
	{
		model,
		max_tokens: 5,
		messages: [
			{ role: "system", content: "s" },
			{ role: "user", content: "u" },
		],
		response_format: {
			type: "json_schema",
			json_schema: { name: "n", schema: { type: "object" } },
		},
		stop: ["a"],
		n: 1,
		metadata: { a: "b" },
		user: "u",
		session_id: "s",
		models: ["a", "b"],
		plugins: [{ id: "response-healing" }],
	},
];

/** `value` with one to three of its parts changed for odd ones. */
function twisted(value) {
	const copy = structuredClone(value);
	for (let i = 1 + below(3); i > 0; i--) {
		let at = copy;
		for (let keys = Object.keys(at); keys.length > 0; keys = Object.keys(at)) {
			const key = pick(keys);
			if (at[key] === null || typeof at[key] !== "object" || random() < 0.25) {
				at[key] = structuredClone(pick(ODD));
				break;
			}
			at = at[key];
		}
	}
	return copy;
}

const PATHS = [
	...Array(12).fill("/v1/chat/completions"),
	...["/v1/messages", "/v1/responses", "/v1/embeddings", "/v1/moderations"],
	...["/livez", "/v1/models", "/v1/images/generations", "/mcp", "/v1/files"],
	"/nowhere",
];
const HEADERS = [
	...[
		"Authorization: Bearer x",
		"Authorization: Bearer es_x",
		"x-api-key: \xff",
	],
	...["Authorization: Basic eA==", "Content-Encoding: gzip"],
	...[
		"Content-Encoding: br, zstd",
		"Expect: 100-continue",
		"Upgrade: websocket",
	],
	...["Connection: Upgrade", `x-request-id: ${"r".repeat(300)}`],
	...["X-Forwarded-For: ::1, 1", "traceparent: 00-zz-1-01"],
	...["x-cloud-trace-context: a/b;o=1", "Content-Type: text/plain"],
	...["Content-Type: multipart/form-data; boundary=a", "Origin: null"],
];
const KEY = "authorization: Bearer test-token";

function chunked(body) {
	const pieces = [];
	for (let at = 0; at < body.length;) {
		const size = Math.min(
			1 + below(random() < 0.5 ? 70_000 : 40),
			body.length - at,
		);
		pieces.push(
			`${size.toString(16)}\r\n`,
			body.subarray(at, at + size),
			"\r\n",
		);
		at += size;
	}
	pieces.push(
		random() < 0.8
			? "0\r\n\r\n"
			: pick(["0\r\nX", "0\r\nX: y\r\n\r\n", "zz\r\n", ""]),
	);
	return Buffer.concat(pieces.map((piece) => Buffer.from(piece)));
}

function body() {
	const kind = random();
	if (kind < 0.02) {
		return Buffer.from("[".repeat(60_000));
	}
	if (kind < 0.04) {
		return Buffer.from('{"a":'.repeat(9_000));
	}
	const whole = Buffer.from(JSON.stringify(twisted(pick(BODIES))));
	if (kind > 0.1) {
		return whole;
	}
	const at = below(whole.length);
	return Buffer.concat([
		whole.subarray(0, at),
		Buffer.from([below(256), below(256)]),
		whole.subarray(below(whole.length)),
	]);
}

function request() {
	const sent = body();
	const headers = [
		"Host: x",
		...Array.from({ length: below(4) }, () => pick(HEADERS)),
	];
	if (random() < 0.4) {
		headers.push(KEY);
	}
	if (!headers.some((header) => /^content-type/i.test(header))) {
		headers.push("Content-Type: application/json");
	}
	const isChunked = random() < 0.3;
	const length = random() < 0.9 ? sent.length : below(sent.length * 2);
	headers.push(
		isChunked ? "Transfer-Encoding: chunked" : `Content-Length: ${length}`,
	);
	const method =
		random() < 0.85
			? "POST"
			: pick(["GET", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]);
	const head = `${method} ${pick(PATHS)} HTTP/1.${random() < 0.95 ? 1 : 0}\r\n${headers.join("\r\n")}\r\n\r\n`;
	return Buffer.concat([
		Buffer.from(head, "latin1"),
		isChunked ? chunked(sent) : sent,
	]);
}

/** Small requests, and behind them a body nobody waits for whose end is missing. */
function crowd() {
	const get = "GET /livez HTTP/1.1\r\nHost: x\r\n";
	const rest = `Transfer-Encoding: chunked\r\n\r\n10001\r\n${"a".repeat(65_537)}\r\n0\r\nX`;
	return Buffer.from(`${`${get}\r\n`.repeat(1 + below(40))}${get}${rest}`);
}

/** What the provider says to those who get that far. */
const ANSWER = {
	id: "c",
	object: "chat.completion",
	created: 1,
	model: "m",
	choices: [
		{
			index: 0,
			message: {
				role: "assistant",
				content: "a",
				tool_calls: [CALL],
				reasoning: "r",
			},
			finish_reason: "stop",
		},
	],
	usage: {
		prompt_tokens: 1,
		completion_tokens: 1,
		total_tokens: 2,
		prompt_tokens_details: { cached_tokens: 1 },
	},
};
const provider = http.createServer((req, res) => {
	req.resume();
	req.on("error", () => undefined);
	req.on("end", () => {
		const said = JSON.stringify(twisted(ANSWER));
		const isStream = random() < 0.5;
		res.writeHead(pick([200, 200, 200, 200, 400, 429, 500]), {
			"content-type": isStream ? "text/event-stream" : "application/json",
		});
		const chunk = said.replace('"message"', '"delta"');
		const text = isStream
			? `data: ${chunk}\n\n`.repeat(1 + below(4)) +
				pick(["data: [DONE]\n\n", "", "data: {"])
			: said;
		if (random() < 0.1) {
			res.write(text.slice(0, below(text.length)));
			res.destroy();
			return;
		}
		res.end(pick(["", "", "", "\u{feff}", "\u{feff}".repeat(5_000)]) + text);
	});
});
provider.listen(PROVIDER, "127.0.0.1");

const gateway = spawn(BLOOD_BIN, [], {
	cwd: SCRATCH,
	env: {
		...process.env,
		GATEWAY_CATALOGUE:
			process.env.GATEWAY_CATALOGUE ??
			`${WT}/apps/gateway-blood/catalogue.json`,
		GATEWAY_PORT: String(PORT),
		LLM_OPENAI_BASE_URL: `http://127.0.0.1:${PROVIDER}`,
		METRICS_PORT: String(PORT + 5000),
	},
	stdio: ["ignore", "pipe", "inherit"],
});
process.on("exit", () => gateway.kill("SIGKILL"));
const traps = new Set();
let ended;
let rest = "";
gateway.stdout.on("data", (bytes) => {
	const lines = (rest + bytes).split("\n");
	rest = lines.pop();
	for (const line of lines) {
		if (line.includes('"type":"Trap"')) {
			traps.add(JSON.parse(line).err.message);
		}
	}
});
gateway.on("exit", (code, signal) => (ended = code ?? signal));

const isUp = async () => {
	try {
		return (
			await fetch(`http://127.0.0.1:${PORT}/livez`, {
				signal: AbortSignal.timeout(5_000),
			})
		).ok;
	} catch {
		return false;
	}
};
for (let i = 0; i < 100 && !(await isUp()); i++) {
	await sleep(100);
}

const statuses = {};
async function connection() {
	const all =
		random() < 0.05
			? crowd()
			: Buffer.concat(
					Array.from({ length: 1 + below(random() < 0.3 ? 12 : 2) }, request),
				);
	const socket = net.connect(PORT, "127.0.0.1");
	const over = new Promise((resolve) => socket.once("close", resolve));
	const timer = setTimeout(() => socket.destroy(), 40 + below(160));
	socket.on("error", () => undefined);
	socket.on("data", (bytes) => {
		for (const [, status] of bytes
			.toString("latin1")
			.matchAll(/HTTP\/1\.1 (\d{3})/g)) {
			statuses[status] = (statuses[status] ?? 0) + 1;
		}
	});
	const isWhole = random() < 0.5;
	for (let at = 0; at < all.length && !socket.destroyed;) {
		const size = isWhole
			? all.length
			: 1 + below(random() < 0.3 ? 90_000 : 3_000);
		socket.write(all.subarray(at, at + size));
		at += size;
		if (random() < 0.3) {
			await sleep(1);
		}
	}
	if (random() < 0.3) {
		socket.end();
	}
	await over;
	clearTimeout(timer);
}
let made = 0;
await Promise.all(
	Array.from({ length: 24 }, async () => {
		while (made < CONNECTIONS && ended === undefined) {
			made++;
			await connection();
		}
	}),
);
await sleep(300);
const isThere = ended === undefined && (await isUp());
console.log(`${made} connections, answers: ${JSON.stringify(statuses)}`);
for (const trap of traps) {
	console.log(`TRAP ${trap}`);
}
console.log(
	isThere
		? "ok   the process is there and serves"
		: `FAIL the process is gone (${ended ?? "no answer"})`,
);
process.exit(isThere && traps.size === 0 ? 0 : 1);
