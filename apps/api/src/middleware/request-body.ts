import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	bodyContainsNul,
	checkedBodyType,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * Most a signed-in user, or an identity provider with a SCIM token, may send to
 * a route without its own limit.
 */
export const MAX_BODY_BYTES = 100 * 1024 * 1024;

/**
 * Most anyone else may: sign-in, webhooks, public forms and the routes that
 * take a key. They read the body before they know who sent it.
 */
export const MAX_BODY_BYTES_SIGNED_OUT = 1024 * 1024;

/**
 * A body that takes longer to arrive has its sender signed in again at its end.
 * One second is more than an ordinary request needs, so it costs no second
 * lookup, and little enough that the first one is still current.
 */
const SLOW_BODY_MS = 1000;

/**
 * Fails the read of a refused body. Better Auth reads the body itself and logs
 * every error as a server fault, unless its name says that it is an answer.
 */
class BodyRefusal extends HTTPException {
	public override readonly name = "APIError";
	public readonly statusCode = this.status;
}

function bodyTooLarge(maxBytes: number): BodyRefusal {
	return new BodyRefusal(413, {
		message: `Request body exceeds ${maxBytes} bytes`,
	});
}

const STRIPE_WEBHOOK_PATH = "/stripe/webhook";
const limitStripeEvent = bodyLimit({
	maxSize: MAX_BODY_BYTES_SIGNED_OUT,
	onError: () => {
		throw bodyTooLarge(MAX_BODY_BYTES_SIGNED_OUT);
	},
});

const NUL_ESCAPE = "\\u0000";

/** The end of a piece of JSON that the next piece can turn into a NUL. */
function openEscape(json: string): string {
	const start = json.lastIndexOf("\\");
	if (start === -1 || !NUL_ESCAPE.startsWith(json.slice(start))) {
		return "";
	}
	let runStart = start;
	while (json[runStart - 1] === "\\") {
		runStart--;
	}
	return (start - runStart) % 2 === 0 ? json.slice(start) : "";
}

/** Says of each chunk of a body whether it completes a NUL character. */
function createNulScanner(type: "form" | "json") {
	let end = "";
	return (chunk: Buffer): boolean => {
		// Only ASCII is looked for, so one character per byte is enough.
		const text = end + chunk.toString("latin1");
		end = type === "form" ? text.slice(-2) : openEscape(text);
		return bodyContainsNul(text, type);
	};
}

/** Size up to which small chunks of a body are joined. */
export const JOINED_CHUNK_BYTES = 16 * 1024;

/**
 * The next chunk of a body, or undefined at its end. Small chunks are joined:
 * the route holds all of them, and each takes far more memory than its bytes.
 */
async function readChunk(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Buffer | undefined> {
	const joined = Buffer.allocUnsafe(JOINED_CHUNK_BYTES);
	let length = 0;
	while (length < joined.length) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		if (length + value.byteLength > joined.length) {
			return Buffer.concat([joined.subarray(0, length), value]);
		}
		joined.set(value, length);
		length += value.byteLength;
	}
	return length > 0 ? joined.subarray(0, length) : undefined;
}

/**
 * Rejects a body that is too large or holds text that cannot be stored. It is
 * checked while the route reads it, so sign-in and the route's own limit still
 * come first: the read of a refused body fails, whatever the route makes of
 * that. So does the read of a slow body whose sender may no longer act.
 */
export const requestBodyMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	// Stripe retries an event until it is accepted, so its text is not checked.
	// Without a signature the route answers before it reads the body.
	if (
		c.req.path === STRIPE_WEBHOOK_PATH &&
		c.req.header("stripe-signature") !== undefined
	) {
		return await limitStripeEvent(c, next);
	}
	const { raw } = c.req;
	if (raw.url.includes("%00")) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	if (raw.method === "GET" || raw.method === "HEAD" || !raw.body) {
		return await next();
	}

	const type = checkedBodyType({
		method: raw.method,
		contentType: raw.headers.get("content-type") ?? undefined,
	});
	const completesNul = type && createNulScanner(type);
	const reader = raw.body.getReader();
	let bytes = 0;
	let startedAt: number | undefined;
	let failure: Error | undefined;

	/** Why the sender of a slow body may no longer act, or undefined. */
	async function recheckSender(): Promise<Error | undefined> {
		try {
			const refusal = (await c.get("recheckSignIn")?.())?.refusal;
			return (
				refusal &&
				new BodyRefusal(refusal.status as ContentfulStatusCode, {
					res: refusal,
				})
			);
		} catch (error) {
			// A lookup that fails must not let the body through.
			return error instanceof Error ? error : new Error(String(error));
		}
	}

	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				startedAt ??= performance.now();
				const chunk = await readChunk(reader);
				if (!chunk) {
					if (performance.now() - startedAt > SLOW_BODY_MS) {
						failure = await recheckSender();
					}
					if (failure) {
						controller.error(failure);
					} else {
						controller.close();
					}
					return;
				}
				bytes += chunk.byteLength;
				const maxBytes =
					c.get("user") || c.get("scimOrgId")
						? MAX_BODY_BYTES
						: MAX_BODY_BYTES_SIGNED_OUT;
				if (bytes > maxBytes) {
					failure = bodyTooLarge(maxBytes);
				} else if (completesNul?.(chunk)) {
					failure = new BodyRefusal(400, { message: NUL_CHARACTER_MESSAGE });
				}
				if (failure) {
					controller.error(failure);
				} else {
					controller.enqueue(chunk);
				}
			},
		},
		{ highWaterMark: 0 },
	);
	c.req.raw = new Request(raw, { body, duplex: "half" } as RequestInit);
	await next();
	// Whatever the route made of the failed read.
	if (failure instanceof BodyRefusal && failure.res) {
		c.res = failure.res;
	} else if (failure && failure !== c.error) {
		throw failure;
	}
};
