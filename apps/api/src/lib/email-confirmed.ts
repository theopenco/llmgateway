import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

import type { tables } from "@llmgateway/db";

/**
 * Whether an account's email address counts as confirmed. Self-hosted installs
 * have no confirmation step, so there every address counts except those on an
 * admin allowlist, which grant admin access once verified.
 */
export function isEmailConfirmed(user: {
	email: string;
	emailVerified: boolean;
}): boolean {
	return (
		user.emailVerified ||
		(process.env.HOSTED !== "true" && !isAdminAllowlistedEmail(user.email))
	);
}

/**
 * Whether a completed reset confirms the account's address. Blocked accounts
 * are left alone. So are admin-allowlisted addresses of self-hosted installs,
 * where a confirmed one grants admin and an operator confirms it.
 */
export function isConfirmedByPasswordReset(
	user: Pick<
		typeof tables.user.$inferSelect,
		"email" | "emailVerified" | "status"
	>,
): boolean {
	return (
		!user.emailVerified &&
		user.status === "active" &&
		(process.env.HOSTED === "true" || !isAdminAllowlistedEmail(user.email))
	);
}
