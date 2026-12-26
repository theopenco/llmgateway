import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { acceptPendingInvitesForUser } from "@/lib/team-invites.js";
import { createTestUser, deleteAll } from "@/testing.js";
import {
	autoJoinByEmailDomain,
	autoJoinSsoProviderOrganization,
} from "@/utils/sso-domain.js";

import { db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

const USER_ID = "test-user-id";
const EMAIL = "admin@example.com";
const TEAM_ORG = "limit-team-org";
const TEAM_OWNER = "limit-team-owner";
const SCIM_TOKEN = "scim_limit_test_token";

type OrganizationValues = Partial<typeof tables.organization.$inferInsert>;

async function addOrganization(
	id: string,
	userId: string,
	values: OrganizationValues = {},
	role: "owner" | "developer" = "owner",
) {
	await db.insert(tables.organization).values({
		id,
		name: id,
		billingEmail: `${id}@example.com`,
		...values,
	});
	await db
		.insert(tables.userOrganization)
		.values({ userId, organizationId: id, role });
}

async function setLimit(organizationLimit: number | null) {
	await db
		.update(tables.user)
		.set({ organizationLimit })
		.where(eq(tables.user.id, USER_ID));
}

async function membership(organizationId: string) {
	return await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: USER_ID },
			organizationId: { eq: organizationId },
		},
	});
}

async function ownerAlerts() {
	return await db.query.notification.findMany({
		where: { userId: { eq: TEAM_OWNER }, type: { eq: "org_limit" } },
	});
}

describe("user organization limit", () => {
	let cookie: string;

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.user).values({
			id: TEAM_OWNER,
			email: "team-owner@example.com",
			emailVerified: true,
		});
		await addOrganization(TEAM_ORG, TEAM_OWNER, { plan: "enterprise" });
		// Signing in created the user's default organization. This second one
		// counts too: the limit covers every role, not only owned organizations.
		await addOrganization("limit-org-2", USER_ID, {}, "developer");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function request(path: string, method: string, body?: unknown) {
		return app.request(path, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	function createOrganization(name = "New Organization") {
		return request("/orgs", "POST", { name });
	}

	describe("creating an organization", () => {
		it("allows a third one and rejects a fourth", async () => {
			expect((await createOrganization()).status).toBe(200);
			const rejected = await createOrganization();
			expect(rejected.status).toBe(403);
			expect((await rejected.json()).message).toBe(
				"You have reached the limit of 3 organizations. Please reach out to support to increase this limit.",
			);
		});

		it("does not count DevPass, Chat, or deleted organizations", async () => {
			await addOrganization("limit-devpass", USER_ID, { kind: "devpass" });
			await addOrganization("limit-chat", USER_ID, { kind: "chat" });
			await addOrganization("limit-deleted", USER_ID, { status: "deleted" });
			expect((await createOrganization()).status).toBe(200);
		});

		it("counts organizations without a status", async () => {
			await addOrganization("limit-null-status", USER_ID, { status: null });
			expect((await createOrganization()).status).toBe(403);
		});

		it("counts an organization once when its membership is duplicated", async () => {
			// Concurrent SSO joins can insert the same membership twice.
			await db.insert(tables.userOrganization).values({
				userId: USER_ID,
				organizationId: "limit-org-2",
				role: "developer",
			});
			expect((await createOrganization()).status).toBe(200);
			expect((await createOrganization()).status).toBe(403);
		});

		it("follows the user's override", async () => {
			await setLimit(4);
			expect((await createOrganization()).status).toBe(200);
			expect((await createOrganization()).status).toBe(200);
			expect((await createOrganization()).status).toBe(403);
			await setLimit(1);
			expect((await (await createOrganization()).json()).message).toContain(
				"limit of 1 organization.",
			);
		});

		it("cannot be exceeded by concurrent requests", async () => {
			const responses = await Promise.all(
				Array.from({ length: 4 }, (_, i) => createOrganization(`Org ${i}`)),
			);
			expect(responses.map((r) => r.status).sort()).toEqual([
				200, 403, 403, 403,
			]);
		});
	});

	it("cannot be exceeded by creating and joining at once", async () => {
		await db.insert(tables.organizationInvite).values({
			organizationId: TEAM_ORG,
			email: EMAIL,
			role: "admin",
			invitedBy: TEAM_OWNER,
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		await Promise.all([
			createOrganization(),
			acceptPendingInvitesForUser({ id: USER_ID, email: EMAIL }),
		]);
		expect(
			await db.query.userOrganization.findMany({
				where: { userId: { eq: USER_ID } },
			}),
		).toHaveLength(3);
	});

	describe("joining an organization at the limit", () => {
		beforeEach(async () => {
			await addOrganization("limit-org-3", USER_ID);
		});

		it("leaves an invite pending until the limit is raised", async () => {
			await db.insert(tables.organizationInvite).values({
				id: "limit-invite",
				organizationId: TEAM_ORG,
				email: EMAIL,
				role: "owner",
				invitedBy: TEAM_OWNER,
				expiresAt: new Date(Date.now() + 86_400_000),
			});
			const user = { id: USER_ID, email: EMAIL };
			const inviteStatus = async () =>
				(
					await db.query.organizationInvite.findFirst({
						where: { id: { eq: "limit-invite" } },
					})
				)?.status;

			await acceptPendingInvitesForUser(user);
			expect(await membership(TEAM_ORG)).toBeUndefined();
			expect(await inviteStatus()).toBe("pending");
			const [alert] = await ownerAlerts();
			expect(alert?.title).toContain(EMAIL);
			expect(alert?.href).toBe(`/dashboard/${TEAM_ORG}/org/team`);

			await setLimit(4);
			await acceptPendingInvitesForUser(user);
			expect((await membership(TEAM_ORG))?.role).toBe("owner");
			expect(await inviteStatus()).toBe("accepted");
		});

		it("skips the SSO join", async () => {
			const join = () =>
				autoJoinSsoProviderOrganization({
					userId: USER_ID,
					email: EMAIL,
					organizationId: TEAM_ORG,
					ssoProviderId: "limit-sso",
				});
			expect(await join()).toBeNull();
			expect(await membership(TEAM_ORG)).toBeUndefined();
			expect(await ownerAlerts()).toHaveLength(1);

			await setLimit(4);
			expect(await join()).toBe(TEAM_ORG);
		});

		it("skips the email domain join", async () => {
			await db
				.update(tables.organization)
				.set({
					ssoAutoJoinDomain: "example.com",
					ssoAutoJoinVerifiedDomain: "example.com",
				})
				.where(eq(tables.organization.id, TEAM_ORG));
			const join = () =>
				autoJoinByEmailDomain({
					userId: USER_ID,
					email: EMAIL,
					loginEmail: EMAIL,
				});
			expect(await join()).toBeNull();
			expect(await membership(TEAM_ORG)).toBeUndefined();

			await setLimit(4);
			expect(await join()).toBe(TEAM_ORG);
		});

		it("rejects SCIM provisioning and activation", async () => {
			await db.insert(tables.scimToken).values({
				tokenHash: getApiKeyFingerprint(SCIM_TOKEN),
				maskedToken: "scim...oken",
				organizationId: TEAM_ORG,
				createdBy: TEAM_OWNER,
			});
			const scim = (
				method: string,
				path: string,
				body: unknown = { userName: EMAIL, active: true },
			) =>
				app.request(`/scim/v2${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${SCIM_TOKEN}`,
						"Content-Type": "application/scim+json",
					},
					body: JSON.stringify(body),
				});

			const created = await scim("POST", "/Users");
			expect(created.status).toBe(409);
			expect((await created.json()).detail).toBe(
				"This person can't be added right now. Ask them to contact support.",
			);
			expect((await scim("PUT", `/Users/${USER_ID}`)).status).toBe(409);
			expect(
				(
					await scim("PATCH", `/Users/${USER_ID}`, {
						Operations: [{ op: "replace", path: "active", value: true }],
					})
				).status,
			).toBe(409);
			expect(await membership(TEAM_ORG)).toBeUndefined();

			const failures = await db.query.auditLog.findMany({
				where: {
					organizationId: { eq: TEAM_ORG },
					action: { eq: "scim.user.provision_failed" },
				},
			});
			expect(failures.map((log) => log.metadata?.reason)).toEqual([
				"organization_limit",
				"organization_limit",
				"organization_limit",
			]);

			// A sign-in alert on the same day must not hide the SCIM one: only
			// the latter links to the audit log.
			await autoJoinSsoProviderOrganization({
				userId: USER_ID,
				email: EMAIL,
				organizationId: TEAM_ORG,
				ssoProviderId: "limit-sso",
			});
			expect((await ownerAlerts()).map((alert) => alert.href).sort()).toEqual([
				`/dashboard/${TEAM_ORG}/org/audit-logs`,
				`/dashboard/${TEAM_ORG}/org/team`,
			]);

			await setLimit(4);
			expect((await scim("POST", "/Users")).status).toBe(201);
		});
	});

	describe("admin override", () => {
		const path = `/admin/users/${USER_ID}/organization-limit`;

		async function listed() {
			const response = await request(
				"/admin/organizations/limit-org-2/members",
				"GET",
			);
			expect(response.status).toBe(200);
			return (await response.json()).members[0].user.organizations;
		}

		it("raises and resets the limit", async () => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", EMAIL);
			expect(await listed()).toEqual({
				count: 2,
				limit: 3,
				limitOverride: null,
			});

			const raised = await request(path, "PATCH", { organizationLimit: 10 });
			expect(raised.status).toBe(200);
			expect(await raised.json()).toEqual({
				organizationLimit: 10,
				effectiveLimit: 10,
			});
			expect(await listed()).toEqual({
				count: 2,
				limit: 10,
				limitOverride: 10,
			});

			const reset = await request(path, "PATCH", { organizationLimit: null });
			expect(await reset.json()).toEqual({
				organizationLimit: null,
				effectiveLimit: 3,
			});
		});

		it("validates the value and the user", async () => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", EMAIL);
			for (const organizationLimit of [0, 1.5, 1001, "5"]) {
				expect(
					(await request(path, "PATCH", { organizationLimit })).status,
				).toBe(400);
			}
			expect(
				(
					await request("/admin/users/missing/organization-limit", "PATCH", {
						organizationLimit: 5,
					})
				).status,
			).toBe(404);
		});

		it.each(["ADMIN_VIEWER_EMAILS", "ADMIN_SUPPORT_EMAILS", null])(
			"is refused for %s",
			async (role) => {
				vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
				if (role) {
					vi.stubEnv(role, EMAIL);
				}
				expect(
					(await request(path, "PATCH", { organizationLimit: 5 })).status,
				).toBe(403);
				const user = await db.query.user.findFirst({
					where: { id: { eq: USER_ID } },
				});
				expect(user?.organizationLimit).toBeNull();
			},
		);
	});
});
