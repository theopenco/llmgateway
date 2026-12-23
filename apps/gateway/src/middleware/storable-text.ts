import { HTTPException } from "hono/http-exception";

import {
	bodyContainsNul,
	checkedBodyType,
	JSON_DEPTH_MESSAGE,
	jsonExceedsDepth,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// These routes limit the size of the body before anything reads it. The first
// takes calls the platform API signed, the second takes only multipart.
const BODY_LIMITED_PATHS = ["/v1/internal/airside/inference", "/v1/files"];

/**
 * Rejects a request whose rows could not be stored, before a route reads it or
 * sends it to a provider.
 */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (c.req.url.includes("%00")) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	const type = checkedBodyType({
		method: c.req.method,
		contentType: c.req.header("content-type"),
	});
	if (type && !BODY_LIMITED_PATHS.includes(c.req.path)) {
		// Hono keeps the text it read, so the route's `c.req.json()` reuses it.
		const text = await c.req.text();
		if (bodyContainsNul(text, type)) {
			throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
		}
		if (type === "json" && jsonExceedsDepth(text)) {
			throw new HTTPException(400, { message: JSON_DEPTH_MESSAGE });
		}
	}
	return await next();
};
