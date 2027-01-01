import { HTTPException } from "hono/http-exception";

import { db } from "@llmgateway/db";

export interface SessionUserLike {
	id: string;
	email: string;
	emailVerified: boolean;
}

export function requireUser(user: SessionUserLike | null): SessionUserLike {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user;
}

export function requireVerifiedUser(
	user: SessionUserLike | null,
): SessionUserLike {
	const resolved = requireUser(user);
	if (!resolved.emailVerified) {
		throw new HTTPException(403, {
			message: "Verify your email address before performing this action.",
		});
	}
	return resolved;
}

/** Postgres unique-constraint violation (used to detect insert races). */
export function isUniqueViolation(err: unknown): boolean {
	const code =
		(err as { code?: string; cause?: { code?: string } })?.code ??
		(err as { cause?: { code?: string } })?.cause?.code;
	return code === "23505";
}

export async function requireCompanyMembership(
	userId: string,
	providerCompanyId: string,
) {
	const membership = await db.query.providerCompanyMember.findFirst({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			userId: { eq: userId },
		},
	});
	if (!membership) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	return membership;
}

export async function requireCompanyOwnership(
	userId: string,
	companyId: string,
	message = "Only company owners can manage the crew.",
) {
	const membership = await requireCompanyMembership(userId, companyId);
	if (membership.role !== "owner") {
		throw new HTTPException(403, { message });
	}
	return membership;
}

export async function getActiveClaimedProviderIds(
	providerCompanyId: string,
): Promise<string[]> {
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			status: { eq: "active" },
		},
	});
	return claims.map((claim) => claim.providerId);
}
