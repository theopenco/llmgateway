/**
 * How an account was created, read from the auth route that created the user:
 * `email`, `sso`, `scim`, or the OAuth provider id (`google`, `github`).
 */
export function resolveSignupMethod(path: string | null | undefined): string {
	if (!path) {
		return "unknown";
	}
	if (path.startsWith("/sign-up/email")) {
		return "email";
	}
	if (path.startsWith("/sso/")) {
		return "sso";
	}
	if (path.startsWith("/scim/")) {
		return "scim";
	}
	const social = /^\/(?:oauth2\/)?callback\/([a-z0-9_-]+)/i.exec(path);
	return social ? social[1].toLowerCase() : "other";
}

// A company provisioning its own users (`sso`, `scim`), or a creation outside
// any auth route (`unknown`: scripts, server-side calls).
const PROVISIONED_SIGNUP_METHODS = new Set(["sso", "scim", "unknown"]);

/**
 * Whether a visitor created the account for themselves. Everything that is not
 * provisioning counts, so a route this file cannot name (`other`, e.g. an
 * ID-token sign-in on `/sign-in/social`) or a provider added later is treated
 * as self-serve rather than slipping past the sign-up limits.
 */
export function isSelfServeSignupMethod(method: string): boolean {
	return !PROVISIONED_SIGNUP_METHODS.has(method);
}
