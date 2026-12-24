import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	and,
	db,
	decideChildSafetyReviewCase,
	eq,
	openChildSafetyReviewCase,
	tables,
} from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import type * as PaymentsModule from "@/routes/payments.js";

const stripeMock = vi.hoisted(() => ({
	subscriptions: { cancel: vi.fn() },
}));

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return { ...original, getStripe: () => stripeMock };
});

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

const PASSWORD = "admin@example.com1A";
const COMMENT = "INTERNAL-ONLY-false-positive-3b7e";
const CONTENT = "Content that violates our Terms of Use";
const ACTIVITY = "Activity that violates our Terms of Use";
const DISPUTE = "A payment dispute on this account";
const OLD_FREE_TEXT = "Flagged by the flagship providers";
const REVIEWER = { userId: "test-user-id", email: "admin@example.com" };

let cookie: string;

async function insertOrgs(...ids: string[]) {
	await db.insert(tables.organization).values(
		ids.map((id) => ({
			id,
			name: `Org ${id}`,
			billingEmail: `${id}@unblock.test`,
			credits: "0",
		})),
	);
}

async function insertMember(
	id: string,
	organizationIds: string[],
	values: Partial<typeof tables.user.$inferInsert> = {},
) {
	const admin = await db.query.account.findFirst({
		where: { id: { eq: "test-account-id" } },
		columns: { password: true },
	});
	await db.insert(tables.user).values({
		id,
		name: id,
		email: `${id}@unblock.test`,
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
	await db.insert(tables.userOrganization).values(
		organizationIds.map((organizationId) => ({
			userId: id,
			organizationId,
			role: "owner" as const,
		})),
	);
}

async function signIn(userId: string): Promise<number> {
	const res = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Forwarded-For": "203.0.113.9",
		},
		body: JSON.stringify({
			email: `${userId}@unblock.test`,
			password: PASSWORD,
		}),
	});
	return res.status;
}

async function adminRequest(path: string, method: string, body?: unknown) {
	return await app.request(`/admin/organizations/${path}`, {
		method,
		headers: { Cookie: cookie, "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function block(orgId: string, reason = CONTENT) {
	const res = await adminRequest(`${orgId}/block`, "POST", {
		category: "content_policy",
		internalComment: "Test block",
		reason,
	});
	expect(res.status).toBe(200);
}

async function disable(orgId: string) {
	const res = await adminRequest(`${orgId}/status`, "PATCH", {
		status: "deleted",
		category: "other",
		internalComment: "Test disable",
	});
	expect(res.status).toBe(200);
}

async function unblock(orgId: string, body: Record<string, unknown> = {}) {
	const res = await adminRequest(`${orgId}/unblock`, "POST", {
		internalComment: COMMENT,
		...body,
	});
	return {
		status: res.status,
		body: (await res.json()) as {
			message: string;
			restoredOrganizationIds?: string[];
			restoredUserIds?: string[];
			heldUserIds?: string[];
			stillDeactivatedUserIds?: string[];
		},
	};
}

async function preview(orgId: string) {
	const res = await adminRequest(`${orgId}/unblock-preview`, "GET");
	expect(res.status).toBe(200);
	const body = (await res.json()) as {
		active: boolean;
		heldByChildSafetyReview: boolean;
		organizations: { id: string; outcome: string }[];
		recordedMembers: { id: string; heldBy: { id: string }[] }[];
		unaccountedMembers: { id: string; heldBy: { id: string }[] }[];
	};
	return {
		...body,
		recorded: body.recordedMembers.map((m) => m.id),
		unaccounted: body.unaccountedMembers.map((m) => m.id),
	};
}

async function user(id: string) {
	const row = await db.query.user.findFirst({ where: { id: { eq: id } } });
	return { status: row?.status, blockReason: row?.blockReason };
}

async function org(id: string) {
	const row = await db.query.organization.findFirst({
		where: { id: { eq: id } },
	});
	return { status: row?.status, blockReason: row?.blockReason };
}

async function deactivateByHand(id: string, blockReason: string = DISPUTE) {
	await db
		.update(tables.user)
		.set({ status: "deactivated", blockReason })
		.where(eq(tables.user.id, id));
}

async function auditEntry(
	organizationId: string,
	action: "organization.block" | "organization.update",
	metadata: Record<string, unknown>,
) {
	await db.insert(tables.auditLog).values({
		organizationId,
		userId: "test-user-id",
		action,
		resourceType: "organization",
		resourceId: organizationId,
		metadata,
	});
}

/** A block as made before block records: every member, and an audit entry. */
async function blockBeforeRecords(
	orgId: string,
	memberIds: string[],
	blockedWithOrganizationId?: string,
) {
	await db
		.update(tables.organization)
		.set({ status: "deleted", blockReason: OLD_FREE_TEXT })
		.where(eq(tables.organization.id, orgId));
	for (const id of memberIds) {
		await deactivateByHand(id, OLD_FREE_TEXT);
	}
	await auditEntry(orgId, "organization.block", {
		blockReason: OLD_FREE_TEXT,
		...(blockedWithOrganizationId ? { blockedWithOrganizationId } : {}),
	});
}

/** A re-enable as before this change: the organization only. */
async function reenableOrganizationOnly(orgId: string) {
	await db
		.update(tables.organization)
		.set({ status: "active", blockReason: null })
		.where(eq(tables.organization.id, orgId));
	await db
		.update(tables.organizationBlock)
		.set({ unblockedAt: new Date() })
		.where(eq(tables.organizationBlock.organizationId, orgId));
	await auditEntry(orgId, "organization.update", { newStatus: "active" });
}

async function openCase(organizationId: string) {
	const { caseId } = await openChildSafetyReviewCase({
		organizationId,
		source: "content_filter",
		trigger: "minors_and_csam",
		requestId: `req-${organizationId}`,
		score: 0.99,
	});
	return caseId;
}

const ACTIVE = { status: "active", blockReason: null };

describe("unblocking an organization", () => {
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

	it("brings back the organization, its cascade and the members, in one action", async () => {
		await insertOrgs("o1", "solo");
		await insertMember("m1", ["o1", "solo"]);
		await insertMember("m2", ["o1"]);
		await insertMember("other-reason", ["o1"], {
			status: "deactivated",
			blockReason: DISPUTE,
		});
		await block("o1");
		expect(await signIn("m1")).toBe(403);

		expect(await preview("o1")).toMatchObject({
			active: false,
			heldByChildSafetyReview: false,
			organizations: [{ id: "solo", outcome: "active" }],
			recorded: ["m1", "m2"],
			unaccounted: ["other-reason"],
		});
		const res = await unblock("o1");

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			restoredOrganizationIds: ["o1", "solo"],
			stillDeactivatedUserIds: ["other-reason"],
		});
		expect(res.body.restoredUserIds?.sort()).toEqual(["m1", "m2"]);
		// Nobody left deactivated goes unnoticed.
		expect(res.body.message).toContain("1 member(s) are still deactivated");
		expect(await org("o1")).toEqual(ACTIVE);
		expect(await org("solo")).toEqual(ACTIVE);
		expect(await user("m1")).toEqual(ACTIVE);
		expect(await user("m2")).toEqual(ACTIVE);
		expect(await user("other-reason")).toEqual({
			status: "deactivated",
			blockReason: DISPUTE,
		});
		expect(await signIn("m1")).toBe(200);

		// The comment stays with staff.
		const customerLog = await db.query.auditLog.findMany({
			where: { organizationId: { in: ["o1", "solo"] } },
		});
		expect(
			customerLog.filter((entry) => entry.action === "organization.unblock"),
		).toHaveLength(2);
		expect(JSON.stringify(customerLog)).not.toContain(COMMENT);
		const [staffLog] = await db.query.platformAuditLog.findMany({
			where: { action: { eq: "organization.unblock" } },
		});
		expect(staffLog).toMatchObject({
			resourceId: "o1",
			metadata: { comment: COMMENT, pickedUserIds: [] },
		});
	});

	it("needs a comment, a blocked organization and members of it", async () => {
		await insertOrgs("o1", "o2");
		await insertMember("m1", ["o1"]);
		await insertMember("stranger", ["o2"], { status: "deactivated" });
		expect((await unblock("o1")).status).toBe(409);
		await block("o1");
		expect((await unblock("o1", { internalComment: " " })).status).toBe(400);
		const res = await unblock("o1", { restoreUserIds: ["stranger"] });
		expect(res.status).toBe(400);
		expect(res.body.message).toContain("stranger");
		expect((await org("o1")).status).toBe("deleted");
		expect((await user("stranger")).status).toBe("deactivated");
		expect((await unblock("missing")).status).toBe(404);
	});

	describe("a member another blocked organization holds", () => {
		it.each([
			{ first: "o1", second: "o2" },
			{ first: "o2", second: "o1" },
		])(
			"stays out until the last block is lifted ($first blocked first)",
			async ({ first, second }) => {
				await insertOrgs("o1", "o2");
				await insertMember("shared", ["o1", "o2"]);
				await insertMember("only-o1", ["o1"]);
				await insertMember("only-o2", ["o2"]);
				await block(first, CONTENT);
				await block(second, ACTIVITY);
				const o2Reason = second === "o2" ? ACTIVITY : CONTENT;

				if (first === "o1") {
					const refused = await unblock("o1");
					expect(refused.status).toBe(409);
					expect(refused.body.message).toContain('"Org o2" (o2)');
					expect((await org("o1")).status).toBe("deleted");
					expect((await user("only-o1")).status).toBe("deactivated");
				}

				const kept = await unblock("o1", { keepHeldMembers: true });
				expect(kept.status).toBe(200);
				expect(kept.body.restoredUserIds).toEqual(["only-o1"]);
				expect(kept.body.stillDeactivatedUserIds).toEqual(["shared"]);
				// Shown the reason of the block that holds them now.
				expect(await user("shared")).toEqual({
					status: "deactivated",
					blockReason: o2Reason,
				});
				expect(await signIn("shared")).toBe(403);

				const last = await unblock("o2");
				expect(last.status).toBe(200);
				expect(last.body.restoredUserIds?.sort()).toEqual([
					"only-o2",
					"shared",
				]);
				expect(await user("shared")).toEqual(ACTIVE);
			},
		);

		it("cannot be let in by hand while a block from before records holds them", async () => {
			await insertOrgs("o1", "old");
			await insertMember("shared", ["o1", "old"]);
			await insertMember("keep-shared", ["old"]);
			await blockBeforeRecords("old", ["shared", "keep-shared"]);
			await block("o1");
			expect((await preview("o1")).unaccountedMembers).toEqual([
				expect.objectContaining({
					id: "shared",
					heldBy: [{ id: "old", name: "Org old" }],
				}),
			]);
			expect((await unblock("o1", { restoreUserIds: ["shared"] })).status).toBe(
				409,
			);
			expect((await unblock("o1")).status).toBe(200);
			expect((await user("shared")).status).toBe("deactivated");
		});

		it("stays out although their own organization was once re-enabled", async () => {
			await insertOrgs("o1", "o2");
			await insertMember("shared", ["o1", "o2"]);
			await insertMember("only-o2", ["o2"]);
			await blockBeforeRecords("o1", ["shared"]);
			await reenableOrganizationOnly("o1");
			await block("o2");
			await block("o1");
			expect((await unblock("o1", { restoreUserIds: ["shared"] })).status).toBe(
				409,
			);
			expect((await unblock("o1")).status).toBe(200);
			expect((await user("shared")).status).toBe("deactivated");
		});

		it("is still held when an older block was disabled on top", async () => {
			await insertOrgs("o1", "old");
			await insertMember("shared", ["o1", "old"]);
			await insertMember("only-old", ["old"]);
			await blockBeforeRecords("old", ["shared", "only-old"]);
			await disable("old");
			await block("o1");
			expect((await unblock("o1", { restoreUserIds: ["shared"] })).status).toBe(
				409,
			);
		});

		it("is still held, and restored, after leaving the organization", async () => {
			await insertOrgs("o1", "o2");
			await insertMember("shared", ["o1", "o2"]);
			await insertMember("only-o2", ["o2"]);
			await block("o1");
			await block("o2");
			await db
				.delete(tables.userOrganization)
				.where(
					and(
						eq(tables.userOrganization.userId, "shared"),
						eq(tables.userOrganization.organizationId, "o1"),
					),
				);
			expect((await unblock("o2", { restoreUserIds: ["shared"] })).status).toBe(
				409,
			);
			expect((await unblock("o2")).status).toBe(200);
			expect((await user("shared")).status).toBe("deactivated");
			expect((await unblock("o1")).status).toBe(200);
			expect(await user("shared")).toEqual(ACTIVE);
		});

		it("is not held by a lifted block whose log entry was written late", async () => {
			await insertOrgs("o1", "o2");
			await insertMember("shared", ["o1", "o2"]);
			await insertMember("only-o1", ["o1"]);
			await insertMember("only-o2", ["o2"]);
			await block("o1");
			expect((await unblock("o1")).status).toBe(200);
			await db
				.update(tables.auditLog)
				.set({ createdAt: new Date() })
				.where(
					and(
						eq(tables.auditLog.organizationId, "o1"),
						eq(tables.auditLog.action, "organization.block"),
					),
				);
			await disable("o1");
			await block("o2");
			expect((await unblock("o2")).status).toBe(200);
			expect(await user("shared")).toEqual(ACTIVE);
		});

		it("is not held by an organization that was only disabled", async () => {
			await insertOrgs("o1", "o2");
			await insertMember("shared", ["o1", "o2"]);
			await insertMember("only-o2", ["o2"]);
			await disable("o2");
			await block("o1");
			expect((await unblock("o1")).status).toBe(200);
			expect(await user("shared")).toEqual(ACTIVE);
			expect((await org("o2")).status).toBe("deleted");
		});
	});

	describe("a member deactivated for another reason", () => {
		const BY_HAND = { status: "deactivated", blockReason: DISPUTE };

		it("stays so when an older block was lifted before", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await blockBeforeRecords("o1", ["m1"]);
			await reenableOrganizationOnly("o1");
			await deactivateByHand("m1");
			await block("o1");
			expect((await unblock("o1")).body.restoredUserIds).toEqual([]);
			expect(await user("m1")).toEqual(BY_HAND);
		});

		it("stays so when the organization was deleted by its owner", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await db
				.update(tables.organization)
				.set({ status: "deleted" })
				.where(eq(tables.organization.id, "o1"));
			await deactivateByHand("m1");
			expect((await unblock("o1")).status).toBe(200);
			expect(await org("o1")).toEqual(ACTIVE);
			expect(await user("m1")).toEqual(BY_HAND);
		});

		it("stays so when staff changed the reason while the block was open", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await block("o1");
			await deactivateByHand("m1");
			expect(await preview("o1")).toMatchObject({
				recorded: [],
				unaccounted: ["m1"],
			});
			expect((await unblock("o1")).status).toBe(200);
			expect(await user("m1")).toEqual(BY_HAND);
		});
	});

	describe("blocks from before records", () => {
		it("restores the members an admin picks, at once or later", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await insertMember("m2", ["o1"]);
			await insertMember("m3", ["o1"]);
			await blockBeforeRecords("o1", ["m1", "m2", "m3"]);
			expect((await preview("o1")).unaccounted).toEqual(["m1", "m2", "m3"]);

			const res = await unblock("o1", { restoreUserIds: ["m1"] });
			expect(res.status).toBe(200);
			expect(res.body.stillDeactivatedUserIds?.sort()).toEqual(["m2", "m3"]);
			expect(await user("m1")).toEqual(ACTIVE);

			// The organization is active now; the same action restores the rest.
			expect((await unblock("o1")).status).toBe(409);
			expect((await unblock("o1", { restoreUserIds: ["m2"] })).status).toBe(
				200,
			);
			expect(await user("m2")).toEqual(ACTIVE);
			expect((await user("m3")).status).toBe("deactivated");
		});

		it("lifts the organizations blocked with it, by their audit entry", async () => {
			await insertOrgs("o1", "solo", "own-block");
			await insertMember("m1", ["o1", "solo", "own-block"]);
			await blockBeforeRecords("o1", ["m1"]);
			await blockBeforeRecords("solo", [], "o1");
			await blockBeforeRecords("own-block", []);
			expect((await preview("o1")).organizations).toEqual([
				expect.objectContaining({ id: "solo", outcome: "active" }),
			]);
			expect((await unblock("o1")).status).toBe(200);
			expect(await org("solo")).toEqual(ACTIVE);
			expect((await org("own-block")).status).toBe("deleted");
			expect((await user("m1")).status).toBe("deactivated");
		});
	});

	it("finishes a re-enable that left the members and the cascade blocked", async () => {
		await insertOrgs("o1", "solo");
		await insertMember("m1", ["o1", "solo"]);
		await block("o1");
		await reenableOrganizationOnly("o1");
		expect(await preview("o1")).toMatchObject({
			active: true,
			organizations: [{ id: "solo", outcome: "active" }],
			unaccounted: ["m1"],
		});
		expect((await unblock("o1", { restoreUserIds: ["m1"] })).status).toBe(200);
		expect(await user("m1")).toEqual(ACTIVE);
		expect(await org("solo")).toEqual(ACTIVE);
	});

	it("keeps an organization blocked on its own when its cascade lifts", async () => {
		await insertOrgs("o1", "solo");
		await insertMember("m1", ["o1", "solo"]);
		await insertMember("m2", ["o1"]);
		await block("o1");
		await block("solo", ACTIVITY);
		expect((await preview("o1")).organizations).toEqual([
			expect.objectContaining({ id: "solo", outcome: "blocked" }),
		]);
		expect((await unblock("o1")).status).toBe(409);
		expect((await unblock("o1", { keepHeldMembers: true })).status).toBe(200);
		expect(await org("solo")).toEqual({
			status: "deleted",
			blockReason: ACTIVITY,
		});
		expect(await user("m2")).toEqual(ACTIVE);
		expect((await user("m1")).status).toBe("deactivated");

		expect((await unblock("solo")).status).toBe(200);
		expect(await user("m1")).toEqual(ACTIVE);
	});

	describe("child-safety holds", () => {
		it("refuses an organization a review case holds", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			const caseId = await openCase("o1");
			await block("o1");
			await decideChildSafetyReviewCase(caseId, "suspend", REVIEWER, null);
			expect((await preview("o1")).heldByChildSafetyReview).toBe(true);
			const res = await unblock("o1");
			expect(res.status).toBe(409);
			expect(res.body.message).toContain("child-safety review queue");
			expect((await user("m1")).status).toBe("deactivated");

			await decideChildSafetyReviewCase(caseId, "restore", REVIEWER, null);
			expect((await org("o1")).status).toBe("deleted");
			expect((await unblock("o1")).status).toBe(200);
			expect(await user("m1")).toEqual(ACTIVE);
		});

		it("puts a suspension back when the cascade over it lifts", async () => {
			await insertOrgs("o1", "solo");
			await insertMember("m1", ["o1", "solo"]);
			const caseId = await openCase("solo");
			await block("o1");
			// Confirmed while the cascade blocks it, so the case set no suspension.
			await decideChildSafetyReviewCase(caseId, "suspend", REVIEWER, null);
			expect((await preview("o1")).organizations).toEqual([
				expect.objectContaining({ id: "solo", outcome: "suspended" }),
			]);

			const res = await unblock("o1");
			expect(res.status).toBe(200);
			expect(res.body.message).toContain("stay suspended");
			expect(await org("solo")).toEqual({
				status: "inactive",
				blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
			});

			// The queue is the way out.
			await decideChildSafetyReviewCase(caseId, "restore", REVIEWER, null);
			expect(await org("solo")).toEqual(ACTIVE);
		});
	});

	describe("changing the customer-visible reason", () => {
		const changeReason = async (orgId: string, reason: string) =>
			await adminRequest(`${orgId}/block-reason`, "PATCH", { reason });

		it("changes it for the organization, its cascade and the members", async () => {
			await insertOrgs("o1", "solo");
			await insertMember("m1", ["o1", "solo"]);
			await insertMember("other-reason", ["o1"], {
				status: "deactivated",
				blockReason: DISPUTE,
			});
			await block("o1");
			expect((await changeReason("o1", ACTIVITY)).status).toBe(200);
			for (const id of ["o1", "solo"]) {
				expect(await org(id)).toEqual({
					status: "deleted",
					blockReason: ACTIVITY,
				});
			}
			expect((await user("m1")).blockReason).toBe(ACTIVITY);
			expect((await user("other-reason")).blockReason).toBe(DISPUTE);

			// The block still accounts for its member.
			expect((await unblock("o1")).status).toBe(200);
			expect(await user("m1")).toEqual(ACTIVE);
		});

		it("never makes the block restore a member staff gave the same reason", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await insertMember("m2", ["o1"]);
			await block("o1");
			await deactivateByHand("m1");
			expect((await changeReason("o1", DISPUTE)).status).toBe(200);
			expect(await user("m2")).toEqual({
				status: "deactivated",
				blockReason: DISPUTE,
			});
			expect(await preview("o1")).toMatchObject({
				recorded: ["m2"],
				unaccounted: ["m1"],
			});
			// Nor after another change.
			expect((await changeReason("o1", ACTIVITY)).status).toBe(200);
			expect((await changeReason("o1", DISPUTE)).status).toBe(200);
			expect((await unblock("o1")).body.restoredUserIds).toEqual(["m2"]);
			expect(await user("m1")).toEqual({
				status: "deactivated",
				blockReason: DISPUTE,
			});
		});

		it("never puts the old free text in the customer log", async () => {
			await insertOrgs("o1");
			await insertMember("m1", ["o1"]);
			await db
				.update(tables.organization)
				.set({ status: "deleted", blockReason: OLD_FREE_TEXT })
				.where(eq(tables.organization.id, "o1"));
			expect((await changeReason("o1", ACTIVITY)).status).toBe(200);
			const log = await db.query.auditLog.findMany({
				where: { organizationId: { eq: "o1" } },
			});
			expect(JSON.stringify(log)).toContain(ACTIVITY);
			expect(JSON.stringify(log)).not.toContain(OLD_FREE_TEXT);
		});

		it("refuses organizations no admin blocked, and free text", async () => {
			await insertOrgs("o1", "deleted", "disabled");
			await db
				.update(tables.organization)
				.set({ status: "deleted" })
				.where(eq(tables.organization.id, "deleted"));
			await disable("disabled");
			for (const id of ["o1", "deleted", "disabled"]) {
				expect((await changeReason(id, ACTIVITY)).status, id).toBe(409);
			}
			expect((await changeReason("o1", OLD_FREE_TEXT)).status).toBe(400);
		});
	});
});
