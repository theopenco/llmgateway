import { HTTPException } from "hono/http-exception";

import {
	limitRequestBody,
	MAX_REQUEST_BODY_BYTES,
} from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

export const MAX_BEACON_BODY_BYTES = 64 * 1024;

/** Caps request streams before inspection, route validation, or parsing. */
export const requestBodyLimitMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const maxBytes =
		c.req.path === "/beacon"
			? MAX_BEACON_BODY_BYTES
			: MAX_REQUEST_BODY_BYTES;
	c.req.raw = limitRequestBody(c.req.raw, maxBytes, () => {
		return new HTTPException(413, {
			message: `Request body exceeds ${maxBytes} bytes`,
		});
	});
	return await next();
};
