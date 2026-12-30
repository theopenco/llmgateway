/**
 * How an account was created, read from the auth route that created the user:
 * `email`, `sso`, `scim`, or the OAuth provider id (`google`, `github`).
 * Better Auth passes the route pattern (`/callback/:id`) with the provider in
 * `params`, so the pattern is filled in first.
 */
export function resolveSignupMethod(
	routePath: string | null | undefined,
	params?: Record<string, string | undefined> | null,
): string {
	if (!routePath) {
		return "unknown";
	}
	const path = routePath.replace(
		/:(\w+)/g,
		(segment, name: string) => params?.[name] ?? segment,
	);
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

export type SignupApp = "gateway" | "devpass" | "lounge" | "airside";

function originOf(url: string | null | undefined): string | null {
	return url && URL.canParse(url) ? new URL(url).origin : null;
}

/**
 * The app an account was created from. `sources` are tried in order: the OAuth
 * return URL, then the request's Origin and Referer. `unknown` means no web app
 * was named, as with native apps, provisioning and direct API calls.
 */
export function resolveSignupApp(
	sources: readonly (string | null | undefined)[],
	appUrls: Record<SignupApp, string>,
): SignupApp | "unknown" {
	for (const source of sources) {
		const origin = originOf(source);
		if (!origin) {
			continue;
		}
		for (const [app, url] of Object.entries(appUrls)) {
			if (originOf(url) === origin) {
				return app as SignupApp;
			}
		}
	}
	return "unknown";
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
