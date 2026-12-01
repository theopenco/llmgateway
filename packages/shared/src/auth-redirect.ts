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
	if (
		!target?.startsWith("/") ||
		target.startsWith("//") ||
		target.includes("\\")
	) {
		return fallback;
	}
	try {
		const url = new URL(target, validationOrigin);
		const path = `${url.pathname}${url.search}${url.hash}`;
		return url.origin === validationOrigin && !path.startsWith("//")
			? path
			: fallback;
	} catch {
		return fallback;
	}
}
