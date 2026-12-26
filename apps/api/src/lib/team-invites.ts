import {
	DeletedOrganizationError,
	EnterpriseSeatLimitError,
	withEnterpriseSeatForOrganization,
} from "@/lib/enterprise-seats.js";
import {
	endMemberRemoval,
	findInvites,
	getMemberRemoval,
	letsReturn,
	MemberRemovedError,
	readAuditedHistory,
	type Account,
} from "@/lib/member-removals.js";
import {
	licenseSeatDetail,
	notifyOrgLimit,
	userOrganizationDetail,
} from "@/lib/org-limit-alerts.js";
import { resolveSeatLimit } from "@/lib/seat-limit.js";
import { isEmailOnOrganizationDomains } from "@/lib/sso-domains.js";
import { recomputeUserTeam } from "@/lib/sso-teams.js";
import { UserOrganizationLimitError } from "@/lib/user-organization-limit.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	db,
	eq,
	findChildSafetyRestriction,
	recordChildSafetyEvasionAttempt,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { isProjectScopedRole } from "@llmgateway/shared/organization-roles";

/**
 * Accepts the organization's invites to a confirmed address of the person: that
 * of their account, of the login they use now, or one their directory has for
 * them on the organization's verified domains.
 */
export async function acceptOrganizationInvites(
	organizationId: string,
	person: Account,
): Promise<void> {
	const account = await db.query.user.findFirst({
		where: { id: { eq: person.id } },
		columns: { emailVerified: true },
	});
	const confirmed = [
		person.loginEmail,
		...(account?.emailVerified ? [person.email.toLowerCase()] : []),
	];
	for (const { email } of await findInvites(organizationId, person)) {
		if (
			confirmed.includes(email) ||
			(await isEmailOnOrganizationDomains(email, organizationId))
		) {
			await acceptPendingInvitesForUser(person, { organizationId, email });
		}
	}
}

/**
 * Accept every pending, non-expired organization invite matching the user's
 * email: create the org membership (and project grants for developer invites)
 * and mark the invite accepted.
 *
 * Called from the auth after-hook (email/social/SSO sign-ins), the
 * email-verification callback, and SCIM user provisioning, so an invite sent
 * before the account existed is honored no matter how the account is created.
 * Callers must only pass emails that are trustworthy for the user (verified,
 * IdP-asserted, or self-hosted auto-verified).
 *
 * Errors are logged per invite instead of propagating — invite acceptance must
 * never break sign-in or provisioning.
 *
 * With a `target`, only that organization's invites to that address are.
 */
export async function acceptPendingInvitesForUser(
	user: Account,
	target?: { organizationId: string; email: string },
): Promise<void> {
	const email = target?.email ?? user.email.trim().toLowerCase();
	if (!email) {
		return;
	}

	const invites = await db.query.organizationInvite.findMany({
		where: {
			email: { eq: email },
			status: { eq: "pending" },
			...(target ? { organizationId: { eq: target.organizationId } } : {}),
		},
		with: {
			organization: true,
		},
		// Oldest first, so the user's organization limit cuts off the newest.
		orderBy: { createdAt: "asc" },
	});

	const now = new Date();

	for (const invite of invites) {
		try {
			if (invite.expiresAt <= now) {
				continue;
			}
			const org = invite.organization;
			if (!org || org.status === "deleted") {
				continue;
			}
			if (
				isProjectScopedRole(invite.role) &&
				!hasOrganizationEnterpriseFeature(org, "access_control")
			) {
				continue;
			}

			const existingMembership = await db.query.userOrganization.findFirst({
				where: {
					userId: { eq: user.id },
					organizationId: { eq: invite.organizationId },
				},
				columns: { id: true },
			});

			if (
				!existingMembership &&
				(invite.role === "owner" || invite.role === "admin")
			) {
				// Left pending: accepted on a later sign-in once the suspension of
				// the user's own organization is lifted.
				const suspendedOrganizationId = await findChildSafetyRestriction(
					user.id,
				);
				if (suspendedOrganizationId) {
					await recordChildSafetyEvasionAttempt({
						userId: user.id,
						suspendedOrganizationId,
						attempt: "accept_owner_or_admin_invite",
						targetOrganizationId: invite.organizationId,
					});
					continue;
				}
			}

			if (!existingMembership) {
				const history = await readAuditedHistory(invite.organizationId, user);
				const removal = await getMemberRemoval(
					invite.organizationId,
					user,
					history,
				);
				if (removal && !letsReturn(invite, user, removal)) {
					continue;
				}

				const currentMembers = await db.query.userOrganization.findMany({
					where: { organizationId: { eq: invite.organizationId } },
					columns: { id: true },
				});
				const seatLimit = resolveSeatLimit(org.id, org.plan, org.seats);
				if (currentMembers.length >= seatLimit) {
					// Leave the invite pending so admins still see it and can free a
					// seat; it will be retried on the user's next sign-in.
					logger.warn(
						"Skipping team invite acceptance: organization at seat limit",
						{
							inviteId: invite.id,
							organizationId: invite.organizationId,
							seatLimit,
						},
					);
					await notifyOrgLimit(invite.organizationId, {
						limit: "seats",
						source: "invite",
						detail: `Organization seats: ${currentMembers.length}/${seatLimit}`,
					});
					continue;
				}

				const [membership] = await withEnterpriseSeatForOrganization(
					invite.organizationId,
					user.id,
					async (tx) => {
						await endMemberRemoval(tx, invite.organizationId, user, history);
						return await tx
							.insert(tables.userOrganization)
							.values({
								userId: user.id,
								organizationId: invite.organizationId,
								role: invite.role,
							})
							.returning({ id: tables.userOrganization.id });
					},
				);

				if (isProjectScopedRole(invite.role) && invite.projectIds?.length) {
					// Grant only the invited projects that still exist in the org.
					const projects = await db.query.project.findMany({
						where: {
							organizationId: { eq: invite.organizationId },
							id: { in: invite.projectIds },
							status: { ne: "deleted" },
						},
						columns: { id: true },
					});
					if (projects.length) {
						await db
							.insert(tables.userProject)
							.values(
								projects.map((p) => ({
									userOrganizationId: membership.id,
									projectId: p.id,
								})),
							)
							.onConflictDoNothing();
					}
				}

				if (invite.role === "developer") {
					await recomputeUserTeam(user.id, invite.organizationId);
				}
			}

			await db
				.update(tables.organizationInvite)
				.set({
					status: "accepted",
					acceptedAt: now,
					acceptedByUserId: user.id,
				})
				.where(eq(tables.organizationInvite.id, invite.id));

			await logAuditEvent({
				organizationId: invite.organizationId,
				userId: user.id,
				action: "team_member.invite_accept",
				resourceType: "team_invite",
				resourceId: invite.id,
				metadata: {
					targetUserId: user.id,
					targetUserEmail: email,
					role: invite.role,
					...(invite.invitedBy ? { invitedBy: invite.invitedBy } : {}),
				},
			});
		} catch (error) {
			// The organization was torn down, or the person removed, meanwhile.
			if (
				error instanceof DeletedOrganizationError ||
				error instanceof MemberRemovedError
			) {
				continue;
			}
			if (error instanceof EnterpriseSeatLimitError) {
				logger.warn(
					"Skipping team invite acceptance: Enterprise license at seat limit",
					{
						inviteId: invite.id,
						organizationId: invite.organizationId,
						maxSeats: error.maxSeats,
						seatsUsed: error.seatsUsed,
					},
				);
				await notifyOrgLimit(invite.organizationId, {
					limit: "seats",
					source: "invite",
					detail: licenseSeatDetail(error),
				});
				continue;
			}
			if (error instanceof UserOrganizationLimitError) {
				// Left pending: retried on the user's next sign-in, once they left an
				// organization or an admin raised their limit.
				logger.warn(
					"Skipping team invite acceptance: user at organization limit",
					{
						inviteId: invite.id,
						organizationId: invite.organizationId,
						userId: user.id,
						limit: error.limit,
						organizationCount: error.organizationCount,
					},
				);
				await notifyOrgLimit(invite.organizationId, {
					limit: "user_organizations",
					source: "invite",
					userId: user.id,
					email,
					detail: userOrganizationDetail(error),
				});
				continue;
			}
			logger.error(
				"Failed to accept pending team invite",
				error instanceof Error ? error : new Error(String(error)),
				{ inviteId: invite.id, userId: user.id },
			);
		}
	}
}
