import { shortid } from "@llmgateway/db";

import type { Context } from "hono";

/**
 * The request's id: one this handler already set, else the caller's
 * `x-request-id` (trimmed), else a fresh one. Echoed on the response, and
 * forwarded on hops to `/v1/chat/completions` so the logged id matches the one
 * the client sees.
 */
export function resolveRequestId(
	c: Pick<Context, "req" | "res" | "header">,
): string {
	const requestId =
		c.res.headers.get("x-request-id") ||
		c.req.header("x-request-id")?.trim() ||
		shortid(40);
	c.header("x-request-id", requestId);
	return requestId;
}
