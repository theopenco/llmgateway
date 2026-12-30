// What is counted when the connection to Redis breaks off in the middle of a group of commands: Redis has done all of them, and
// the gateway has heard of the first ones only. ioredis fails the rest of such a pipeline, so nothing may count twice.
// Usage: bash apps/gateway-blood/dev/check.sh redis-breaks
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH, REDIS_PORT } = process.env;
const [PROVIDER, PROXY] = [14270, 14273];

http
	.createServer((req, res) => {
		req.resume().on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify(
					req.url.endsWith("/embeddings")
						? {
								object: "list",
								model: "m",
								data: [
									{ object: "embedding", index: 0, embedding: [0.5, 0.25] },
								],
								usage: { prompt_tokens: 900, total_tokens: 900 },
							}
						: {
								id: "c1",
								object: "chat.completion",
								created: 1,
								model: "m",
								choices: [
									{
										index: 0,
										message: { role: "assistant", content: "answer" },
										finish_reason: "stop",
									},
								],
								usage: {
									prompt_tokens: 900,
									completion_tokens: 400,
									total_tokens: 1300,
								},
							},
				),
			);
		});
	})
	.listen(PROVIDER, "127.0.0.1");

/** Where the RESP value at `at` ends, or -1 when more has to come. */
function endOf(data, at) {
	const line = data.indexOf("\r\n", at);
	if (line < 0) {
		return -1;
	}
	const length = Number(data.toString("latin1", at + 1, line));
	const kind = String.fromCharCode(data[at]);
	if (kind === "$") {
		const end = length < 0 ? line + 2 : line + 4 + length;
		return end <= data.length ? end : -1;
	}
	let end = line + 2;
	for (let left = kind === "*" ? length : 0; left > 0 && end >= 0; left--) {
		end = end < data.length ? endOf(data, end) : -1;
	}
	return end;
}

/** Hands on whole values only. */
function values(take) {
	let rest = Buffer.alloc(0);
	return (part) => {
		rest = Buffer.concat([rest, part]);
		let at = 0;
		for (;;) {
			const end = at < rest.length ? endOf(rest, at) : -1;
			if (end < 0) {
				break;
			}
			take(rest.subarray(at, end));
			at = end;
		}
		rest = rest.subarray(at);
	};
}

/** The connection ends in place of the reply to the first command this one is true for. */
let isTheOne;
let breaks = 0;
net
	.createServer((client) => {
		const server = net.connect(Number(REDIS_PORT), "127.0.0.1");
		let [asked, answered, last] = [0, 0, Infinity];
		client.on(
			"data",
			values((command) => {
				const words = command.toString("latin1").split("\r\n");
				if (isTheOne?.(words.filter((_, i) => i > 0 && i % 2 === 0))) {
					isTheOne = undefined;
					last = asked;
				}
				asked++;
				server.write(command);
			}),
		);
		server.on(
			"data",
			values((reply) => {
				if (answered < last) {
					client.write(reply);
				} else if (answered === last) {
					breaks++;
					client.destroy();
				}
				answered++;
			}),
		);
		client.on("close", () => server.destroy()).on("error", () => {});
		server.on("close", () => client.destroy()).on("error", () => {});
	})
	.listen(PROXY, "127.0.0.1");

const redis = (...args) =>
	execFileSync("redis-cli", ["-p", REDIS_PORT, ...args], {
		encoding: "utf8",
	}).trim();

/** Every count in Redis. */
const counts = () =>
	Object.fromEntries(
		redis("keys", "*")
			.split("\n")
			.filter((key) => /^(client_error_log|spend_cap|limit_hits)/.test(key))
			.sort()
			.map((key) => [
				key.replace(/\d{4}-\d{2}(-\d{2})?/, "date"),
				redis("type", key) === "hash"
					? redis("hgetall", key)
					: redis("get", key),
			]),
	);

const ASKS = {
	chat: [
		"/v1/chat/completions",
		{
			model: "openai/gpt-4o-mini",
			messages: [{ role: "user", content: "a" }],
		},
	],
	embeddings: [
		"/v1/embeddings",
		{ model: "openai/text-embedding-3-small", input: "a" },
	],
};
const GROUPS = {
	"the sample of refused requests": {
		asks: 2,
		at: ([name, key]) =>
			/^incr$/i.test(name) && key.startsWith("client_error_log:"),
	},
	"what an organization has spent, after the first command": {
		asks: 1,
		at: ([name, key]) => /^expire$/i.test(name) && key.includes("spend"),
	},
	"what an organization has spent, after the last sum": {
		asks: 1,
		at: ([name, key], seen) =>
			/^incrbyfloat$/i.test(name) && key.includes("spend") && seen.add(1).size,
	},
};
const GATEWAYS = {
	ts: ["node", [`${WT}/apps/gateway/dist/serve.js`]],
	blood: [BLOOD_BIN, []],
};

async function run([command, args], path, body, { asks, at }) {
	redis("flushall");
	isTheOne = undefined;
	const child = spawn(command, args, {
		cwd: SCRATCH,
		env: {
			...process.env,
			LLM_OPENAI_BASE_URL: `http://127.0.0.1:${PROVIDER}`,
			REDIS_PORT: String(PROXY),
			GATEWAY_RATE_LIMITS_ENABLED: "true",
			GATEWAY_RATE_LIMIT_CHAT_COMPLETIONS_RPM: "1",
			GATEWAY_RATE_LIMIT_EMBEDDINGS_RPM: "1",
			GATEWAY_SPEND_CAPS_ENABLED: "true",
			GATEWAY_PORT: "14271",
			METRICS_PORT: "19271",
			GATEWAY_CATALOGUE:
				process.env.GATEWAY_CATALOGUE ??
				`${WT}/apps/gateway-blood/catalogue.json`,
		},
		stdio: "ignore",
	});
	try {
		for (let i = 0; i < 400; i++) {
			const ready = await fetch("http://127.0.0.1:14271/livez").then(
				(response) => response.ok,
				() => false,
			);
			if (ready) {
				break;
			}
			await sleep(50);
		}
		const before = breaks;
		const statuses = [];
		const seen = new Set();
		isTheOne = (words) => at(words, seen);
		for (let i = 0; i < asks; i++) {
			const response = await fetch(`http://127.0.0.1:14271${path}`, {
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			});
			await response.arrayBuffer();
			statuses.push(response.status);
		}
		await sleep(1500);
		return { breaks: breaks - before, statuses, counts: counts() };
	} finally {
		child.kill("SIGKILL");
		await sleep(100);
	}
}

let failed = 0;
for (const [name, [path, body]] of Object.entries(ASKS)) {
	for (const [what, group] of Object.entries(GROUPS)) {
		const [ts, blood] = [
			await run(GATEWAYS.ts, path, body, group),
			await run(GATEWAYS.blood, path, body, group),
		];
		const ok = ts.breaks === 1 && JSON.stringify(ts) === JSON.stringify(blood);
		failed += ok ? 0 : 1;
		console.log(
			`${ok ? "ok  " : "FAIL"} ${name}: ${what}${ok ? "" : `\n  ts    ${JSON.stringify(ts)}\n  blood ${JSON.stringify(blood)}`}`,
		);
	}
}
process.exit(failed ? 1 : 0);
