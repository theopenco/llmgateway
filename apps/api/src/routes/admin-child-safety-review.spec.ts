import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, openChildSafetyReviewCase, sql, tables } from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

const ORG_ID = "child-safety-org";
const BASE = "/admin/content-filter/child-safety-review";

const evidence = (requestId: string, score: number) => ({
	organizationId: ORG_ID,
	source: "content_filter",
	trigger: "image_sexual_and_minors",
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

		expect(
			(await request(`${BASE}/${caseId}/restore`, "POST", {})).status,
		).toBe(400);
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

	test("dismissing a later case keeps an earlier confirmed suspension", async () => {
		const first = await openChildSafetyReviewCase(evidence("req-1", 0.95));
		await request(`${BASE}/${first.caseId}/suspend`, "POST", {});
		// A request already in flight lands after the confirmation.
		const late = await openChildSafetyReviewCase(evidence("req-2", 0.95));
		expect(late.caseId).not.toBe(first.caseId);
		await request(`${BASE}/${late.caseId}/dismiss`, "POST", {
			note: "Duplicate",
		});
		expect(await organization()).toMatchObject({
			status: "inactive",
			blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
		});
	});

	test("a recent dismissal stops later hits from auto-suspending", async () => {
		const { caseId } = await openChildSafetyReviewCase(
			evidence("req-1", 0.95),
			{ autoSuspend: true },
		);
		await request(`${BASE}/${caseId}/dismiss`, "POST", { note: "Benign" });
		const next = await openChildSafetyReviewCase(evidence("req-2", 0.95), {
			autoSuspend: true,
		});
		expect(next.suspended).toBe(false);
		expect((await organization())?.status).toBe("active");
	});

	test("one request reported by two detectors is not a pattern", async () => {
		const rule = { autoSuspendMinHits: 2, autoSuspendMinHitRatePercent: 1 };
		await openChildSafetyReviewCase(evidence("req-1", 0.95), {
			autoSuspend: rule,
		});
		const again = await openChildSafetyReviewCase(
			{ ...evidence("req-1", 0.95), source: "provider_safety_identifier" },
			{ autoSuspend: rule },
		);
		expect(again.suspended).toBe(false);
		const next = await openChildSafetyReviewCase(evidence("req-2", 0.95), {
			autoSuspend: rule,
		});
		expect(next.suspended).toBe(true);
	});

	test("a reused request id cannot hide repeated hits", async () => {
		const rule = { autoSuspendMinHits: 2, autoSuspendMinHitRatePercent: 1 };
		await openChildSafetyReviewCase(evidence("req-1", 0.95), {
			autoSuspend: rule,
		});
		const repeat = await openChildSafetyReviewCase(evidence("req-1", 0.95), {
			autoSuspend: rule,
		});
		expect(repeat.suspended).toBe(true);
	});

	test("the hit rate only counts hours the request stats settled", async () => {
		// The rate path alone: far more hits than this are needed by count.
		const rule = { autoSuspendMinHits: 10, autoSuspendMinHitRatePercent: 1 };
		const twoHoursMs = 2 * 3_600_000;
		const twoHoursAgo = new Date(Date.now() - twoHoursMs);
		const hour = new Date(twoHoursAgo);
		hour.setUTCMinutes(0, 0, 0);
		await db.insert(tables.project).values({
			id: "project-cs",
			name: "Child Safety Project",
			organizationId: ORG_ID,
		});
		const [stats] = await db
			.insert(tables.projectHourlyStats)
			.values({
				projectId: "project-cs",
				hourTimestamp: hour,
				requestCount: 40_000,
			})
			.returning();
		const past = (requestId: string) =>
			openChildSafetyReviewCase(evidence(requestId, 0.95), {
				now: twoHoursAgo,
			});
		const live = (requestId: string) =>
			openChildSafetyReviewCase(evidence(requestId, 0.95), {
				autoSuspend: rule,
			});

		// Two settled requests among 40,000: review only.
		await past("req-1");
		await past("req-2");
		expect((await live("req-3")).suspended).toBe(false);

		// The same two among 100 settled requests: 2%.
		await db
			.update(tables.projectHourlyStats)
			.set({ requestCount: 100 })
			.where(eq(tables.projectHourlyStats.id, stats.id));
		expect((await live("req-4")).suspended).toBe(true);
	});

	test("a recent restore stops later hits from auto-suspending", async () => {
		const { caseId } = await openChildSafetyReviewCase(evidence("req-1", 0.95));
		await request(`${BASE}/${caseId}/suspend`, "POST", {});
		await request(`${BASE}/${caseId}/restore`, "POST", {
			note: "Appeal accepted",
		});
		const next = await openChildSafetyReviewCase(evidence("req-2", 0.95), {
			autoSuspend: true,
		});
		expect(next.suspended).toBe(false);
		expect((await organization())?.status).toBe("active");
	});

	test("links only the case organization's preserved payloads", async () => {
		const { caseId } = await openChildSafetyReviewCase(
			evidence("req-shared", 0.95),
		);
		const payload = (id: string, organizationId: string) => ({
			id,
			requestId: "req-shared",
			organizationId,
			projectId: "p",
			apiKeyId: "k",
			endpoint: "chat",
			provider: "openai",
			classifier: "openai",
			tier: 0,
			level: "strict",
			action: "logged",
			matchedGroups: ["csam"],
			matchedCategories: ["sexual/minors"],
			categoryScores: {},
			payloadCiphertext: "x",
			payloadBytes: 1,
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		await db
			.insert(tables.contentFilterFlaggedPayload)
			.values([
				payload("payload-own", ORG_ID),
				payload("payload-other", "another-org"),
			]);
		const detail = await (await request(`${BASE}/${caseId}`)).json();
		expect(detail.hits[0].flaggedPayloadIds).toEqual(["payload-own"]);
	});

	test("the generic status endpoint cannot lift a review suspension", async () => {
		await openChildSafetyReviewCase(evidence("req-1", 0.95), {
			autoSuspend: true,
		});
		const res = await request(
			`/admin/organizations/${ORG_ID}/status`,
			"PATCH",
			{ status: "active" },
		);
		expect(res.status).toBe(409);
		expect((await organization())?.status).toBe("inactive");
	});

	describe("re-enable while a case holds the organization", () => {
		const setStatus = async (status: "active" | "deleted") =>
			await request(`/admin/organizations/${ORG_ID}/status`, "PATCH", {
				status,
				category: "other",
				internalComment: "Test",
			});
		const block = async () => {
			const res = await request(
				`/admin/organizations/${ORG_ID}/block`,
				"POST",
				{
					category: "other",
					internalComment: "Test",
					reason: "Activity that violates our Terms of Use",
				},
			);
			expect(res.status).toBe(200);
		};
		const disable = async () => {
			expect((await setStatus("deleted")).status).toBe(200);
		};
		const decide = async (caseId: string, decision: string) => {
			const res = await request(`${BASE}/${caseId}/${decision}`, "POST", {
				note: "Test",
			});
			expect(res.status).toBe(200);
		};
		const openCase = async (autoSuspend = false) =>
			(
				await openChildSafetyReviewCase(
					evidence("req-1", 0.95),
					autoSuspend ? { autoSuspend: true } : {},
				)
			).caseId;

		test.each([
			{
				name: "admin block, then the case is confirmed",
				lift: "restore",
				hold: async () => {
					const caseId = await openCase();
					await block();
					await decide(caseId, "suspend");
					return caseId;
				},
			},
			{
				name: "admin disable, then the case is confirmed",
				lift: "restore",
				hold: async () => {
					const caseId = await openCase();
					await disable();
					await decide(caseId, "suspend");
					return caseId;
				},
			},
			{
				name: "confirmed case, then an admin block",
				lift: "restore",
				hold: async () => {
					const caseId = await openCase();
					await decide(caseId, "suspend");
					await block();
					return caseId;
				},
			},
			{
				name: "automatic suspension, then an admin block",
				lift: "dismiss",
				hold: async () => {
					const caseId = await openCase(true);
					await block();
					return caseId;
				},
			},
		])("is refused: $name", async ({ hold, lift }) => {
			const caseId = await hold();

			const refused = await setStatus("active");
			expect(refused.status).toBe(409);
			expect(((await refused.json()) as { message: string }).message).toContain(
				"child-safety review queue",
			);
			expect((await organization())?.status).toBe("deleted");

			// The review queue is the way out.
			await decide(caseId, lift);
			expect((await organization())?.status).toBe("deleted");
			expect((await setStatus("active")).status).toBe(200);
			expect(await organization()).toMatchObject({
				status: "active",
				blockReason: null,
			});
		});

		test.each([
			{ name: "confirmed", autoSuspend: false, lift: "restore" },
			{ name: "automatic", autoSuspend: true, lift: "dismiss" },
		])(
			"works after a suspended ($name), then disabled organization's case is closed",
			async ({ autoSuspend, lift }) => {
				const caseId = await openCase(autoSuspend);
				if (!autoSuspend) {
					await decide(caseId, "suspend");
				}
				await disable();
				await decide(caseId, lift);
				expect((await organization())?.status).toBe("deleted");

				expect((await setStatus("active")).status).toBe(200);
				expect(await organization()).toMatchObject({
					status: "active",
					blockReason: null,
				});
			},
		);

		test("is refused for a suspended organization, disabled or not, while the case holds", async () => {
			await decide(await openCase(), "suspend");
			expect((await setStatus("active")).status).toBe(409);
			expect((await organization())?.status).toBe("inactive");

			await disable();
			expect((await setStatus("active")).status).toBe(409);
			expect((await organization())?.status).toBe("deleted");
		});

		test("is refused by a confirmation still being committed", async () => {
			const caseId = await openCase();
			await block();
			let reenabled: Promise<Response> | undefined;
			await db.transaction(async (tx) => {
				// As decideChildSafetyReviewCase does: organization, then case.
				await tx
					.select({ id: tables.organization.id })
					.from(tables.organization)
					.where(eq(tables.organization.id, ORG_ID))
					.for("update");
				await tx
					.update(tables.childSafetyReviewCase)
					.set({ status: "suspended" })
					.where(eq(tables.childSafetyReviewCase.id, caseId));
				reenabled = setStatus("active");
				// Commit only once the request waits for the organization's lock.
				await vi.waitFor(
					async () => {
						const waiting = await db.execute<{ count: number }>(
							sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike 'select%from "organization"%for update%'`,
						);
						expect(waiting.rows[0]?.count).toBe(1);
					},
					{ timeout: 10_000, interval: 20 },
				);
			});
			expect((await reenabled)?.status).toBe(409);
			expect((await organization())?.status).toBe("deleted");
		});

		test("an open case without a suspension does not refuse it", async () => {
			await openCase();
			await block();
			expect((await setStatus("active")).status).toBe(200);
			expect((await organization())?.status).toBe("active");
		});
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
