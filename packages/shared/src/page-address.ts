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
	return value.split(/[?#&;][^?#&;=\s]*=/)[0];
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
	if (/^\s*(?:https?:\/\/|[a-z][a-z\d+.-]*:\/\/[^/])/i.test(reference)) {
		return cleanPageAddress(reference);
	}
	// Also an address without a host, such as `file:///a.js`.
	const [, path, search] = /^([^?#]*)(\?[^#]*)?/.exec(reference) ?? [];
	// `//name:password@host` names credentials without a scheme.
	const target = path?.replace(/^(\s*\/\/)[^/]*@/, "$1");
	return `${target ?? ""}${allowedQuery(search ?? "")}`;
}

// Credentials of an address that starts a word or follows a separator in it. In
// a path, `//` can also follow other characters and names no host there.
const CREDENTIALS =
	/(^|[([{'`,;=|])((?:[a-z][a-z\d+.-]{0,30}:)?\/\/)[^/?#]*@/gi;

function cleanWord(text: string): string {
	if (!/[?#@]/.test(text)) {
		return text;
	}
	const word = text.replace(CREDENTIALS, "$1$2");
	// The scheme is bounded so a long run of letters stays linear.
	const start = word.search(/[a-z][a-z\d+.-]{0,30}:\/\//i);
	const cut = word.search(/[?#]/);
	if (start !== -1 && (cut === -1 || start < cut)) {
		return word.slice(0, start) + cleanAddressReference(word.slice(start));
	}
	// A path from the root or a parent, or anything with a query.
	return /(?:^|[^\w.])\.{0,2}\/|\?[^?=]+=/.test(word)
		? cleanAddressReference(word)
		: word;
}

// A word, up to the quote or bracket that ends an address in markup. After a
// `?` or `#`, one that directly follows a `=` opens a value instead: "…", the
// same with escaped quotes, or <…>. No run of characters can be read in two
// ways, which keeps this linear.
const WORD =
	/(?=[^\s"<>])[^\s"<>?#]*(?:[?#](?:="(?:\\[\s\S]|[^"\\])*"?|=\\"(?:\\{3}"|\\(?!")|[^"\\])*(?:\\")?|=<[^>]*>?|[^\s"<>])*)?/g;

/** Cleans every address inside a text and leaves the rest of it alone. */
export function cleanAddressesInText(text: string): string {
	return text.replace(WORD, cleanWord);
}
