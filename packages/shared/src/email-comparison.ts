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

function getKeyedHashes(value: string): string[] {
	return getApiKeyHashSecrets().map((secret) =>
		createHmac("sha256", secret).update(value).digest("hex"),
	);
}

/** No mail server accepts a longer address (64 + "@" + 255 characters). */
const MAX_EMAIL_LENGTH = 320;

/**
 * The addresses that a mail to `email` can belong to: itself and, for
 * `jane+tag@`, `jane@`. Someone removed as `jane@` is also held as `jane+tag@`,
 * not the other way round. A longer text than an address can be counts without
 * its tag.
 */
export function getMailboxAliases(email: string): string[] {
	const mailbox = normalizeEmailForComparison(email);
	if (email.length > MAX_EMAIL_LENGTH) {
		return [mailbox];
	}
	const address = email.trim().toLowerCase();
	const tagStart = address.indexOf("+");
	const tagEnd = address.lastIndexOf("@");
	if (tagStart < 0 || tagStart > tagEnd) {
		return [mailbox];
	}
	const tag = address.slice(tagStart, tagEnd);
	const at = mailbox.lastIndexOf("@");
	return [`${mailbox.slice(0, at)}${tag}${mailbox.slice(at)}`, mailbox];
}

/**
 * Keyed hashes that identify an address without storing it, one per secret of
 * the keyring. Store the first (current) one.
 */
export function getMailboxHashes(email: string): string[] {
	return getKeyedHashes(`mailbox:${getMailboxAliases(email)[0]}`);
}

/** Hashes to look a person up with, see `getMailboxAliases`. */
export function getMailboxLookupHashes(email: string): string[] {
	return getMailboxAliases(email).flatMap(getMailboxHashes);
}

/** The same for the `externalId` a directory (SCIM) gives a person. */
export function getExternalIdHashes(externalId: string): string[] {
	return getKeyedHashes(`scim-external-id:${externalId}`);
}
