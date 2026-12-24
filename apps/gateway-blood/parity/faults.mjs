// A deliberately broken gateway: TCP proxies around a healthy TypeScript gateway that change exactly
// one thing. `parity.mjs --selftest` puts it in slot B and requires the harness to notice.
//
// client -> [http proxy] -> gateway -> [redis proxy] -> Redis
//                                   -> [upstream proxy] -> scripted upstream
import net from "node:net";
import { pathToFileURL } from "node:url";

import { FOUR, MANY } from "./lib/providers.mjs";

/**
 * Each fault names the area of the comparison that has to catch it, and the cases to try it on when
 * they are not the two ordinary ones. Without an area nothing may differ.
 */
export const FAULTS = {
	none: { area: undefined },
	// Not a fault: requests alternate between two processes, as they do between Blood and its fallback.
	"two-processes": { area: undefined, processes: 2 },
	"number-format": {
		area: "response",
		body: (text) => text.replace(/"cost":0\.0000(\d)(\d+)/, '"cost":$1.$2e-5'),
	},
	"lost-sse-event": {
		area: "response",
		body: (text) => {
			const events = text.split("\n\n");
			return events.length > 5 ? events.toSpliced(3, 1).join("\n\n") : text;
		},
	},
	"response-header-missing": {
		area: "response",
		head: (text) => text.replace(/x-ratelimit-reset: [^\r]*\r\n/i, ""),
	},
	"log-key-order": {
		area: "log",
		command: (args) => {
			if (args[0] === "lpush") {
				args[2] = args[2].replace(
					/("requestedModel":"[^"]*"),("requestedProvider":[^,]*)/,
					"$2,$1",
				);
			}
			return args;
		},
	},
	"log-value-type": {
		area: "log",
		command: (args) => {
			if (args[0] === "lpush") {
				args[2] = args[2].replace(
					/"promptTokens":"(\d+)"/,
					'"promptTokens":$1',
				);
			}
			return args;
		},
	},
	"redis-command-missing": {
		area: "redis",
		command: (args) =>
			args[0] === "expire" && args[1].startsWith("spend_cap:daily")
				? undefined
				: args,
	},
	"redis-wrong-ttl": {
		area: "redis",
		command: (args) => {
			if (args[0] === "expire" && args[1].startsWith("spend_cap:monthly")) {
				args[2] = "3024001";
			}
			return args;
		},
	},
	"hold-not-released": {
		area: "state",
		command: (args) => (args[0] === "hdel" ? undefined : args),
	},
	"upstream-header-changed": {
		area: "upstream",
		upstreamRequest: (text) =>
			text.replace("accept-language: *", "accept-language: x"),
	},
	// From here on every provider is configured, and the cases speak the other APIs.
	"none-all-providers": {
		area: undefined,
		cases: [
			"retry/access-token/granted",
			"format/anthropic/thoughts-and-tools-stream",
			"format/converse/thoughts-and-tools-stream",
			"format/google/thoughts-and-tools",
		],
	},
	// Not a fault either: lookups may come in any order as long as they are the same.
	"cached-reads-swapped": {
		area: undefined,
		cases: [`name/session/${MANY.id}`],
		swapsReads: true,
	},
	"cached-read-of-another-key": {
		area: "redis",
		cases: [`name/session/${MANY.id}`],
		command: (args) => {
			if (args[2] === "drizzle:tables:provider_routing_settings") {
				args[1] = `${args[1].slice(0, -1)}x`;
			}
			return args;
		},
	},
	"wrong-host": {
		area: "upstream",
		cases: [`name/session/${FOUR.id}`],
		upstreamRequest: (text) =>
			text.replace(/(host: [^\r]*)[a-z](?=\r)/i, "$1_"),
	},
	"anthropic-version-changed": {
		area: "upstream",
		cases: ["format/anthropic/text"],
		upstreamRequest: (text) =>
			text.replace(
				"anthropic-version: 2023-06-01",
				"anthropic-version: 2023-06-02",
			),
	},
	"anthropic-cache-mark-lost": {
		area: "upstream",
		cases: ["params/cache_control/anthropic"],
		upstreamRequest: (text) =>
			text.replace('"cache_control"', '"cache_contro1"'),
	},
	"google-path-changed": {
		area: "upstream",
		cases: ["format/google/text-stream"],
		upstreamRequest: (text) => text.replace("alt=sse", "alt=SSE"),
	},
	"token-signature-wrong": {
		area: "upstream",
		cases: ["retry/access-token/granted"],
		upstreamRequest: (text) =>
			text.replace(/(assertion=[^.&]+\.[^.&]+\.)(....)(....)/, "$1$3$2"),
	},
	"converse-frame-misread": {
		area: "response",
		cases: ["format/converse/text-stream"],
		upstreamAnswer: (text) => text.replace("weather in", "weather on"),
	},
	"anthropic-event-misread": {
		area: "response",
		cases: ["format/anthropic/thoughts-and-tools-stream"],
		upstreamAnswer: (text) => text.replaceAll("partial_json", "partial_js0n"),
	},
	"google-thought-as-text": {
		area: "response",
		cases: ["format/google/thoughts"],
		upstreamAnswer: (text) => text.replace('"thought":true', '"thought":null'),
	},
	"responses-reasoning-lost": {
		area: "response",
		cases: ["format/responses/thoughts-stream"],
		upstreamAnswer: (text) =>
			text.replaceAll(
				"response.reasoning_summary_text.delta",
				"response.reasoning_summary_text.de1ta",
			),
	},
	"retried-attempt-not-logged": {
		area: "log",
		cases: ["retry/next-provider/500"],
		command: (args) =>
			args[0] === "lpush" && args[2].includes('"retried":true')
				? undefined
				: args,
	},
	"provider-limit-not-counted": {
		area: "state",
		cases: ["limits/limit_first/first"],
		command: (args) =>
			args[1]?.startsWith("rate_limit:provider_cap:") && args[0] === "zadd"
				? undefined
				: args,
	},
};

/** Length of the first complete RESP value in `bytes`, or 0 while it is incomplete. */
function respLength(bytes, start = 0) {
	const lineEnd = bytes.indexOf("\r\n", start);
	if (lineEnd === -1) {
		return 0;
	}
	const type = String.fromCharCode(bytes[start]);
	const count = Number(bytes.toString("latin1", start + 1, lineEnd));
	let end = lineEnd + 2;
	if (type === "$" && count >= 0) {
		end += count + 2;
		return end <= bytes.length ? end - start : 0;
	}
	if (type === "*") {
		for (let i = 0; i < count; i++) {
			const length = respLength(bytes, end);
			if (length === 0) {
				return 0;
			}
			end += length;
		}
	}
	return end - start;
}

function parseCommand(bytes) {
	const args = [];
	let at = bytes.indexOf("\r\n") + 2;
	while (at < bytes.length) {
		const lineEnd = bytes.indexOf("\r\n", at);
		const length = Number(bytes.toString("latin1", at + 1, lineEnd));
		args.push(bytes.toString("utf8", lineEnd + 2, lineEnd + 2 + length));
		at = lineEnd + 2 + length + 2;
	}
	return args;
}

const encodeCommand = (args) =>
	Buffer.from(
		`*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`,
	);

function link(from, to) {
	for (const [one, other] of [
		[from, to],
		[to, from],
	]) {
		one.on("error", () => other.destroy());
		one.on("close", () => other.destroy());
	}
}

const isCachedRead = (args) =>
	/^m?get$/i.test(args[0]) && args[1].startsWith("drizzle:cache:");

/** What the reply to a command in flight is for: the client, nobody, or the second of a swapped pair. */
const [ANSWER, SWALLOWED, LATE] = ["answer", "swallowed", "late"];

function redisProxy(listenPort, targetPort, { command: edit, swapsReads }) {
	net
		.createServer((client) => {
			const server = net.connect({ host: "127.0.0.1", port: targetPort });
			link(client, server);
			const pending = [];
			let late;
			let fromClient = Buffer.alloc(0);
			let fromServer = Buffer.alloc(0);
			const flushSwallowed = () => {
				while (pending[0] === SWALLOWED) {
					pending.shift();
					client.write(":1\r\n");
				}
			};
			const nextCommand = () => {
				const size = respLength(fromClient);
				if (size === 0) {
					return undefined;
				}
				const args = parseCommand(fromClient.subarray(0, size));
				fromClient = fromClient.subarray(size);
				return args;
			};
			const forward = (args, purpose = ANSWER) => {
				const edited = edit ? edit(args) : args;
				pending.push(edited ? purpose : SWALLOWED);
				if (edited) {
					server.write(encodeCommand(edited));
				}
			};
			client.on("data", (bytes) => {
				fromClient = Buffer.concat([fromClient, bytes]);
				let args = nextCommand();
				while (args) {
					let following = nextCommand();
					if (
						swapsReads &&
						following &&
						isCachedRead(args) &&
						isCachedRead(following)
					) {
						forward(following, LATE);
						forward(args);
						following = nextCommand();
					} else {
						forward(args);
					}
					args = following;
				}
				flushSwallowed();
			});
			server.on("data", (bytes) => {
				fromServer = Buffer.concat([fromServer, bytes]);
				for (
					let size = respLength(fromServer);
					size > 0;
					size = respLength(fromServer)
				) {
					const reply = fromServer.subarray(0, size);
					fromServer = fromServer.subarray(size);
					if (pending.shift() === LATE) {
						late = reply;
					} else {
						client.write(reply);
						if (late) {
							client.write(late);
							late = undefined;
						}
					}
					flushSwallowed();
				}
			});
		})
		.listen(listenPort, "127.0.0.1");
}

/** Holds each response back until it is complete, then sends the edited version. */
function httpProxy(
	listenPort,
	targetPorts,
	{ head: editHead, body: editBody },
) {
	let connections = 0;
	net
		.createServer((client) => {
			const port = targetPorts[connections++ % targetPorts.length];
			const server = net.connect({ host: "127.0.0.1", port });
			link(client, server);
			client.pipe(server);
			if (!editHead && !editBody) {
				server.pipe(client);
				return;
			}
			let received = Buffer.alloc(0);
			server.on("data", (bytes) => {
				received = Buffer.concat([received, bytes]);
				const split = received.indexOf("\r\n\r\n");
				if (split === -1) {
					return;
				}
				const head = received.toString("latin1", 0, split + 4);
				const rest = received.subarray(split + 4);
				const length = /\r\ncontent-length: (\d+)/i.exec(head);
				const complete = length
					? rest.length >= Number(length[1])
					: rest.includes("\r\n0\r\n\r\n");
				if (!complete) {
					return;
				}
				received = Buffer.alloc(0);
				if (!editBody) {
					client.write(
						Buffer.concat([Buffer.from(editHead(head), "latin1"), rest]),
					);
					return;
				}
				const body = length ? rest : dechunk(rest);
				const edited = Buffer.from(editBody(body.toString("utf8")));
				client.write(
					Buffer.concat(
						length
							? [
									Buffer.from(
										head.replace(
											/(content-length: )\d+/i,
											`$1${edited.length}`,
										),
										"latin1",
									),
									edited,
								]
							: [
									Buffer.from(head, "latin1"),
									Buffer.from(`${edited.length.toString(16)}\r\n`),
									edited,
									Buffer.from("\r\n0\r\n\r\n"),
								],
					),
				);
			});
		})
		.listen(listenPort, "127.0.0.1");
}

function dechunk(bytes) {
	const parts = [];
	let at = 0;
	for (;;) {
		const lineEnd = bytes.indexOf("\r\n", at);
		const size = Number.parseInt(bytes.toString("latin1", at, lineEnd), 16);
		if (!size) {
			return Buffer.concat(parts);
		}
		parts.push(bytes.subarray(lineEnd + 2, lineEnd + 2 + size));
		at = lineEnd + 2 + size + 2;
	}
}

/** Edits must keep the length: a request may arrive in pieces and its length went ahead of it. */
function upstreamProxy(
	listenPort,
	targetPort,
	{ upstreamRequest = (text) => text, upstreamAnswer },
) {
	net
		.createServer((client) => {
			const server = net.connect({ host: "127.0.0.1", port: targetPort });
			link(client, server);
			client.on("data", (bytes) => {
				// The gateway names the proxy's port in Host; the scripted upstream has another one.
				const text = bytes
					.toString("latin1")
					.replace(`127.0.0.1:${listenPort}`, `127.0.0.1:${targetPort}`);
				server.write(Buffer.from(upstreamRequest(text), "latin1"));
			});
			if (upstreamAnswer) {
				server.on("data", (bytes) =>
					client.write(
						Buffer.from(upstreamAnswer(bytes.toString("latin1")), "latin1"),
					),
				);
			} else {
				server.pipe(client);
			}
		})
		.listen(listenPort, "127.0.0.1");
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const [
		name,
		httpPort,
		gatewayPorts,
		redisPort,
		redisTarget,
		upstreamPort,
		upstreamTarget,
	] = process.argv.slice(2);
	const fault = FAULTS[name];
	redisProxy(redisPort, redisTarget, fault);
	// The second pair carries what was meant for https; see lib/upstream.mjs.
	for (const below of [0, 2]) {
		upstreamProxy(upstreamPort - below, upstreamTarget - below, fault);
	}
	httpProxy(httpPort, gatewayPorts.split(","), fault);
}
