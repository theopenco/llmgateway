import { HTTPException } from "hono/http-exception";

import { setRefusedUrlOrganization } from "@llmgateway/actions";
import { accountBlockMessage } from "@llmgateway/shared/account-block";
import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
} from "@llmgateway/shared/child-safety-review";

import type { InferSelectModel, tables } from "@llmgateway/db";

type Organization = InferSelectModel<typeof tables.organization>;

export const ORGANIZATION_DISABLED_MESSAGE =
	"Organization has been disabled and is no longer accessible";

export const ORGANIZATION_HIGH_RISK_MESSAGE =
	"This account is under review and cannot be used. Please use the Contact Us link or email contact@llmgateway.io so we can unlock your account.";

/**
 * Reason an organization may not serve requests, or null when it may. Split
 * from the throwing helper below because the realtime and Responses paths
 * report errors as values instead of exceptions.
 */
export function getOrganizationBlockReason(
	organization: Pick<Organization, "status" | "riskFlagged"> &
		Partial<Pick<Organization, "blockReason">>,
): { status: 410 | 403; message: string } | null {
	if (organization.status === "deleted") {
		return {
			status: 410,
			message: accountBlockMessage(
				organization.blockReason,
				ORGANIZATION_DISABLED_MESSAGE,
			),
		};
	}
	// Suspended pending a child-safety review. The neutral message never
	// echoes the internal reason.
	if (
		organization.status === "inactive" &&
		organization.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON
	) {
		return { status: 403, message: CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE };
	}
	// Flagged by the abuse-IP check at sign-up or email verification and not yet
	// approved by an admin. No inference of any kind until then.
	if (organization.riskFlagged) {
		return { status: 403, message: ORGANIZATION_HIGH_RISK_MESSAGE };
	}
	return null;
}

/**
 * Throws when the organization is disabled or flagged as high risk, and names
 * it in the log of the URLs that this request has refused.
 */
export function assertOrganizationUsable(
	organization: Pick<Organization, "id" | "status" | "riskFlagged"> &
		Partial<Pick<Organization, "blockReason">>,
): void {
	setRefusedUrlOrganization(organization.id);
	const blocked = getOrganizationBlockReason(organization);
	if (blocked) {
		throw new HTTPException(blocked.status, { message: blocked.message });
	}
}
