/**
 * What an account may do before it has verified its email address. Part of the
 * admin's sign-in protection setting; the API gates account actions with it and
 * the gateway gates model requests.
 */
export const SIGN_IN_PROTECTION_SETTING_ID = "sign_in_protection";

/** Stable error code of every refusal, in the API and the gateway. */
export const EMAIL_NOT_VERIFIED_CODE = "email_not_verified";

export const EMAIL_NOT_VERIFIED_MESSAGE =
	"Please verify your email address to continue. Open the link we sent you, or request a new one from your dashboard.";

export const RESERVED_EMAIL_ERROR = {
	code: "reserved_email",
	message:
		"This domain can’t receive verification emails. Please use a different email address.",
};

export const KEY_EMAIL_NOT_VERIFIED_MESSAGE =
	"The email address of the account behind this API key is not verified yet. Sign in to your dashboard, verify the email address, then try again.";

export const UNVERIFIED_ACTION_MODES = [
	"off",
	"monitor",
	"new",
	"all",
] as const;
export const UNVERIFIED_KEY_MODES = ["off", "monitor", "enforce"] as const;

/**
 * - `unverifiedActions`: refuse account actions (dashboard, Lounge, management
 *   keys) until the email is verified; `new` covers accounts created after
 *   `unverifiedActionsSince`, `all` every account. `monitor` only logs what
 *   `all` would refuse.
 * - `unverifiedKeys`: model requests on API keys an unverified account created.
 *   `monitor` only logs what `enforce` would refuse.
 *
 * Neither covers accounts that only sign in through their own company, and keys
 * work when an owner of their organization is verified.
 */
export interface UnverifiedAccountSettings {
	unverifiedActions: (typeof UNVERIFIED_ACTION_MODES)[number];
	unverifiedActionsSince: string | null;
	unverifiedKeys: (typeof UNVERIFIED_KEY_MODES)[number];
}

export const DEFAULT_UNVERIFIED_ACCOUNT_SETTINGS: UnverifiedAccountSettings = {
	unverifiedActions: "off",
	unverifiedActionsSince: null,
	unverifiedKeys: "off",
};

export function pickMode<T extends string>(
	allowed: readonly T[],
	value: unknown,
): T | undefined {
	const normalized =
		typeof value === "string" ? value.trim().toLowerCase() : "";
	return allowed.find((mode) => mode === normalized);
}

/** An ISO 8601 date as given, or null when it is missing or unreadable. */
export function parseSince(value: unknown): string | null {
	const since = typeof value === "string" ? value.trim() : "";
	return since && !Number.isNaN(Date.parse(since)) ? since : null;
}

/** The setting row's JSON; empty when the row is missing or unreadable. */
export function parseSettingObject(
	value: string | null | undefined,
): Record<string, unknown> {
	if (!value) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		// An unreadable row means the defaults.
		return {};
	}
}

export function parseUnverifiedAccountSettings(
	raw: Record<string, unknown>,
): UnverifiedAccountSettings {
	return {
		unverifiedActions:
			pickMode(UNVERIFIED_ACTION_MODES, raw.unverifiedActions) ??
			DEFAULT_UNVERIFIED_ACCOUNT_SETTINGS.unverifiedActions,
		unverifiedActionsSince: parseSince(raw.unverifiedActionsSince),
		unverifiedKeys:
			pickMode(UNVERIFIED_KEY_MODES, raw.unverifiedKeys) ??
			DEFAULT_UNVERIFIED_ACCOUNT_SETTINGS.unverifiedKeys,
	};
}

/**
 * Whether a mode covers this account. `new` without a start (sign-in
 * verification set only by env) covers every account.
 */
export function coversUnverifiedAccount(
	mode: "off" | "new" | "all",
	since: string | null,
	user: { emailVerified: boolean; createdAt: Date | string },
): boolean {
	if (user.emailVerified || mode === "off") {
		return false;
	}
	const start = mode === "new" && since ? Date.parse(since) : Number.NaN;
	return Number.isNaN(start) || new Date(user.createdAt).getTime() >= start;
}

/** What `unverifiedActions` says about an account action of this user. */
export function unverifiedActionVerdict(
	{
		unverifiedActions: mode,
		unverifiedActionsSince: since,
	}: Pick<
		UnverifiedAccountSettings,
		"unverifiedActions" | "unverifiedActionsSince"
	>,
	user: { emailVerified: boolean; createdAt: Date | string },
): "allow" | "monitor" | "refuse" {
	if (mode === "monitor") {
		return user.emailVerified ? "allow" : "monitor";
	}
	return coversUnverifiedAccount(mode, since, user) ? "refuse" : "allow";
}
