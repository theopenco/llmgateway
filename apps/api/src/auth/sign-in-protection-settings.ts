import { db, eq, tables } from "@llmgateway/db";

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
 * - `reservedDomains`: refuse email sign-up at the deployment's own domain
 *   unless the address is staff or invited (see signup-domain-guard).
 */
export interface SignInProtectionSettings {
	accountLimit: (typeof ACCOUNT_LIMIT_MODES)[number];
	brake: (typeof BRAKE_MODES)[number];
	verification: (typeof VERIFICATION_MODES)[number];
	verificationSince: string | null;
	newDeviceAlerts: boolean;
	reservedDomains: boolean;
}

export const DEFAULT_SIGN_IN_PROTECTION: SignInProtectionSettings = {
	accountLimit: "monitor",
	brake: "off",
	verification: "off",
	verificationSince: null,
	newDeviceAlerts: false,
	reservedDomains: false,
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
 * `SIGN_IN_ACCOUNT_LIMIT`, `SIGN_IN_BRAKE`, `SIGN_IN_EMAIL_VERIFICATION`,
 * `SIGN_IN_NEW_DEVICE_ALERTS` and `SIGNUP_RESERVED_EMAIL_DOMAINS` (a domain
 * list switches it on, `none` off) override the admin setting, so a
 * deployment without the admin dashboard can switch each measure.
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
	const reserved = process.env.SIGNUP_RESERVED_EMAIL_DOMAINS?.trim();
	if (reserved) {
		overrides.reservedDomains = reserved.toLowerCase() !== "none";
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
		reservedDomains:
			parseBoolean(raw.reservedDomains) ??
			DEFAULT_SIGN_IN_PROTECTION.reservedDomains,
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
		const since = process.env.SIGN_IN_EMAIL_VERIFICATION_SINCE?.trim();
		effective.verificationSince =
			since && !Number.isNaN(Date.parse(since)) ? since : null;
	}
	return effective;
}

export async function setSignInProtection(
	update: Partial<Omit<SignInProtectionSettings, "verificationSince">>,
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
		// `new` covers accounts created from the moment verification was
		// switched on, so the start is recorded once and cleared when it is
		// switched off.
		if (next.verification === "off") {
			next.verificationSince = null;
		} else if (!next.verificationSince) {
			next.verificationSince = new Date().toISOString();
		}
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
