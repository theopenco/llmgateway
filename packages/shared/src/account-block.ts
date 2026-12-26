import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
} from "./child-safety-review.js";

/**
 * The customer-visible reasons an admin may give for a block. Fixed, neutral
 * texts: an internal category or comment never reaches the customer.
 */
export const ACCOUNT_BLOCK_REASONS = [
	"Content that violates our Terms of Use",
	"Activity that violates our Terms of Use",
	"Sharing or reselling of account access",
	"Multiple accounts created to bypass limits",
	"A payment dispute on this account",
] as const;

export type AccountBlockReason = (typeof ACCOUNT_BLOCK_REASONS)[number];

/** True for every kind of block, so it stands in for old free text. */
export const GENERAL_ACCOUNT_BLOCK_REASON: AccountBlockReason =
	"Activity that violates our Terms of Use";

/**
 * Internal block categories. Staff only: never shown to a customer, in an
 * email, an invoice or the customer audit log.
 */
export const ORGANIZATION_BLOCK_CATEGORIES = [
	"content_policy",
	"child_safety",
	"fraud",
	"multi_account_abuse",
	"key_resale",
	"other",
] as const;

export type OrganizationBlockCategory =
	(typeof ORGANIZATION_BLOCK_CATEGORIES)[number];

export const ORGANIZATION_BLOCK_CATEGORY_LABELS: Record<
	OrganizationBlockCategory,
	string
> = {
	content_policy: "Content policy",
	child_safety: "Child safety",
	fraud: "Fraud",
	multi_account_abuse: "Multi-account abuse",
	key_resale: "Key sharing or resale",
	other: "Other",
};

/**
 * The block reason a customer may see. Reasons stored as free text before the
 * fixed list may carry internal wording and can be about anything, so they
 * read as the general reason; the child-safety reason code reads as its own
 * notice.
 */
export function customerBlockReason(
	reason: string | null | undefined,
): string | null {
	const text = reason?.trim();
	if (!text) {
		return null;
	}
	if (text === CHILD_SAFETY_REVIEW_BLOCK_REASON) {
		return CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE;
	}
	return (ACCOUNT_BLOCK_REASONS as readonly string[]).includes(text)
		? text
		: GENERAL_ACCOUNT_BLOCK_REASON;
}

/**
 * Audit log metadata a customer may read: its block reason is a fixed text, and
 * a directory push refused by the person's own organization limit says only that
 * they can't be added.
 */
export function customerAuditMetadata(metadata: unknown): unknown {
	if (typeof metadata !== "object" || metadata === null) {
		return metadata;
	}
	if ("reason" in metadata && metadata.reason === "organization_limit") {
		return { ...metadata, reason: "cannot_be_added" };
	}
	if (
		!("blockReason" in metadata) ||
		typeof metadata.blockReason !== "string"
	) {
		return metadata;
	}
	return {
		...metadata,
		blockReason: customerBlockReason(metadata.blockReason),
	};
}

export function accountBlockMessage(
	reason: string | null | undefined,
	fallback = "Your account has been deactivated. Please contact support.",
): string {
	// Internal reason code: never shown to the customer.
	if (reason === CHILD_SAFETY_REVIEW_BLOCK_REASON) {
		return CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE;
	}
	const shown = customerBlockReason(reason);
	return shown ? `Your account has been blocked. Reason: ${shown}` : fallback;
}
