// What clients get while Redis takes no log rows: the queue has another type, the memory is full, or it is
// a replica. Without a row nobody pays, so the TypeScript gateway fails such a request, or ends its stream with
// an error. Both gateways have to say the same and to call the provider as often.
// Usage: bash apps/gateway-blood/dev/check.sh refused-rows
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH, REDIS_PORT } = process.env;
const QUEUE = "log_queue_production";
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
let calls = 0;
http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (part) => chunks.push(part));
		req.on("end", () => {
			calls++;
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const status = Number(body.messages.at(-1).content);
			if (status !== 200) {
				res.writeHead(status, { "content-type": "application/json" });
				res.end('{"error":{"message":"broken","type":"server_error"}}');
				return;
			}
			if (body.stream) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					`${chunk({ role: "assistant", content: "answer" })}${chunk({}, "stop")}data: [DONE]\n\n`,
				);
				return;
			}
			const message = { role: "assistant", content: "answer" };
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
const start = (command, args, env) =>
	children.push(
		spawn(command, args, {
			cwd: SCRATCH,
			env: {
				...process.env,
				LLM_OPENAI_BASE_URL: "http://127.0.0.1:14270",
				...env,
			},
			stdio: "ignore",
		}),
	);
start("node", [`${WT}/apps/gateway/dist/serve.js`], {
	GATEWAY_PORT: "14271",
	METRICS_PORT: "19271",
});
start(BLOOD_BIN, [], {
	GATEWAY_PORT: "14272",
	GATEWAY_CATALOGUE:
		process.env.GATEWAY_CATALOGUE ?? `${WT}/apps/gateway-blood/catalogue.json`,
	METRICS_PORT: "19272",
});
const PORTS = { ts: 14271, blood: 14272 };

const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
	}).trim();
/** Status, body without what differs every time, and how often the provider was called. */
const ask = async (port, status, stream) => {
	const before = calls;
	const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
		method: "POST",
		headers: {
			authorization: "Bearer test-token",
			"content-type": "application/json",
			"x-forwarded-for": "203.0.113.7",
		},
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			stream,
			messages: [{ role: "user", content: String(status) }],
		}),
	});
	const text = (await response.text()).replace(
		/"(id|request_id|log_id|logId|created|apiKeyHash)":("[^"]*"|\d+)/g,
		'"$1":0',
	);
	return { status: response.status, text, calls: calls - before };
};
for (const port of Object.values(PORTS)) {
	for (let i = 0; i < 200; i++) {
		const ready = await fetch(`http://127.0.0.1:${port}/livez`).then(
			(response) => response.ok,
			() => false,
		);
		if (ready) {
			break;
		}
		await sleep(50);
	}
	await ask(port, 200, false);
}

const WAYS = {
	"another type": [() => redis("set", QUEUE, "1"), () => redis("del", QUEUE)],
	"no memory": [
		() => redis("config", "set", "maxmemory", "1"),
		() => redis("config", "set", "maxmemory", "0"),
	],
	"a replica": [
		() => redis("replicaof", "127.0.0.1", "1"),
		() => redis("replicaof", "no", "one"),
	],
};
let failed = 0;
const verdict = (what, ok, detail) => {
	failed += ok ? 0 : 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n${detail}`}`);
};
for (const [way, [begin, end]] of Object.entries(WAYS)) {
	redis("del", QUEUE);
	begin();
	await sleep(200);
	for (const status of [200, 500, 400]) {
		for (const stream of [false, true]) {
			const [ts, blood] = [
				await ask(PORTS.ts, status, stream),
				await ask(PORTS.blood, status, stream),
			].map((answer) => JSON.stringify(answer));
			verdict(
				`${way}: the provider says ${status}${stream ? " to a stream" : ""}`,
				ts === blood,
				`  ts    ${ts}\n  blood ${blood}`,
			);
		}
	}
	end();
	await sleep(100);
}
redis("del", QUEUE);
for (const [name, port] of Object.entries(PORTS)) {
	const { status } = await ask(port, 200, false);
	verdict(
		`${name} answers and logs again`,
		status === 200 && redis("rpop", QUEUE).includes('"requestId"'),
		`  status ${status}`,
	);
}
process.exit(failed ? 1 : 0);
