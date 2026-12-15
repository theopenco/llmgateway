import {
	EU_DATA_REGION_HEADER,
	endpointNotAvailableInRegionError,
	isEuGatewayMode,
	isEuUnavailableRoute,
} from "@/lib/eu-mode.js";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

/** Sets the header in place, or returns a copy when the headers are immutable. */
function withDataRegionHeader(res: Response): Response | undefined {
	if (res.headers.get(EU_DATA_REGION_HEADER) === "eu") {
		return undefined;
	}
	try {
		res.headers.set(EU_DATA_REGION_HEADER, "eu");
		return undefined;
	} catch {
		const copy = new Response(res.body, res);
		copy.headers.set(EU_DATA_REGION_HEADER, "eu");
		return copy;
	}
}

/**
 * EU mode: tag every response with `x-llmgateway-data-region: eu` and answer
 * routes that store content in the US with 404. No-op outside EU mode.
 */
export const euRegionMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (!isEuGatewayMode()) {
		return await next();
	}
	c.header(EU_DATA_REGION_HEADER, "eu");
	if (isEuUnavailableRoute(c.req.path)) {
		throw endpointNotAvailableInRegionError();
	}
	await next();
	const copy = withDataRegionHeader(c.res);
	if (copy) {
		c.res = copy;
	}
};
