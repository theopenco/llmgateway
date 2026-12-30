import { and, eq } from "drizzle-orm";

import { db } from "./db.js";
import { providerClaim, providerCompanyMember, user } from "./schema.js";

export async function botAlertProviders(userId: string) {
	const claims = await db
		.selectDistinct({ providerId: providerClaim.providerId })
		.from(providerCompanyMember)
		.innerJoin(
			providerClaim,
			eq(
				providerClaim.providerCompanyId,
				providerCompanyMember.providerCompanyId,
			),
		)
		.innerJoin(user, eq(user.id, providerCompanyMember.userId))
		.where(
			and(
				eq(user.id, userId),
				eq(user.status, "active"),
				eq(user.emailVerified, true),
				eq(providerClaim.status, "active"),
			),
		);
	return claims.map((c) => c.providerId);
}
