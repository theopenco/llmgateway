import { createHmac } from "node:crypto";

import { getApiKeyHashSecrets } from "./api-key-hash.js";

/**
 * Collapses mailbox aliases so `a.b+x@gmail.com` and `ab@gmail.com` compare
 * equal. Dots are only insignificant for Gmail; the `+tag` suffix is dropped
 * for every domain.
 */
export function normalizeEmailForComparison(email: string): string {
	const lower = email.trim().toLowerCase();
	const at = lower.lastIndexOf("@");
	if (at < 0) {
		return lower;
	}
	let local = lower.slice(0, at).split("+")[0];
	let domain = lower.slice(at + 1);
	if (domain === "googlemail.com") {
		domain = "gmail.com";
	}
	if (domain === "gmail.com") {
		local = local.replaceAll(".", "");
	}
	return `${local}@${domain}`;
}

/**
 * Keyed hashes that identify a mailbox without storing its address, one per
 * secret of the keyring. Store the first (current) one, look up with all.
 */
export function getMailboxHashes(email: string): string[] {
	const mailbox = normalizeEmailForComparison(email);
	return getApiKeyHashSecrets().map((secret) =>
		createHmac("sha256", secret).update(`mailbox:${mailbox}`).digest("hex"),
	);
}
