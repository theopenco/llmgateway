import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, openChildSafetyReviewCase, tables } from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

const ORG_ID = "child-safety-org";
const BASE = "/admin/content-filter/child-safety-review";

const evidence = (requestId: string, score: number) => ({
	organizationId: ORG_ID,
	source: "content_filter",
	trigger: "image_minors",
	requestId,
	projectId: "project-cs",
	apiKeyId: "key-cs",
	endpoint: "chat",
	provider: "openai",
	model: "gpt-4o",
	score,
});

async function organization() {
	return await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
}

async function audit(caseId: string) {
	const rows = await db
		.select()
		.from(tables.platformAuditLog)
		.where(eq(tables.platformAuditLog.resourceId, caseId));
	return rows.map((row) => row.action).sort();
}

describe("admin child-safety review", () => {
	let cookie: string;

	const request = async (
		path: string,
		method = "GET",
		body?: Record<string, unknown>,
	) =>
		await app.request(path, {
			method,
			headers: {
				Cookie: cookie,
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "");
		vi.stubEnv("ADMIN_VIEWER_EMAILS", "");
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Child Safety Org",
			billingEmail: "cs@test.example",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("groups hits of one organization into one open case", async () => {
		const first = await openChildSafetyReviewCase(evidence("req-1", 0.92));
		const second = await openChildSafetyReviewCase(evidence("req-2", 0.97));
		const third = await openChildSafetyReviewCase(evidence("req-3", 0.91));
		expect(first.created).toBe(true);
		expect(second).toMatchObject({ caseId: first.caseId, created: false });
		expect(third.caseId).toBe(first.caseId);

		const res = await request(BASE);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.total).toBe(1);
		expect(body.items[0]).toMatchObject({
			id: first.caseId,
			organizationName: "Child Safety Org",
			status: "open",
			hitCount: 3,
			topRequestId: "req-2",
			autoSuspended: false,
		});
		expect(body.items[0].maxScore).toBeCloseTo(0.97);
		expect(await audit(first.caseId)).toEqual([
			"child_safety_review.case_opened",
		]);

		const detail = await (await request(`${BASE}/${first.caseId}`)).json();
		expect(detail.hits).toHaveLength(3);
		expect(detail.hits[0].flaggedPayloadIds).toEqual([]);
	});

	test("is refused to support and viewer admins", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "admin@example.com");
		expect((await request(BASE)).status).toBe(403);
	});

	test("confirm suspends the organization, restore lifts it", async () => {
		const { caseId } = await openChildSafetyReviewCase(evidence("req-1", 0.95));

		const suspended = await request(`${BASE}/${caseId}/suspend`, "POST", {});
		expect(suspended.status).toBe(200);
		expect((await suspended.json()).item).toMatchObject({
			status: "suspended",
			resolvedByUserId: "test-user-id",
		});
		expect(await organization()).toMatchObject({
			status: "inactive",
			blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
		});

		// A second decision on the same state is refused.
		expect(
			(await request(`${BASE}/${caseId}/suspend`, "POST", {})).status,
		).toBe(409);

		const restored = await request(`${BASE}/${caseId}/restore`, "POST", {
			note: "Appeal accepted",
		});
		expect(restored.status).toBe(200);
		expect(await organization()).toMatchObject({
			status: "active",
			blockReason: null,
		});
		expect(await audit(caseId)).toEqual([
			"child_safety_review.case_opened",
			"child_safety_review.restored",
			"child_safety_review.suspended",
		]);
	});

	test("dismiss needs a note and lifts an automatic suspension", async () => {
		const { caseId, suspended } = await openChildSafetyReviewCase(
			evidence("req-1", 0.95),
			{ autoSuspend: true },
		);
		expect(suspended).toBe(true);
		expect((await organization())?.status).toBe("inactive");

		expect(
			(await request(`${BASE}/${caseId}/dismiss`, "POST", { note: " " }))
				.status,
		).toBe(400);

		const res = await request(`${BASE}/${caseId}/dismiss`, "POST", {
			note: "Benign medical context",
		});
		expect(res.status).toBe(200);
		expect((await res.json()).item).toMatchObject({
			status: "dismissed",
			resolutionNote: "Benign medical context",
		});
		expect(await organization()).toMatchObject({
			status: "active",
			blockReason: null,
		});

		// A later hit opens a new case.
		const next = await openChildSafetyReviewCase(evidence("req-2", 0.95));
		expect(next).toMatchObject({ created: true });
		expect(next.caseId).not.toBe(caseId);
	});

	test("never lifts a block it did not set", async () => {
		const { caseId } = await openChildSafetyReviewCase(evidence("req-1", 0.95));
		await db
			.update(tables.organization)
			.set({ status: "deleted", blockReason: "Payment fraud" })
			.where(eq(tables.organization.id, ORG_ID));
		await request(`${BASE}/${caseId}/dismiss`, "POST", { note: "No issue" });
		expect(await organization()).toMatchObject({
			status: "deleted",
			blockReason: "Payment fraud",
		});
	});
});
