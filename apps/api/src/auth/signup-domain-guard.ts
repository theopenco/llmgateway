import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

import { db } from "@llmgateway/db";

/**
 * Email domains that self-serve email sign-up refuses unless the address is
 * on an admin allowlist (staff) or, when hosted, holds a pending team invite.
 * `SIGNUP_RESERVED_EMAIL_DOMAINS` is a comma-separated list (subdomains are
 * covered too); `none` disables it. Unset, a hosted deployment reserves its
 * own `COOKIE_DOMAIN` and a self-hosted one reserves nothing, since its users
 * usually share the operator's domain.
 */
export function getReservedSignupDomains(): string[] {
	const configured = process.env.SIGNUP_RESERVED_EMAIL_DOMAINS?.trim();
	if (configured) {
		if (configured.toLowerCase() === "none") {
			return [];
		}
		return configured
			.split(",")
			.map((domain) => domain.trim().toLowerCase().replace(/^\.+/, ""))
			.filter(Boolean);
	}
	if (process.env.HOSTED !== "true") {
		return [];
	}
	const own = (process.env.COOKIE_DOMAIN ?? "")
		.trim()
		.toLowerCase()
		.replace(/^\.+/, "");
	return own.includes(".") ? [own] : [];
}

export function isReservedDomain(email: string, domains: string[]): boolean {
	const domain = email.split("@")[1]?.toLowerCase();
	return (
		!!domain &&
		domains.some(
			(reserved) => domain === reserved || domain.endsWith(`.${reserved}`),
		)
	);
}

/** Whether an email/password sign-up with this (normalized) email is refused. */
export async function isReservedSignupEmail(email: string): Promise<boolean> {
	if (!isReservedDomain(email, getReservedSignupDomains())) {
		return false;
	}
	if (isAdminAllowlistedEmail(email)) {
		return false;
	}
	// An invite is only a lead, since anyone managing an org can send one: the
	// hosted service then makes the address verify its mailbox before a
	// session. Self-hosted has no verification mail, so invites do not count.
	if (process.env.HOSTED !== "true") {
		return true;
	}
	const invite = await db.query.organizationInvite.findFirst({
		where: {
			email: { eq: email },
			status: { eq: "pending" },
			expiresAt: { gt: new Date() },
		},
		columns: { id: true },
	});
	return invite === undefined;
}
