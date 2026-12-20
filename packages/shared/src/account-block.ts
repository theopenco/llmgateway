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

export const DEFAULT_ACCOUNT_BLOCK_REASON: AccountBlockReason =
	ACCOUNT_BLOCK_REASONS[0];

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

export function accountBlockMessage(
	reason: string | null | undefined,
	fallback = "Your account has been deactivated. Please contact support.",
): string {
	// Internal reason code: never shown to the customer.
	if (reason === CHILD_SAFETY_REVIEW_BLOCK_REASON) {
		return CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE;
	}
	return reason?.trim()
		? `Your account has been blocked. Reason: ${reason.trim()}`
		: fallback;
}
