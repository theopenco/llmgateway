import { HTTPException } from "hono/http-exception";

import { NUL_CHARACTER_MESSAGE, requestContainsNul } from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// These routes limit the size of the body before anything reads it. The first
// takes calls the platform API signed, the second takes only multipart.
const BODY_LIMITED_PATHS = ["/v1/internal/airside/inference", "/v1/files"];

/** Rejects text that cannot be stored, before a route reads the request. */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const { url, method } = c.req;
	const contentType = c.req.header("content-type");
	// Hono keeps the text it read, so the route's `c.req.json()` reuses it.
	if (
		await requestContainsNul({ url, method, contentType }, async () =>
			BODY_LIMITED_PATHS.includes(c.req.path) ? "" : await c.req.text(),
		)
	) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	return await next();
};
