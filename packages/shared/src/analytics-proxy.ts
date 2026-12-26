/**
 * Headers for a request our own origin passes on to PostHog (`/ingest`). The
 * browser adds the page's full address and our cookies; PostHog needs neither.
 */
export function analyticsProxyHeaders(headers: Headers): Headers {
	const forwarded = new Headers(headers);
	forwarded.delete("referer");
	forwarded.delete("cookie");
	return forwarded;
}
