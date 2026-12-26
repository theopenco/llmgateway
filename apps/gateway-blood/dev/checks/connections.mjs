// How long both gateways keep a client's connection, with KEEP_ALIVE_TIMEOUT_S at 2 instead of 620. The
// time counts from the end of an answer, however long that took. The limit for a request to arrive is then
// 7 s for its head and 300 s for all of it; Node.js looks for those that are late every 30 s. A second pair takes
// one request at a time, and a request counts until its client has the whole answer or is gone.
// Usage: bash apps/gateway-blood/dev/check.sh connections
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const LONG_MS = 4500;
const LARGE = "0123456789abcdef".repeat(262_144);
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (part) => chunks.push(part));
		req.on("end", async () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const { content } = body.messages.at(-1);
			if (body.stream) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(chunk({ role: "assistant", content: "answer" }));
				await sleep(content === "long" ? LONG_MS : 0);
				res.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
				return;
			}
			await sleep(content === "long" ? LONG_MS : 0);
			const message = {
				role: "assistant",
				content: content === "large" ? LARGE : "answer",
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "c1",
					object: "chat.completion",
					created: 1,
					model: "m",
					choices: [{ index: 0, message, finish_reason: "stop" }],
					usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
				}),
			);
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
			KEEP_ALIVE_TIMEOUT_S: "2",
			LLM_OPENAI_BASE_URL: "http://127.0.0.1:14270",
			...env,
		},
		stdio: "ignore",
	});
	children.push(child);
	return child;
};
const pair = (port, env = {}) => ({
	ts: {
		port,
		child: start("node", [`${WT}/apps/gateway/dist/serve.js`], {
			GATEWAY_PORT: String(port),
			METRICS_PORT: String(port + 5000),
			...env,
		}),
	},
	blood: {
		port: port + 1,
		child: start(BLOOD_BIN, [], {
			GATEWAY_PORT: String(port + 1),
			GATEWAY_CATALOGUE:
				process.env.GATEWAY_CATALOGUE ??
				`${WT}/apps/gateway-blood/catalogue.json`,
			METRICS_PORT: String(port + 5001),
			...env,
		}),
	},
});
const gateways = pair(14271);
const narrow = pair(14273, { GATEWAY_MAX_INFLIGHT_REQUESTS: "1" });

const request = (content, { stream = false, headers = "" } = {}) => {
	const body = JSON.stringify({
		model: "openai/gpt-4o-mini",
		stream,
		messages: [{ role: "user", content }],
	});
	return `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer test-token\r\ncontent-type: application/json\r\nx-forwarded-for: 203.0.113.7\r\n${headers}content-length: ${body.length}\r\n\r\n${body}`;
};
const dial = async (port, { reads = true } = {}) => {
	const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
	const seen = { socket, text: "", closedAt: undefined };
	if (reads) {
		socket.on("data", (part) => (seen.text += part));
	}
	const gone = () => (seen.closedAt ??= performance.now());
	socket.on("end", gone);
	socket.on("close", gone);
	socket.on("error", gone);
	await new Promise((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	return seen;
};
const until = async (condition, ms) => {
	const end = performance.now() + ms;
	while (performance.now() < end && !condition()) {
		await sleep(10);
	}
	return Boolean(condition());
};
/** Sends a request and waits for the end of its answer. */
const ask = async (seen, bytes, ms = 20_000) => {
	seen.text = "";
	seen.socket.write(bytes);
	return await until(
		() => seen.text.includes('"total_tokens"') || seen.text.includes("[DONE]"),
		ms,
	);
};
const cpuSeconds = (pid) => {
	const [minutes, seconds] = execFileSync("ps", ["-o", "cputime=", "-p", pid], {
		encoding: "utf8",
	})
		.trim()
		.split(":")
		.map(Number);
	return minutes * 60 + seconds;
};

let failed = 0;
const lines = [];
const verdict = (gateway, what, ok) => {
	const matters = gateway === "blood";
	failed += ok || !matters ? 0 : 1;
	lines.push(
		`${ok ? "ok  " : matters ? "FAIL" : "no  "} ${gateway.padEnd(5)} ${what}`,
	);
};

const checks = {
	reuse: async (name, { port }) => {
		for (const stream of [false, true]) {
			const what = stream ? "stream" : "answer";
			const client = await dial(port);
			await ask(client, request("long", { stream }));
			await sleep(1400);
			verdict(
				name,
				`takes the next request 1.4 s after a ${LONG_MS / 1000} s ${what}`,
				await ask(client, request("short")),
			);
			const from = performance.now();
			await until(() => client.closedAt, 8000);
			const kept = ((client.closedAt ?? 0) - from) / 1000;
			verdict(
				name,
				`closes the unused connection after 3 to 4 s (${kept.toFixed(1)} s)`,
				kept > 2.8 && kept < 4.4,
			);
		}
	},
	blankLines: async (name, { port }) => {
		const client = await dial(port);
		await ask(client, request("short"));
		client.socket.write("\r\n");
		await sleep(100);
		verdict(
			name,
			"takes a request behind a blank line",
			await ask(client, `\r\n${request("short")}`),
		);
	},
	late: async (name, { port }) => {
		const whole = request("short");
		const half = whole.length - 20;
		const silent = await dial(port);
		const head = await dial(port);
		const body = await dial(port);
		head.socket.write(whole.slice(0, 40));
		body.socket.write(whole.slice(0, half));
		await until(() => silent.closedAt && head.closedAt, 40_000);
		for (const [what, client] of [
			["that sent nothing", silent],
			["that sent half a head", head],
		]) {
			verdict(
				name,
				`tells the client ${what} that it is late`,
				client.text ===
					"HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n",
			);
		}
		verdict(
			name,
			"still takes the rest of a body",
			await ask(body, whole.slice(half)),
		);
	},
	spin: async (name, { port, child }) => {
		const clients = [];
		for (const ending of ["keeps sending", "is done sending"]) {
			const client = await dial(port, { reads: false });
			client.socket.write(
				request("large", { headers: "connection: close\r\n" }),
			);
			clients.push({ client, ending });
		}
		await sleep(1500);
		for (const { client, ending } of clients) {
			if (ending === "keeps sending") {
				client.socket.write("x".repeat(4096));
			} else {
				client.socket.end();
			}
		}
		await sleep(500);
		const before = cpuSeconds(child.pid);
		await sleep(3000);
		const used = cpuSeconds(child.pid) - before;
		verdict(
			name,
			`rests while clients do not read their last answer (${used.toFixed(2)} s of 3 s)`,
			used < 0.6,
		);
		clients.forEach(({ client }) => client.socket.destroy());
	},
	room: async (name, { port }) => {
		const other = await dial(port);
		const isShed = async () => {
			other.text = "";
			other.socket.write(request("short"));
			await until(() => other.text.includes("}}"), 5000);
			return other.text.startsWith("HTTP/1.1 529");
		};
		await ask(other, request("short"));
		const slow = await dial(port, { reads: false });
		slow.socket.write(request("large"));
		await sleep(1500);
		verdict(
			name,
			"counts a request whose answer is not read yet",
			await isShed(),
		);
		slow.socket.on("data", (part) => (slow.text += part));
		await until(() => slow.text.includes('"total_tokens"'), 5000);
		await sleep(100);
		verdict(name, "has room again once it is", !(await isShed()));
		const gone = await dial(port);
		gone.socket.write(request("long"));
		await sleep(300);
		const wasFull = await isShed();
		gone.socket.destroy();
		await sleep(100);
		verdict(
			name,
			"has room again once a client is gone",
			wasFull && !(await isShed()),
		);
	},
};
const isReady = async ({ port }) => {
	const live = () =>
		fetch(`http://127.0.0.1:${port}/livez`).then(
			(response) => response.ok,
			() => false,
		);
	for (let i = 0; i < 200 && !(await live()); i++) {
		await sleep(50);
	}
};
await Promise.all(
	Object.entries(gateways).map(async ([name, gateway]) => {
		await isReady(gateway);
		await isReady(narrow[name]);
		await checks.room(name, narrow[name]);
		await checks.spin(name, gateway);
		await Promise.all([
			checks.reuse(name, gateway),
			checks.blankLines(name, gateway),
			checks.late(name, gateway),
		]);
	}),
);
console.log(
	lines.toSorted((a, b) => a.slice(5).localeCompare(b.slice(5))).join("\n"),
);
process.exit(failed ? 1 : 0);
