// RegExp constructor: the package's TS target rejects the `u` flag in literals.
const NON_ALPHANUMERIC = new RegExp("[^\\p{L}\\p{M}\\p{N}]", "gu");
const LATIN_ACCENTS = new RegExp("(\\p{Script=Latin})[\\u0300-\\u036f]+", "gu");

/**
 * Lowercases, strips accents from Latin letters only and drops punctuation.
 * Non-Latin marks stay, so Cyrillic "й" and "и" remain distinct.
 */
export function normalizeSearchText(str: string): string {
	return str
		.toLowerCase()
		.normalize("NFD")
		.replace(LATIN_ACCENTS, "$1")
		.replace(NON_ALPHANUMERIC, "")
		.normalize("NFC");
}
