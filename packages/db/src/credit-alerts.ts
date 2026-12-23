import { normalizeEmail } from "@llmgateway/shared/email-unsubscribe";

import { db } from "./db.js";
import { resolveVerifiedOrgRecipient } from "./email-recipients.js";

export const CREDIT_ALERT_LIMITS = {
	maxThresholds: 5,
	maxRecipients: 10,
	minThreshold: 1,
	maxThreshold: 10_000_000,
} as const;

/**
 * Addresses an organization may send credit balance alerts to, lowercased: its
 * billing email and the verified emails of its active members. Restricting to
 * these means no address outside the organization can be signed up for mail.
 */
export async function getCreditAlertEligibleRecipients(
	organizationId: string,
): Promise<string[]> {
	const [org, members] = await Promise.all([
		db.query.organization.findFirst({
			columns: { billingEmail: true },
			where: { id: { eq: organizationId } },
		}),
		db.query.userOrganization.findMany({
			columns: { id: true },
			where: { organizationId: { eq: organizationId } },
			with: {
				user: { columns: { email: true, emailVerified: true, status: true } },
			},
		}),
	]);
	const eligible = new Set<string>();
	if (org?.billingEmail) {
		eligible.add(normalizeEmail(org.billingEmail));
	}
	for (const m of members) {
		if (m.user?.emailVerified && m.user.status === "active") {
			eligible.add(normalizeEmail(m.user.email));
		}
	}
	return [...eligible].sort();
}

/**
 * Who receives an organization's credit balance alerts: the configured
 * addresses that are still eligible, else the default org recipient. Empty
 * when no owner has a verified email, like every org-scoped email.
 */
export async function resolveCreditAlertRecipients(
	organizationId: string,
	configured: string[] | null,
): Promise<string[]> {
	const fallback = await resolveVerifiedOrgRecipient(organizationId);
	if (!fallback) {
		return [];
	}
	if (!configured?.length) {
		return [fallback];
	}
	const eligible = new Set(
		await getCreditAlertEligibleRecipients(organizationId),
	);
	const kept = [
		...new Set(configured.map(normalizeEmail).filter((e) => eligible.has(e))),
	];
	return kept.length > 0 ? kept : [fallback];
}
