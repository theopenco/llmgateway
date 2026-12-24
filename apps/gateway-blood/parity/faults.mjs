// A deliberately broken gateway: TCP proxies around a healthy TypeScript gateway that change exactly
// one thing. `parity.mjs --selftest` puts it in slot B and requires the harness to notice.
//
// client -> [http proxy] -> gateway -> [redis proxy] -> Redis
//                                   -> [upstream proxy] -> scripted upstream
import net from "node:net";
import { pathToFileURL } from "node:url";

/** Each fault names the area of the comparison that has to catch it. */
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

function redisProxy(listenPort, targetPort, edit) {
	net
		.createServer((client) => {
			const server = net.connect({ host: "127.0.0.1", port: targetPort });
			link(client, server);
			// One entry per command in flight: true when the client waits for a reply Redis will not send.
			const pending = [];
			let fromClient = Buffer.alloc(0);
			let fromServer = Buffer.alloc(0);
			const flushSwallowed = () => {
				while (pending[0] === true) {
					pending.shift();
					client.write(":1\r\n");
				}
			};
			client.on("data", (bytes) => {
				fromClient = Buffer.concat([fromClient, bytes]);
				for (
					let size = respLength(fromClient);
					size > 0;
					size = respLength(fromClient)
				) {
					const args = edit(parseCommand(fromClient.subarray(0, size)));
					pending.push(args === undefined);
					if (args) {
						server.write(encodeCommand(args));
					}
					fromClient = fromClient.subarray(size);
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
					client.write(fromServer.subarray(0, size));
					fromServer = fromServer.subarray(size);
					pending.shift();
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

function upstreamProxy(listenPort, targetPort, edit) {
	net
		.createServer((client) => {
			const server = net.connect({ host: "127.0.0.1", port: targetPort });
			link(client, server);
			client.on("data", (bytes) => {
				// The gateway names the proxy's port in Host; the scripted upstream has another one.
				const text = bytes
					.toString("latin1")
					.replace(`127.0.0.1:${listenPort}`, `127.0.0.1:${targetPort}`);
				server.write(Buffer.from(edit(text), "latin1"));
			});
			server.pipe(client);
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
	redisProxy(redisPort, redisTarget, fault.command ?? ((args) => args));
	upstreamProxy(
		upstreamPort,
		upstreamTarget,
		fault.upstreamRequest ?? ((text) => text),
	);
	httpProxy(httpPort, gatewayPorts.split(","), fault);
}
