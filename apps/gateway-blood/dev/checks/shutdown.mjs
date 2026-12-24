// What a stop signal does to clients that are still reading. The TypeScript gateway is shown for
// comparison: it cuts a JSON answer off for a client that reads it slowly. Only Blood can fail this.
// Usage: bash apps/gateway-blood/dev/check.sh shutdown
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const TEXT = "0123456789abcdef".repeat(4096);
const PIECES = 192;
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 };
let answered = 0;
http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (part) => chunks.push(part));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const large = body.messages.at(-1).content === "large";
			res.on("finish", () => answered++);
			if (!body.stream) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "c1",
						object: "chat.completion",
						created: 1,
						model: "m",
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: large ? TEXT.repeat(PIECES) : "small",
								},
								finish_reason: "stop",
							},
						],
						usage,
					}),
				);
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (let i = 0; i < PIECES; i++) {
				res.write(chunk({ role: "assistant", content: TEXT }));
			}
			res.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
		});
	})
	.listen(14270, "127.0.0.1");

const children = [];
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
const start = (command, args, env) => {
	const child = spawn(command, args, {
		cwd: SCRATCH,
		env: {
			...process.env,
			LLM_OPENAI_BASE_URL: "http://127.0.0.1:14270",
			...env,
		},
		stdio: "ignore",
	});
	children.push(child);
	return child;
};
const gateways = {
	ts: () =>
		start("node", [`${WT}/apps/gateway/dist/serve.js`], {
			GATEWAY_PORT: "14271",
			METRICS_PORT: "19271",
		}),
	blood: () =>
		start(BLOOD_BIN, [], {
			GATEWAY_PORT: "14271",
			GATEWAY_CATALOGUE: `${WT}/apps/gateway-blood/catalogue.json`,
			GATEWAY_FALLBACK_URL: "http://127.0.0.1:1",
		}),
};

const request = (stream, content) => {
	const body = JSON.stringify({
		model: "openai/gpt-4o-mini",
		stream,
		messages: [{ role: "user", content }],
	});
	return `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer test-token\r\ncontent-type: application/json\r\nx-forwarded-for: 203.0.113.7\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
};
/** Opens a connection. Nothing is read from it before `read` is called. */
const dial = async () => {
	const socket = net.connect(14271, "127.0.0.1");
	const seen = {
		socket,
		parts: [],
		closed: false,
		read: () => socket.on("data", (part) => seen.parts.push(part)),
	};
	socket.on("close", () => (seen.closed = true));
	socket.on("error", () => (seen.closed = true));
	await new Promise((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	return seen;
};
const until = async (condition, ms) => {
	for (let waited = 0; waited < ms && !condition(); waited += 20) {
		await sleep(20);
	}
	return condition();
};
const textOf = (seen) => Buffer.concat(seen.parts).toString("latin1");
/** Whether the whole answer arrived: every piece of text and the end the framing promises. */
const isWhole = (stream, text) => {
	const bodyAt = text.indexOf("\r\n\r\n") + 4;
	if (text.split(TEXT).length - 1 !== PIECES) {
		return false;
	}
	return stream
		? text.endsWith("0\r\n\r\n")
		: text.length - bodyAt === Number(/content-length: (\d+)/i.exec(text)?.[1]);
};

let failed = 0;
const verdict = (gateway, what, ok) => {
	const matters = gateway === "blood";
	failed += ok || !matters ? 0 : 1;
	console.log(
		`${ok ? "ok  " : matters ? "FAIL" : "no  "} ${gateway.padEnd(5)} ${what}`,
	);
};
for (const [name, launch] of Object.entries(gateways)) {
	for (const stream of [false, true]) {
		const kind = stream ? "stream" : "json";
		const child = launch();
		let exit;
		child.on("exit", (code, signal) => (exit = signal ?? code));
		let ready = false;
		for (let i = 0; i < 100 && !ready; i++) {
			ready = await fetch("http://127.0.0.1:14271/livez").then(
				(response) => response.ok,
				() => false,
			);
			await sleep(50);
		}
		const idle = await dial();
		idle.read();
		idle.socket.write(request(false, "small"));
		await until(() => textOf(idle).includes("small"), 5000);
		const slow = await dial();
		const before = answered;
		slow.socket.write(request(stream, "large"));
		await until(() => answered > before || stream, 10_000);
		await sleep(700);
		child.kill("SIGTERM");
		verdict(
			name,
			`${kind}: closes the connection nobody uses`,
			await until(() => idle.closed, 1500),
		);
		verdict(
			name,
			`${kind}: takes no new connection`,
			await dial().then(
				() => false,
				() => true,
			),
		);
		await sleep(1500);
		verdict(
			name,
			`${kind}: waits for the slow client`,
			exit === undefined && !slow.closed,
		);
		slow.read();
		await until(() => slow.closed, 15_000);
		verdict(
			name,
			`${kind}: the slow client gets all of its ${(textOf(slow).length / 1e6).toFixed(1)} MB`,
			isWhole(stream, textOf(slow)),
		);
		await until(() => exit !== undefined, 5000);
		verdict(name, `${kind}: then exits with 0 within 5 s`, exit === 0);
		child.kill("SIGKILL");
	}
}
process.exit(failed ? 1 : 0);
