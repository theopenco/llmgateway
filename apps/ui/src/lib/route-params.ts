import { notFound } from "next/navigation";

/** Decodes a percent-encoded route param; returns null for malformed input such as a lone `%`. */
export function safeDecodeURIComponent(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch (error) {
		if (error instanceof URIError) {
			return null;
		}
		throw error;
	}
}

/** Decodes a route param for pages and metadata; malformed input renders the 404 page. */
export function decodeRouteParam(value: string): string {
	const decoded = safeDecodeURIComponent(value);
	if (decoded === null) {
		notFound();
	}
	return decoded;
}
