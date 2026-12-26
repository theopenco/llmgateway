/**
 * The query parameters analytics may see, besides every `utm_*`: ad click ids,
 * and `ref`, our referral links. `classifyChannel` reads `utm_medium`, `gclid`,
 * `gbraid`, `wbraid`, `msclkid` and `ttclid`; PostHog's channel type also reads
 * `gad_source`.
 */
const ALLOWED_PARAMETERS = new Set([
	"gclid",
	"gbraid",
	"wbraid",
	"gad_source",
	"fbclid",
	"msclkid",
	"ttclid",
	"twclid",
	"li_fat_id",
	"ref",
]);

export function isAllowedAddressParameter(name: string): boolean {
	return name.startsWith("utm_") || ALLOWED_PARAMETERS.has(name);
}

/** Cuts off parameters that a malformed link glued to an allowed value. */
export function cleanParameterValue(value: string): string {
	return value.split(/[?#&][^?#&=\s]*=/)[0];
}

function allowedQuery(search: string): string {
	const kept = new URLSearchParams();
	for (const [name, value] of new URLSearchParams(search)) {
		if (isAllowedAddressParameter(name)) {
			kept.append(name, cleanParameterValue(value));
		}
	}
	const query = kept.toString();
	return query ? `?${query}` : "";
}

/**
 * The origin, path and allowed parameters of an absolute address. Credentials,
 * every other parameter and the fragment go; what does not parse becomes empty.
 */
export function cleanPageAddress(address: string): string {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return "";
	}
	if (!url.host) {
		return "";
	}
	return `${url.protocol}//${url.host}${url.pathname}${allowedQuery(url.search)}`;
}

/** The same for an address that may be relative, such as a link's `href`. */
export function cleanAddressReference(reference: string): string {
	if (/^\s*[a-z][a-z\d+.-]*:\/\//i.test(reference)) {
		return cleanPageAddress(reference);
	}
	const [, path, search] = /^([^?#]*)(\?[^#]*)?/.exec(reference) ?? [];
	return `${path ?? ""}${allowedQuery(search ?? "")}`;
}

// An absolute address, or a path that starts a word. The scheme is bounded so
// a long run of letters stays linear, and there is no lookbehind because older
// Safari versions reject the whole script over one.
const ADDRESS_IN_TEXT =
	/[a-z][a-z\d+.-]{0,30}:\/\/[^\s"<>]*|(^|[\s"'`(=,;:|>])(\.{0,2}\/[^\s"<>]*)/gi;

/** Cleans every address inside a text and leaves the rest of it alone. */
export function cleanAddressesInText(text: string): string {
	return text.replace(
		ADDRESS_IN_TEXT,
		(match: string, before?: string, path?: string) => {
			if (!/[?#@]/.test(match)) {
				return match;
			}
			return path === undefined
				? cleanPageAddress(match)
				: `${before ?? ""}${cleanAddressReference(path)}`;
		},
	);
}
