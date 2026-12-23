import { HTTPException } from "hono/http-exception";

import {
	bodyContainsNul,
	checkedBodyType,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// Stripe retries an event until it is accepted, so its handler decides.
const STRIPE_WEBHOOK_PATH = "/stripe/webhook";

/**
 * Rejects text that cannot be stored. The body is checked while the route reads
 * it, so sign-in and size limits still come first: the read fails at the end of
 * a refused body, whatever the route makes of that.
 */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (c.req.path === STRIPE_WEBHOOK_PATH) {
		return await next();
	}
	const { raw } = c.req;
	const refusal = new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	if (raw.url.includes("%00")) {
		throw refusal;
	}
	const type = checkedBodyType({
		method: raw.method,
		contentType: raw.headers.get("content-type") ?? undefined,
	});
	if (!type || !raw.body) {
		return await next();
	}

	let refused = false;
	const chunks: Uint8Array[] = [];
	const checked = raw.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				chunks.push(chunk);
				controller.enqueue(chunk);
			},
			flush(controller) {
				// Only ASCII is looked for, so one character per byte is enough.
				const text = Buffer.concat(chunks).toString("latin1");
				refused = bodyContainsNul(text, type);
				if (refused) {
					controller.error(refusal);
				}
			},
		}),
	);
	c.req.raw = new Request(raw, {
		body: checked,
		duplex: "half",
	} as RequestInit);
	await next();
	if (refused) {
		throw refusal;
	}
};
