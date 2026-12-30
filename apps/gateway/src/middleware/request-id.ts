import { toIndexedText } from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

/**
 * Shortens a caller's `x-request-id` that is too long for the tables it is
 * stored in, before any route reads it.
 */
export const requestIdMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const requestId = c.req.header("x-request-id")?.trim();
	if (requestId) {
		const stored = toIndexedText(requestId);
		if (stored !== requestId) {
			c.req.raw.headers.set("x-request-id", stored);
		}
	}
	return await next();
};
