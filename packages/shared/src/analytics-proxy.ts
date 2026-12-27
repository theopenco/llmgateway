/**
 * Headers for a request our own origin passes on to PostHog (`/ingest`), which
 * needs neither the page's address nor cookies.
 */
export function analyticsProxyHeaders(headers: Headers): Headers {
	const forwarded = new Headers(headers);
	forwarded.delete("referer");
	forwarded.delete("cookie");
	return forwarded;
}
