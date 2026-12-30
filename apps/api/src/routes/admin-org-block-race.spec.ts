/**
 * Operations that overlap, first in a fixed order: each waits at a lock or a
 * step the test holds, so these fail every time a guard is missing.
 *
 * Then timed races between a reviewer's decision and an admin's cascade: the
 * decision lands 0 to 40 ms after the admin operation starts. A confirmed
 * suspension must survive a cascade unblock, and a dismissal must not leave
 * the suspension state behind a cascade block.
 * BLOCK_RACE_TRIALS sets the trials per race (default 40).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	db,
	decideChildSafetyReviewCase,
	eq,
	lockOrganizationBlocks,
	openChildSafetyReviewCase,
	sql,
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

const TRIALS = Number(process.env.BLOCK_RACE_TRIALS ?? 40);
const REVIEWER = { userId: "test-user-id", email: "admin@example.com" };
const BLOCK = {
	category: "content_policy",
	internalComment: "Race trial",
	reason: "Content that violates our Terms of Use",
};

let cookie: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function adminRequest(
	path: string,
	body: Record<string, unknown>,
	method = "POST",
) {
	const res = await app.request(`/admin/organizations/${path}`, {
		method,
		headers: { Cookie: cookie, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return res.status;
}

/** P owned by O, and X where O is the only member: blocking P blocks X. */
async function setUp(prefix: string) {
	const o = `${prefix}-o`;
	await db.insert(tables.user).values({
		id: o,
		name: o,
		email: `${o}@block-race.test`,
		emailVerified: true,
	});
	await db.insert(tables.organization).values(
		["p", "x"].map((key) => ({
			id: `${prefix}-${key}`,
			name: `${prefix}-${key}`,
			billingEmail: `${prefix}-${key}@block-race.test`,
			credits: "0",
		})),
	);
	await db.insert(tables.userOrganization).values(
		["p", "x"].map((key) => ({
			userId: o,
			organizationId: `${prefix}-${key}`,
			role: "owner" as const,
		})),
	);
	return { p: `${prefix}-p`, x: `${prefix}-x` };
}

async function openCase(organizationId: string, autoSuspend: boolean) {
	const opened = await openChildSafetyReviewCase(
		{
			organizationId,
			source: "content_filter",
			trigger: "minors_and_csam",
			requestId: `req-${organizationId}`,
			score: 0.99,
		},
		autoSuspend ? { autoSuspend: true } : {},
	);
	return opened.caseId;
}

async function state(organizationId: string, caseId: string) {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { status: true, blockReason: true },
	});
	const reviewCase = await db.query.childSafetyReviewCase.findFirst({
		where: { id: { eq: caseId } },
		columns: { status: true },
	});
	return {
		suspendedState:
			org?.status === "inactive" &&
			org.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON,
		status: org?.status,
		caseStatus: reviewCase?.status,
	};
}

/** Waits until that many statements of this database wait for a lock. */
async function untilWaiting(count: number) {
	await vi.waitFor(
		async () => {
			const result = await db.execute<{ count: number }>(
				sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
			);
			expect(result.rows[0]?.count).toBe(count);
		},
		{ timeout: 10_000, interval: 10 },
	);
}

describe("overlapping organization blocks", () => {
	beforeAll(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		stripeMock.subscriptions.cancel.mockResolvedValue({ status: "canceled" });
	});

	afterAll(async () => {
		await deleteAll();
	});

	it("an unblock waits for the review decision in flight", async () => {
		const { p, x } = await setUp("order-confirm");
		const caseId = await openCase(x, false);
		expect(await adminRequest(`${p}/block`, BLOCK)).toBe(200);
		// The decision locks the organization, then waits for its case here.
		const { decided, unblocked } = await db.transaction(async (tx) => {
			const c = tables.childSafetyReviewCase;
			await tx.select().from(c).where(eq(c.id, caseId)).for("update");
			const decision = decideChildSafetyReviewCase(
				caseId,
				"suspend",
				REVIEWER,
				null,
			);
			await untilWaiting(1);
			const unblock = adminRequest(`${p}/unblock`, {
				internalComment: "Race",
			});
			await untilWaiting(2);
			return { decided: { decision }, unblocked: { unblock } };
		});
		await decided.decision;
		expect(await unblocked.unblock).toBe(200);
		expect(await state(x, caseId)).toEqual({
			suspendedState: true,
			status: "inactive",
			caseStatus: "suspended",
		});
	});

	const COMMENT = { internalComment: "Race" };
	const DISABLE = { status: "deleted", category: "other", ...COMMENT };
	it.each([
		["block", "active", "block", "POST", BLOCK],
		["disable", "active", "status", "PATCH", DISABLE],
		["unblock", "deleted", "unblock", "POST", COMMENT],
		["re-enable", "deleted", "status", "PATCH", { status: "active" }],
		[
			"reason change",
			"deleted",
			"block-reason",
			"PATCH",
			{ reason: "Activity that violates our Terms of Use" },
		],
	])(
		"a %s waits for another block or unblock",
		async (name, before, path, method, body) => {
			const { p } = await setUp(`order-lock-${name.replace(" ", "-")}`);
			if (before === "deleted") {
				expect(await adminRequest(`${p}/block`, BLOCK)).toBe(200);
			}
			const { request } = await db.transaction(async (tx) => {
				await lockOrganizationBlocks(tx);
				const pending = adminRequest(`${p}/${path}`, body, method);
				await untilWaiting(1);
				const org = await db.query.organization.findFirst({
					where: { id: { eq: p } },
					columns: { status: true },
				});
				expect(org?.status).toBe(before);
				return { request: { pending } };
			});
			expect(await request.pending).toBe(200);
		},
	);

	it("an unblock ends the cascade of the block it lifts", async () => {
		const { p, x } = await setUp("order-cascade");
		await db
			.update(tables.organization)
			.set({ stripeSubscriptionId: "sub-order-cascade" })
			.where(eq(tables.organization.id, x));
		// Between the block of P and the one of X that follows from it.
		let unblocked: number | undefined;
		stripeMock.subscriptions.cancel.mockImplementationOnce(async () => {
			unblocked = await adminRequest(`${p}/unblock`, COMMENT);
			return { status: "canceled" };
		});
		expect(await adminRequest(`${p}/block`, BLOCK)).toBe(200);
		expect(unblocked).toBe(200);
		const orgs = await db.query.organization.findMany({
			where: { id: { in: [p, x] } },
			columns: { status: true },
		});
		expect(orgs).toEqual([{ status: "active" }, { status: "active" }]);
	});

	it(`keeps a confirmed suspension through a cascade unblock (${TRIALS} trials)`, async () => {
		const lost: string[] = [];
		for (let trial = 0; trial < TRIALS; trial++) {
			const { p, x } = await setUp(`race-confirm-${trial}`);
			const caseId = await openCase(x, false);
			expect(await adminRequest(`${p}/block`, BLOCK)).toBe(200);
			const delay = trial % 40;
			const [unblocked] = await Promise.all([
				adminRequest(`${p}/unblock`, { internalComment: "Race trial" }),
				sleep(delay).then(
					async () =>
						await decideChildSafetyReviewCase(
							caseId,
							"suspend",
							REVIEWER,
							null,
						),
				),
			]);
			expect(unblocked).toBe(200);
			const end = await state(x, caseId);
			if (!(end.caseStatus === "suspended" && end.suspendedState)) {
				lost.push(`trial ${trial} (+${delay} ms): ${JSON.stringify(end)}`);
				continue;
			}
			// Whichever came first, closing the case lifts the suspension.
			await decideChildSafetyReviewCase(caseId, "restore", REVIEWER, null);
			if ((await state(x, caseId)).status !== "active") {
				lost.push(`trial ${trial} (+${delay} ms): stays suspended`);
			}
		}
		expect(lost).toEqual([]);
	}, 600_000);

	it(`leaves no suspension state behind a dismissal and a cascade block (${TRIALS} trials)`, async () => {
		const orphaned: string[] = [];
		for (let trial = 0; trial < TRIALS; trial++) {
			const { p, x } = await setUp(`race-dismiss-${trial}`);
			const caseId = await openCase(x, true);
			const delay = trial % 40;
			const [blocked] = await Promise.all([
				adminRequest(`${p}/block`, BLOCK),
				sleep(delay).then(
					async () =>
						await decideChildSafetyReviewCase(
							caseId,
							"dismiss",
							REVIEWER,
							null,
						),
				),
			]);
			expect(blocked).toBe(200);
			const end = await state(x, caseId);
			if (end.caseStatus !== "dismissed" || end.suspendedState) {
				orphaned.push(`trial ${trial} (+${delay} ms): ${JSON.stringify(end)}`);
			}
		}
		expect(orphaned).toEqual([]);
	}, 600_000);
});
