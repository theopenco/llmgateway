const validationOrigin = "https://llmgateway.invalid";

/**
 * Keep an authentication redirect on the current application origin. Returns
 * `fallback` unless `target` is a same-origin path. Resolves with the WHATWG
 * parser the router uses, so `/\host`, tab/newline tricks and dot segments
 * that normalize to `//host` cannot change the origin.
 */
export function getSafeAuthRedirect(
	target: string | null | undefined,
	fallback: string,
): string {
	// A backslash only matters before the query or fragment, where the parser
	// reads it as a path separator.
	const path = target?.split(/[?#]/, 1)[0];
	if (
		!target?.startsWith("/") ||
		target.startsWith("//") ||
		path?.includes("\\")
	) {
		return fallback;
	}
	try {
		const url = new URL(target, validationOrigin);
		const resolved = `${url.pathname}${url.search}${url.hash}`;
		return url.origin === validationOrigin && !resolved.startsWith("//")
			? resolved
			: fallback;
	} catch {
		return fallback;
	}
}
