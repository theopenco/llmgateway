import { ACCOUNT_WORDING_PATTERN } from "@llmgateway/shared/provider-errors";

/** A longer list is not a quoted name, and each entry costs a search. */
const MAX_WORDINGS = 20;

function hasWording(text: string, wording: string): boolean {
	let index = text.indexOf(wording);
	if (index === -1) {
		return false;
	}
	// The pattern decides where a name ends: "projects/a" is not "projects/a-b".
	const pattern = new RegExp(ACCOUNT_WORDING_PATTERN.source, "iy");
	while (index !== -1) {
		pattern.lastIndex = index;
		if (pattern.exec(text)?.[0] === wording) {
			return true;
		}
		index = text.indexOf(wording, index + 1);
	}
	return false;
}

/**
 * Whether a provider's text names our account. Providers quote the request, so
 * a wording that also stands in the customer's own request, such as a tool
 * field `billing`, does not count; every other one in the text still does.
 * `request` is the body the customer sent, never the one we send upstream. It
 * is searched only for a text with such a wording, without copying it.
 */
export function namesAccount(text: string, request?: unknown): boolean {
	const missing = new Set<string>();
	for (const [wording] of text.matchAll(
		new RegExp(ACCOUNT_WORDING_PATTERN.source, "gi"),
	)) {
		missing.add(wording);
		if (request === undefined || missing.size > MAX_WORDINGS) {
			return true;
		}
	}
	const pending = [request];
	while (missing.size && pending.length) {
		const value = pending.pop();
		if (typeof value === "string") {
			for (const wording of missing) {
				if (hasWording(value, wording)) {
					missing.delete(wording);
				}
			}
		} else if (Array.isArray(value)) {
			for (const entry of value) {
				pending.push(entry);
			}
		} else if (value && typeof value === "object") {
			for (const [key, entry] of Object.entries(value)) {
				pending.push(key, entry);
			}
		}
	}
	return missing.size > 0;
}
