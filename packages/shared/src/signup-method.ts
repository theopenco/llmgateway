/**
 * Query parameter Better Auth's `newUserCallbackURL` carries when a social
 * sign-in created the account. The page it lands on reports the sign-up, so
 * every redirect on the way there has to keep it (see `withSignupMethod`).
 */
export const SIGNUP_METHOD_PARAM = "signup_method";

const SOCIAL_SIGNUP_METHODS = ["github", "google"] as const;

export type SocialSignupMethod = (typeof SOCIAL_SIGNUP_METHODS)[number];

const relativeOrigin = "https://llmgateway.invalid";

export function parseSignupMethod(value: unknown): SocialSignupMethod | null {
	return SOCIAL_SIGNUP_METHODS.find((method) => method === value) ?? null;
}

/**
 * Adds the sign-up marker to an app path, keeping its query and hash. Returns
 * the path unchanged when `method` is not a known social provider, so a
 * redirect can pass its own query value straight through.
 */
export function withSignupMethod(path: string, method: unknown): string {
	const signupMethod = parseSignupMethod(method);
	if (!signupMethod) {
		return path;
	}
	const url = new URL(path, relativeOrigin);
	url.searchParams.set(SIGNUP_METHOD_PARAM, signupMethod);
	return `${url.pathname}${url.search}${url.hash}`;
}
