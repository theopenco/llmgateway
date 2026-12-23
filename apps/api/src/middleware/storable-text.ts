import { HTTPException } from "hono/http-exception";

import { NUL_CHARACTER_MESSAGE, requestContainsNul } from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// Stripe retries an event until it is accepted, so its handler decides.
const STRIPE_WEBHOOK_PATH = "/stripe/webhook";

/** Rejects text that cannot be stored, before a route reads the request. */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const { url, method, raw } = c.req;
	const contentType = c.req.header("content-type");
	// Better Auth reads the raw request itself, so only a copy is read here.
	if (
		c.req.path !== STRIPE_WEBHOOK_PATH &&
		(await requestContainsNul({ url, method, contentType }, () =>
			raw.clone().text(),
		))
	) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	return await next();
};
