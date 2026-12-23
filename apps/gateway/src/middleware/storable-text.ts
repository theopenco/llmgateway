import { HTTPException } from "hono/http-exception";

import { NUL_CHARACTER_MESSAGE, requestContainsNul } from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

/** Rejects text that cannot be stored, before a route reads the request. */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const { url, method } = c.req;
	const contentType = c.req.header("content-type");
	// Hono keeps the text it read, so the route's `c.req.json()` reuses it.
	if (
		await requestContainsNul({ url, method, contentType }, () => c.req.text())
	) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	return await next();
};
