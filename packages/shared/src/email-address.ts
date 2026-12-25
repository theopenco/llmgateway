// Domains whose mailboxes ignore dots in the local part.
const DOTLESS_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * The mailbox an address delivers to, for matching: lowercased, without a
 * `+tag`, and without dots for Gmail. Two addresses with the same key reach
 * the same person. Not for sending.
 */
export function mailboxKey(address: string): string {
	const lower = address.trim().toLowerCase();
	const at = lower.lastIndexOf("@");
	if (at <= 0) {
		return lower;
	}
	let local = lower.slice(0, at);
	let domain = lower.slice(at + 1);
	const plus = local.indexOf("+");
	if (plus > 0) {
		local = local.slice(0, plus);
	}
	if (DOTLESS_DOMAINS.has(domain)) {
		local = local.replace(/\./g, "");
		domain = "gmail.com";
	}
	return `${local}@${domain}`;
}

/** The domains an address may be stored under, for a coarse lookup. */
export function mailboxDomains(address: string): string[] {
	const domain = mailboxKey(address).split("@")[1] ?? "";
	return domain === "gmail.com" ? ["gmail.com", "googlemail.com"] : [domain];
}
