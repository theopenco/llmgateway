import { cors } from "hono/cors";

import type { MiddlewareHandler } from "hono";
/** Request headers the gateway reads, as documented in features/metadata. */
const ALLOWED_REQUEST_HEADERS = [
	"Content-Type",
	"Content-Encoding",
	"Authorization",
	"Cache-Control",
	"x-api-key",
	"mcp-session-id",
	"MCP-Protocol-Version",
	"x-no-cache",
	"x-no-fallback",
	"x-session-id",
	"x-session-affinity",
	"session_id",
	"session-id",
	"x-request-id",
	"x-source",
	"HTTP-Referer",
	"X-Title",
];

/** Response headers browser scripts may read. */
const EXPOSED_RESPONSE_HEADERS = [
	"Content-Length",
	"mcp-session-id",
	"WWW-Authenticate",
	"Retry-After",
	"RateLimit",
	"RateLimit-Policy",
	"RateLimit-Limit",
	"RateLimit-Remaining",
	"RateLimit-Reset",
	"X-RateLimit-Limit",
	"X-RateLimit-Remaining",
	"X-RateLimit-Reset",
	"x-request-id",
	"x-llmgateway-cache",
	"x-llmgateway-semantic-cache",
	"x-llmgateway-semantic-score",
	"x-llmgateway-semantic-match",
	"x-llmgateway-prompt-id",
	"x-llmgateway-prompt-version",
	"x-llmgateway-prompt-label",
	"x-llmgateway-smart-model",
	"x-llmgateway-smart-effort",
	"x-llmgateway-smart-change",
];

// Custom metadata headers are open-ended (`X-LLMGateway-<anything>`), so a
// static allowlist cannot name them. Only well-formed names with the prefix are
// reflected from the preflight; anything else stays blocked.
const METADATA_HEADER = /^x-llmgateway-[a-z0-9][a-z0-9-]*$/i;
const MAX_REFLECTED_HEADERS = 32;

/** The `X-LLMGateway-*` names a preflight asks for, lowercased and deduped. */
export function requestedMetadataHeaders(
	requestHeaders: string | undefined,
): string[] {
	const names = new Set<string>();
	for (const raw of (requestHeaders ?? "").split(",")) {
		const name = raw.trim().toLowerCase();
		if (METADATA_HEADER.test(name)) {
			names.add(name);
		}
		if (names.size >= MAX_REFLECTED_HEADERS) {
			break;
		}
	}
	return [...names];
}

/**
 * Parses the comma-separated `GATEWAY_CORS_ORIGINS` allowlist. Entries are full
 * origins (`https://www.typingmind.com`) and may use a leading wildcard label
 * (`https://*.typingmind.com`) to match any subdomain of that host.
 */
export function parseAllowedOrigins(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((origin) => origin.trim())
		.filter(Boolean);
}

export function isAllowedOrigin(
	allowedOrigins: string[],
	origin: string,
): boolean {
	return allowedOrigins.some((pattern) => {
		if (pattern === origin) {
			return true;
		}

		const wildcardIndex = pattern.indexOf("://*.");
		if (wildcardIndex === -1) {
			return false;
		}

		const scheme = pattern.slice(0, wildcardIndex + "://".length);
		const suffix = pattern.slice(wildcardIndex + "://*".length);
		return (
			origin.startsWith(scheme) &&
			origin.endsWith(suffix) &&
			origin.length > scheme.length + suffix.length
		);
	});
}

/**
 * The gateway is a server-to-server API authenticated with a bearer API key, so
 * it sends no CORS headers by default. Browser-based clients that need direct
 * access are opted in per deployment through `GATEWAY_CORS_ORIGINS`; when that
 * variable is unset or empty the middleware is a no-op and every cross-origin
 * browser request stays blocked.
 *
 * Credentials are deliberately not allowed: requests carry the API key in the
 * `Authorization` header, never in cookies.
 */
export const corsMiddleware: MiddlewareHandler = async (c, next) => {
	const allowedOrigins = parseAllowedOrigins(process.env.GATEWAY_CORS_ORIGINS);
	if (allowedOrigins.length === 0) {
		return await next();
	}

	return await cors({
		origin: (origin) =>
			isAllowedOrigin(allowedOrigins, origin) ? origin : null,
		allowHeaders: [
			...ALLOWED_REQUEST_HEADERS,
			...requestedMetadataHeaders(
				c.req.header("Access-Control-Request-Headers"),
			),
		],
		allowMethods: ["POST", "GET", "OPTIONS", "PUT", "PATCH", "DELETE"],
		exposeHeaders: EXPOSED_RESPONSE_HEADERS,
		maxAge: 600,
	})(c, next);
};
