// The scripted OpenAI-compatible upstream. It runs inside the harness, records each request byte for
// byte, and answers what the current case tells it to.
import http from "node:http";

export class Upstream {
	constructor(port) {
		this.port = port;
		this.requests = [];
		this.sockets = new Set();
		this.behaviour = undefined;
	}

	async start() {
		this.server = http.createServer((req, res) => this.handle(req, res));
		this.server.keepAliveTimeout = 620_000;
		this.server.on("connection", (socket) => {
			this.sockets.add(socket);
			socket.on("close", () => this.sockets.delete(socket));
			socket.on("error", () => {});
		});
		await new Promise((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(this.port, "127.0.0.1", resolve);
		});
	}

	handle(req, res) {
		const record = {
			method: req.method,
			url: req.url,
			httpVersion: req.httpVersion,
			headers: [],
			body: Buffer.alloc(0),
			gatewayHungUp: false,
		};
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			record.headers.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
		}
		const attempt = this.requests.push(record) - 1;
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("error", () => {});
		res.on("error", () => {});
		res.on("close", () => {
			record.gatewayHungUp = !res.writableFinished && !record.cutByScript;
		});
		req.on("end", async () => {
			record.body = Buffer.concat(chunks);
			let json;
			try {
				json = JSON.parse(record.body.toString("utf8"));
			} catch {
				json = {};
			}
			const script = this.behaviour;
			const answer = Array.isArray(script)
				? script[Math.min(attempt, script.length - 1)]
				: script;
			try {
				await answer({ req, res, json, record });
			} catch (error) {
				record.scriptError = String(error);
				res.destroy();
			}
		});
	}

	begin(behaviour) {
		this.requests = [];
		this.behaviour = behaviour;
	}

	take() {
		const taken = this.requests;
		this.requests = [];
		return taken;
	}

	/** Drops pooled connections, so both gateways meet the same connection state. */
	dropConnections() {
		for (const socket of this.sockets) {
			socket.destroy();
		}
	}

	/** Connection refused: nothing listens until `start` runs again. */
	async refuse() {
		const closed = new Promise((resolve) => this.server.close(resolve));
		this.dropConnections();
		await closed;
	}

	async stop() {
		if (this.server?.listening) {
			await this.refuse();
		}
	}
}
