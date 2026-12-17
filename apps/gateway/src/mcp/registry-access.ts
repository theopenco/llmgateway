import { raceClientAbort } from "@/lib/client-abort.js";
import { getActiveCompliancePolicy } from "@/lib/compliance.js";
import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { isMcpBearerTokenActive } from "@/mcp/oauth.js";

import { db } from "@llmgateway/db";
import {
	MAX_MCP_SERVERS,
	mcpServerAlias,
	mcpToolGrants,
} from "@llmgateway/shared";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import {
	getClientIpFromHeaders,
	isIpAllowedByIamRules,
} from "@llmgateway/shared/client-ip";
import {
	isOrganizationAdmin,
	isProjectScopedRole,
} from "@llmgateway/shared/organization-roles";

import type { ApiKey, InferSelectModel, tables } from "@llmgateway/db";

export interface RegistryContext {
	organizationId: string;
	key: ApiKey;
	apiKey: string;
	bearer: string;
	headers: Headers;
	signal: AbortSignal;
	consumeMessage: () => boolean;
}

export interface AuthorizedServer extends InferSelectModel<
	typeof tables.mcpServer
> {
	tools: Set<string>;
}

const ipRules = {
	where: {
		status: "active" as const,
		ruleType: { in: ["allow_ip_cidrs" as const, "deny_ip_cidrs" as const] },
	},
	columns: { ruleType: true, ruleValue: true } as const,
	limit: 101,
};

export function gatewayToolName(alias: string, name: string) {
	return `mcp_${alias}__${name}`;
}

export async function authorizedServers(
	context: RegistryContext,
	requested?: string,
): Promise<AuthorizedServer[]> {
	context.signal.throwIfAborted();
	const controller = new AbortController();
	return await raceClientAbort(
		lookupServers({ ...context, signal: controller.signal }, requested),
		context.signal,
		controller,
	);
}

async function lookupServers(
	context: RegistryContext,
	requested?: string,
): Promise<AuthorizedServer[]> {
	const { organizationId, key, apiKey, bearer, headers } = context;
	if (isEuGatewayMode() || key.keyType !== "user" || key.kind !== "regular") {
		return [];
	}
	const servers = await db.query.mcpServer.findMany({
		where: { organizationId, enabled: true },
		orderBy: { alias: "asc" },
		limit: MAX_MCP_SERVERS,
	});
	context.signal.throwIfAborted();
	if (!servers.length) {
		return [];
	}

	const { projectId, createdBy } = key;
	const [active, member, credentialActive] = await Promise.all([
		db.query.apiKey.findFirst({
			where: {
				id: key.id,
				projectId,
				createdBy,
				tokenHash: { in: getApiKeyFingerprints(apiKey) },
				status: "active",
				keyType: "user",
				kind: "regular",
			},
			columns: { expiresAt: true, providerCompliancePolicy: true },
			with: {
				creator: { columns: { status: true } },
				iamRules: ipRules,
				project: {
					columns: { status: true, organizationId: true },
					with: {
						organization: {
							columns: {
								id: true,
								kind: true,
								plan: true,
								riskFlagged: true,
								status: true,
								providerCompliancePolicy: true,
							},
						},
					},
				},
			},
		}),
		db.query.userOrganization.findFirst({
			where: { organizationId, userId: createdBy },
			columns: { role: true, teamId: true },
			with: {
				userProjects: { where: { projectId }, columns: { id: true }, limit: 1 },
				iamRules: ipRules,
				team: {
					columns: { organizationId: true },
					with: {
						projects: { where: { projectId }, columns: { id: true }, limit: 1 },
						iamRules: ipRules,
					},
				},
			},
		}),
		isMcpBearerTokenActive(bearer, apiKey),
	]);
	context.signal.throwIfAborted();
	const org = active?.project?.organization;
	if (
		!credentialActive ||
		!active ||
		active.creator?.status !== "active" ||
		(active.expiresAt && active.expiresAt <= new Date()) ||
		active.project?.status !== "active" ||
		org?.id !== organizationId ||
		org.kind !== "default" ||
		org.status !== "active" ||
		org.riskFlagged ||
		getActiveCompliancePolicy(org, active) ||
		!member ||
		(!isOrganizationAdmin(member.role) &&
			!(isProjectScopedRole(member.role) && member.userProjects.length)) ||
		(member.teamId !== null &&
			(member.team?.organizationId !== organizationId ||
				!member.team.projects.length))
	) {
		return [];
	}

	const ip = getClientIpFromHeaders(headers) ?? undefined;
	for (const rules of [
		active.iamRules,
		member.iamRules,
		member.team?.iamRules ?? [],
	]) {
		if (rules.length >= ipRules.limit || !isIpAllowedByIamRules(rules, ip)) {
			return [];
		}
	}

	const allowed: AuthorizedServer[] = [];
	for (const server of servers) {
		const grants = mcpToolGrants.safeParse(server.grants);
		if (!grants.success || !mcpServerAlias.safeParse(server.alias).success) {
			continue;
		}
		const tools = new Set<string>();
		for (const grant of grants.data) {
			if (
				grant.projectId !== projectId ||
				(grant.teamId && grant.teamId !== member.teamId) ||
				(grant.apiKeyId && grant.apiKeyId !== key.id)
			) {
				continue;
			}
			for (const name of grant.tools) {
				if (!requested || gatewayToolName(server.alias, name) === requested) {
					tools.add(name);
				}
			}
		}
		if (tools.size) {
			allowed.push({ ...server, tools });
		}
	}
	return allowed;
}
