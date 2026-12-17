import { randomBytes } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	confirmMemberProjectAccess,
	findActiveTeamIamRules,
	findActiveUserIamRules,
} from "@/lib/cached-queries.js";
import { getOrganizationBlockReason } from "@/lib/organization-access.js";

import { redisClient } from "@llmgateway/cache";
import { and, db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";
import { isIpAllowedByIamRules } from "@llmgateway/shared/client-ip";

import { WORKLOAD_TOKEN_PREFIX } from "./context.js";
import {
	findBinding,
	verifyAssertion,
	type WorkloadBinding,
} from "./identity.js";

export const MAX_TTL = 15 * 60;

// Redis scripts serialize exchanges but don't roll back failed commands.
const ISSUE_GRANT = `
for i, key in ipairs(KEYS) do
  local saved
  if i == #KEYS then
    saved = redis.pcall('SET', key, ARGV[2], 'EX', ARGV[3])
  else
    saved = redis.pcall('SET', key, '1', 'EX', ARGV[1], 'NX')
  end
  if not saved or saved.err then
    for j = 1, i - 1 do
      redis.call('DEL', KEYS[j])
    end
    return saved or 0
  end
end
return 1
`;
const MAX_RULES = 100;
const grantSchema = z.strictObject({
	bindingId: z.string(),
	expiresAt: z.int(),
	proof: z.string(),
});

function redisKeys(kind: "used" | "grant", value: string) {
	const prefix = `workload:${kind}:`;
	return getApiKeyFingerprints(prefix + value).map((hash) => prefix + hash);
}

export function isWorkloadToken(token: string): boolean {
	return (
		token.startsWith(WORKLOAD_TOKEN_PREFIX) &&
		/^[A-Za-z0-9_-]{43}$/.test(token.slice(WORKLOAD_TOKEN_PREFIX.length))
	);
}

// Do not authenticate against an SWR mirror: the key or its grant may have
// been revoked. Read the scoped rules once and reuse them throughout inference.
async function resolvePrincipal(binding: WorkloadBinding) {
	const { apiKey, project, organization } = tables;
	const [row] = await db
		.select({
			key: apiKey,
			organizationId: organization.id,
			status: organization.status,
			riskFlagged: organization.riskFlagged,
			blockReason: organization.blockReason,
		})
		.from(apiKey)
		.innerJoin(
			tables.user,
			and(
				eq(apiKey.createdBy, tables.user.id),
				eq(tables.user.status, "active"),
			),
		)
		.innerJoin(project, eq(apiKey.projectId, project.id))
		.innerJoin(organization, eq(project.organizationId, organization.id))
		.where(
			and(
				eq(apiKey.id, binding.apiKeyId),
				eq(apiKey.projectId, binding.projectId),
				eq(apiKey.keyType, "user"),
				eq(apiKey.kind, "regular"),
				eq(apiKey.status, "active"),
				eq(project.status, "active"),
				eq(organization.status, "active"),
			),
		)
		.limit(1);
	if (!row || !row.key.tokenHash || getOrganizationBlockReason(row)) {
		return undefined;
	}
	const { key, organizationId } = row;
	if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) {
		return undefined;
	}
	const [allowed, rules] = await Promise.all([
		confirmMemberProjectAccess(key.createdBy, organizationId, key.projectId),
		db.query.apiKeyIamRule.findMany({
			where: { apiKeyId: key.id, status: "active" },
			limit: MAX_RULES + 1,
		}),
	]);
	if (
		!allowed ||
		rules.length > MAX_RULES ||
		!rules.some(
			(rule) =>
				rule.ruleType === "allow_models" && rule.ruleValue.models?.length,
		)
	) {
		return undefined;
	}
	return { key, rules, organizationId };
}

type Principal = NonNullable<Awaited<ReturnType<typeof resolvePrincipal>>>;

function grantProofs(
	binding: WorkloadBinding,
	principal: Principal,
	token: string,
	expiresAt: number,
) {
	return getApiKeyFingerprints(
		`workload:proof:${JSON.stringify([binding, principal.organizationId, principal.key.createdBy, principal.key.tokenHash, token, expiresAt])}`,
	);
}

export async function exchangeAssertion(
	bindingId: string,
	assertion: string,
	clientIp: string | undefined,
) {
	const binding = findBinding(bindingId);
	if (!binding) {
		return undefined;
	}
	const exp = await verifyAssertion(binding, assertion);
	if (!exp) {
		return undefined;
	}
	const principal = await resolvePrincipal(binding);
	if (!principal) {
		return undefined;
	}
	const { key, rules, organizationId } = principal;
	const [team, member] = await Promise.all([
		findActiveTeamIamRules(key.createdBy, organizationId),
		findActiveUserIamRules(key.createdBy, organizationId),
	]);
	if (
		![team, member, rules].every((scope) =>
			isIpAllowedByIamRules(scope, clientIp),
		)
	) {
		throw new HTTPException(403, {
			message: "Access denied by an IP restriction",
		});
	}
	const now = Math.floor(Date.now() / 1000);
	const expiresAt = Math.min(
		now + MAX_TTL,
		exp,
		key.expiresAt ? Math.floor(key.expiresAt.getTime() / 1000) : Infinity,
	);
	if (expiresAt <= now) {
		return undefined;
	}
	// The signed input identifies the assertion even if its signature is
	// re-encoded. Only one concurrent exchange can claim it.
	const signedInput = assertion.slice(0, assertion.lastIndexOf("."));
	const token = WORKLOAD_TOKEN_PREFIX + randomBytes(32).toString("base64url");
	const grant = {
		bindingId,
		expiresAt,
		proof: grantProofs(binding, principal, token, expiresAt)[0],
	};
	const claims = new Set(redisKeys("used", signedInput));
	const issued = await redisClient.eval(
		ISSUE_GRANT,
		claims.size + 1,
		...claims,
		redisKeys("grant", token)[0],
		exp - now,
		JSON.stringify(grant),
		expiresAt - now,
	);
	const remaining = expiresAt - Math.max(now, Math.floor(Date.now() / 1000));
	if (issued !== 1 || remaining <= 0) {
		return undefined;
	}
	return {
		access_token: token,
		token_type: "Bearer",
		expires_in: remaining,
	};
}

export async function resolveGrant(token: string) {
	if (!isWorkloadToken(token) || !process.env.GATEWAY_WORKLOAD_OIDC_BINDINGS) {
		return undefined;
	}
	const values = await redisClient.mget(...redisKeys("grant", token));
	const index = values.findIndex((value) => value !== null);
	const value = values[index];
	if (!value) {
		return undefined;
	}
	const { bindingId, expiresAt, proof } = grantSchema.parse(JSON.parse(value));
	const binding = findBinding(bindingId);
	if (!binding || expiresAt * 1000 <= Date.now()) {
		return undefined;
	}
	const principal = await resolvePrincipal(binding);
	if (
		!principal ||
		proof !== grantProofs(binding, principal, token, expiresAt)[index]
	) {
		return undefined;
	}
	const deadline = Math.min(
		expiresAt * 1000,
		principal.key.expiresAt?.getTime() ?? Infinity,
	);
	if (deadline <= Date.now()) {
		return undefined;
	}
	return {
		token,
		key: { ...principal.key, expiresAt: new Date(deadline) },
		rules: principal.rules,
	};
}

export async function revokeGrant(token: string) {
	await redisClient.del(...redisKeys("grant", token));
}
