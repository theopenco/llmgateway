/**
 * Query parameter Better Auth's `newUserCallbackURL` carries when a social
 * sign-in created the account. The page it lands on reports the sign-up, so
 * every redirect on the way there has to keep it (see `carrySignupMethod`).
 */
export const SIGNUP_METHOD_PARAM = "signup_method";

/** Set when a server redirect passed the marker on (see `carrySignupMethod`). */
export const SIGNUP_CARRIED_PARAM = "signup_carried";

const SOCIAL_SIGNUP_METHODS = ["github", "google"] as const;

export type SocialSignupMethod = (typeof SOCIAL_SIGNUP_METHODS)[number];

const relativeOrigin = "https://llmgateway.invalid";

export function parseSignupMethod(value: unknown): SocialSignupMethod | null {
	return SOCIAL_SIGNUP_METHODS.find((method) => method === value) ?? null;
}

function withParams(path: string, params: Record<string, string>): string {
	const url = new URL(path, relativeOrigin);
	for (const [name, value] of Object.entries(params)) {
		url.searchParams.set(name, value);
	}
	return `${url.pathname}${url.search}${url.hash}`;
}

/** Adds the sign-up marker to an app path, keeping its query and hash. */
export function withSignupMethod(
	path: string,
	method: SocialSignupMethod,
): string {
	return withParams(path, { [SIGNUP_METHOD_PARAM]: method });
}

/**
 * Passes the marker of the current request on to a redirect target. `method` is
 * the raw query value: anything but a known provider leaves the path unchanged.
 */
export function carrySignupMethod(path: string, method: unknown): string {
	const signupMethod = parseSignupMethod(method);
	return signupMethod
		? withParams(path, {
				[SIGNUP_METHOD_PARAM]: signupMethod,
				[SIGNUP_CARRIED_PARAM]: "1",
			})
		: path;
}
