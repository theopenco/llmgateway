import { HTTPException } from "hono/http-exception";

import { isInternalApiOrigin } from "@/lib/api-origin.js";

import {
	gatewayRequestBodyBytes,
	gatewayRequestBodyInflightBytes,
	gatewayRequestBodyUncollectedBytes,
} from "@llmgateway/instrumentation";
import { logger, toError } from "@llmgateway/logger";
import { resolvePathRateLimit } from "@llmgateway/shared";

import { MAX_BODY_BYTES } from "./request-body.js";

import type { ServerTypes } from "@/vars.js";
import type { Context, HonoRequest, MiddlewareHandler } from "hono";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Smallest body whose request object is followed until it is collected. */
const FOLLOWED_BODY_BYTES = 1024 * 1024;

const uncollected = new FinalizationRegistry<number>((bytes) => {
	gatewayRequestBodyUncollectedBytes.dec(bytes);
});
/**
 * The registry follows an empty token that lives as long as the request object,
 * not the object itself: V8 may keep a followed object through collections that
 * would otherwise have freed it.
 */
const tokens = new WeakMap<HonoRequest, object>();

const measures = new WeakMap<Context, RequestBodyMeasure>();

/** A failure to measure must not reach the request. */
function safely<T>(measure: () => T): T | undefined {
	try {
		return measure();
	} catch (error) {
		logger.warn("Failed to measure a request body", toError(error));
		return undefined;
	}
}

/**
 * Counts one body: in flight from the start until both the response closed and
 * the handler returned, then once in the histogram. Holds no reference to the
 * request, because the listeners below live as long as the connection's objects.
 */
class RequestBodyMeasure {
	private bytes = 0;
	private accepted = false;
	private refused = false;
	private handled = false;
	private closed: "answered" | "canceled" | undefined;
	private settled = false;

	constructor(private readonly endpoint: string) {}

	resize(bytes: number): void {
		// The rest of a refused body can still arrive after its answer.
		if (this.settled) {
			return;
		}
		gatewayRequestBodyInflightBytes.inc(bytes - this.bytes);
		this.bytes = bytes;
	}

	add(bytes: number): void {
		this.resize(this.bytes + bytes);
	}

	accept(contentLength: number): void {
		this.accepted = true;
		// The decoded size of a compressed body. NaN for a chunked one, which was
		// counted as it arrived.
		if (contentLength > 0) {
			this.resize(contentLength);
		}
	}

	handle(request: HonoRequest, error: unknown): void {
		this.handled = true;
		// Any other error before it was accepted is a client that left, or ours.
		this.refused = !this.accepted && error instanceof HTTPException;
		if (this.accepted && this.bytes >= FOLLOWED_BODY_BYTES) {
			const token = {};
			tokens.set(request, token);
			uncollected.register(token, this.bytes);
			gatewayRequestBodyUncollectedBytes.inc(this.bytes);
		}
		this.settle();
	}

	close(finished: boolean): void {
		this.closed = finished ? "answered" : "canceled";
		this.settle();
	}

	private settle(): void {
		if (!this.handled || !this.closed) {
			return;
		}
		this.settled = true;
		gatewayRequestBodyInflightBytes.dec(this.bytes);
		gatewayRequestBodyBytes.observe(
			{
				endpoint: this.endpoint,
				result: this.refused ? "refused" : this.closed,
			},
			this.bytes,
		);
	}
}

/** Counts a chunked body as it arrives; nothing has read from it yet. */
function countChunks(
	incoming: IncomingMessage,
	measure: RequestBodyMeasure,
): void {
	measure.add(incoming.readableLength);
	if (incoming.complete) {
		return;
	}
	const push = incoming.push;
	incoming.push = function (chunk: Buffer | null, encoding) {
		safely(() => measure.add(chunk?.length ?? 0));
		return push.call(this, chunk, encoding);
	};
}

function startMeasure(c: Context<ServerTypes>): RequestBodyMeasure | undefined {
	const { incoming, outgoing } = (c.env ?? {}) as {
		incoming?: IncomingMessage;
		outgoing?: ServerResponse;
	};
	// An in-process hop carries a body that was counted when it came in.
	if (!incoming || !outgoing || isInternalApiOrigin(c)) {
		return undefined;
	}
	if (c.req.method === "GET" || c.req.method === "HEAD") {
		return undefined;
	}
	const contentLength = Number(incoming.headers["content-length"]);
	const chunked = incoming.headers["transfer-encoding"] !== undefined;
	if (!chunked && !(contentLength > 0)) {
		return undefined;
	}

	const measure = new RequestBodyMeasure(
		resolvePathRateLimit(c.req.path, c.req.method)?.key ?? "other",
	);
	if (chunked) {
		countChunks(incoming, measure);
	} else {
		// A client may declare any size; past the limit it is refused unread.
		measure.resize(Math.min(contentLength, MAX_BODY_BYTES + 1));
	}
	// 'close' is emitted once: too late to listen when the client already left.
	if (outgoing.destroyed || outgoing.closed) {
		measure.close(false);
	} else {
		outgoing.once("close", () =>
			safely(() => measure.close(outgoing.writableFinished)),
		);
	}
	return measure;
}

/** Before `requestBodyMiddleware`: counts bodies without reading them. */
export const requestBodyMetricsMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	const measure = safely(() => startMeasure(c));
	if (!measure) {
		return await next();
	}
	measures.set(c, measure);
	try {
		await next();
	} finally {
		safely(() => measure.handle(c.req, c.error));
	}
};

/** After `requestBodyMiddleware`: the body is accepted, and decoded. */
export const requestBodyAcceptedMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	safely(() => measures.get(c)?.accept(Number(c.req.header("content-length"))));
	return await next();
};
