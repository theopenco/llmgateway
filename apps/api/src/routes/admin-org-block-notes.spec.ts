import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { drainSignInRecords } from "@/lib/sign-in-record.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

import type * as PaymentsModule from "@/routes/payments.js";

const stripeMock = vi.hoisted(() => ({
	subscriptions: { cancel: vi.fn() },
}));

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return { ...original, getStripe: () => stripeMock };
});

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

// The seeded admin's password hash; members reuse it to sign in.
const PASSWORD = "admin@example.com1A";
const MARKER = "INTERNAL-ONLY-marker-7f3a";
const LIFT_MARKER = "INTERNAL-ONLY-lift-91c2";
// A reason as admins could type it before the fixed list.
const OLD_FREE_TEXT = "Flagged by the flagship providers";

let cookie: string;
let ipCounter = 0;

function nextIp(): string {
	ipCounter += 1;
	return `203.0.113.${ipCounter % 250}`;
}

async function insertOrg(id: string) {
	await db.insert(tables.organization).values({
		id,
		name: `Org ${id}`,
		billingEmail: `${id}@block-notes.test`,
		credits: "0",
	});
}

async function insertMember(
	id: string,
	orgId: string,
	values: Partial<typeof tables.user.$inferInsert> = {},
) {
	const admin = await db.query.account.findFirst({
		where: { id: { eq: "test-account-id" } },
		columns: { password: true },
	});
	await db.insert(tables.user).values({
		id,
		name: id,
		email: `${id}@block-notes.test`,
		emailVerified: true,
		...values,
	});
	await db.insert(tables.account).values({
		id: `${id}-account`,
		providerId: "credential",
		accountId: id,
		userId: id,
		password: admin!.password,
	});
	await db
		.insert(tables.userOrganization)
		.values({ userId: id, organizationId: orgId, role: "owner" });
}

async function signIn(userId: string, ip = nextIp()): Promise<Response> {
	return await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Forwarded-For": ip,
			"User-Agent": `block-notes-test ${userId}`,
		},
		body: JSON.stringify({
			email: `${userId}@block-notes.test`,
			password: PASSWORD,
		}),
	});
}

async function adminRequest(
	path: string,
	method: string,
	body?: unknown,
): Promise<Response> {
	return await app.request(`/admin${path}`, {
		method,
		headers: { Cookie: cookie, "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function block(orgId: string, body: Record<string, unknown> = {}) {
	return await adminRequest(`/organizations/${orgId}/block`, "POST", {
		category: "content_policy",
		internalComment: MARKER,
		reason: "Content that violates our Terms of Use",
		...body,
	});
}

async function reenable(orgId: string, internalComment?: string) {
	return await adminRequest(`/organizations/${orgId}/status`, "PATCH", {
		status: "active",
		...(internalComment ? { internalComment } : {}),
	});
}

async function keepSignInRecords(enabled = true) {
	const res = await adminRequest("/settings/sign-in-records", "PUT", {
		enabled,
	});
	expect(res.status).toBe(200);
}

async function signInRecords(userId: string) {
	await drainSignInRecords(10_000);
	return await db.query.signInRecord.findMany({
		where: { userId: { eq: userId } },
	});
}

async function blocksOf(orgId: string) {
	return await db.query.organizationBlock.findMany({
		where: { organizationId: { eq: orgId } },
		orderBy: { createdAt: "asc" },
	});
}

async function user(id: string) {
	return await db.query.user.findFirst({ where: { id: { eq: id } } });
}

async function org(id: string) {
	return await db.query.organization.findFirst({ where: { id: { eq: id } } });
}

function expectNoInternalText(text: string) {
	expect(text).not.toContain(MARKER);
	expect(text).not.toContain(LIFT_MARKER);
	expect(text).not.toContain(OLD_FREE_TEXT);
	expect(text).not.toContain("content_policy");
}

describe("organization block notes", () => {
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
		await drainSignInRecords(10_000);
		await db.delete(tables.systemSetting);
		await deleteAll();
	});

	it("records a block, its cascade and the members it switched off", async () => {
		await insertOrg("note-org");
		await insertOrg("note-solo-org");
		await insertMember("note-member", "note-org");
		await db
			.insert(tables.userOrganization)
			.values({ userId: "note-member", organizationId: "note-solo-org" });
		await insertMember("note-before", "note-org", {
			status: "deactivated",
			blockReason: "A payment dispute on this account",
		});

		const res = await block("note-org", {
			reason: "Activity that violates our Terms of Use",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			alsoBlockedOrganizationIds: ["note-solo-org"],
		});

		const [row] = await blocksOf("note-org");
		expect(row).toMatchObject({
			category: "content_policy",
			internalComment: MARKER,
			customerReason: "Activity that violates our Terms of Use",
			source: "admin",
			blockedByUserId: "test-user-id",
			deactivatedUserIds: ["note-member"],
			unblockedAt: null,
		});
		expect(await blocksOf("note-solo-org")).toEqual([
			expect.objectContaining({
				source: "member_cascade",
				parentBlockId: row!.id,
				internalComment: MARKER,
				deactivatedUserIds: [],
			}),
		]);
		expect(await user("note-member")).toMatchObject({
			status: "deactivated",
			blockReason: "Activity that violates our Terms of Use",
		});
		// Deactivated before, for another reason: the block leaves that alone.
		expect(await user("note-before")).toMatchObject({
			status: "deactivated",
			blockReason: "A payment dispute on this account",
		});

		const notes = await adminRequest("/organizations/note-org/notes", "GET");
		expect(notes.status).toBe(200);
		expect(await notes.json()).toMatchObject({
			organization: {
				status: "deleted",
				shownReason: "Activity that violates our Terms of Use",
				deactivatedMemberCount: 2,
			},
			blocks: [
				{
					internalComment: MARKER,
					blockedBy: { id: "test-user-id" },
					deactivatedUserCount: 1,
				},
			],
		});
	});

	it("a second block leaves a member to the block that lists them", async () => {
		await insertOrg("twice-org");
		await insertOrg("twice-other-org");
		await insertMember("twice-member", "twice-org");
		await insertMember("twice-other-member", "twice-other-org");
		await db.insert(tables.userOrganization).values({
			userId: "twice-member",
			organizationId: "twice-other-org",
		});
		const other = { reason: "Activity that violates our Terms of Use" };
		expect((await block("twice-org")).status).toBe(200);
		expect((await block("twice-org", other)).status).toBe(200);
		expect((await block("twice-other-org", other)).status).toBe(200);

		// An unblock restores a listed member whose reason is still the block's.
		expect(await user("twice-member")).toMatchObject({
			status: "deactivated",
			blockReason: "Content that violates our Terms of Use",
		});
		const lists = (await blocksOf("twice-org")).map((row) => [
			row.customerReason,
			row.deactivatedUserIds,
		]);
		expect(lists).toHaveLength(2);
		expect(lists).toContainEqual([
			"Content that violates our Terms of Use",
			["twice-member"],
		]);
		expect(lists).toContainEqual([other.reason, []]);
		expect(await blocksOf("twice-other-org")).toEqual([
			expect.objectContaining({ deactivatedUserIds: ["twice-other-member"] }),
		]);
	});

	it("re-enabling only stamps the record: members and the cascade stay blocked", async () => {
		await insertOrg("lift-org");
		await insertOrg("lift-solo-org");
		await insertMember("lift-member", "lift-org");
		await db
			.insert(tables.userOrganization)
			.values({ userId: "lift-member", organizationId: "lift-solo-org" });
		expect((await block("lift-org")).status).toBe(200);

		expect((await reenable("lift-org", LIFT_MARKER)).status).toBe(200);

		expect(await org("lift-org")).toMatchObject({
			status: "active",
			blockReason: null,
		});
		expect(await user("lift-member")).toMatchObject({
			status: "deactivated",
			blockReason: "Content that violates our Terms of Use",
		});
		expect((await org("lift-solo-org"))?.status).toBe("deleted");
		const [row] = await blocksOf("lift-org");
		expect(row).toMatchObject({
			unblockedByUserId: "test-user-id",
			unblockComment: LIFT_MARKER,
		});
		expect(row!.unblockedAt).not.toBeNull();
		expect((await blocksOf("lift-solo-org"))[0]!.unblockedAt).toBeNull();
	});

	it("a re-enable refused by a review case does not record the block as lifted", async () => {
		await insertOrg("held-org");
		expect((await block("held-org")).status).toBe(200);
		const seenAt = new Date();
		await db.insert(tables.childSafetyReviewCase).values({
			organizationId: "held-org",
			status: "suspended",
			hitCount: 1,
			firstSeenAt: seenAt,
			lastSeenAt: seenAt,
			topRequestId: "req-1",
		});

		expect((await reenable("held-org")).status).toBe(409);

		expect((await org("held-org"))?.status).toBe("deleted");
		expect(await blocksOf("held-org")).toEqual([
			expect.objectContaining({ unblockedAt: null, unblockedByUserId: null }),
		]);
	});

	it("records a disable and leaves its members active", async () => {
		await insertOrg("disable-org");
		await insertMember("disable-member", "disable-org");
		const res = await adminRequest(
			"/organizations/disable-org/status",
			"PATCH",
			{
				status: "deleted",
				category: "other",
				internalComment: MARKER,
			},
		);
		expect(res.status).toBe(200);
		expect((await user("disable-member"))?.status).toBe("active");
		expect(await blocksOf("disable-org")).toEqual([
			expect.objectContaining({
				source: "admin_disable",
				customerReason: null,
				deactivatedUserIds: [],
			}),
		]);
	});

	describe("refuses a block without category and internal comment", () => {
		it.each([
			["no comment", { category: "fraud" }],
			["blank comment", { category: "fraud", internalComment: "   " }],
			["no category", { internalComment: "Abuse" }],
			["unknown category", { category: "flagship", internalComment: "x" }],
			[
				"no customer reason",
				{ category: "fraud", internalComment: "x", reason: undefined },
			],
		])("single block: %s", async (_label, details) => {
			const body = {
				reason: "Activity that violates our Terms of Use",
				...details,
			};
			await insertOrg("refuse-org");
			const res = await adminRequest(
				"/organizations/refuse-org/block",
				"POST",
				body,
			);
			expect(res.status).toBe(400);
			expect((await org("refuse-org"))?.status).toBe("active");
			expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
		});

		it("bulk block", async () => {
			await insertOrg("refuse-bulk-org");
			for (const details of [
				{ reason: "Activity that violates our Terms of Use" },
				{ internalComment: "No customer reason" },
			]) {
				const res = await adminRequest("/organizations/bulk-block", "POST", {
					search: "refuse-bulk",
					expectedCount: 1,
					category: "fraud",
					...details,
				});
				expect(res.status).toBe(400);
			}
			expect((await org("refuse-bulk-org"))?.status).toBe("active");
		});

		it("disable", async () => {
			await insertOrg("refuse-disable-org");
			const res = await adminRequest(
				"/organizations/refuse-disable-org/status",
				"PATCH",
				{ status: "deleted", category: "fraud" },
			);
			expect(res.status).toBe(400);
			expect((await org("refuse-disable-org"))?.status).toBe("active");
		});
	});

	it("never shows the internal comment or category to the customer", async () => {
		await insertOrg("private-org");
		await insertMember("private-member", "private-org");
		await insertMember("private-owner", "private-org");

		expect((await block("private-org")).status).toBe(200);
		const refused = await signIn("private-member");
		expect(refused.status).toBe(403);
		const refusedText = await refused.text();
		expectNoInternalText(refusedText);
		expect(refusedText).toContain("Content that violates our Terms of Use");

		expect(
			(
				await adminRequest("/organizations/private-org/notes", "POST", {
					body: MARKER,
					category: "content_policy",
				})
			).status,
		).toBe(200);
		expect((await reenable("private-org", LIFT_MARKER)).status).toBe(200);
		// Staff restore a member by hand; the owner then reads every surface.
		await db
			.update(tables.user)
			.set({ status: "active", blockReason: null })
			.where(eq(tables.user.id, "private-owner"));
		// A block from before the fixed reasons, with free text.
		await db.insert(tables.auditLog).values({
			organizationId: "private-org",
			userId: "test-user-id",
			action: "organization.block",
			resourceType: "organization",
			resourceId: "private-org",
			metadata: { blockReason: OLD_FREE_TEXT, source: "admin" },
		});

		const login = await signIn("private-owner");
		expect(login.status).toBe(200);
		expectNoInternalText(await login.text());
		const memberCookie = login.headers.get("set-cookie")!;
		// Audit logs are an enterprise feature; self-hosted enterprise has it.
		vi.stubEnv("HOSTED", "false");
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "private-org"));
		try {
			for (const path of ["/user/me", "/orgs", "/audit-logs/private-org"]) {
				const res = await app.request(path, {
					headers: { Cookie: memberCookie },
				});
				expect(res.status, path).toBe(200);
				const text = await res.text();
				expectNoInternalText(text);
				if (path.startsWith("/audit-logs")) {
					expect(text).toContain("organization.block");
				}
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("shows free text of an older block as the general reason, unchanged in the database", async () => {
		await insertOrg("old-org");
		await insertMember("old-member", "old-org", {
			status: "deactivated",
			blockReason: OLD_FREE_TEXT,
		});
		const refused = await signIn("old-member");
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({
			message:
				"Your account has been blocked. Reason: Activity that violates our Terms of Use",
		});
		expect((await user("old-member"))?.blockReason).toBe(OLD_FREE_TEXT);
	});

	it("shows old free text as the general reason in /orgs", async () => {
		await insertOrg("listed-org");
		await insertMember("listed-member", "listed-org");
		await db
			.update(tables.organization)
			.set({ status: "inactive", blockReason: OLD_FREE_TEXT })
			.where(eq(tables.organization.id, "listed-org"));
		const login = await signIn("listed-member");
		expect(login.status).toBe(200);
		const res = await app.request("/orgs", {
			headers: { Cookie: login.headers.get("set-cookie")! },
		});
		expect(res.status).toBe(200);
		const { organizations } = (await res.json()) as {
			organizations: { id: string; blockReason: string | null }[];
		};
		expect(
			organizations.find((row) => row.id === "listed-org")?.blockReason,
		).toBe("Activity that violates our Terms of Use");
	});

	it("records no sign-in address by default", async () => {
		await insertOrg("off-org");
		await insertMember("off-member", "off-org");
		expect((await signIn("off-member")).status).toBe(200);
		expect((await block("off-org")).status).toBe(200);
		expect(await signInRecords("off-member")).toEqual([]);
	});

	it("keeps the members' sign-in addresses through a block when switched on", async () => {
		await insertOrg("keep-org");
		await insertMember("keep-member", "keep-org");
		// Signed in before the switch: kept because the block deletes the session.
		expect((await signIn("keep-member", "198.51.100.22")).status).toBe(200);
		await keepSignInRecords();
		expect((await signIn("keep-member", "198.51.100.23")).status).toBe(200);
		expect(
			(await signInRecords("keep-member")).map((r) => r.ipAddress),
		).toEqual(["198.51.100.23"]);

		expect((await block("keep-org")).status).toBe(200);

		expect(
			await db.query.session.findMany({
				where: { userId: { eq: "keep-member" } },
			}),
		).toHaveLength(0);
		const linked = await adminRequest(
			"/organizations/keep-org/linked-accounts",
			"GET",
		);
		expect(linked.status).toBe(200);
		const json = (await linked.json()) as {
			ipAddresses: string[];
			members: { sessions: { ipAddress: string | null }[] }[];
		};
		expect([...json.ipAddresses].sort()).toEqual([
			"198.51.100.22",
			"198.51.100.23",
		]);
		expect(json.members[0]?.sessions).toHaveLength(2);

		// A refused sign-in is not recorded.
		expect((await signIn("keep-member", "198.51.100.24")).status).toBe(403);
		expect(await signInRecords("keep-member")).toHaveLength(2);
	});

	it.each(["ADMIN_SUPPORT_EMAILS", "ADMIN_VIEWER_EMAILS"])(
		"keeps notes, flags, settings and stored addresses from %s",
		async (allowlist) => {
			await insertOrg("role-org");
			await insertMember("role-member", "role-org");
			await keepSignInRecords();
			expect((await signIn("role-member", "198.51.100.31")).status).toBe(200);
			expect((await signIn("role-member", "198.51.100.32")).status).toBe(200);
			expect(await signInRecords("role-member")).toHaveLength(2);
			// One session is still current, the other address is only stored.
			await db
				.delete(tables.session)
				.where(eq(tables.session.ipAddress, "198.51.100.31"));
			const linkedAddresses = async () => {
				const res = await adminRequest(
					"/organizations/role-org/linked-accounts",
					"GET",
				);
				expect(res.status).toBe(200);
				return ((await res.json()) as { ipAddresses: string[] }).ipAddresses;
			};
			expect((await linkedAddresses()).sort()).toEqual([
				"198.51.100.31",
				"198.51.100.32",
			]);

			process.env.ADMIN_FULL_ACCESS_EMAILS = "";
			vi.stubEnv(allowlist, "admin@example.com");
			try {
				for (const path of [
					"/organizations/role-org/notes",
					"/sign-in-flags",
					"/settings/sign-in-records",
					"/settings/blocked-address-flag",
				]) {
					expect((await adminRequest(path, "GET")).status, path).toBe(403);
				}
				expect(await linkedAddresses()).toEqual(["198.51.100.32"]);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("flags a sign-in from a blocked account's address only when switched on", async () => {
		const sharedIp = "198.51.100.77";
		await keepSignInRecords();
		await insertOrg("flag-blocked-org");
		await insertMember("flag-blocked", "flag-blocked-org");
		await insertOrg("flag-other-org");
		await insertMember("flag-other", "flag-other-org");
		expect((await signIn("flag-blocked", sharedIp)).status).toBe(200);
		expect((await block("flag-blocked-org")).status).toBe(200);

		// Off by default: recorded, not flagged.
		expect((await signIn("flag-other", sharedIp)).status).toBe(200);
		const [unflagged] = await signInRecords("flag-other");
		expect(unflagged?.flaggedAt).toBeNull();

		expect(
			(
				await adminRequest("/settings/blocked-address-flag", "PUT", {
					enabled: true,
				})
			).status,
		).toBe(200);
		// A different user agent makes a new record, which is checked.
		const res = await app.request("/auth/sign-in/email", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Forwarded-For": sharedIp,
				"User-Agent": "another browser",
			},
			body: JSON.stringify({
				email: "flag-other@block-notes.test",
				password: PASSWORD,
			}),
		});
		// Flag only, never a block.
		expect(res.status).toBe(200);
		await drainSignInRecords(10_000);

		const flags = await adminRequest("/sign-in-flags", "GET");
		const json = (await flags.json()) as {
			flags: {
				id: string;
				user: { id: string };
				matchedUser: { id: string };
			}[];
		};
		expect(json.flags).toEqual([
			expect.objectContaining({
				user: expect.objectContaining({ id: "flag-other" }),
				matchedUser: expect.objectContaining({ id: "flag-blocked" }),
			}),
		]);
		expect(
			(await adminRequest(`/sign-in-flags/${json.flags[0]!.id}/review`, "POST"))
				.status,
		).toBe(200);
		const open = (await (
			await adminRequest("/sign-in-flags", "GET")
		).json()) as { flags: unknown[] };
		expect(open.flags).toHaveLength(0);
	});
});
