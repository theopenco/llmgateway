import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	db,
	decideChildSafetyReviewCase,
	eq,
	openChildSafetyReviewCase,
	recordOrganizationBlock,
	tables,
} from "@llmgateway/db";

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
const UNBLOCK_MARKER = "INTERNAL-ONLY-unblock-91c2";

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
		billingEmail: `${id}@block-flow.test`,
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
		email: `${id}@block-flow.test`,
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
			"User-Agent": `block-flow-test ${userId}`,
		},
		body: JSON.stringify({
			email: `${userId}@block-flow.test`,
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
		...body,
	});
}

async function unblock(orgId: string, keepHeldMembers?: boolean) {
	return await adminRequest(`/organizations/${orgId}/unblock`, "POST", {
		internalComment: UNBLOCK_MARKER,
		...(keepHeldMembers ? { keepHeldMembers } : {}),
	});
}

/** A block as main wrote it: status, reason and the audit entry, no record. */
async function legacyBlock(
	orgId: string,
	reason: string,
	metadata: { blockedWithOrganizationId?: string } = {},
) {
	await db
		.update(tables.organization)
		.set({ status: "deleted", blockReason: reason })
		.where(eq(tables.organization.id, orgId));
	await db.insert(tables.auditLog).values({
		organizationId: orgId,
		userId: "test-user-id",
		action: "organization.block",
		resourceType: "organization",
		resourceId: orgId,
		metadata: { blockReason: reason, source: "admin", ...metadata },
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
	expect(text).not.toContain(UNBLOCK_MARKER);
	expect(text).not.toContain("content_policy");
}

describe("organization block and unblock flow", () => {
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

	it("keeps the members' sign-in addresses when blocking", async () => {
		await insertOrg("keep-org");
		await insertMember("keep-member", "keep-org");
		const ip = "198.51.100.23";
		expect((await signIn("keep-member", ip)).status).toBe(200);

		expect((await block("keep-org")).status).toBe(200);

		const sessions = await db.query.session.findMany({
			where: { userId: { eq: "keep-member" } },
		});
		expect(sessions).toHaveLength(0);
		const records = await db.query.signInRecord.findMany({
			where: { userId: { eq: "keep-member" } },
		});
		expect(records).toEqual([
			expect.objectContaining({
				ipAddress: ip,
				userAgent: "block-flow-test keep-member",
			}),
		]);

		const linked = await adminRequest(
			"/organizations/keep-org/linked-accounts",
			"GET",
		);
		expect(linked.status).toBe(200);
		const json = (await linked.json()) as {
			ipAddresses: string[];
			members: { sessions: { ipAddress: string | null }[] }[];
		};
		expect(json.ipAddresses).toEqual([ip]);
		expect(json.members[0]?.sessions[0]?.ipAddress).toBe(ip);
	});

	it("unblocks the organization and only the members its block deactivated", async () => {
		await insertOrg("unblock-org");
		await insertOrg("unblock-solo-org");
		await insertMember("blocked-by-it", "unblock-org");
		await db.insert(tables.userOrganization).values({
			userId: "blocked-by-it",
			organizationId: "unblock-solo-org",
		});
		await insertMember("deactivated-before", "unblock-org", {
			status: "deactivated",
			blockReason: "A payment dispute on this account",
		});

		const res = await block("unblock-org", {
			reason: "Activity that violates our Terms of Use",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			alsoBlockedOrganizationIds: ["unblock-solo-org"],
		});
		expect(await user("blocked-by-it")).toMatchObject({
			status: "deactivated",
			blockReason: "Activity that violates our Terms of Use",
		});
		// Deactivated for another reason: the block leaves it alone.
		expect(await user("deactivated-before")).toMatchObject({
			blockReason: "A payment dispute on this account",
		});

		const unblock = await adminRequest(
			"/organizations/unblock-org/unblock",
			"POST",
			{ internalComment: UNBLOCK_MARKER },
		);
		expect(unblock.status).toBe(200);
		expect(await unblock.json()).toMatchObject({
			restoredUserIds: ["blocked-by-it"],
			stillDeactivatedUserIds: ["deactivated-before"],
		});

		expect(await org("unblock-org")).toMatchObject({
			status: "active",
			blockReason: null,
		});
		expect(await org("unblock-solo-org")).toMatchObject({
			status: "active",
			blockReason: null,
		});
		expect(await user("blocked-by-it")).toMatchObject({
			status: "active",
			blockReason: null,
		});
		expect(await user("deactivated-before")).toMatchObject({
			status: "deactivated",
			blockReason: "A payment dispute on this account",
		});
		expect((await signIn("blocked-by-it")).status).toBe(200);

		const blocks = await db.query.organizationBlock.findMany({
			where: { organizationId: { in: ["unblock-org", "unblock-solo-org"] } },
		});
		expect(blocks).toHaveLength(2);
		for (const row of blocks) {
			expect(row).toMatchObject({
				unblockedByUserId: "test-user-id",
				unblockComment: UNBLOCK_MARKER,
			});
		}
		const platformAudit = await db.query.platformAuditLog.findFirst({
			where: { action: { eq: "organization.unblock" } },
		});
		expect(platformAudit?.metadata).toMatchObject({
			comment: UNBLOCK_MARKER,
			restoredUserIds: ["blocked-by-it"],
		});
		const audit = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: "unblock-org" },
				action: { eq: "organization.unblock" },
			},
		});
		expect(audit?.metadata).toMatchObject({ restoredUserCount: 1 });
	});

	it("unblocks a legacy block: every deactivated member no other block holds", async () => {
		await insertOrg("legacy-org");
		await insertOrg("legacy-elsewhere");
		await insertMember("legacy-member", "legacy-org", {
			status: "deactivated",
			blockReason: "old free text",
		});
		await insertMember("legacy-other", "legacy-org", {
			status: "deactivated",
			blockReason: "something else",
		});
		await db
			.insert(tables.userOrganization)
			.values({ userId: "legacy-other", organizationId: "legacy-elsewhere" });
		await legacyBlock("legacy-org", "old free text");
		await legacyBlock("legacy-elsewhere", "something else");

		const refused = await unblock("legacy-org");
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			held: [
				{
					userId: "legacy-other",
					heldBy: [{ organizationId: "legacy-elsewhere" }],
				},
			],
		});
		expect((await org("legacy-org"))?.status).toBe("deleted");

		expect((await unblock("legacy-org", true)).status).toBe(200);
		expect((await user("legacy-member"))?.status).toBe("active");
		expect(await user("legacy-other")).toMatchObject({
			status: "deactivated",
			blockReason: "something else",
		});
	});

	it("keeps a member deactivated until the last block holding them is lifted", async () => {
		await insertOrg("hold-a");
		await insertOrg("hold-b");
		await insertMember("hold-shared", "hold-a");
		await db
			.insert(tables.userOrganization)
			.values({ userId: "hold-shared", organizationId: "hold-b" });
		await insertMember("hold-b-only", "hold-b");

		expect((await block("hold-a")).status).toBe(200);
		expect((await block("hold-b")).status).toBe(200);

		expect((await unblock("hold-a")).status).toBe(409);
		expect((await unblock("hold-a", true)).status).toBe(200);
		expect((await user("hold-shared"))?.status).toBe("deactivated");
		expect((await unblock("hold-b")).status).toBe(200);
		expect((await user("hold-shared"))?.status).toBe("active");
		expect((await user("hold-b-only"))?.status).toBe("active");
	});

	it("keeps an organization blocked on its own when its cascade lifts", async () => {
		await insertOrg("cascade-parent");
		await insertOrg("cascade-child");
		await insertMember("cascade-member", "cascade-parent");
		await db
			.insert(tables.userOrganization)
			.values({ userId: "cascade-member", organizationId: "cascade-child" });
		expect((await block("cascade-parent")).status).toBe(200);
		expect((await org("cascade-child"))?.status).toBe("deleted");
		expect((await block("cascade-child")).status).toBe(200);

		expect((await unblock("cascade-parent")).status).toBe(409);
		expect((await unblock("cascade-parent", true)).status).toBe(200);
		expect((await org("cascade-parent"))?.status).toBe("active");
		expect((await org("cascade-child"))?.status).toBe("deleted");
		expect((await user("cascade-member"))?.status).toBe("deactivated");
	});

	it("keeps legacy members attributed when a legacy block is disabled again", async () => {
		await insertOrg("legacy-again");
		await insertMember("legacy-again-member", "legacy-again", {
			status: "deactivated",
			blockReason: "old free text",
		});
		await legacyBlock("legacy-again", "old free text");

		expect(
			(
				await adminRequest("/organizations/legacy-again/status", "PATCH", {
					status: "deleted",
					category: "other",
					internalComment: "Recorded again",
				})
			).status,
		).toBe(200);
		expect((await unblock("legacy-again")).status).toBe(200);
		expect((await user("legacy-again-member"))?.status).toBe("active");
	});

	// Two blocks from before block records; the later one overwrote the
	// member's reason. Holding is decided by block state, not by that text.
	it.each([
		["the later block first", ["legacy-b", "legacy-a"]],
		["the earlier block first", ["legacy-a", "legacy-b"]],
	] as const)(
		"releases a member of two legacy blocks only after both, %s",
		async (_, order) => {
			await insertOrg("legacy-a");
			await insertOrg("legacy-b");
			await insertMember("legacy-two", "legacy-a", {
				status: "deactivated",
				blockReason: "reason two",
			});
			await db
				.insert(tables.userOrganization)
				.values({ userId: "legacy-two", organizationId: "legacy-b" });
			await legacyBlock("legacy-a", "reason one");
			await legacyBlock("legacy-b", "reason two");

			const [first, second] = order;
			const refused = await unblock(first);
			expect(refused.status).toBe(409);
			expect((await refused.json()).message).toContain(`(${second})`);
			expect((await unblock(first, true)).status).toBe(200);
			expect((await user("legacy-two"))?.status).toBe("deactivated");
			expect((await signIn("legacy-two")).status).toBe(403);

			expect((await unblock(second)).status).toBe(200);
			expect(await user("legacy-two")).toMatchObject({
				status: "active",
				blockReason: null,
			});
			expect((await signIn("legacy-two")).status).toBe(200);
		},
	);

	it("lifts the organizations a legacy block blocked with it, by their audit entry", async () => {
		await insertOrg("legacy-parent");
		await insertOrg("legacy-solo");
		await insertMember("legacy-cascade-member", "legacy-parent", {
			status: "deactivated",
			blockReason: "Content that violates our Terms of Use",
		});
		await db.insert(tables.userOrganization).values({
			userId: "legacy-cascade-member",
			organizationId: "legacy-solo",
		});
		await legacyBlock(
			"legacy-parent",
			"Content that violates our Terms of Use",
		);
		await legacyBlock("legacy-solo", "Content that violates our Terms of Use", {
			blockedWithOrganizationId: "legacy-parent",
		});

		const res = await unblock("legacy-parent");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			restoredOrganizationIds: expect.arrayContaining([
				"legacy-parent",
				"legacy-solo",
			]),
			restoredUserIds: ["legacy-cascade-member"],
		});
		expect((await org("legacy-solo"))?.status).toBe("active");
		expect((await signIn("legacy-cascade-member")).status).toBe(200);
	});

	it("refuses, naming the organization, when a legacy block not blocked with it holds a member", async () => {
		await insertOrg("legacy-own");
		await insertOrg("legacy-separate");
		await insertMember("legacy-separate-member", "legacy-own", {
			status: "deactivated",
			blockReason: "Content that violates our Terms of Use",
		});
		await db.insert(tables.userOrganization).values({
			userId: "legacy-separate-member",
			organizationId: "legacy-separate",
		});
		await legacyBlock("legacy-own", "Content that violates our Terms of Use");
		await legacyBlock(
			"legacy-separate",
			"Content that violates our Terms of Use",
		);

		const res = await unblock("legacy-own");
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain(
			'"Org legacy-separate" (legacy-separate)',
		);
		expect((await org("legacy-own"))?.status).toBe("deleted");
		expect((await user("legacy-separate-member"))?.status).toBe("deactivated");
	});

	it("keeps a member held by a legacy block of another organization", async () => {
		await insertOrg("legacy-other");
		await insertOrg("legacy-new");
		await insertMember("legacy-shared", "legacy-other", {
			status: "deactivated",
			blockReason: "old free text",
		});
		await db
			.insert(tables.userOrganization)
			.values({ userId: "legacy-shared", organizationId: "legacy-new" });
		await legacyBlock("legacy-other", "old free text");

		expect((await block("legacy-new")).status).toBe(200);
		expect((await unblock("legacy-other")).status).toBe(409);
		expect((await unblock("legacy-other", true)).status).toBe(200);
		expect((await user("legacy-shared"))?.status).toBe("deactivated");
	});

	it("keeps a legacy-held member when the newer block is lifted first", async () => {
		for (const [path, body] of [
			["block", {}],
			["status", { status: "deleted" }],
		] as const) {
			const other = `legacy-first-${path}`;
			const newer = `legacy-newer-${path}`;
			const member = `legacy-first-member-${path}`;
			await insertOrg(other);
			await insertOrg(newer);
			await insertMember(member, other, {
				status: "deactivated",
				blockReason: "old free text",
			});
			await db
				.insert(tables.userOrganization)
				.values({ userId: member, organizationId: newer });
			await legacyBlock(other, "old free text");

			const res =
				path === "block"
					? await block(newer)
					: await adminRequest(`/organizations/${newer}/status`, "PATCH", {
							...body,
							category: "other",
							internalComment: "Disabled",
						});
			expect(res.status).toBe(200);
			expect(
				(
					await adminRequest(`/organizations/${newer}/block-reason`, "PATCH", {
						reason: "Multiple accounts created to bypass limits",
					})
				).status,
			).toBe(200);
			expect((await unblock(newer)).status).toBe(409);
			expect((await unblock(newer, true)).status).toBe(200);
			// Shown the reason of the block that still holds them.
			expect(await user(member)).toMatchObject({
				status: "deactivated",
				blockReason: "old free text",
			});
			expect((await unblock(other)).status).toBe(200);
			expect((await user(member))?.status).toBe("active");
		}
	});

	describe("restores members of an organization re-enabled before unblock did", () => {
		async function reenabled(orgId: string, memberId: string) {
			await insertOrg(orgId);
			await insertMember(memberId, orgId, {
				status: "deactivated",
				blockReason: "internal free text",
			});
			await legacyBlock(orgId, "internal free text");
			// Main's re-enable: organization active, members untouched.
			await db
				.update(tables.organization)
				.set({ status: "active", blockReason: null })
				.where(eq(tables.organization.id, orgId));
		}
		const restore = async (orgId: string, keepHeldMembers?: boolean) =>
			await adminRequest(`/organizations/${orgId}/restore-members`, "POST", {
				internalComment: UNBLOCK_MARKER,
				...(keepHeldMembers ? { keepHeldMembers } : {}),
			});

		it("reactivates the members its block deactivated", async () => {
			await reenabled("reenabled-org", "reenabled-member");
			expect((await signIn("reenabled-member")).status).toBe(403);
			// Unblock and re-enable cannot reach them.
			expect((await unblock("reenabled-org")).status).toBe(409);

			const res = await restore("reenabled-org");
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				restoredUserIds: ["reenabled-member"],
			});
			expect(await user("reenabled-member")).toMatchObject({
				status: "active",
				blockReason: null,
			});
			expect((await signIn("reenabled-member")).status).toBe(200);
		});

		it("leaves members another blocked organization holds", async () => {
			await reenabled("reenabled-held", "reenabled-held-member");
			await insertOrg("still-blocked");
			await db.insert(tables.userOrganization).values({
				userId: "reenabled-held-member",
				organizationId: "still-blocked",
			});
			await legacyBlock("still-blocked", "internal free text");

			expect((await restore("reenabled-held")).status).toBe(409);
			expect((await restore("reenabled-held", true)).status).toBe(200);
			expect((await user("reenabled-held-member"))?.status).toBe("deactivated");
		});

		it("refuses a blocked or never blocked organization", async () => {
			await insertOrg("never-blocked");
			expect((await restore("never-blocked")).status).toBe(409);
			await insertOrg("blocked-now");
			expect((await block("blocked-now")).status).toBe(200);
			expect((await restore("blocked-now")).status).toBe(409);
		});
	});

	it("never lifts a child-safety suspension through an admin block and unblock", async () => {
		await insertOrg("cs-org");
		await insertMember("cs-member", "cs-org");
		const opened = await openChildSafetyReviewCase(
			{
				organizationId: "cs-org",
				source: "content_filter",
				trigger: "minors_and_csam",
				requestId: "req-cs",
				score: 0.99,
			},
			{ autoSuspend: true },
		);
		expect(opened.suspended).toBe(true);

		expect((await block("cs-org")).status).toBe(200);
		const refused = await unblock("cs-org");
		expect(refused.status).toBe(409);
		expect((await refused.json()).message).toContain("review queue");
		expect((await org("cs-org"))?.status).toBe("deleted");
		const open = await db.query.organizationBlock.findMany({
			where: {
				organizationId: { eq: "cs-org" },
				source: { eq: "child_safety_review" },
			},
		});
		expect(open.map((row) => row.unblockedAt)).toEqual([null]);

		// The review queue lifts the suspension; the admin block still holds.
		await decideChildSafetyReviewCase(
			opened.caseId,
			"dismiss",
			{ userId: "test-user-id", email: "admin@example.com" },
			null,
		);
		expect((await org("cs-org"))?.status).toBe("deleted");
		expect((await unblock("cs-org")).status).toBe(200);
		expect((await org("cs-org"))?.status).toBe("active");
		expect((await user("cs-member"))?.status).toBe("active");
	});

	it("changes the visible reason without unblocking", async () => {
		await insertOrg("reason-org");
		await insertMember("reason-member", "reason-org");
		expect((await block("reason-org")).status).toBe(200);
		expect(await org("reason-org")).toMatchObject({
			blockReason: "Content that violates our Terms of Use",
		});

		const res = await adminRequest(
			"/organizations/reason-org/block-reason",
			"PATCH",
			{ reason: "Multiple accounts created to bypass limits" },
		);
		expect(res.status).toBe(200);
		expect(await org("reason-org")).toMatchObject({
			status: "deleted",
			blockReason: "Multiple accounts created to bypass limits",
		});
		expect(await user("reason-member")).toMatchObject({
			status: "deactivated",
			blockReason: "Multiple accounts created to bypass limits",
		});
		expect(
			(
				await adminRequest("/organizations/reason-org/block-reason", "PATCH", {
					reason: "the flagship stuff",
				})
			).status,
		).toBe(400);
	});

	describe("refuses a block without category and internal comment", () => {
		it.each([
			["no comment", { category: "fraud" }],
			["blank comment", { category: "fraud", internalComment: "   " }],
			["no category", { internalComment: "Abuse" }],
			["unknown category", { category: "flagship", internalComment: "x" }],
		])("single block: %s", async (_label, body) => {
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
			const res = await adminRequest("/organizations/bulk-block", "POST", {
				search: "refuse-bulk",
				expectedCount: 1,
				category: "fraud",
			});
			expect(res.status).toBe(400);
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

		it("unblock", async () => {
			await insertOrg("refuse-unblock-org");
			expect((await block("refuse-unblock-org")).status).toBe(200);
			const res = await adminRequest(
				"/organizations/refuse-unblock-org/unblock",
				"POST",
				{ internalComment: " " },
			);
			expect(res.status).toBe(400);
			expect((await org("refuse-unblock-org"))?.status).toBe("deleted");
		});

		it("automated paths", async () => {
			await insertOrg("auto-org");
			await expect(
				recordOrganizationBlock(db, {
					organizationId: "auto-org",
					category: "fraud",
					internalComment: "",
					source: "admin",
				}),
			).rejects.toThrow("internal comment");

			// The child-safety auto-suspension records its own category and note.
			await openChildSafetyReviewCase(
				{
					organizationId: "auto-org",
					source: "content_filter",
					trigger: "minors_and_csam",
					requestId: "req-auto",
					score: 0.99,
				},
				{ autoSuspend: true },
			);
			const [row] = await db.query.organizationBlock.findMany({
				where: { organizationId: { eq: "auto-org" } },
			});
			expect(row).toMatchObject({
				category: "child_safety",
				source: "child_safety_review",
			});
			expect(row?.internalComment).toContain("minors_and_csam");
		});
	});

	it("never shows the internal comment or category to the customer", async () => {
		await insertOrg("private-org");
		await insertMember("private-member", "private-org");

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
		expect(
			(
				await adminRequest("/organizations/private-org/unblock", "POST", {
					internalComment: UNBLOCK_MARKER,
				})
			).status,
		).toBe(200);

		const login = await signIn("private-member");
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

		const auditRows = await db.query.auditLog.findMany({
			where: { organizationId: { eq: "private-org" } },
		});
		expect(auditRows.map((row) => row.action)).toEqual(
			expect.arrayContaining(["organization.block", "organization.unblock"]),
		);
		expectNoInternalText(JSON.stringify(auditRows));
	});

	it("flags a sign-in from a blocked account's address only when switched on", async () => {
		const sharedIp = "198.51.100.77";
		await insertOrg("flag-blocked-org");
		await insertMember("flag-blocked", "flag-blocked-org");
		await insertOrg("flag-other-org");
		await insertMember("flag-other", "flag-other-org");
		expect((await signIn("flag-blocked", sharedIp)).status).toBe(200);
		expect((await block("flag-blocked-org")).status).toBe(200);

		// Off by default: recorded, not flagged.
		expect((await signIn("flag-other", sharedIp)).status).toBe(200);
		const unflagged = await db.query.signInRecord.findFirst({
			where: { userId: { eq: "flag-other" } },
		});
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
				email: "flag-other@block-flow.test",
				password: PASSWORD,
			}),
		});
		// Flag only, never a block.
		expect(res.status).toBe(200);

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
