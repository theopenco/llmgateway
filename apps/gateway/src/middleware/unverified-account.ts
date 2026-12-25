import { isInternalApiOrigin } from "@/lib/api-origin.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { assertKeyCreatorVerified } from "@/lib/unverified-account.js";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

/**
 * Applies {@link assertKeyCreatorVerified} to every request that starts work.
 * Reads, deletions and cancellations pass. An internal hop was checked with its
 * caller's request, MCP tools send theirs back through the API, and realtime
 * sockets are checked in preflight. MCP registration takes its key from the
 * body first and checks the one it registers.
 */
export const unverifiedAccountMiddleware: MiddlewareHandler<
	ServerTypes
> = async (c, next) => {
	if (
		c.req.method !== "POST" ||
		c.req.path === "/mcp" ||
		c.req.path === "/oauth/register" ||
		c.req.path.endsWith("/cancel") ||
		isInternalApiOrigin(c)
	) {
		return await next();
	}
	const token = parseApiToken(c);
	if (token) {
		await assertKeyCreatorVerified(token, c.req.path);
	}
	return await next();
};
