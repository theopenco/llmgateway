import { isUserHighRisk } from "@/lib/account-risk.js";
import { assertNotChildSafetyRestricted } from "@/lib/child-safety-restriction.js";
import { checkReferralAllowed } from "@/lib/referral-eligibility.js";
import { lockUserOrganizations } from "@/lib/user-organization-limit.js";

import { db, tables, sql } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

interface DefaultOrganizationUser {
	id: string;
	email: string;
}

interface DefaultOrganizationOptions {
	referralOrganizationId?: string | null;
	/** Client IP of the signup, compared against the referrer's members. */
	referralIpAddress?: string | null;
}

function isActiveDashboardOrganization(userOrganization: {
	organization: typeof tables.organization.$inferSelect | null;
}): userOrganization is {
	organization: typeof tables.organization.$inferSelect;
} {
	return (
		userOrganization.organization !== null &&
		userOrganization.organization.status !== "deleted" &&
		userOrganization.organization.kind === "default"
	);
}

// Find the user's default dashboard organization without creating one. Used by
// flows that only need to read the default org's settings (e.g. resolving
// DevPass invoice billing details) and must not create rows in a webhook.
//
// When `userEmail` is provided, prefer the organization the user owns whose
// `billingEmail` matches the user's own email. This is a much stronger signal
// than the arbitrary first-active match, which can be a false positive since a
// user can join/leave multiple organizations they don't own. Requiring
// ownership prevents mirroring invoice details from someone else's org that
// merely happens to carry this user's email as its billing email. Only fall
// back to an organization they administer when no owned billing-email match
// exists.
export async function findDefaultOrganization(
	userId: string,
	userEmail?: string,
) {
	const userOrganizations = await db.query.userOrganization.findMany({
		where: {
			userId,
			role: { in: ["owner", "admin"] },
		},
		with: {
			organization: true,
		},
	});

	if (userEmail) {
		const byBillingEmail = userOrganizations.find(
			(userOrganization) =>
				isActiveDashboardOrganization(userOrganization) &&
				userOrganization.role === "owner" &&
				userOrganization.organization.billingEmail === userEmail,
		);

		if (byBillingEmail?.organization) {
			return byBillingEmail.organization;
		}
	}

	return (
		userOrganizations.find(isActiveDashboardOrganization)?.organization ?? null
	);
}

export async function getOrCreateDefaultOrganization(
	user: DefaultOrganizationUser,
	options: DefaultOrganizationOptions = {},
) {
	const userOrganizations = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const existingOrganization = userOrganizations.find(
		isActiveDashboardOrganization,
	)?.organization;

	if (existingOrganization) {
		return existingOrganization;
	}

	await assertNotChildSafetyRestricted(user.id, "create_organization");

	return await db.transaction(async (tx) => {
		// Serialize first-time creation per user so concurrent callers cannot
		// each pass the check below and create a default org.
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`default-org:${user.id}`}))`,
		);
		// A concurrent join makes the default org unnecessary; wait for it.
		await lockUserOrganizations(tx, user.id);

		const currentUserOrganizations = await tx.query.userOrganization.findMany({
			where: {
				userId: user.id,
			},
			with: {
				organization: true,
			},
		});

		const currentOrganization = currentUserOrganizations.find(
			isActiveDashboardOrganization,
		)?.organization;

		if (currentOrganization) {
			return currentOrganization;
		}

		const [organization] = await tx
			.insert(tables.organization)
			.values({
				name: "Default Organization",
				billingEmail: user.email,
				riskFlagged: await isUserHighRisk(user.id, tx),
			})
			.returning();

		await tx.insert(tables.userOrganization).values({
			userId: user.id,
			organizationId: organization.id,
			role: "owner",
		});

		await tx.insert(tables.project).values({
			name: "Default Project",
			organizationId: organization.id,
			mode: "hybrid",
		});

		if (options.referralOrganizationId) {
			// The cookie is just an org id the client chose, so everything the
			// referral program requires is enforced here, never in the UI.
			const decision = await checkReferralAllowed({
				referrerOrganizationId: options.referralOrganizationId,
				referredUser: user,
				ipAddress: options.referralIpAddress,
				tx,
			});

			if (decision.allowed) {
				await tx.insert(tables.referral).values({
					referrerOrganizationId: options.referralOrganizationId,
					referredOrganizationId: organization.id,
				});

				logger.info("Created referral record", {
					referrerOrgId: options.referralOrganizationId,
					referredOrgId: organization.id,
				});
			} else {
				logger.warn("Referral rejected", {
					referrerOrgId: options.referralOrganizationId,
					referredOrgId: organization.id,
					reason: decision.reason,
				});
			}
		}

		return organization;
	});
}
