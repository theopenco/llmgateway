// Serves the same mock provider over HTTPS to both gateways and compares what they answer.
// Usage: bash apps/gateway-blood/dev/check.sh tls [--1.2]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const PORT = Number(process.env.CHECK_PORTS ?? 14_259) + 1;
const pki = `${SCRATCH}/pki`;
mkdirSync(pki, { recursive: true });
const ssl = (...args) =>
	execFileSync("openssl", args, {
		cwd: pki,
		stdio: ["ignore", "ignore", "pipe"],
	});
const ec = [
	"-newkey",
	"ec",
	"-pkeyopt",
	"ec_paramgen_curve:prime256v1",
	"-nodes",
];
ssl(
	"req",
	"-x509",
	...ec,
	"-days",
	"30",
	"-keyout",
	"ca-priv.pem",
	"-out",
	"ca.pem",
	"-subj",
	"/CN=gateway-blood test CA",
	"-addext",
	"keyUsage=critical,keyCertSign,cRLSign",
);
ssl(
	"req",
	...ec,
	"-keyout",
	"server-priv.pem",
	"-out",
	"server.csr",
	"-subj",
	"/CN=localhost",
);
writeFileSync(
	`${pki}/ext`,
	"subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\n",
);
ssl(
	"x509",
	"-req",
	"-in",
	"server.csr",
	"-CA",
	"ca.pem",
	"-CAkey",
	"ca-priv.pem",
	"-CAcreateserial",
	"-days",
	"30",
	"-extfile",
	"ext",
	"-out",
	"server.pem",
);

const usage = (text) => ({
	prompt_tokens: 20,
	completion_tokens: 10,
	total_tokens: 30,
	prompt_tokens_details: { cached_tokens: 0 },
	completion_tokens_details: { reasoning_tokens: 0 },
	_n: undefined,
	...(text ? {} : {}),
});
const contentFor = (ask) =>
	ask.includes("big") ? "blood ".repeat(120_000) : "TLS works.";
/** How long the provider lets a request wait before it reads on, so that the sockets on the way fill up. */
let readsAfter = 0;
let connections = 0;
let requests = 0;
const server = https.createServer(
	{
		key: readFileSync(`${pki}/server-priv.pem`),
		cert: readFileSync(`${pki}/server.pem`),
		keepAliveTimeout: 60_000,
		maxVersion: process.argv.includes("--1.2") ? "TLSv1.2" : "TLSv1.3",
	},
	(req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		if (readsAfter) {
			req.pause();
			setTimeout(() => req.resume(), readsAfter);
		}
		req.on("end", async () => {
			requests++;
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (!body.messages) {
				// The content filter asks about pictures.
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "m1",
						model: "m",
						results: [{ flagged: false, categories: {}, category_scores: {} }],
					}),
				);
				return;
			}
			const said = body.messages.at(-1).content;
			const ask = typeof said === "string" ? said : said[0].text;
			const text = contentFor(ask);
			if (ask.includes("close")) {
				res.setHeader("connection", "close");
			}
			if (ask.includes("cut")) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(
					`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "half" }, finish_reason: null }] })}\n\n`,
				);
				await sleep(30);
				res.socket.destroy();
				return;
			}
			if (!body.stream) {
				const reply = JSON.stringify({
					id: "c1",
					object: "chat.completion",
					created: 1,
					model: "m",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: text, refusal: null },
							logprobs: null,
							finish_reason: "stop",
						},
					],
					usage: usage(text),
					service_tier: "default",
				});
				res.writeHead(200, {
					"content-type": "application/json",
					...(ask.includes("sized")
						? { "content-length": Buffer.byteLength(reply) }
						: {}),
				});
				res.end(reply);
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (event) =>
				res.write(
					`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", ...event })}\n\n`,
				);
			send({
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: "" },
						finish_reason: null,
					},
				],
			});
			const pieces = text.match(/[\s\S]{1,4000}/g);
			for (const piece of pieces) {
				send({
					choices: [
						{ index: 0, delta: { content: piece }, finish_reason: null },
					],
				});
				if (pieces.length < 5) {
					await sleep(5);
				}
			}
			send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			send({ choices: [], usage: usage(text) });
			res.end("data: [DONE]\n\n");
		});
	},
);
server.on("secureConnection", () => connections++);
await new Promise((done) => server.listen(PORT, "127.0.0.1", done));

const children = [];
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
const start = (command, args, env) => {
	const child = spawn(command, args, {
		cwd: SCRATCH,
		env: {
			...process.env,
			LLM_OPENAI_BASE_URL: `https://localhost:${PORT}`,
			...env,
		},
		stdio: ["ignore", "ignore", "inherit"],
	});
	children.push(child);
	return child;
};
const trust = { NODE_EXTRA_CA_CERTS: `${pki}/ca.pem` };
const catalogue = {
	GATEWAY_CATALOGUE:
		process.env.GATEWAY_CATALOGUE ?? `${WT}/apps/gateway-blood/catalogue.json`,
};
start("node", [`${WT}/apps/gateway/dist/serve.js`], {
	GATEWAY_PORT: String(PORT + 1),
	METRICS_PORT: String(PORT + 9),
	...trust,
});
start(BLOOD_BIN, [], {
	GATEWAY_PORT: String(PORT + 2),
	METRICS_PORT: String(PORT + 10),
	...catalogue,
	...trust,
});
start(BLOOD_BIN, [], {
	GATEWAY_PORT: String(PORT + 3),
	METRICS_PORT: String(PORT + 11),
	...catalogue,
});

const agent = new http.Agent({ keepAlive: true });
const ask = (port, content, stream) =>
	new Promise((resolve, reject) => {
		const req = http.request(
			{
				agent,
				port,
				host: "127.0.0.1",
				method: "POST",
				path: "/v1/chat/completions",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
					"x-forwarded-for": "203.0.113.7",
					"x-request-id": "tls-check",
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		req.end(
			JSON.stringify({
				model: "openai/gpt-4o-mini",
				stream,
				messages: [{ role: "user", content }],
			}),
		);
	});
for (const port of [PORT + 1, PORT + 2]) {
	for (let i = 0; i < 900; i++) {
		if (
			await ask(port, "warm", false).then(
				(r) => r.status === 200,
				() => false,
			)
		) {
			break;
		}
		await sleep(100);
	}
}
const plain = (body) =>
	body
		.replace(/"(log_id|logId)":"[^"]+"/g, '"$1":""')
		.replace(/"created":\d+/g, '"created":0')
		.replace(/chatcmpl-\d+/g, "chatcmpl-0");
let failed = 0;
for (const [content, stream] of [
	["hello", false],
	["hello sized", false],
	["hello", true],
	["big", false],
	["big", true],
	["close", false],
	["close", true],
	["cut", true],
]) {
	const [ts, blood] = [
		await ask(PORT + 1, content, stream),
		await ask(PORT + 2, content, stream),
	];
	const same =
		ts.status === blood.status && plain(ts.body) === plain(blood.body);
	failed += same ? 0 : 1;
	console.log(
		`${same ? "same" : "DIFF"}  ${content}${stream ? " (stream)" : ""}: ${ts.status}/${blood.status}, ${ts.body.length} characters`,
	);
	if (!same) {
		console.log(
			` ts    ${plain(ts.body).slice(-300)}\n blood ${plain(blood.body).slice(-300)}`,
		);
	}
}
const before = connections;
const from = requests;
for (let i = 0; i < 50; i++) {
	await ask(PORT + 2, "hello", i % 2 === 0);
}
console.log(
	`50 requests in a row through Blood opened ${connections - before} new TLS connections (${requests - from} reached the provider)`,
);
await sleep(300);
const all = await Promise.all(
	Array.from({ length: 5 }, (_, i) =>
		ask(PORT + 2, i % 2 ? "big" : "hello", i % 2 === 0),
	),
);
console.log(`5 at once: ${all.map((r) => r.status).join(" ")}`);
// More than a socket takes at once, on connections that are new.
const picture = `data:image/png;base64,${Buffer.alloc(700_000, 7).toString("base64")}`;
const long = [
	{ type: "text", text: "hello long" },
	{ type: "image_url", image_url: { url: picture } },
];
const five = (port, content) =>
	Promise.all(
		Array.from({ length: 5 }, () =>
			Promise.race([
				ask(port, content, false),
				sleep(8000, { status: "none" }),
			]),
		),
	);
for (const [name, port] of [
	["TypeScript", PORT + 1],
	["Blood", PORT + 2],
]) {
	readsAfter = 0;
	await five(port, "close");
	readsAfter = 400;
	const [begun, before] = [Date.now(), connections];
	const answers = await five(port, long);
	const fine = answers.filter(({ status }) => status === 200).length;
	console.log(
		`5 requests of a megabyte at once through ${name}: ${fine} answered in ${Date.now() - begun} ms, on ${connections - before} new connections`,
	);
	failed += fine === 5 ? 0 : 1;
}
readsAfter = 0;
const untrusted = await ask(PORT + 3, "hello", false);
console.log(
	`without the private authority: ${untrusted.status} (the certificate must be refused, and that is an error of the provider: 502)`,
);
failed += untrusted.status === 502 ? 0 : 1;
process.exit(failed ? 1 : 0);
