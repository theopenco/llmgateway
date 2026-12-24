// What both gateways log when the client leaves at every stage of a request.
// Usage: bash apps/gateway-blood/dev/check.sh client-leaves [--show]
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH, REDIS_PORT } = process.env;
const chunk = (delta, finish = null, more = {}) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`;
const first = chunk({ role: "assistant", content: "half an answer " });
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } })}\n\n`;
const json = JSON.stringify({
	id: "c1",
	object: "chat.completion",
	created: 1,
	model: "m",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "whole" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
});
// what the provider does, and whether the request streams
const shapes = {
	"json, no headers yet": [false, () => {}],
	"json, headers only": [
		false,
		(res) => {
			res.writeHead(200, {
				"content-type": "application/json",
				"content-length": String(json.length),
			});
			res.flushHeaders();
		},
	],
	"json, half a body": [
		false,
		(res) => {
			res.writeHead(200, {
				"content-type": "application/json",
				"content-length": String(json.length),
			});
			res.write(json.slice(0, 40));
		},
	],
	"stream, no headers yet": [true, () => {}],
	"stream, headers only": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
		},
	],
	"stream, role only": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(chunk({ role: "assistant", content: "" }));
		},
	],
	"stream, some text": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(first);
		},
	],
	"stream, finish reason seen": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(first + chunk({}, "stop"));
		},
	],
	"stream, usage seen": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(first + chunk({}, "stop") + usage);
		},
	],
	"stream, complete": [
		true,
		(res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(first + chunk({}, "stop") + usage + "data: [DONE]\n\n");
		},
	],
};
let hungUp = 0;
http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (part) => chunks.push(part));
		req.on("end", () => {
			const shape =
				shapes[
					JSON.parse(Buffer.concat(chunks).toString("utf8")).messages.at(-1)
						.content
				];
			if (shape) {
				res.on("close", () => {
					if (!res.writableEnded) {
						hungUp = Date.now();
					}
				});
				shape[1](res);
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(json);
			}
		});
	})
	.listen(14270, "127.0.0.1");
const children = [];
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
const run = (command, args, env) =>
	children.push(
		spawn(command, args, {
			cwd: SCRATCH,
			env: {
				...process.env,
				LLM_OPENAI_BASE_URL: "http://127.0.0.1:14270",
				...env,
			},
			stdio: ["ignore", "ignore", command === "node" ? "ignore" : "inherit"],
		}),
	);
run("node", [`${WT}/apps/gateway/dist/serve.js`], {
	GATEWAY_PORT: "14271",
	METRICS_PORT: "19271",
});
run(BLOOD_BIN, [], {
	GATEWAY_PORT: "14272",
	GATEWAY_CATALOGUE: `${WT}/apps/gateway-blood/catalogue.json`,
	GATEWAY_FALLBACK_URL: "http://127.0.0.1:1",
	GATEWAY_DEBUG_PATH: "1",
});
const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, "--raw", ...args], {
		encoding: "utf8",
	});
const send = (port, content, stream, leaveAfter) =>
	new Promise((resolve) => {
		const body = JSON.stringify({
			model: "openai/gpt-4o-mini",
			stream,
			messages: [{ role: "user", content }],
		});
		const socket = net.connect(port, "127.0.0.1");
		let got = "";
		socket.on("data", (data) => {
			got += data;
		});
		socket.on("error", () => resolve(got));
		socket.on("close", () => resolve(got));
		socket.write(
			`POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer test-token\r\ncontent-type: application/json\r\nx-forwarded-for: 203.0.113.7\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
		);
		setTimeout(() => socket.destroy(), leaveAfter);
	});
for (const port of [14271, 14272]) {
	for (
		let i = 0;
		i < 100 &&
		!(await send(port, "warm", false, 300)).startsWith("HTTP/1.1 200");
		i++
	) {
		await sleep(100);
	}
}
await sleep(300);
const VOLATILE = new Set([
	"id",
	"requestId",
	"traceId",
	"upstreamClientRequestId",
	"enqueuedAt",
]);
const settle = (value) =>
	(JSON.stringify(value) ?? "(absent)")
		.replace(/"logId":"[^"]+"/g, '"logId":""')
		.replace(
			/"(latency|throughput|uptime|totalRequests|score|ttft)[A-Za-z0-9]*":[-\d.e]+/g,
			"",
		);
let failed = 0;
for (const [name, [stream]] of Object.entries(shapes)) {
	const seen = [];
	for (const port of [14271, 14272]) {
		redis("del", "log_queue_production");
		hungUp = 0;
		const leftAt = Date.now() + 250;
		const got = await send(port, name, stream, 250);
		await sleep(350);
		const rows = redis("lrange", "log_queue_production", "0", "-1")
			.split("\n")
			.filter(Boolean)
			.map((row) => JSON.parse(row));
		const slots = Number(redis("zcard", "rate_limit:org_inflight:test-org-id"));
		const holds = Number(redis("hlen", "spend_hold:test-org-id"));
		seen.push({
			rows,
			row: rows[0] ?? {},
			slots,
			holds,
			abort: hungUp ? hungUp - leftAt : undefined,
			got: got.length,
		});
	}
	const [ts, blood] = seen;
	const keys = [
		...new Set([...Object.keys(ts.row), ...Object.keys(blood.row)]),
	];
	const fields = keys.filter(
		(key) =>
			!VOLATILE.has(key) &&
			(key === "duration" || key.startsWith("timeTo")
				? Math.abs((ts.row[key] ?? -99) - (blood.row[key] ?? -99)) > 40
				: settle(ts.row[key]) !== settle(blood.row[key])),
	);
	const order =
		JSON.stringify(Object.keys(ts.row)) ===
		JSON.stringify(Object.keys(blood.row));
	const same =
		ts.rows.length === blood.rows.length &&
		fields.length === 0 &&
		order &&
		blood.slots === 0 &&
		blood.holds === 0 &&
		(ts.abort === undefined) === (blood.abort === undefined);
	failed += same ? 0 : 1;
	console.log(
		`${same ? "same" : "DIFF"}  ${name}: rows ${ts.rows.length}/${blood.rows.length}, provider told ${ts.abort ?? "-"}/${blood.abort ?? "-"} ms after, slots left ${ts.slots}/${blood.slots}, holds left ${ts.holds}/${blood.holds}, key order ${order ? "same" : "differs"}`,
	);
	for (const key of fields) {
		console.log(
			`   ${key}: ${settle(ts.row[key]).slice(0, 420)}\n     blood ${settle(blood.row[key]).slice(0, 420)}`,
		);
	}
	if (process.argv.includes("--show")) {
		console.log(JSON.stringify(ts.row));
	}
}
process.exit(failed ? 1 : 0);
