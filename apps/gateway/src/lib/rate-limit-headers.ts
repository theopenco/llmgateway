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

const RATE_LIMIT_HEADER = /^(retry-after|(x-)?ratelimit)/i;

/**
 * Copy retry guidance (`Retry-After`, `RateLimit*`, `X-RateLimit-*`) from an
 * internal `app.request()` hop onto the outer response, so a client of a
 * wrapping endpoint backs off as on `/v1/chat/completions`.
 */
export function forwardRateLimitHeaders(c: Context, response: Response): void {
	for (const [name, value] of response.headers) {
		if (RATE_LIMIT_HEADER.test(name)) {
			c.header(name, value);
		}
	}
}
