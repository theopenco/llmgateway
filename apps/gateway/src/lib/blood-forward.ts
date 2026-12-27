import { Readable } from "node:stream";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "undici";
import type { Dispatcher } from "undici";

/** Names the gateway that answered. */
export const ANSWERED_BY_HEADER = "x-llmgateway-gateway";

// RFC 9110 7.6.1, plus `Expect`: Node has already answered it with a 100, and
// the body is only read once the other gateway takes it.
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"expect",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/**
 * `answered`: the whole answer was passed on. `unreachable`: no connection, and
 * the request is untouched. `failed`: the connection broke after bytes went out.
 */
type ForwardOutcome = "answered" | "client_closed" | "failed" | "unreachable";

export interface ForwardResult {
	outcome: ForwardOutcome;
	/**
	 * For HEAD, left for the caller to return: Hono answers it with a copy of
	 * what the route gave, and could not tell that something was sent already.
	 */
	headAnswer?: Response;
}

function headerPairs(raw: readonly string[]): [string, string][] {
	const pairs: [string, string][] = [];
	for (let i = 0; i < raw.length; i += 2) {
		pairs.push([raw[i], raw[i + 1]]);
	}
	return pairs;
}

function headerValue(raw: readonly string[], name: string): string {
	let value = "";
	for (let i = 0; i < raw.length; i += 2) {
		if (raw[i].toLowerCase() === name) {
			value += `,${raw[i + 1]}`;
		}
	}
	return value;
}

/** What `parseApiToken` reads. */
const KEY_HEADERS = new Set(["authorization", "x-api-key"]);

/**
 * Raw name and value pairs without those that belong to one connection.
 * `Connection` can name more of them, but not the client address, which a
 * client could otherwise hide, nor the key: both gateways see the same caller.
 */
export function endToEndHeaders(
	raw: readonly string[],
	clientIpHeader?: string,
): string[] {
	const named = new Set(
		headerValue(raw, "connection")
			.toLowerCase()
			.split(",")
			.map((name) => name.trim()),
	);
	const kept: string[] = [];
	for (let i = 0; i < raw.length; i += 2) {
		const name = raw[i].toLowerCase();
		if (
			name === clientIpHeader ||
			KEY_HEADERS.has(name) ||
			!(HOP_BY_HOP_HEADERS.has(name) || named.has(name))
		) {
			kept.push(raw[i], raw[i + 1]);
		}
	}
	return kept;
}

/**
 * The body as a stream of its own, so that undici giving up on the upload does
 * not take the client's connection, and the answer on it, down as well. Nothing
 * is read before undici has a connection.
 */
function requestBody(incoming: IncomingMessage): Readable | null {
	const hasBody =
		incoming.headers["transfer-encoding"] !== undefined ||
		Number(incoming.headers["content-length"]) > 0;
	return hasBody
		? Readable.from(incoming.iterator({ destroyOnReturn: false }))
		: null;
}

function rawResponseHeaders(controller: Dispatcher.DispatchController) {
	const raw = controller.rawHeaders;
	return Array.isArray(raw)
		? raw.map((part) =>
				typeof part === "string" ? part : part.toString("latin1"),
			)
		: [];
}

/** Whether Node will send the answer chunked, which is what trailers need. */
function canSendTrailers(
	incoming: IncomingMessage,
	status: number,
	headers: string[],
): boolean {
	return (
		incoming.httpVersion === "1.1" &&
		incoming.method !== "HEAD" &&
		status !== 204 &&
		status !== 304 &&
		headerValue(headers, "content-length") === ""
	);
}

/**
 * Passes one request on and its answer back, both as they arrive and both as
 * they are: undici's `dispatch` neither decompresses nor follows redirects.
 */
export async function forwardRequest(
	pool: Pool,
	options: {
		incoming: IncomingMessage;
		outgoing: ServerResponse;
		clientIpHeader: string;
		/** Name in the certificate of the other gateway, not the `Host` header. */
		servername: string;
		onConnected: () => void;
		onUnreachable: (error: Error) => void;
	},
): Promise<ForwardResult> {
	const { incoming, outgoing } = options;
	return await new Promise((resolve) => {
		let controller: Dispatcher.DispatchController | undefined;
		let clientLeft = outgoing.destroyed;
		let trailersAllowed = false;
		let headAnswer: Response | undefined;

		const onClose = () => {
			if (!outgoing.writableFinished) {
				clientLeft = true;
				controller?.abort(new Error("The client left"));
			}
		};
		const onDrain = () => controller?.resume();
		const settle = (outcome: ForwardOutcome) => {
			outgoing.off("close", onClose).off("drain", onDrain);
			resolve({ outcome, headAnswer });
		};
		outgoing.on("close", onClose).on("drain", onDrain);

		const request: Dispatcher.DispatchOptions & { servername: string } = {
			path: incoming.url ?? "/",
			method: incoming.method ?? "GET",
			headers: endToEndHeaders(incoming.rawHeaders, options.clientIpHeader),
			body: requestBody(incoming),
			servername: options.servername,
		};
		pool.dispatch(request, {
			onRequestStart(started) {
				controller = started;
				options.onConnected();
				if (clientLeft) {
					started.abort(new Error("The client left"));
				}
			},
			onResponseStart(current, status, _headers, statusText) {
				if (status < 200) {
					return;
				}
				const raw = rawResponseHeaders(current);
				const headers = endToEndHeaders(raw);
				trailersAllowed = canSendTrailers(incoming, status, headers);
				const trailer = headerValue(raw, "trailer").slice(1);
				if (trailer && trailersAllowed) {
					headers.push("Trailer", trailer);
				}
				headers.push(ANSWERED_BY_HEADER, "blood");
				if (incoming.method === "HEAD") {
					headAnswer = new Response(null, {
						status,
						headers: headerPairs(headers),
					});
					return;
				}
				outgoing.writeHead(status, statusText, headers);
				// Sends the head at once, and unlike `flushHeaders()` as the bytes
				// that came in: that one turns them into UTF-8.
				outgoing.write(Buffer.alloc(0));
			},
			onResponseData(current, chunk) {
				if (!outgoing.write(chunk)) {
					current.pause();
				}
			},
			onResponseEnd(_current, trailers) {
				if (trailersAllowed && Object.keys(trailers).length > 0) {
					outgoing.addTrailers(trailers);
				}
				if (!headAnswer) {
					outgoing.end();
				}
				settle("answered");
			},
			onResponseError(_current, error) {
				if (clientLeft || incoming.errored) {
					settle("client_closed");
				} else if (controller) {
					// The client must not take half an answer for a whole one.
					if (outgoing.headersSent) {
						outgoing.destroy();
					}
					settle("failed");
				} else {
					options.onUnreachable(error);
					settle("unreachable");
				}
			},
		});
	});
}
