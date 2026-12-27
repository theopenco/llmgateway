// The scripted provider. It runs inside the harness, stands in for every host a gateway calls,
// records each request byte for byte, and answers what the current case tells it to.
//
// A request reaches it in one of three ways, and `target` means the same in all of them: straight to
// a base URL on this machine; from the TypeScript gateway through lib/preload.mjs, as the provider
// would get it (https on the second port); or from Blood, which names the whole URL as to a proxy.
import http from "node:http";

import { unpacked } from "./packed.mjs";

const TOKEN_HOST = "oauth2.googleapis.com";

/** Where a request was going: { scheme, host, path }. */
function targetOf(req, encrypted) {
	const absolute = /^(https?):\/\/([^/?]+)(.*)$/is.exec(req.url);
	return absolute
		? { scheme: absolute[1], host: absolute[2], path: absolute[3] || "/" }
		: {
				scheme: encrypted ? "https" : "http",
				host: req.headers.host ?? "",
				path: req.url,
			};
}

export class Upstream {
	constructor(port) {
		this.ports = [port, port - 2];
		this.requests = [];
		this.tokens = [];
		this.sockets = new Set();
		this.behaviour = undefined;
	}

	async start() {
		this.servers = this.ports.map((port, index) => {
			const server = http.createServer((req, res) =>
				this.handle(req, res, index === 1),
			);
			server.keepAliveTimeout = 620_000;
			server.on("connection", (socket) => {
				this.sockets.add(socket);
				socket.on("close", () => this.sockets.delete(socket));
				socket.on("error", () => {});
			});
			return { server, port };
		});
		await Promise.all(
			this.servers.map(
				({ server, port }) =>
					new Promise((resolve, reject) => {
						server.once("error", reject);
						server.listen(port, "127.0.0.1", resolve);
					}),
			),
		);
	}

	handle(req, res, encrypted) {
		const target = targetOf(req, encrypted);
		const record = {
			method: req.method,
			url: `${target.scheme}://${target.host}${target.path}`,
			httpVersion: req.httpVersion,
			headers: [],
			body: Buffer.alloc(0),
			gatewayHungUp: false,
			at: Date.now(),
			/** How many were sent something before, not counting what was only fetched. */
			nth: this.requests.filter(({ method }) => method !== "GET").length,
		};
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			record.headers.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
		}
		// Access tokens are cached for an hour, so their exchange belongs to no particular attempt.
		const isToken =
			target.host === TOKEN_HOST || target.path === "/oauth2/v4/token";
		const attempt = isToken ? 0 : this.requests.length;
		(isToken ? this.tokens : this.requests).push(record);
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("error", () => {});
		res.on("error", () => {});
		res.on("close", () => {
			record.gatewayHungUp = !res.writableFinished && !record.cutByScript;
		});
		req.on("end", async () => {
			record.body = unpacked(Buffer.concat(chunks));
			let json;
			try {
				json = JSON.parse(record.body.toString("utf8"));
			} catch {
				json = {};
			}
			const script = isToken ? this.tokenAnswer : this.behaviour;
			const answer = Array.isArray(script)
				? script[Math.min(attempt, script.length - 1)]
				: script;
			// Answers look at the path as the provider would see it.
			req.url = target.path;
			try {
				await answer({ req, res, json, record, target });
			} catch (error) {
				record.scriptError = String(error);
				res.destroy();
			}
		});
	}

	begin(behaviour, tokenAnswer) {
		this.requests = [];
		this.tokens = [];
		this.behaviour = behaviour;
		this.tokenAnswer = tokenAnswer;
	}

	take() {
		const { requests, tokens } = this;
		this.requests = [];
		this.tokens = [];
		return { requests, tokens };
	}

	/** Drops pooled connections, so both gateways meet the same connection state. */
	dropConnections() {
		for (const socket of this.sockets) {
			socket.destroy();
		}
	}

	/** Connection refused: nothing listens until `start` runs again. */
	async refuse() {
		const closed = Promise.all(
			this.servers.map(
				({ server }) => new Promise((resolve) => server.close(resolve)),
			),
		);
		this.dropConnections();
		await closed;
		this.servers = undefined;
	}

	async stop() {
		if (this.servers) {
			await this.refuse();
		}
	}
}
