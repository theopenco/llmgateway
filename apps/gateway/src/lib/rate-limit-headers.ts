import type { Context } from "hono";

export { getRateLimitHeaders } from "@llmgateway/shared/rate-limit-headers";

// Gateway-enforced limit headers a chat gate can set (spend cap, free-model
// allowance, provider cap). Upstream provider headers never reach them.
const RATE_LIMIT_HEADER = /^(?:retry-after|(?:x-)?ratelimit(?:-[a-z]+)?)$/i;

/**
 * Copy the limit headers of an in-process `/v1/chat/completions` hop onto the
 * outer response, on success and failure, so `/v1/messages`, `/v1/responses`,
 * images and the AI SDK surface report the same `Retry-After` and quota
 * fields as a direct call.
 */
export function forwardRateLimitHeaders(
	c: Pick<Context, "header">,
	response: Response,
): void {
	for (const [name, value] of response.headers) {
		if (RATE_LIMIT_HEADER.test(name)) {
			c.header(name, value);
		}
	}
}
