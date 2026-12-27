/**
 * The query parameters analytics may see, besides every `utm_*`: the click and
 * campaign ids that PostHog's channel type and `classifyChannel` read, and
 * `ref`, our referral links.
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
	"gclsrc",
	"dclid",
	"igshid",
	"rdt_cid",
	"epik",
	"qclid",
	"sccid",
	"irclid",
	"mc_cid",
	"ref",
]);

export function isAllowedAddressParameter(name: string): boolean {
	return name.startsWith("utm_") || ALLOWED_PARAMETERS.has(name);
}

// Pages that differ only in the segment after these are counted together. Script
// names stay.
const PATH_VALUE =
	/(\/(?:invit(?:e|ation)s?|reset-password|share|verify-email|org\/[^/?#]+\/chat)\/)(?!\[|%5B|[\w.-]+\.(?:m?js|css)(?![\w.-]))[^/?#]+/gi;

// A query whose `?` arrives encoded, inside the path.
const ENCODED_QUERY =
	/^([^?#]*?)%3F(?:(?!%3F|%3D)[^/?#&;=\s])*(?:=|%3D)[^?#]*/i;

function cleanPath(path: string): string {
	return path.replace(ENCODED_QUERY, "$1").replace(PATH_VALUE, "$1[value]");
}

// Credentials of an address that starts a word or follows a separator in it. In
// a path, `//` can also follow other characters and names no host there.
const CREDENTIALS =
	/(^|[([{'`,;=|])((?:[a-z][a-z\d+.-]{0,30}:)?\/\/)[^/?#]*@/gi;

/**
 * Cuts off parameters that a malformed link glued to an allowed value, and all
 * that follows the path of an address in it.
 */
export function cleanParameterValue(value: string): string {
	const words: string[] = [];
	for (const word of value.split(/[?#&;][^?#&;=\s]*=/)[0].split(/(\s)/)) {
		const start = word.split(/[?#]/)[0];
		// A path or a host. Anything else is text, such as `Q&A #1`.
		const isAddress = /\/|\.[a-z]{2,}$/i.test(start);
		const kept = isAddress ? start : word;
		words.push(cleanPath(kept.replace(CREDENTIALS, "$1$2")));
		if (kept !== word) {
			break;
		}
	}
	return words.join("");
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
	return `${url.protocol}//${url.host}${cleanPath(url.pathname)}${allowedQuery(url.search)}`;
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
	return `${cleanPath(target ?? "")}${allowedQuery(search ?? "")}`;
}

// An address without a scheme: a host, then a path, query or fragment.
const BARE_HOST =
	/(?:^|[^\w./-])(?:[\w.-]+:\d+|localhost|(?:[\w-]+\.)+[a-z]{2,}|\d+(?:\.\d+){3})(?:\/|[?#].)/i;

function cleanWord(text: string): string {
	const path = cleanPath(text);
	if (!/[?#@]/.test(path)) {
		return path;
	}
	const word = path.replace(CREDENTIALS, "$1$2");
	// The scheme is bounded so a long run of letters stays linear.
	const start = word.search(/[a-z][a-z\d+.-]{0,30}:\/\//i);
	const cut = word.search(/[?#]/);
	if (start !== -1 && (cut === -1 || start < cut)) {
		return word.slice(0, start) + cleanAddressReference(word.slice(start));
	}
	// A path from the root or a parent, a bare host, or anything with a query.
	return /(?:^|[^\w.])\.{0,2}\/|\?[^?=]+=/.test(word) || BARE_HOST.test(word)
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
