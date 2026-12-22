import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { fakeResendContacts } from "@/testing-resend.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

import type * as PaymentsModule from "@/routes/payments.js";

const stripeMock = vi.hoisted(() => ({
	subscriptions: { cancel: vi.fn() },
}));

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

async function insertOrg(id: string, credits: string) {
	await db.insert(tables.organization).values({
		id,
		name: `Credit Org ${id}`,
		billingEmail: `${id}@credits.test`,
		credits,
	});
}

const BLOCK_NOTE = { category: "other", internalComment: "Test block" };

async function block(orgId: string, token: string): Promise<Response> {
	return await app.request(`/admin/organizations/${orgId}/block`, {
		method: "POST",
		headers: { Cookie: token, "Content-Type": "application/json" },
		body: JSON.stringify(BLOCK_NOTE),
	});
}

async function setStatus(
	orgId: string,
	status: "active" | "deleted",
	token: string,
): Promise<Response> {
	return await app.request(`/admin/organizations/${orgId}/status`, {
		method: "PATCH",
		headers: { Cookie: token, "Content-Type": "application/json" },
		body: JSON.stringify({ status, ...BLOCK_NOTE }),
	});
}

async function getStatus(orgId: string) {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});
	return org?.status ?? null;
}

describe("admin organization deletion credit guard", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		stripeMock.subscriptions.cancel.mockReset();
		stripeMock.subscriptions.cancel.mockResolvedValue({ status: "canceled" });
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	it.each([
		[undefined, "Content that violates our Terms of Use"],
		[
			"Sharing or reselling of account access",
			"Sharing or reselling of account access",
		],
	])(
		"persists and displays the block reason %j",
		async (reason, blockReason) => {
			await insertOrg("reason-org", "0");
			await db.insert(tables.user).values({
				id: "reason-member",
				email: "member@example.com",
			});
			// The deactivation reason is shown only once the password is right.
			await db.insert(tables.account).values({
				id: "reason-member-credential",
				accountId: "reason-member",
				providerId: "credential",
				userId: "reason-member",
				password: await hashPassword("password123"),
			});
			await db.insert(tables.userOrganization).values({
				userId: "reason-member",
				organizationId: "reason-org",
			});
			const response = await app.request(
				"/admin/organizations/reason-org/block",
				{
					method: "POST",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify({ ...BLOCK_NOTE, reason }),
				},
			);
			expect(response.status).toBe(200);
			expect(
				await db.query.organization.findFirst({
					where: { id: { eq: "reason-org" } },
				}),
			).toMatchObject({ status: "deleted", blockReason });
			expect(
				await db.query.user.findFirst({
					where: { id: { eq: "reason-member" } },
				}),
			).toMatchObject({ status: "deactivated", blockReason });
			const login = await app.request("/auth/sign-in/email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "member@example.com",
					password: "password123",
				}),
			});
			expect(login.status).toBe(403);
			expect(await login.json()).toMatchObject({
				error: "account_deactivated",
				message: `Your account has been blocked. Reason: ${blockReason}`,
			});
			expect((await setStatus("reason-org", "active", cookie)).status).toBe(
				200,
			);
			expect(
				await db.query.organization.findFirst({
					where: { id: { eq: "reason-org" } },
				}),
			).toMatchObject({ status: "active", blockReason: null });
			expect(
				await db.query.user.findFirst({
					where: { id: { eq: "reason-member" } },
				}),
			).toMatchObject({ status: "deactivated", blockReason });
		},
	);

	it("rejects a free-text reason without blocking the account", async () => {
		await insertOrg("reason-org", "0");
		const response = await app.request(
			"/admin/organizations/reason-org/block",
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ ...BLOCK_NOTE, reason: "the flagship stuff" }),
			},
		);
		expect(response.status).toBe(400);
		expect(await getStatus("reason-org")).toBe("active");
		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
	});

	it("shows the reason to an authenticated but deactivated member", async () => {
		await db
			.update(tables.user)
			.set({
				status: "deactivated",
				blockReason: "Sharing or reselling of account access",
			})
			.where(eq(tables.user.id, "test-user-id"));
		const response = await app.request("/user/me", {
			headers: { Cookie: cookie },
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			message:
				"Your account has been blocked. Reason: Sharing or reselling of account access",
		});
	});

	it("refuses to block an organization with positive credits", async () => {
		await insertOrg("credit-positive", "12.34");

		const res = await block("credit-positive", cookie);
		expect(res.status).toBe(409);
		const json = (await res.json()) as { message: string };
		expect(json.message).toContain("positive credit balance");

		expect(await getStatus("credit-positive")).toBe("active");
	});

	it("refuses to disable an organization with positive credits", async () => {
		await insertOrg("credit-positive", "0.01");

		const res = await setStatus("credit-positive", "deleted", cookie);
		expect(res.status).toBe(409);

		expect(await getStatus("credit-positive")).toBe("active");
	});

	it.each([
		["zero credits", "0"],
		["negative credits", "-5.00"],
	])("blocks an organization with %s", async (_label, credits) => {
		await insertOrg("credit-empty", credits);

		const res = await block("credit-empty", cookie);
		expect(res.status).toBe(200);

		expect(await getStatus("credit-empty")).toBe("deleted");
	});

	it.each([
		["zero credits", "0"],
		["negative credits", "-1.50"],
	])("disables an organization with %s", async (_label, credits) => {
		await insertOrg("credit-empty", credits);

		const res = await setStatus("credit-empty", "deleted", cookie);
		expect(res.status).toBe(200);

		expect(await getStatus("credit-empty")).toBe("deleted");
	});

	it("still re-enables an organization that has credits", async () => {
		await insertOrg("credit-restore", "0");
		expect((await setStatus("credit-restore", "deleted", cookie)).status).toBe(
			200,
		);

		// A gifted refund after the block must not trap the organization in the
		// deleted state: only the destructive direction is credit-gated.
		await db
			.update(tables.organization)
			.set({ credits: "25.00" })
			.where(eq(tables.organization.id, "credit-restore"));

		const res = await setStatus("credit-restore", "active", cookie);
		expect(res.status).toBe(200);

		expect(await getStatus("credit-restore")).toBe("active");
	});

	it("does not deactivate members when the block is refused", async () => {
		await insertOrg("credit-positive", "10.00");
		await db.insert(tables.user).values({
			id: "credit-member",
			name: "Credit Member",
			email: "member@credits.test",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "credit-member",
			organizationId: "credit-positive",
			role: "owner",
		});

		expect((await block("credit-positive", cookie)).status).toBe(409);

		const member = await db.query.user.findFirst({
			where: { id: { eq: "credit-member" } },
		});
		expect(member?.status).toBe("active");
	});

	it("blocks an organization with credits once the admin confirms", async () => {
		await insertOrg("credit-confirmed", "10.00");
		await db.insert(tables.user).values({
			id: "confirmed-member",
			email: "confirmed@credits.test",
		});
		await db.insert(tables.userOrganization).values({
			userId: "confirmed-member",
			organizationId: "credit-confirmed",
			role: "owner",
		});

		const res = await app.request(
			"/admin/organizations/credit-confirmed/block",
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ ...BLOCK_NOTE, confirmForfeitCredits: "10" }),
			},
		);
		expect(res.status).toBe(200);

		expect(
			await db.query.organization.findFirst({
				where: { id: { eq: "credit-confirmed" } },
			}),
		).toMatchObject({ status: "deleted", credits: "10.00" });
		expect(
			await db.query.user.findFirst({
				where: { id: { eq: "confirmed-member" } },
			}),
		).toMatchObject({ status: "deactivated" });
		const audit = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: "credit-confirmed" },
				action: { eq: "organization.block" },
			},
		});
		expect(audit?.metadata).toMatchObject({ forfeitedCredits: "10.00" });
	});

	it("refuses a confirmation that no longer matches the balance", async () => {
		await insertOrg("credit-changed", "25.00");

		const res = await app.request("/admin/organizations/credit-changed/block", {
			method: "POST",
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: JSON.stringify({ ...BLOCK_NOTE, confirmForfeitCredits: "10.00" }),
		});
		expect(res.status).toBe(409);
		expect(await getStatus("credit-changed")).toBe("active");
	});

	it("disables an organization without deactivating its members", async () => {
		await insertOrg("disable-member-org", "0");
		await db.insert(tables.user).values({
			id: "disable-member",
			name: "Disable Member",
			email: "disable-member@credits.test",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "disable-member",
			organizationId: "disable-member-org",
			role: "owner",
		});

		expect(
			(await setStatus("disable-member-org", "deleted", cookie)).status,
		).toBe(200);

		const member = await db.query.user.findFirst({
			where: { id: { eq: "disable-member" } },
		});
		expect(member?.status).toBe("active");
	});

	it("escalates a disabled organization to a member block", async () => {
		await insertOrg("disabled-block-org", "0");
		await db.insert(tables.user).values({
			id: "disabled-block-member",
			name: "Disabled Block Member",
			email: "disabled-block-member@credits.test",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "disabled-block-member",
			organizationId: "disabled-block-org",
			role: "owner",
		});

		expect(
			(await setStatus("disabled-block-org", "deleted", cookie)).status,
		).toBe(200);
		expect((await block("disabled-block-org", cookie)).status).toBe(200);

		const member = await db.query.user.findFirst({
			where: { id: { eq: "disabled-block-member" } },
		});
		expect(member?.status).toBe("deactivated");
		expect(await getStatus("disabled-block-org")).toBe("deleted");
	});

	it("blocks the member's other organizations they are the only member of", async () => {
		await insertOrg("block-member-org", "0");
		await insertOrg("other-solo-org", "0");
		await db.insert(tables.user).values({
			id: "block-member",
			name: "Block Member",
			email: "block-member@credits.test",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values([
			{
				userId: "block-member",
				organizationId: "block-member-org",
				role: "owner",
			},
			{
				userId: "block-member",
				organizationId: "other-solo-org",
				role: "owner",
			},
		]);

		const res = await app.request(
			"/admin/organizations/block-member-org/block",
			{
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					...BLOCK_NOTE,
					reason: "A payment dispute on this account",
				}),
			},
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			alsoBlockedOrganizationIds: ["other-solo-org"],
			skippedOrganizationIds: [],
		});

		const member = await db.query.user.findFirst({
			where: { id: { eq: "block-member" } },
		});
		expect(member?.status).toBe("deactivated");
		expect(
			await db.query.organization.findFirst({
				where: { id: { eq: "other-solo-org" } },
			}),
		).toMatchObject({
			status: "deleted",
			blockReason: "A payment dispute on this account",
		});
		const audit = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: "other-solo-org" },
				action: { eq: "organization.block" },
			},
		});
		expect(audit?.metadata).toMatchObject({
			blockedWithOrganizationId: "block-member-org",
		});
	});

	it("removes every member's contact when Resend rate-limits the burst", async () => {
		vi.stubEnv("RESEND_API_KEY", "test-resend-key");
		const list = fakeResendContacts(globalThis.fetch);
		vi.spyOn(globalThis, "fetch").mockImplementation(list.fetch);
		await insertOrg("team-org", "0");
		const emails = ["a", "b", "c"].map((id) => `${id}@team.test`);
		await db.insert(tables.user).values(
			emails.map((email) => ({
				id: email,
				name: email,
				email,
				emailVerified: true,
			})),
		);
		await db
			.insert(tables.userOrganization)
			.values(
				emails.map((email) => ({ userId: email, organizationId: "team-org" })),
			);
		for (const email of emails) {
			list.contacts.set(email, {
				unsubscribed: false,
				topics: {},
				segments: [],
			});
		}
		list.failure = "rate-limited";
		list.failures = 2;

		try {
			expect((await block("team-org", cookie)).status).toBe(200);
			expect(list.contacts.size).toBe(0);
		} finally {
			vi.mocked(globalThis.fetch).mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("keeps shared organizations and ones holding credits active", async () => {
		await insertOrg("block-member-org", "0");
		await insertOrg("shared-org", "0");
		await insertOrg("credit-solo-org", "5.00");
		await db.insert(tables.user).values([
			{
				id: "block-member",
				name: "Block Member",
				email: "block-member@credits.test",
				emailVerified: true,
			},
			{
				id: "teammate",
				name: "Teammate",
				email: "teammate@credits.test",
				emailVerified: true,
			},
		]);
		await db.insert(tables.userOrganization).values([
			{ userId: "block-member", organizationId: "block-member-org" },
			{ userId: "block-member", organizationId: "shared-org" },
			{ userId: "teammate", organizationId: "shared-org" },
			{ userId: "block-member", organizationId: "credit-solo-org" },
		]);

		const res = await block("block-member-org", cookie);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			alsoBlockedOrganizationIds: [],
			skippedOrganizationIds: ["credit-solo-org"],
		});

		expect(await getStatus("shared-org")).toBe("active");
		expect(await getStatus("credit-solo-org")).toBe("active");
		const teammate = await db.query.user.findFirst({
			where: { id: { eq: "teammate" } },
		});
		expect(teammate?.status).toBe("active");
	});

	it.each([
		["blocks", (orgId: string, token: string) => block(orgId, token)],
		[
			"disables",
			(orgId: string, token: string) => setStatus(orgId, "deleted", token),
		],
	])(
		"%s an organization and cancels every subscription",
		async (_label, act) => {
			await db.insert(tables.organization).values({
				id: "subscription-org",
				name: "Subscription Org",
				billingEmail: "subscription-org@credits.test",
				plan: "pro",
				stripeSubscriptionId: "sub_pro",
				devPlan: "max",
				devPlanStripeSubscriptionId: "sub_devpass",
				chatPlan: "plus",
				chatPlanStripeSubscriptionId: "sub_chat",
			});

			expect((await act("subscription-org", cookie)).status).toBe(200);
			expect(
				stripeMock.subscriptions.cancel.mock.calls.map((call) => call[0]),
			).toEqual(["sub_pro", "sub_devpass", "sub_chat"]);

			const org = await db.query.organization.findFirst({
				where: { id: { eq: "subscription-org" } },
			});
			expect(org).toMatchObject({
				status: "deleted",
				plan: "free",
				stripeSubscriptionId: null,
				devPlan: "none",
				devPlanStripeSubscriptionId: null,
				chatPlan: "none",
				chatPlanStripeSubscriptionId: null,
			});
		},
	);

	it("re-enabling an organization does not reactivate a blocked member", async () => {
		await insertOrg("blocked-member-org", "0");
		await db.insert(tables.user).values({
			id: "blocked-member",
			name: "Blocked Member",
			email: "blocked-member@credits.test",
			emailVerified: true,
		});
		await db.insert(tables.userOrganization).values({
			userId: "blocked-member",
			organizationId: "blocked-member-org",
			role: "owner",
		});

		expect((await block("blocked-member-org", cookie)).status).toBe(200);
		expect(
			(await setStatus("blocked-member-org", "active", cookie)).status,
		).toBe(200);

		const member = await db.query.user.findFirst({
			where: { id: { eq: "blocked-member" } },
		});
		expect(member?.status).toBe("deactivated");
		expect(await getStatus("blocked-member-org")).toBe("active");
	});
});
