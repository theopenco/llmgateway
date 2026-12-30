import { z } from "zod";

import { db } from "@llmgateway/db";

const idTokenClaims = z.object({
	email: z.string(),
	email_verified: z.literal(true),
});

/**
 * The confirmed address of the Google login a user just signed in with, or null
 * without one. Sign-in has verified and stored that login's ID token, so with
 * several logins it is the one updated last.
 */
export async function getGoogleSignInEmail(
	userId: string,
): Promise<string | null> {
	const login = await db.query.account.findFirst({
		where: { userId: { eq: userId }, providerId: { eq: "google" } },
		orderBy: { updatedAt: "desc" },
		columns: { idToken: true },
	});
	const payload = login?.idToken?.split(".")[1];
	if (!payload) {
		return null;
	}
	const claims = idTokenClaims.safeParse(
		JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
	);
	return claims.success ? claims.data.email.trim().toLowerCase() : null;
}
