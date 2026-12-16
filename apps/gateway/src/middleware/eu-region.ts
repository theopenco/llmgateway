import {
	DATA_REGION_HEADER,
	endpointNotAvailableInRegionError,
	getLogGatewayRegion,
	isEuUnavailableRoute,
} from "@/lib/eu-mode.js";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

// Only stateless adapters that re-enter chat and non-inference reads. New
// routes, uploads, stored state, RPC and asynchronous work fail closed.
const usOnlyRoutes = new Set([
	"GET /",
	"GET /livez",
	"GET /health/deep",
	"GET /json",
	"GET /openapi.json",
	"GET /docs",
	"GET /robots.txt",
	"GET /.well-known/security.txt",
	"GET /v1/key",
	"GET /v1/credits",
	"GET /v1/models",
	"POST /v1/chat/completions",
	"POST /v1/messages",
	"POST /v1/responses",
	...[1, 2, 3, 4].map((version) => `POST /v${version}/ai/language-model`),
]);

function withDataRegionHeader(
	res: Response,
	region: string,
): Response | undefined {
	if (res.headers.get(DATA_REGION_HEADER) === region) {
		return undefined;
	}
	try {
		res.headers.set(DATA_REGION_HEADER, region);
		return undefined;
	} catch {
		const copy = new Response(res.body, res);
		copy.headers.set(DATA_REGION_HEADER, region);
		return copy;
	}
}

export const regionMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	const region = getLogGatewayRegion();
	if (!region) {
		return await next();
	}
	c.header(DATA_REGION_HEADER, region);
	const unavailable =
		region === "eu"
			? isEuUnavailableRoute(c.req.path)
			: !usOnlyRoutes.has(`${c.req.method} ${c.req.path}`);
	if (unavailable) {
		throw endpointNotAvailableInRegionError();
	}
	await next();
	const copy = withDataRegionHeader(c.res, region);
	if (copy) {
		c.res = copy;
	}
};
