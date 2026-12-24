// TypeScript has to take over a request whose provider has answered already, and no connection to it is open.
// Every client must get the answer to its own question, also when two of them ask at the same time.
// Usage: bash apps/gateway-blood/dev/check.sh hand-over
import { spawn } from "node:child_process";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const [PROVIDER, FALLBACK] = [14270, 14271];
// With the limits on there is something to give back first, so that the request moves on a moment later.
const gateways = { "limits on": 14272, "limits off": 14273 };

const event = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const first = event({ role: "assistant", content: "" });
const whole = `${first}${event({ content: "hi" }, "stop")}data: [DONE]\n\n`;
const json = (more = {}) =>
	JSON.stringify({
		id: "c1",
		object: "chat.completion",
		created: 1,
		model: "m",
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: "hi" },
				finish_reason: "stop",
			},
		],
		usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
		...more,
	});
// Whether the request streams, more headers of the provider's answer, and its parts.
const shapes = {
	"compressed answer": [false, { "content-encoding": "gzip" }, [json()]],
	"compressed stream": [true, { "content-encoding": "gzip" }, [whole]],
	"odd answer": [false, {}, [json({ usage: 5 })]],
	"odd stream at once": [true, {}, [first + event({}, 7) + whole]],
	"odd stream in parts": [true, {}, [": hello\n\n", event({}, 7), whole]],
};

const read = async (stream) => {
	let text = "";
	for await (const part of stream) {
		text += part;
	}
	return text;
};
const questionIn = (body) => JSON.parse(body).messages[0].content;
http
	.createServer(async (req, res) => {
		const [stream, headers, parts] =
			shapes[questionIn(await read(req)).split("/")[0]];
		res.writeHead(200, {
			"content-type": stream ? "text/event-stream" : "application/json",
			"content-length": Buffer.byteLength(parts.join("")),
			...headers,
		});
		for (const part of parts.slice(0, -1)) {
			res.write(part);
			await sleep(30);
		}
		res.end(parts.at(-1));
	})
	.listen(PROVIDER, "127.0.0.1");
// Takes its time and hangs up after every answer, so there is never a connection to use again.
http
	.createServer(async (req, res) => {
		const question = questionIn(await read(req));
		await sleep(200);
		res.writeHead(200, {
			"content-type": "text/event-stream",
			connection: "close",
		});
		res.write(`data: ${question}\n\n`);
		res.end("data: [DONE]\n\n");
	})
	.listen(FALLBACK, "127.0.0.1");

for (const [name, port] of Object.entries(gateways)) {
	const gateway = spawn(BLOOD_BIN, [], {
		cwd: SCRATCH,
		env: {
			...process.env,
			GATEWAY_PORT: String(port),
			GATEWAY_CATALOGUE: `${WT}/apps/gateway-blood/catalogue.json`,
			GATEWAY_FALLBACK_URL: `http://127.0.0.1:${FALLBACK}`,
			GATEWAY_RATE_LIMITS_ENABLED: String(name === "limits on"),
			LLM_OPENAI_BASE_URL: `http://127.0.0.1:${PROVIDER}`,
			GATEWAY_DEBUG_PATH: "1",
		},
		stdio: ["ignore", "ignore", "inherit"],
	});
	process.on("exit", () => gateway.kill("SIGKILL"));
}

/** The questions named in what the client got within 2 s. */
async function ask(port, shape, name) {
	try {
		const response = await fetch(
			`http://127.0.0.1:${port}/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-forwarded-for": "203.0.113.7",
					authorization: "Bearer test-token",
				},
				body: JSON.stringify({
					model: "openai/gpt-4o-mini",
					stream: shapes[shape][0],
					messages: [{ role: "user", content: `${shape}/${name}` }],
				}),
				signal: AbortSignal.timeout(2000),
			},
		);
		const text = await response.text();
		return text.match(/[^:/ ]+\/[A-Z]\b/g)?.map((found) => found.at(-1)) ?? [];
	} catch (error) {
		return [error.name];
	}
}

for (const port of Object.values(gateways)) {
	for (let i = 0; i < 200; i++) {
		const answer = await fetch(`http://127.0.0.1:${port}/livez`).catch(
			() => undefined,
		);
		if (answer?.ok) {
			break;
		}
		await sleep(50);
	}
}
let failed = 0;
const check = (what, wanted, got) => {
	const ok = JSON.stringify(wanted) === JSON.stringify(got);
	failed += ok ? 0 : 1;
	console.log(
		`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `: ${JSON.stringify(got)}`}`,
	);
};
for (const [name, port] of Object.entries(gateways)) {
	for (const shape of Object.keys(shapes)) {
		const what = `${name}, ${shape}`;
		check(`${what}: one client`, ["A"], await ask(port, shape, "A"));
		const both = await Promise.all([
			ask(port, shape, "B"),
			sleep(100).then(() => ask(port, shape, "C")),
		]);
		check(`${what}: two clients`, [["B"], ["C"]], both);
	}
}
process.exit(failed ? 1 : 0);
