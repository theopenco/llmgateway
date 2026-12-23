/**
 * Timed races between a reviewer's decision and an admin's cascade: the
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

const TRIALS = Number(process.env.BLOCK_RACE_TRIALS ?? 40);
const REVIEWER = { userId: "test-user-id", email: "admin@example.com" };
const BLOCK = {
	category: "content_policy",
	internalComment: "Race trial",
	reason: "Content that violates our Terms of Use",
};

let cookie: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function adminRequest(path: string, body: Record<string, unknown>) {
	const res = await app.request(`/admin/organizations/${path}`, {
		method: "POST",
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

describe("organization blocks against review decisions, timed", () => {
	beforeAll(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		stripeMock.subscriptions.cancel.mockResolvedValue({ status: "canceled" });
	});

	afterAll(async () => {
		await deleteAll();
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
