import { HTTPException } from "hono/http-exception";

import {
	findChildSafetyRestriction,
	recordChildSafetyEvasionAttempt,
} from "@llmgateway/db";
import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
} from "@llmgateway/shared/child-safety-review";

import type { ChildSafetyEvasionAttempt } from "@llmgateway/db";

/** Shown to a third party, e.g. an inviter; never says why. */
export const CHILD_SAFETY_RESTRICTED_MEMBER_MESSAGE =
	"This user cannot be made an owner or admin. Please contact support.";

/** 403 for an owner or admin of an organization suspended for child-safety review. */
export class ChildSafetyRestrictionError extends HTTPException {
	public constructor(message: string = CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE) {
		super(403, { message });
	}
}

/**
 * Refuse, and audit, an attempt by or for a user who owns or administers an
 * organization suspended for child-safety review: they may not create an
 * organization or become an owner or admin of another until it is lifted.
 */
export async function assertNotChildSafetyRestricted(
	userId: string,
	attempt: ChildSafetyEvasionAttempt,
	options: {
		targetOrganizationId?: string;
		actorEmail?: string;
		message?: string;
	} = {},
): Promise<void> {
	const suspendedOrganizationId = await findChildSafetyRestriction(userId);
	if (!suspendedOrganizationId) {
		return;
	}
	await recordChildSafetyEvasionAttempt({
		userId,
		suspendedOrganizationId,
		attempt,
		targetOrganizationId: options.targetOrganizationId,
		actorEmail: options.actorEmail,
	});
	throw new ChildSafetyRestrictionError(options.message);
}

/**
 * Memberships of an organization suspended for child-safety review are frozen
 * until the review ends: leaving it, being removed, demoted or deleting it
 * would otherwise lift the restriction above.
 */
export function assertMembershipNotFrozen(
	organization: { status: string | null; blockReason: string | null } | null,
): void {
	if (
		organization?.status === "inactive" &&
		organization.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON
	) {
		throw new ChildSafetyRestrictionError();
	}
}

/**
 * For paths that must not fail, such as sign-in hooks: a refusal (already
 * audited) yields null instead of an error.
 */
export async function skipIfChildSafetyRestricted<T>(
	work: Promise<T>,
): Promise<T | null> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof ChildSafetyRestrictionError) {
			return null;
		}
		throw error;
	}
}
