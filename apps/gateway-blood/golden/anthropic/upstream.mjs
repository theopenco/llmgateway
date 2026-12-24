// An Anthropic provider that answers with the entry of scripts.mjs the last `script:<name>` in the
// request asks for, and hands out Google's access tokens. Listens on UPSTREAM_PORT; with CAPTURE every
// request is appended to that file.
import { appendFileSync } from "node:fs";
import http from "node:http";

import { answers, streams, toSse } from "./scripts.mjs";

http
	.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			if (process.env.CAPTURE) {
				appendFileSync(
					process.env.CAPTURE,
					`${JSON.stringify({ url: req.url, headers: req.rawHeaders, body })}\n`,
				);
			}
			if (req.url.includes("oauth2.googleapis.com")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						access_token: "gcp-token",
						expires_in: 3600,
						token_type: "Bearer",
					}),
				);
				return;
			}
			const name =
				[...body.matchAll(/script:([a-zA-Z]+)/g)].at(-1)?.[1] ?? "plain";
			if (
				JSON.parse(body).stream === true ||
				req.url.includes("streamRawPredict")
			) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(toSse(streams[name]));
				return;
			}
			res.writeHead(200, {
				"content-type": "application/json",
				"request-id": "req_upstream",
			});
			res.end(JSON.stringify(answers[name]));
		});
	})
	.listen(Number(process.env.UPSTREAM_PORT), "127.0.0.1");
