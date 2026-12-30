import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { CHILD_SAFETY_RESTRICTED_MEMBER_MESSAGE } from "@/lib/child-safety-restriction.js";
import { acceptPendingInvitesForUser } from "@/lib/team-invites.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as emailUtils from "@/utils/email.js";
import {
	getOrCreateChatOrg,
	getOrCreatePersonalOrg,
} from "@/utils/personal-org.js";

import {
	db,
	decideChildSafetyReviewCase,
	eq,
	openChildSafetyReviewCase,
	tables,
} from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE } from "@llmgateway/shared/child-safety-review";

const SUSPENDED_ORG = "cs-suspended-org";
const TEAM_ORG = "cs-team-org";
const RESTRICTED = {
	id: "cs-restricted-user",
	email: "restricted@example.com",
};

const REVIEWER = { userId: "test-user-id", email: "admin@example.com" };

async function openCase(organizationId: string, autoSuspend = false) {
	const { caseId } = await openChildSafetyReviewCase(
		{
			organizationId,
			source: "content_filter",
			trigger: "image_sexual_and_minors",
			requestId: "req-1",
			score: 0.95,
		},
		{ autoSuspend },
	);
	return caseId;
}

async function suspend(organizationId: string) {
	const caseId = await openCase(organizationId);
	await decideChildSafetyReviewCase(caseId, "suspend", REVIEWER, null);
	return caseId;
}

async function restore(caseId: string) {
	await decideChildSafetyReviewCase(caseId, "restore", REVIEWER, null);
}

async function evasionAudit() {
	return await db.query.platformAuditLog.findMany({
		where: { action: { eq: "child_safety_review.evasion_blocked" } },
	});
}

describe("child-safety suspension restricts owners and admins", () => {
	let cookie: string;

	const request = async (
		path: string,
		method: string,
		body: Record<string, unknown>,
	) =>
		await app.request(path, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	beforeEach(async () => {
		cookie = await createTestUser();
		vi.spyOn(emailUtils, "sendTransactionalEmail").mockResolvedValue(true);
		await db.insert(tables.user).values({
			...RESTRICTED,
			name: "Restricted",
			emailVerified: true,
		});
		await db.insert(tables.organization).values([
			{ id: SUSPENDED_ORG, name: "Suspended", billingEmail: RESTRICTED.email },
			{
				id: TEAM_ORG,
				name: "Team",
				plan: "enterprise",
				billingEmail: "admin@example.com",
			},
		]);
	});

	async function joinTeamOrgAsOwner() {
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: TEAM_ORG,
			role: "owner",
		});
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	test("an owner cannot create an organization until restored", async () => {
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: SUSPENDED_ORG,
			role: "owner",
		});
		const caseId = await suspend(SUSPENDED_ORG);

		const refused = await request("/orgs", "POST", { name: "Fresh" });
		expect(refused.status).toBe(403);
		expect((await refused.json()).message).toBe(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		expect(await evasionAudit()).toMatchObject([
			{
				userId: "test-user-id",
				resourceId: SUSPENDED_ORG,
				metadata: { attempt: "create_organization" },
			},
		]);
		// Nor a DevPass or Chat organization.
		const self = { id: "test-user-id", email: "admin@example.com" };
		await expect(getOrCreatePersonalOrg(self)).rejects.toThrow(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		await expect(getOrCreateChatOrg(self)).rejects.toThrow(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);

		await restore(caseId);
		expect((await request("/orgs", "POST", { name: "Fresh" })).status).toBe(
			200,
		);
	});

	test("a developer of a suspended organization is not restricted", async () => {
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: SUSPENDED_ORG,
			role: "developer",
		});
		await suspend(SUSPENDED_ORG);
		expect((await request("/orgs", "POST", { name: "Fresh" })).status).toBe(
			200,
		);
	});

	test("cannot be invited or promoted as owner or admin elsewhere", async () => {
		await joinTeamOrgAsOwner();
		await db.insert(tables.userOrganization).values({
			userId: RESTRICTED.id,
			organizationId: SUSPENDED_ORG,
			role: "admin",
		});
		await suspend(SUSPENDED_ORG);

		const invite = await request(`/team/${TEAM_ORG}/members`, "POST", {
			email: RESTRICTED.email,
			role: "admin",
		});
		expect(invite.status).toBe(403);
		expect((await invite.json()).message).toBe(
			CHILD_SAFETY_RESTRICTED_MEMBER_MESSAGE,
		);
		expect(await db.query.organizationInvite.findMany()).toHaveLength(0);

		const [member] = await db
			.insert(tables.userOrganization)
			.values({
				userId: RESTRICTED.id,
				organizationId: TEAM_ORG,
				role: "developer",
			})
			.returning();
		const promote = await request(
			`/team/${TEAM_ORG}/members/${member.id}`,
			"PATCH",
			{ role: "admin" },
		);
		expect(promote.status).toBe(403);
		expect(
			(
				await db.query.userOrganization.findFirst({
					where: { id: { eq: member.id } },
				})
			)?.role,
		).toBe("developer");

		const audit = (await evasionAudit()).map((row) => row.metadata);
		expect(audit).toHaveLength(2);
		expect(audit).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					attempt: "add_owner_or_admin",
					targetOrganizationId: TEAM_ORG,
					actorEmail: "admin@example.com",
				}),
				expect.objectContaining({
					attempt: "promote_to_owner_or_admin",
					targetOrganizationId: TEAM_ORG,
				}),
			]),
		);
	});

	test("memberships of a suspended organization are frozen", async () => {
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: SUSPENDED_ORG,
			role: "owner",
		});
		const [coOwner] = await db
			.insert(tables.userOrganization)
			.values({
				userId: RESTRICTED.id,
				organizationId: SUSPENDED_ORG,
				role: "owner",
			})
			.returning();
		await suspend(SUSPENDED_ORG);

		const remove = await app.request(
			`/team/${SUSPENDED_ORG}/members/${coOwner.id}`,
			{ method: "DELETE", headers: { Cookie: cookie } },
		);
		expect(remove.status).toBe(403);
		expect((await remove.json()).message).toBe(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		// Two owners: only the freeze stops this demotion.
		const demote = await request(
			`/team/${SUSPENDED_ORG}/members/${coOwner.id}`,
			"PATCH",
			{ role: "admin" },
		);
		expect(demote.status).toBe(403);
		expect((await demote.json()).message).toBe(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		const deleteOrg = await app.request(`/orgs/${SUSPENDED_ORG}`, {
			method: "DELETE",
			headers: { Cookie: cookie },
		});
		expect(deleteOrg.status).toBe(403);
		expect((await deleteOrg.json()).message).toBe(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		expect(
			await db.query.userOrganization.findFirst({
				where: { id: { eq: coOwner.id } },
			}),
		).toMatchObject({ role: "owner" });
	});

	test("a restricted owner can still be demoted elsewhere", async () => {
		await joinTeamOrgAsOwner();
		await db.insert(tables.userOrganization).values({
			userId: RESTRICTED.id,
			organizationId: SUSPENDED_ORG,
			role: "owner",
		});
		const [member] = await db
			.insert(tables.userOrganization)
			.values({
				userId: RESTRICTED.id,
				organizationId: TEAM_ORG,
				role: "owner",
			})
			.returning();
		await suspend(SUSPENDED_ORG);

		const demote = await request(
			`/team/${TEAM_ORG}/members/${member.id}`,
			"PATCH",
			{ role: "admin" },
		);
		expect(demote.status).toBe(200);
	});

	test("an admin invite stays pending until the suspension is lifted", async () => {
		await db.insert(tables.userOrganization).values({
			userId: RESTRICTED.id,
			organizationId: SUSPENDED_ORG,
			role: "owner",
		});
		await db.insert(tables.organizationInvite).values({
			organizationId: TEAM_ORG,
			email: RESTRICTED.email,
			role: "admin",
			invitedBy: "test-user-id",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		const caseId = await suspend(SUSPENDED_ORG);

		await acceptPendingInvitesForUser(RESTRICTED);
		const membership = () =>
			db.query.userOrganization.findFirst({
				where: {
					userId: { eq: RESTRICTED.id },
					organizationId: { eq: TEAM_ORG },
				},
			});
		expect(await membership()).toBeUndefined();
		expect(await evasionAudit()).toMatchObject([
			{ metadata: { attempt: "accept_owner_or_admin_invite" } },
		]);

		await restore(caseId);
		await acceptPendingInvitesForUser(RESTRICTED);
		expect((await membership())?.role).toBe("admin");
	});

	describe("while a case holds an organization an admin disabled", () => {
		const disable = async () => {
			const res = await request(
				`/admin/organizations/${SUSPENDED_ORG}/status`,
				"PATCH",
				{ status: "deleted", category: "other", internalComment: "Test" },
			);
			expect(res.status).toBe(200);
		};

		beforeEach(async () => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
			await db.insert(tables.userOrganization).values({
				userId: "test-user-id",
				organizationId: SUSPENDED_ORG,
				role: "owner",
			});
		});

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		const createOrganization = async () =>
			(await request("/orgs", "POST", { name: "Fresh" })).status;

		test.each([
			{
				name: "suspended, then disabled",
				lift: "restore" as const,
				hold: async () => {
					const caseId = await suspend(SUSPENDED_ORG);
					await disable();
					return caseId;
				},
			},
			{
				name: "disabled, then confirmed",
				lift: "restore" as const,
				hold: async () => {
					const caseId = await openCase(SUSPENDED_ORG);
					await disable();
					await decideChildSafetyReviewCase(caseId, "suspend", REVIEWER, null);
					return caseId;
				},
			},
			{
				name: "automatically suspended, then disabled",
				lift: "dismiss" as const,
				hold: async () => {
					const caseId = await openCase(SUSPENDED_ORG, true);
					await disable();
					return caseId;
				},
			},
		])(
			"its owner cannot create one until the case is closed: $name",
			async ({ hold, lift }) => {
				const caseId = await hold();
				expect(await createOrganization()).toBe(403);
				expect(await evasionAudit()).toMatchObject([
					{
						resourceId: SUSPENDED_ORG,
						metadata: { attempt: "create_organization" },
					},
				]);

				await decideChildSafetyReviewCase(caseId, lift, REVIEWER, null);
				expect(
					(
						await db.query.organization.findFirst({
							where: { id: { eq: SUSPENDED_ORG } },
						})
					)?.status,
				).toBe("deleted");
				expect(await createOrganization()).toBe(200);
			},
		);

		test("its memberships stay frozen", async () => {
			const [coOwner] = await db
				.insert(tables.userOrganization)
				.values({
					userId: RESTRICTED.id,
					organizationId: SUSPENDED_ORG,
					role: "owner",
				})
				.returning();
			const caseId = await suspend(SUSPENDED_ORG);
			await disable();
			const path = `/team/${SUSPENDED_ORG}/members/${coOwner.id}`;
			const demote = async () =>
				(await request(path, "PATCH", { role: "admin" })).status;
			expect(await demote()).toBe(403);
			const remove = await app.request(path, {
				method: "DELETE",
				headers: { Cookie: cookie },
			});
			expect(remove.status).toBe(403);

			await restore(caseId);
			expect(await demote()).toBe(200);
		});

		test("an open case without a suspension restricts nobody", async () => {
			await openCase(SUSPENDED_ORG);
			await disable();
			expect(await createOrganization()).toBe(200);
		});

		test("an active organization with a confirmed case restricts nobody", async () => {
			await suspend(SUSPENDED_ORG);
			// As left by a re-enable from before that was refused.
			await db
				.update(tables.organization)
				.set({ status: "active", blockReason: null })
				.where(eq(tables.organization.id, SUSPENDED_ORG));
			expect(await createOrganization()).toBe(200);
		});
	});
});
