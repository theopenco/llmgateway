import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";

import { ANSWERED_BY_HEADER } from "@/lib/blood-forward.js";
import { renderGatewayError } from "@/lib/error-response.js";
import { parseApiToken } from "@/lib/extract-api-token.js";

import type { BloodGateway } from "@/lib/blood-gateway.js";
import type { ServerTypes } from "@/vars.js";
import type { HttpBindings } from "@hono/node-server";
import type { MiddlewareHandler } from "hono";

/** What takes an API key, without the video links that carry a signature. */
export function isForwardablePath(path: string): boolean {
	return (
		(/^\/(v1|v[2-4]\/ai)\//.test(path) &&
			!path.startsWith("/v1/video-assets/")) ||
		path === "/mcp"
	);
}

/** Passes requests of opted-in organizations on to the Blood gateway. */
export function bloodGatewayMiddleware(
	gateway: BloodGateway,
): MiddlewareHandler<ServerTypes> {
	return async (c, next) => {
		if (!gateway.active || !isForwardablePath(c.req.path)) {
			return await next();
		}
		// Missing on a hop inside this process, which is part of a request that
		// is already served here.
		const node = c.env as Partial<HttpBindings> | undefined;
		const token = parseApiToken(c);
		if (
			!node?.incoming ||
			!node.outgoing ||
			!token ||
			!(await gateway.wants(token, node.incoming.headers))
		) {
			return await next();
		}
		const result = await gateway.forward(node.incoming, node.outgoing);
		switch (result.outcome) {
			case "unreachable":
			case "paused":
				return await next();
			case "failed":
				if (node.outgoing.headersSent) {
					return RESPONSE_ALREADY_SENT;
				}
				c.header(ANSWERED_BY_HEADER, "blood");
				return renderGatewayError(c, 502, "Upstream connection terminated");
			case "answered":
				return result.headAnswer ?? RESPONSE_ALREADY_SENT;
			case "client_closed":
				return RESPONSE_ALREADY_SENT;
		}
	};
}
