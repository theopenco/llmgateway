import { db, eq, tables } from "@llmgateway/db";
import {
	DEFAULT_UNVERIFIED_ACCOUNT_SETTINGS,
	parseSettingObject,
	parseSince,
	parseUnverifiedAccountSettings,
	pickMode,
	SIGN_IN_PROTECTION_SETTING_ID,
	type UnverifiedAccountSettings,
} from "@llmgateway/shared/unverified-accounts";

/** Admin-configurable sign-in protection, edited in the admin dashboard. */
export { SIGN_IN_PROTECTION_SETTING_ID };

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
 * - `reservedDomains`: refuse email sign-up at the deployment's own domain
 *   unless the address is staff or invited (see signup-domain-guard).
 * - `unverifiedActions` and `unverifiedKeys`: what an unverified account that
 *   does have a session or an API key may do. Hosted only.
 */
export interface SignInProtectionSettings extends UnverifiedAccountSettings {
	accountLimit: (typeof ACCOUNT_LIMIT_MODES)[number];
	brake: (typeof BRAKE_MODES)[number];
	verification: (typeof VERIFICATION_MODES)[number];
	verificationSince: string | null;
	newDeviceAlerts: boolean;
	reservedDomains: boolean;
}

export const DEFAULT_SIGN_IN_PROTECTION: SignInProtectionSettings = {
	accountLimit: "off",
	brake: "off",
	verification: "off",
	verificationSince: null,
	newDeviceAlerts: false,
	reservedDomains: false,
	...DEFAULT_UNVERIFIED_ACCOUNT_SETTINGS,
};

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
 * `SIGN_IN_ACCOUNT_LIMIT`, `SIGN_IN_BRAKE`, `SIGN_IN_EMAIL_VERIFICATION`,
 * `SIGN_IN_NEW_DEVICE_ALERTS` and `SIGNUP_RESERVED_EMAIL_DOMAINS` (a domain
 * list switches it on, `none` off) override the admin setting, so a
 * deployment without the admin dashboard can switch each measure. The
 * unverified-account measures have none: the admin API stores them only where
 * verification mail can be sent, which the gateway cannot check for itself.
 */
export function getSignInProtectionEnvOverrides(): Partial<SignInProtectionSettings> {
	const overrides: Partial<SignInProtectionSettings> = {};
	const accountLimit = pickMode(
		ACCOUNT_LIMIT_MODES,
		process.env.SIGN_IN_ACCOUNT_LIMIT,
	);
	if (accountLimit) {
		overrides.accountLimit = accountLimit;
	}
	const brake = pickMode(BRAKE_MODES, process.env.SIGN_IN_BRAKE);
	if (brake) {
		overrides.brake = brake;
	}
	const verification = pickMode(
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
	const reserved = process.env.SIGNUP_RESERVED_EMAIL_DOMAINS?.trim();
	if (reserved) {
		overrides.reservedDomains = reserved.toLowerCase() !== "none";
	}
	return overrides;
}

function parseStored(
	value: string | null | undefined,
): SignInProtectionSettings {
	const raw = parseSettingObject(value);
	return {
		accountLimit:
			pickMode(ACCOUNT_LIMIT_MODES, raw.accountLimit) ??
			DEFAULT_SIGN_IN_PROTECTION.accountLimit,
		brake: pickMode(BRAKE_MODES, raw.brake) ?? DEFAULT_SIGN_IN_PROTECTION.brake,
		verification:
			pickMode(VERIFICATION_MODES, raw.verification) ??
			DEFAULT_SIGN_IN_PROTECTION.verification,
		verificationSince: parseSince(raw.verificationSince),
		newDeviceAlerts:
			parseBoolean(raw.newDeviceAlerts) ??
			DEFAULT_SIGN_IN_PROTECTION.newDeviceAlerts,
		reservedDomains:
			parseBoolean(raw.reservedDomains) ??
			DEFAULT_SIGN_IN_PROTECTION.reservedDomains,
		...parseUnverifiedAccountSettings(raw),
	};
}

/** The stored admin setting alone, ignoring env overrides. */
export async function getStoredSignInProtection(): Promise<SignInProtectionSettings> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: SIGN_IN_PROTECTION_SETTING_ID },
	});
	return parseStored(setting?.value);
}

/**
 * What sign-in enforces right now: the admin setting with env overrides. When
 * the env sets the verification mode, its cutoff comes from
 * `SIGN_IN_EMAIL_VERIFICATION_SINCE` (ISO 8601) alone; `new` without one
 * covers every account.
 */
export async function getSignInProtection(): Promise<SignInProtectionSettings> {
	const overrides = getSignInProtectionEnvOverrides();
	const effective = { ...(await getStoredSignInProtection()), ...overrides };
	if (overrides.verification) {
		effective.verificationSince = parseSince(
			process.env.SIGN_IN_EMAIL_VERIFICATION_SINCE,
		);
	}
	return effective;
}

export type SignInProtectionUpdate = Partial<
	Omit<SignInProtectionSettings, "verificationSince" | "unverifiedActionsSince">
>;

/**
 * `new` covers accounts created from the moment a measure was switched on, so
 * the start is recorded once and cleared when it is switched off or only
 * monitored.
 */
function sinceSwitchedOn(mode: string, since: string | null): string | null {
	return mode === "off" || mode === "monitor"
		? null
		: (since ?? new Date().toISOString());
}

export async function setSignInProtection(
	update: SignInProtectionUpdate,
): Promise<SignInProtectionSettings> {
	// Read, merge and write under a row lock, so overlapping saves of different
	// switches do not undo each other.
	return await db.transaction(async (tx) => {
		await tx
			.insert(tables.systemSetting)
			.values({
				id: SIGN_IN_PROTECTION_SETTING_ID,
				enabled: true,
				value: JSON.stringify(DEFAULT_SIGN_IN_PROTECTION),
			})
			.onConflictDoNothing({ target: tables.systemSetting.id });
		const [row] = await tx
			.select({ value: tables.systemSetting.value })
			.from(tables.systemSetting)
			.where(eq(tables.systemSetting.id, SIGN_IN_PROTECTION_SETTING_ID))
			.for("update");
		const next: SignInProtectionSettings = {
			...parseStored(row?.value),
			...update,
		};
		next.verificationSince = sinceSwitchedOn(
			next.verification,
			next.verificationSince,
		);
		next.unverifiedActionsSince = sinceSwitchedOn(
			next.unverifiedActions,
			next.unverifiedActionsSince,
		);
		await tx
			.update(tables.systemSetting)
			.set({
				enabled: true,
				value: JSON.stringify(next),
				updatedAt: new Date(),
			})
			.where(eq(tables.systemSetting.id, SIGN_IN_PROTECTION_SETTING_ID));
		return next;
	});
}
