import { randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { getActiveCompliancePolicy } from "@/lib/compliance.js";
import { extractApiToken } from "@/lib/extract-api-token.js";
import {
	getBaseLimit,
	getWindowSeconds,
	isOrgRateLimitEnabled,
	resolvePathRateLimit,
} from "@/lib/org-rate-limit.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { checkAndAddSlidingWindow } from "@/lib/rate-limit-windows.js";

import { db, MAX_A2A_AGENTS_PER_PROJECT } from "@llmgateway/db";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import {
	getClientIpFromRequest,
	isIpAllowedByIamRules,
} from "@llmgateway/shared/client-ip";
import { isProjectScopedRole } from "@llmgateway/shared/organization-roles";

import type { Context } from "hono";

const maxRules = 64;
const iamRules = {
	columns: { ruleType: true, ruleValue: true },
	where: { status: { eq: "active" } },
	limit: maxRules + 1,
} as const;

function forbidden(): never {
	throw new HTTPException(403, {
		message: "Agent access denied by project or policy",
	});
}

// Registry grants and their entire permission ceiling must not use stale cache fallbacks.
export async function accessibleAgents(c: Context, agentId?: string) {
	c.header("Cache-Control", "private, no-store");
	const key = await db.query.apiKey.findFirst({
		where: {
			tokenHash: { in: getApiKeyFingerprints(extractApiToken(c)) },
			status: { eq: "active" },
			keyType: { eq: "user" },
			kind: { eq: "regular" },
		},
		columns: {
			id: true,
			projectId: true,
			createdBy: true,
			expiresAt: true,
			providerCompliancePolicy: true,
		},
		with: {
			iamRules,
			creator: { columns: { status: true } },
			project: {
				columns: { status: true },
				with: {
					organization: {
						columns: {
							id: true,
							kind: true,
							plan: true,
							status: true,
							blockReason: true,
							riskFlagged: true,
							providerCompliancePolicy: true,
							providerAccessRestriction: true,
						},
					},
				},
			},
		},
	});
	if (!key || (key.expiresAt && key.expiresAt.getTime() <= Date.now())) {
		throw new HTTPException(401, {
			message: "Invalid or expired project API key",
		});
	}
	const org = key.project?.organization;
	if (
		!org ||
		key.project?.status !== "active" ||
		key.creator?.status !== "active"
	) {
		forbidden();
	}
	assertOrganizationUsable(org);
	if (
		org.status !== "active" ||
		org.kind !== "default" ||
		org.providerAccessRestriction ||
		getActiveCompliancePolicy(org, key)
	) {
		forbidden();
	}
	const projectGrant = {
		columns: { id: true },
		where: { projectId: { eq: key.projectId } },
		limit: 1,
	} as const;
	const member = await db.query.userOrganization.findFirst({
		where: { userId: { eq: key.createdBy }, organizationId: { eq: org.id } },
		columns: { role: true, teamId: true },
		with: {
			iamRules,
			userProjects: projectGrant,
			team: {
				columns: { organizationId: true },
				with: { iamRules, projects: projectGrant },
			},
		},
	});
	if (
		!member ||
		(isProjectScopedRole(member.role) && !member.userProjects.length) ||
		(member.teamId !== null &&
			(member.team?.organizationId !== org.id || !member.team.projects.length))
	) {
		forbidden();
	}
	const ip = getClientIpFromRequest(c);
	for (const rules of [
		key.iamRules,
		member.iamRules,
		member.team?.iamRules ?? [],
	]) {
		// An external agent cannot attest to the model, provider or price it will use.
		if (
			rules.length > maxRules ||
			rules.some(
				({ ruleType }) =>
					ruleType !== "allow_ip_cidrs" && ruleType !== "deny_ip_cidrs",
			) ||
			!isIpAllowedByIamRules(rules, ip)
		) {
			forbidden();
		}
	}
	const agents = await db.query.a2aAgent.findMany({
		where: {
			projectId: { eq: key.projectId },
			enabled: { eq: true },
			...(agentId !== undefined && { agentId: { eq: agentId } }),
		},
		orderBy: { agentId: "asc" },
		limit: agentId === undefined ? MAX_A2A_AGENTS_PER_PROJECT : 1,
	});
	return {
		keyId: key.id,
		enterprise: org.plan === "enterprise",
		agents: agents.filter(
			({ allowedKeyIds: keys, allowedTeamIds: teams }) =>
				(keys.length > 0 || teams.length > 0) &&
				(!keys.length || keys.includes(key.id)) &&
				(!teams.length ||
					(member.teamId !== null && teams.includes(member.teamId))),
		),
	};
}

// Enterprise skips organization RPM limits. Bound outbound work per project instead.
export async function reserveAgentDispatch(
	access: Awaited<ReturnType<typeof requireAgent>>,
) {
	if (!access.enterprise || !isOrgRateLimitEnabled()) {
		return;
	}
	const config = resolvePathRateLimit("/v1/a2a", "POST");
	if (!config) {
		throw new Error("Missing A2A rate limit");
	}
	const limit = getBaseLimit(config, "regular");
	if (limit <= 0) {
		return;
	}
	const window = getWindowSeconds();
	const result = await checkAndAddSlidingWindow(
		`rate_limit:a2a_project:${access.agent.projectId}`,
		window,
		limit,
		Date.now(),
		randomUUID(),
	);
	return result.allowed ? undefined : (result.retryAfter ?? window);
}

export async function requireAgent(c: Context, agentId: string) {
	const {
		keyId,
		enterprise,
		agents: [agent],
	} = await accessibleAgents(c, agentId);
	if (!agent) {
		throw new HTTPException(404, { message: "Agent not found" });
	}
	return { keyId, agent, enterprise };
}
