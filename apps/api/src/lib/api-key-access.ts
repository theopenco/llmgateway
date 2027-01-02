import { HTTPException } from "hono/http-exception";

import { db } from "@llmgateway/db";
import { isIpAllowedByIamRules } from "@llmgateway/shared/client-ip";

import type { ApiKey } from "@llmgateway/db";

export async function requireApiKeyMemberAccess(
	key: Pick<ApiKey, "id" | "createdBy">,
	organizationId: string,
	clientIp: string | undefined,
) {
	const member = await db.query.userOrganization.findFirst({
		where: { userId: key.createdBy, organizationId },
		columns: { id: true, role: true, teamId: true },
	});
	if (!member) {
		throw new HTTPException(403, {
			message: "Organization membership required.",
		});
	}
	const ruleGroups = await Promise.all([
		member.role === "developer" && member.teamId
			? db.query.organizationTeamIamRule.findMany({
					where: { teamId: member.teamId, status: "active" },
				})
			: Promise.resolve([]),
		db.query.userIamRule.findMany({
			where: { userOrganizationId: member.id, status: "active" },
		}),
		db.query.apiKeyIamRule.findMany({
			where: { apiKeyId: key.id, status: "active" },
		}),
	]);
	for (const rules of ruleGroups) {
		if (!isIpAllowedByIamRules(rules, clientIp)) {
			throw new HTTPException(403, {
				message: "Access denied by an IP restriction",
			});
		}
	}
	return member;
}
