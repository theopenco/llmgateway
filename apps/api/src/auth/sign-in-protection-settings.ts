import { db, tables } from "@llmgateway/db";

/** Admin-configurable sign-in protection, edited in the admin dashboard. */
export const SIGN_IN_PROTECTION_SETTING_ID = "sign_in_protection";

export const ACCOUNT_LIMIT_MODES = ["off", "monitor", "enforce"] as const;
export const BRAKE_MODES = ["off", "auto", "always"] as const;
export const VERIFICATION_MODES = ["off", "new", "all"] as const;

/**
 * - `accountLimit`: failed sign-ins per email with backoff. `monitor` counts
 *   and logs what `enforce` would block.
 * - `brake`: proof-of-work for unknown clients, `auto` while failed sign-ins
 *   across all accounts spike.
 * - `verification`: password sign-in to an unverified account sends a
 *   verification link instead of a session; `new` covers accounts created
 *   after `verificationSince`, `all` every account. Any mode but `off` also
 *   stops sign-up from issuing a session. Hosted only.
 * - `newDeviceAlerts`: email the owner on a sign-in from an unknown device and
 *   network.
 */
export interface SignInProtectionSettings {
	accountLimit: (typeof ACCOUNT_LIMIT_MODES)[number];
	brake: (typeof BRAKE_MODES)[number];
	verification: (typeof VERIFICATION_MODES)[number];
	verificationSince: string | null;
	newDeviceAlerts: boolean;
}

export const DEFAULT_SIGN_IN_PROTECTION: SignInProtectionSettings = {
	accountLimit: "monitor",
	brake: "auto",
	verification: "off",
	verificationSince: null,
	newDeviceAlerts: false,
};

function pick<T extends string>(
	allowed: readonly T[],
	value: unknown,
): T | undefined {
	const normalized =
		typeof value === "string" ? value.trim().toLowerCase() : "";
	return (allowed as readonly string[]).includes(normalized)
		? (normalized as T)
		: undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") {
		return value;
	}
	const normalized =
		typeof value === "string" ? value.trim().toLowerCase() : "";
	if (normalized === "true") {
		return true;
	}
	if (normalized === "false") {
		return false;
	}
	return undefined;
}

/**
 * `SIGN_IN_ACCOUNT_LIMIT`, `SIGN_IN_BRAKE`, `SIGN_IN_EMAIL_VERIFICATION` and
 * `SIGN_IN_NEW_DEVICE_ALERTS` override the admin setting, so a deployment
 * without the admin dashboard can switch each measure.
 */
export function getSignInProtectionEnvOverrides(): Partial<SignInProtectionSettings> {
	const overrides: Partial<SignInProtectionSettings> = {};
	const accountLimit = pick(
		ACCOUNT_LIMIT_MODES,
		process.env.SIGN_IN_ACCOUNT_LIMIT,
	);
	if (accountLimit) {
		overrides.accountLimit = accountLimit;
	}
	const brake = pick(BRAKE_MODES, process.env.SIGN_IN_BRAKE);
	if (brake) {
		overrides.brake = brake;
	}
	const verification = pick(
		VERIFICATION_MODES,
		process.env.SIGN_IN_EMAIL_VERIFICATION,
	);
	if (verification) {
		overrides.verification = verification;
	}
	const alerts = parseBoolean(process.env.SIGN_IN_NEW_DEVICE_ALERTS);
	if (alerts !== undefined) {
		overrides.newDeviceAlerts = alerts;
	}
	return overrides;
}

function parseStored(
	value: string | null | undefined,
): SignInProtectionSettings {
	let raw: Record<string, unknown> = {};
	if (value) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (parsed && typeof parsed === "object") {
				raw = parsed as Record<string, unknown>;
			}
		} catch {
			// An unreadable row falls back to the defaults below.
		}
	}
	const since =
		typeof raw.verificationSince === "string" &&
		!Number.isNaN(Date.parse(raw.verificationSince))
			? raw.verificationSince
			: null;
	return {
		accountLimit:
			pick(ACCOUNT_LIMIT_MODES, raw.accountLimit) ??
			DEFAULT_SIGN_IN_PROTECTION.accountLimit,
		brake: pick(BRAKE_MODES, raw.brake) ?? DEFAULT_SIGN_IN_PROTECTION.brake,
		verification:
			pick(VERIFICATION_MODES, raw.verification) ??
			DEFAULT_SIGN_IN_PROTECTION.verification,
		verificationSince: since,
		newDeviceAlerts:
			parseBoolean(raw.newDeviceAlerts) ??
			DEFAULT_SIGN_IN_PROTECTION.newDeviceAlerts,
	};
}

/** The stored admin setting alone, ignoring env overrides. */
export async function getStoredSignInProtection(): Promise<SignInProtectionSettings> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: SIGN_IN_PROTECTION_SETTING_ID },
	});
	return parseStored(setting?.value);
}

/** What sign-in enforces right now: the admin setting with env overrides. */
export async function getSignInProtection(): Promise<SignInProtectionSettings> {
	const stored = await getStoredSignInProtection();
	const effective = { ...stored, ...getSignInProtectionEnvOverrides() };
	// `new` switched on through the env alone has no recorded start yet; record
	// it on first use so it does not cover every existing account.
	if (effective.verification === "new" && !effective.verificationSince) {
		const verificationSince = new Date().toISOString();
		const value = JSON.stringify({ ...stored, verificationSince });
		await db
			.insert(tables.systemSetting)
			.values({ id: SIGN_IN_PROTECTION_SETTING_ID, enabled: true, value })
			.onConflictDoUpdate({
				target: tables.systemSetting.id,
				set: { value, updatedAt: new Date() },
			});
		return { ...effective, verificationSince };
	}
	return effective;
}

export async function setSignInProtection(
	update: Partial<Omit<SignInProtectionSettings, "verificationSince">>,
): Promise<SignInProtectionSettings> {
	const current = await getStoredSignInProtection();
	const next: SignInProtectionSettings = { ...current, ...update };
	// `new` covers accounts created from the moment verification was switched
	// on, so the start is recorded once and cleared when it is switched off.
	const effectiveVerification =
		getSignInProtectionEnvOverrides().verification ?? next.verification;
	if (effectiveVerification === "off") {
		next.verificationSince = null;
	} else if (!next.verificationSince) {
		next.verificationSince = new Date().toISOString();
	}
	const value = JSON.stringify(next);
	await db
		.insert(tables.systemSetting)
		.values({ id: SIGN_IN_PROTECTION_SETTING_ID, enabled: true, value })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled: true, value, updatedAt: new Date() },
		});
	return next;
}
