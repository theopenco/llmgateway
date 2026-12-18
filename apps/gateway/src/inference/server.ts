import { aborted } from "node:util";

import { WebSocket, WebSocketServer } from "ws";

import { findApiKeyByToken } from "@/lib/cached-queries.js";
import { parseApiTokenFromHeaders } from "@/lib/extract-api-token.js";
import { internalPrincipalHeaders } from "@/lib/internal-principal-headers.js";
import { trackPendingWork } from "@/lib/pending-work.js";
import { isAllowedOrigin, parseAllowedOrigins } from "@/middleware/cors.js";

import { logger } from "@llmgateway/logger";
import { getClientIpHeaderName } from "@llmgateway/shared/client-ip";

import {
	dispatchInference,
	MAX_MESSAGE_BYTES,
	parseFrame,
} from "./protocol.js";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const MAX_SOCKETS = 128;
const MAX_PROJECT_SOCKETS = 8;
const MAX_INFLIGHT = 4;
const MAX_DISPATCHES = MAX_SOCKETS * MAX_INFLIGHT;
let outstandingDispatches = 0;
const MAX_FRAMES = 128;
const MAX_BUFFERED_BYTES = 2 * MAX_MESSAGE_BYTES;
const IDLE_MS = 60_000;
const REQUEST_MS = 120_000;
const LIFETIME_MS = 600_000;
const WRITE_MS = 10_000;
const AUTH_MS = 5_000;

type RejectUpgrade = (
	socket: Duplex,
	status: number,
	code: string,
	message: string,
) => void;

function requestHeaders(req: IncomingMessage, token: string) {
	const incoming = new Headers();
	for (const name of [getClientIpHeaderName(), "origin"]) {
		for (const value of req.headersDistinct[name] ?? []) {
			incoming.append(name, value);
		}
	}
	const headers: Record<string, string> = {
		...internalPrincipalHeaders(incoming),
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
	};
	for (const name of [
		"user-agent",
		"x-source",
		"http-referer",
		"x-no-cache",
		"x-no-fallback",
	]) {
		const value = req.headers[name];
		if (typeof value === "string") {
			headers[name] = value;
		}
	}
	return headers;
}

export class InferenceSocketServer {
	private readonly wss = new WebSocketServer({
		noServer: true,
		clientTracking: false,
		maxPayload: MAX_MESSAGE_BYTES,
		perMessageDeflate: false,
		handleProtocols: () => false,
	});
	private readonly sessions = new Set<InferenceSession>();
	private pending = 0;
	private draining = false;

	public async upgrade(
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		reject: RejectUpgrade,
	) {
		if (this.draining || this.sessions.size + this.pending >= MAX_SOCKETS) {
			return reject(
				socket,
				503,
				"unavailable",
				"Inference sockets unavailable",
			);
		}
		const credentials = [
			...(req.headersDistinct.authorization ?? []),
			...(req.headersDistinct["x-api-key"] ?? []),
		];
		if (req.headers["sec-websocket-protocol"] || credentials.length > 1) {
			return reject(
				socket,
				400,
				"invalid_headers",
				"Use one API key header and no subprotocol",
			);
		}
		const token = parseApiTokenFromHeaders(
			(name) => req.headersDistinct[name.toLowerCase()]?.[0],
		);
		if (!token) {
			return reject(socket, 401, "unauthorized", "API key required");
		}
		const origin = req.headers.origin;
		if (
			origin !== undefined &&
			(URL.parse(origin)?.origin !== origin ||
				!isAllowedOrigin(
					parseAllowedOrigins(process.env.GATEWAY_CORS_ORIGINS),
					origin,
				))
		) {
			return reject(socket, 403, "forbidden", "Origin not allowed");
		}

		this.pending++;
		const controller = new AbortController();
		const timeout = setTimeout(() => {
			controller.abort();
			socket.destroy();
		}, AUTH_MS);
		try {
			const lookup = findApiKeyByToken(token).finally(() => {
				this.pending--;
			});
			const key = await trackPendingWork(
				Promise.race([lookup, aborted(controller.signal, controller)]),
			);
			if (socket.destroyed || !socket.writable) {
				return;
			}
			if (this.draining) {
				return reject(socket, 503, "unavailable", "Server shutting down");
			}
			if (
				!key ||
				key.status !== "active" ||
				(key.expiresAt && key.expiresAt <= new Date())
			) {
				return reject(socket, 401, "unauthorized", "Invalid API key");
			}
			const projectSockets = [...this.sessions].filter(
				(session) => session.projectId === key.projectId,
			);
			if (projectSockets.length >= MAX_PROJECT_SOCKETS) {
				return reject(
					socket,
					429,
					"too_many_connections",
					"Project socket limit reached",
				);
			}
			const headers = requestHeaders(req, token);
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				const session = new InferenceSession(ws, headers, key.projectId);
				this.sessions.add(session);
				ws.once("close", () => this.sessions.delete(session));
			});
		} finally {
			clearTimeout(timeout);
		}
	}

	public drain(graceMs: number) {
		this.draining = true;
		for (const session of this.sessions) {
			session.drain(graceMs);
		}
	}
}

class InferenceSession {
	private readonly requests = new Map<
		string,
		{ controller: AbortController; terminal: boolean }
	>();
	private readonly seen = new Set<string>();
	private frames = 0;
	private draining = false;
	private idle = this.idleTimer();
	private readonly lifetime = setTimeout(
		() => this.close(1001, "session_limit"),
		LIFETIME_MS,
	);

	public constructor(
		private readonly ws: WebSocket,
		private readonly headers: Record<string, string>,
		public readonly projectId: string,
	) {
		ws.on("error", () => this.abortAll());
		ws.once("close", () => {
			clearTimeout(this.idle);
			clearTimeout(this.lifetime);
			this.abortAll();
		});
		ws.on("message", (data, binary) => {
			if (ws.readyState !== WebSocket.OPEN) {
				return;
			}
			if (binary) {
				this.close(1003, "text_only");
				return;
			}
			if (++this.frames > MAX_FRAMES) {
				this.close(1008, "frame_limit");
				return;
			}
			this.handle(data.toString());
		});
	}

	public drain(graceMs: number) {
		this.draining = true;
		const timer = setTimeout(() => this.ws.terminate(), graceMs);
		this.ws.once("close", () => clearTimeout(timer));
		if (!this.requests.size) {
			this.close(1001, "server_shutdown");
		}
	}

	private idleTimer() {
		return setTimeout(() => this.close(1001, "idle"), IDLE_MS);
	}

	private abortAll() {
		for (const { controller } of this.requests.values()) {
			controller.abort();
		}
	}

	private close(code: number, reason: string) {
		this.abortAll();
		this.ws.close(code, reason);
	}

	private async send(frame: Record<string, unknown>) {
		if (this.ws.readyState !== WebSocket.OPEN) {
			return;
		}
		const text = JSON.stringify(frame);
		if (this.ws.bufferedAmount + Buffer.byteLength(text) > MAX_BUFFERED_BYTES) {
			this.abortAll();
			this.ws.terminate();
			return;
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				this.abortAll();
				this.ws.terminate();
				resolve();
			}, WRITE_MS);
			this.ws.send(text, (error) => {
				clearTimeout(timer);
				if (error) {
					this.abortAll();
					this.ws.terminate();
				}
				resolve();
			});
		});
	}

	private cancel(id: string, code: string) {
		const request = this.requests.get(id);
		if (request && !request.terminal && !request.controller.signal.aborted) {
			request.controller.abort();
			void this.send({ type: "error", id, code });
		}
	}

	private handle(text: string) {
		const frame = parseFrame(text);
		if (!frame) {
			void this.send({ type: "error", id: null, code: "invalid_frame" });
			return;
		}
		const { id } = frame;
		if (frame.type === "cancel") {
			this.cancel(id, "canceled");
			return;
		}
		if (this.seen.has(id)) {
			void this.send({ type: "error", id: null, code: "duplicate_id" });
			return;
		}
		this.seen.add(id);
		const active = [...this.requests.values()].filter(
			({ controller }) => !controller.signal.aborted,
		);
		if (
			this.draining ||
			active.length >= MAX_INFLIGHT ||
			outstandingDispatches >= MAX_DISPATCHES
		) {
			void this.send({
				type: "error",
				id,
				code: this.draining ? "draining" : "busy",
			});
			return;
		}

		clearTimeout(this.idle);
		const controller = new AbortController();
		const request = { controller, terminal: false };
		this.requests.set(id, request);
		const timeout = setTimeout(() => this.cancel(id, "timeout"), REQUEST_MS);
		outstandingDispatches++;
		const sseProducers: Promise<void>[] = [];
		const dispatch = dispatchInference(
			frame,
			this.headers,
			controller.signal,
			async (message) => {
				if (!controller.signal.aborted) {
					request.terminal =
						message.type !== "event" && message.type !== "start";
					await this.send({ id, ...message });
				}
			},
			sseProducers,
		).finally(() => {
			void Promise.allSettled(sseProducers).then(() => {
				outstandingDispatches--;
			});
		});
		// Bound the socket wait, not the HTTP handler's own billing and logging tail.
		void trackPendingWork(
			Promise.race([dispatch, aborted(controller.signal, controller)]),
		)
			.catch((error: unknown) => {
				if (!controller.signal.aborted) {
					logger.warn("Inference response forwarding failed");
					controller.abort();
					const code =
						error instanceof RangeError
							? "response_too_large"
							: "response_error";
					void this.send({ type: "error", id, code });
				}
			})
			.finally(() => {
				clearTimeout(timeout);
				this.requests.delete(id);

				if (!this.requests.size && this.ws.readyState === WebSocket.OPEN) {
					if (this.draining) {
						this.close(1001, "server_shutdown");
					} else {
						this.idle = this.idleTimer();
					}
				}
			});
	}
}
