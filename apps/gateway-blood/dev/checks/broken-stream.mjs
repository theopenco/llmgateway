// What both gateways send and log when the provider's connection breaks in the middle of a stream.
// Usage: bash apps/gateway-blood/dev/check.sh broken-stream
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH, REDIS_PORT } = process.env;
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const start = chunk({ role: "assistant", content: "half" });
const shapes = {
	"fin-after-event": [start, "destroy"],
	"fin-mid-event": [start + 'data: {"id":"c1","obj', "destroy"],
	"reset-after-event": [start, "reset"],
	"end-after-event": [start, "end"],
	"end-mid-event": [start + 'data: {"id":"c1","obj', "end"],
	empty: [
		chunk({ role: "assistant", content: "" }) +
			chunk({}, "stop") +
			"data: [DONE]\n\n",
		"end",
	],
	malformed: [
		start + "data: {broken\n\n" + chunk({}, "stop") + "data: [DONE]\n\n",
		"end",
	],
	"finish-error": [start + chunk({}, "error") + "data: [DONE]\n\n", "end"],
	"finish-abort": [start + chunk({}, "abort") + "data: [DONE]\n\n", "end"],
	"garbled-after-event": [start, "garble"],
	silence: [start, "wait"],
	"silence-mid-event": [start + 'data: {"id":"c1","obj', "wait"],
};
http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (part) => chunks.push(part));
		req.on("end", async () => {
			const [text, then] = shapes[
				JSON.parse(Buffer.concat(chunks).toString("utf8")).messages.at(-1)
					.content
			] ?? [start + chunk({}, "stop") + "data: [DONE]\n\n", "end"];
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(text);
			await sleep(40);
			if (then === "destroy") {
				res.socket.destroy();
			}
			if (then === "reset") {
				res.socket.resetAndDestroy();
			}
			if (then === "garble") {
				res.socket.write("ZZ\r\nnot a chunk\r\n");
			}
			if (then === "end") {
				res.end();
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
				AI_STREAMING_TIMEOUT_MS: "1500",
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
	GATEWAY_FALLBACK_URL: "http://127.0.0.1:14271",
	GATEWAY_DEBUG_PATH: "1",
});
const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], { encoding: "utf8" });
const ask = (port, content) =>
	new Promise((resolve, reject) => {
		const req = http.request(
			{
				port,
				host: "127.0.0.1",
				method: "POST",
				path: "/v1/chat/completions",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
					"x-forwarded-for": "203.0.113.7",
					"x-request-id": "loss",
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (part) => chunks.push(part));
				res.on("end", () =>
					resolve({
						status: res.statusCode,
						path: res.headers["x-gateway-path"],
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
				stream: true,
				messages: [{ role: "user", content }],
			}),
		);
	});
for (const port of [14271, 14272]) {
	for (
		let i = 0;
		i < 100 &&
		!(await ask(port, "warm").then(
			(r) => r.status === 200,
			() => false,
		));
		i++
	) {
		await sleep(100);
	}
}
const settle = (text) =>
	text
		.replace(/"created":\d+/g, '"created":0')
		.replace(/(\\*"timestamp\\*":\\*")[^"\\]+/g, "$1")
		.replace(/chatcmpl-\d+/g, "chatcmpl-0")
		.replace(/"stack":"(?:[^"\\]|\\.)*"/g, '"stack":""')
		.replace(/"duration":\d+/g, '"duration":0')
		.replace(/"logId":"[^"]+"/g, "")
		.replace(
			/"(latency|throughput|uptime|totalRequests|score|ttft)[A-Za-z0-9]*":[-\d.e]+/g,
			"",
		);
const VOLATILE = new Set([
	"id",
	"requestId",
	"traceId",
	"upstreamClientRequestId",
	"duration",
	"enqueuedAt",
	"timeToFirstToken",
]);
let failed = 0;
for (const name of Object.keys(shapes)) {
	const seen = [];
	for (const port of [14271, 14272]) {
		redis("del", "log_queue_production");
		const answer = await ask(port, name);
		await sleep(150);
		const row = JSON.parse(
			redis("--raw", "lrange", "log_queue_production", "0", "0").trim() || "{}",
		);
		seen.push({
			body: settle(answer.body),
			row,
			duration: row.duration,
			path: answer.path,
		});
	}
	const [ts, blood] = seen;
	const fields = [
		...new Set([...Object.keys(ts.row), ...Object.keys(blood.row)]),
	].filter(
		(key) =>
			!VOLATILE.has(key) &&
			settle(JSON.stringify(ts.row[key]) ?? "") !==
				settle(JSON.stringify(blood.row[key]) ?? ""),
	);
	const same = ts.body === blood.body && fields.length === 0;
	failed += same ? 0 : 1;
	console.log(
		`${same ? "same" : "DIFF"}  ${name} (${ts.duration} / ${blood.duration} ms), ${blood.path}`,
	);
	if (ts.body !== blood.body || process.argv.includes("--show")) {
		console.log(
			` ts    ${ts.body.slice(ts.body.indexOf("event: error"))}\n blood ${blood.body.slice(blood.body.indexOf("event: error"))}`,
		);
	}
	for (const key of fields) {
		console.log(
			` row.${key}\n   ts    ${settle(JSON.stringify(ts.row[key]) ?? "-").slice(0, 900)}\n   blood ${settle(JSON.stringify(blood.row[key]) ?? "-").slice(0, 900)}`,
		);
	}
}
process.exit(failed ? 1 : 0);
