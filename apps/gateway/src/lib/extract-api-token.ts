import { HTTPException } from "hono/http-exception";

import type { Context } from "hono";

const MISSING_API_TOKEN_MESSAGE =
	"Unauthorized: No API key provided. Expected 'Authorization: Bearer your-api-token' header or 'x-api-key: your-api-token' header";

/**
 * The token of an `Authorization: Bearer <token>` header. The scheme is
 * case-insensitive; a header with anything after the token is malformed and
 * yields nothing, so it can never pick a different key than x-api-key.
 */
export function parseBearerToken(
	authorization: string | null | undefined,
): string | null {
	return /^bearer +(\S+)$/i.exec(authorization?.trim() ?? "")?.[1] ?? null;
}

/**
 * Parses an API token from Authorization or x-api-key headers. Every step of a
 * request must use this parser so they all resolve the same key.
 */
export function parseApiTokenFromHeaders(
	header: (name: string) => string | null | undefined,
): string | null {
	const bearer = parseBearerToken(header("Authorization"));
	if (bearer) {
		return bearer;
	}

	const xApiKey = header("x-api-key");
	if (xApiKey) {
		return xApiKey;
	}

	return null;
}

export function parseApiToken(c: Pick<Context, "req">): string | null {
	return parseApiTokenFromHeaders((name) => c.req.header(name));
}

/**
 * Extracts an API token from request headers or throws a 401 when missing.
 */
export function extractApiToken(c: Pick<Context, "req">): string {
	const token = parseApiToken(c);
	if (token) {
		return token;
	}

	throw new HTTPException(401, {
		message: MISSING_API_TOKEN_MESSAGE,
	});
}
