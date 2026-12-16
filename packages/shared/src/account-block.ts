import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
} from "./child-safety-review.js";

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
