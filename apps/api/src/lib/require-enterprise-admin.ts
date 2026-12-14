import { HTTPException } from "hono/http-exception";

import { db } from "@llmgateway/db";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

/**
 * Ensures the authenticated user is an owner/admin of an enterprise
 * organization. Member-level usage analytics expose every member's spend, so
 * they are restricted to organization administrators on the enterprise plan.
 */
export async function requireEnterpriseAdmin(
	userId: string,
	organizationId: string,
): Promise<void> {
	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
	});

	if (!userOrganization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	if (!isOrganizationAdmin(userOrganization.role)) {
		throw new HTTPException(403, {
			message: "Only organization owners and admins can view member usage",
		});
	}

	const organization = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
	});

	if (!organization || organization.status === "deleted") {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	if (!hasOrganizationEnterpriseFeature(organization, "analytics")) {
		throw new HTTPException(403, {
			message: "Member analytics are not included in your enterprise plan",
		});
	}
}
