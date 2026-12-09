export const LAST_USED_PROJECT_COOKIE = "llmgateway-last-used-project";

// Organization and project IDs are short alphanumeric IDs. Anything else
// (CR/LF, spaces, "=", ";", non-ASCII) is not a real ID and would make the
// Set-Cookie header invalid, so it is rejected instead of written.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidCookieId(value: unknown): value is string {
	return typeof value === "string" && ID_PATTERN.test(value);
}

export function lastUsedProjectCookieName(orgId: string): string {
	return `${LAST_USED_PROJECT_COOKIE}-${orgId}`;
}
