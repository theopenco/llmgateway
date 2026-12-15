import type { Context } from "hono";

export function getRateLimitHeaders({
	policy = "requests",
	limit,
	remaining,
	reset,
	window,
}: {
	policy?: "requests" | "concurrency";
	limit: number;
	remaining: number;
	reset: number;
	window?: number;
}): Record<string, string> {
	return {
		"RateLimit-Policy": `"${policy}";q=${limit}${policy === "concurrency" ? ';qu="concurrent-requests"' : ""}${window === undefined ? "" : `;w=${window}`}`,
		RateLimit: `"${policy}";r=${remaining};t=${reset}`,
		"RateLimit-Limit": String(limit),
		"RateLimit-Remaining": String(remaining),
		"RateLimit-Reset": String(reset),
		"X-RateLimit-Limit": String(limit),
		"X-RateLimit-Remaining": String(remaining),
		"X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + reset),
	};
}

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
