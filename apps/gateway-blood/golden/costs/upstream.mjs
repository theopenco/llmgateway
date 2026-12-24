// Scripted OpenAI-compatible upstream: the last user message is a JSON scenario that says what to
// answer, so one gateway run yields log rows for many response shapes.
import http from "node:http";

const server = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const text = body.messages.at(-1).content;
		const at = text.indexOf("@@");
		const s = at >= 0 ? JSON.parse(text.slice(at + 2)) : {};
		const parts = s.parts ?? ["Hello", " world"];
		const finish = s.finish === undefined ? "stop" : s.finish;
		const base = { id: "chatcmpl-x", created: 1766500000, model: body.model };
		if (s.status) {
			res.writeHead(s.status, { "content-type": "application/json" });
			res.end(
				JSON.stringify(s.error ?? { error: { message: "bad", type: "x" } }),
			);
			return;
		}
		if (!body.stream) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					...base,
					object: "chat.completion",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: parts.join("") },
							finish_reason: finish,
						},
					],
					...(s.usage && { usage: s.usage }),
				}),
			);
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (choices, extra) =>
			res.write(
				`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`,
			);
		const delta = (d, f = null) => [{ index: 0, delta: d, finish_reason: f }];
		send(delta({ role: "assistant", content: "" }));
		let index = 0;
		const step = () => {
			if (index < parts.length) {
				send(delta({ content: parts[index++] }));
				// 10 is the only gap a scenario asks for.
				setTimeout(step, s.gap ? 10 : 1);
				return;
			}
			if (s.kill) {
				res.destroy();
				return;
			}
			if (finish !== null) {
				send(delta({}, finish));
			}
			if (s.usage) {
				send([], { usage: s.usage });
			}
			res.end(s.noDone ? "" : "data: [DONE]\n\n");
		};
		step();
	});
});
server.listen(Number(process.env.UPSTREAM_PORT), "127.0.0.1");
