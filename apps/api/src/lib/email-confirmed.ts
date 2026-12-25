import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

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
