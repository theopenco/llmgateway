import { and, eq, inArray, sql } from "drizzle-orm";

import { mailboxDomains, mailboxKey } from "@llmgateway/shared/email-address";
import { normalizeEmail } from "@llmgateway/shared/email-unsubscribe";

import { db } from "./db.js";
import { emailUnsubscribe } from "./schema.js";

import type { EmailCategory } from "@llmgateway/shared/email-unsubscribe";

// Policy: org-scoped transactional and lifecycle emails must only be sent when
// the organization has at least one owner whose account email is verified.
// `billingEmail` is a free-form, user-editable field, so it cannot be trusted
// on its own — a verified owner is the signal that the account is real.
//
// An organization can have multiple `owner` memberships, so these helpers must
// not depend on which row the database happens to return first. Verification is
// an existence check across all owners (an org is legitimate if any owner has
// verified — a freshly invited, not-yet-verified co-owner must not block
// delivery), and the owner-email fallback is picked by a stable order rather
// than arbitrary database ordering.

interface OwnerMembership {
	id: string;
	createdAt: Date;
	user: { email: string; emailVerified: boolean } | null;
}

async function getOwnerMembershipsStable(
	organizationId: string,
): Promise<OwnerMembership[]> {
	const owners = await db.query.userOrganization.findMany({
		where: {
			organizationId: { eq: organizationId },
			role: { eq: "owner" },
		},
		with: { user: true },
	});

	// Deterministic order independent of DB row order: oldest membership first,
	// breaking createdAt ties by the stable membership id.
	return [...owners].sort(
		(a, b) =>
			a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
	);
}

/**
 * Returns true if the organization has at least one owner with a verified
 * account email. Use to gate org-scoped emails sent to
 * `organization.billingEmail`. Order-independent existence check.
 */
export async function isOrgOwnerEmailVerified(
	organizationId: string,
): Promise<boolean> {
	const owners = await getOwnerMembershipsStable(organizationId);
	return owners.some((m) => m.user?.emailVerified === true);
}

/**
 * Resolves the recipient address for an org-scoped email, or `null` when no
 * owner of the organization has a verified email. Prefers the org's
 * `billingEmail`, falling back to the earliest verified owner's account email.
 */
export async function resolveVerifiedOrgRecipient(
	organizationId: string,
): Promise<string | null> {
	const owners = await getOwnerMembershipsStable(organizationId);
	const verifiedOwner = owners.find((m) => m.user?.emailVerified === true);

	if (!verifiedOwner) {
		return null;
	}

	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
	});

	return org?.billingEmail ?? verifiedOwner.user?.email ?? null;
}

/**
 * True when the address, or another address for the same mailbox (`+tag`,
 * case, Gmail dots; see mailboxKey), has unsubscribed from this category.
 * Address-keyed because org recipients are often `billingEmail`, which need
 * not be a user.
 */
export async function isEmailSuppressed(
	email: string,
	category: EmailCategory,
): Promise<boolean> {
	return (await mailboxSuppressions(email, category)).length > 0;
}

/** Suppression rows for the address's mailbox (see isEmailSuppressed). */
async function mailboxSuppressions(
	email: string,
	category?: EmailCategory,
): Promise<{ email: string; category: EmailCategory }[]> {
	const key = mailboxKey(email);
	const rows = await db
		.select({
			email: emailUnsubscribe.email,
			category: emailUnsubscribe.category,
		})
		.from(emailUnsubscribe)
		.where(
			and(
				category ? eq(emailUnsubscribe.category, category) : undefined,
				inArray(
					sql`split_part(${emailUnsubscribe.email}, '@', 2)`,
					mailboxDomains(key),
				),
			),
		);
	return rows.filter((row) => mailboxKey(row.email) === key);
}

/** Every category this address's mailbox has unsubscribed from. */
export async function getSuppressedCategories(
	email: string,
): Promise<EmailCategory[]> {
	const rows = await mailboxSuppressions(email);
	return [...new Set(rows.map((row) => row.category))];
}

export async function suppressEmailCategory(
	email: string,
	category: EmailCategory,
	source: "one_click" | "dashboard" | "admin",
): Promise<void> {
	await db
		.insert(emailUnsubscribe)
		.values({ email: normalizeEmail(email), category, source })
		.onConflictDoNothing();
}

/** Resubscribes the address's whole mailbox to one category. */
export async function unsuppressEmailCategory(
	email: string,
	category: EmailCategory,
): Promise<void> {
	const rows = await mailboxSuppressions(email, category);
	await db
		.delete(emailUnsubscribe)
		.where(
			and(
				inArray(emailUnsubscribe.email, [
					...new Set([normalizeEmail(email), ...rows.map((row) => row.email)]),
				]),
				eq(emailUnsubscribe.category, category),
			),
		);
}
