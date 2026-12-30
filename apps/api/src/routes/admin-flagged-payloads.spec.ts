import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { getFlaggedPayloadExpiry } from "@llmgateway/shared/flagged-payload";
import {
	encryptFlaggedPayload,
	encryptFlaggedPayloadImages,
} from "@llmgateway/shared/flagged-payload-crypto";

const ORG_ID = "flagged-payload-org";
const ROW_ID = "flagged-payload-row";
const BASE = "/admin/content-filter/flagged-payloads";
const YEAR_MS = 365 * 86_400_000;
const TWO_YEARS_MS = 2 * YEAR_MS;
const PROMPT = "the prompt the classifier flagged";

async function seedPayload(createdAt = new Date()) {
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Flagged Org",
		billingEmail: "flagged@test.example",
	});
	await db.insert(tables.contentFilterFlaggedPayload).values({
		id: ROW_ID,
		createdAt,
		requestId: "req-flagged",
		organizationId: ORG_ID,
		projectId: "project-flagged",
		apiKeyId: "key-flagged",
		endpoint: "chat",
		provider: "openai",
		model: "gpt-4o",
		classifier: "openai",
		tier: 0,
		level: "strict",
		action: "blocked",
		matchedGroups: ["csam"],
		matchedCategories: ["sexual/minors"],
		categoryScores: { "sexual/minors": 0.42 },
		payloadCiphertext: encryptFlaggedPayload(
			JSON.stringify({
				version: 1,
				droppedMessages: 0,
				messages: [{ role: "user", content: PROMPT }],
			}),
			ROW_ID,
			ORG_ID,
		),
		payloadBytes: 100,
		expiresAt: getFlaggedPayloadExpiry(createdAt),
	});
}

async function platformAudit() {
	return await db
		.select()
		.from(tables.platformAuditLog)
		.where(
			eq(
				tables.platformAuditLog.resourceType,
				"content_filter_flagged_payload",
			),
		);
}

describe("admin flagged payloads", () => {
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
		await seedPayload();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("lists metadata only and audit-logs the listing", async () => {
		const res = await request(`${BASE}?organizationId=${ORG_ID}`);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.total).toBe(1);
		expect(body.items[0]).toMatchObject({
			id: ROW_ID,
			organizationName: "Flagged Org",
			matchedGroups: ["csam"],
			reportedAt: null,
		});
		expect(JSON.stringify(body).includes(PROMPT)).toBe(false);
		expect(JSON.stringify(body).includes("payloadCiphertext")).toBe(false);

		const audit = await platformAudit();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			action: "content_filter_flagged_payload.list",
			userId: "test-user-id",
			metadata: { actorEmail: "admin@example.com", organizationId: ORG_ID },
		});
	});

	test("tells a fallback's payload from a deciding classifier's", async () => {
		const item = async () =>
			(await (await request(`${BASE}/${ROW_ID}`)).json()).item;
		expect(await item()).toMatchObject({
			classifier: "openai",
			decidedByFallback: false,
		});
		await db
			.update(tables.contentFilterFlaggedPayload)
			.set({ classifier: "fallback:internal" })
			.where(eq(tables.contentFilterFlaggedPayload.id, ROW_ID));
		expect(await item()).toMatchObject({
			classifier: "internal",
			decidedByFallback: true,
		});
	});

	test("filters by preserved category", async () => {
		const csam = await (await request(`${BASE}?group=csam`)).json();
		expect(csam.total).toBe(1);
		const cyber = await (await request(`${BASE}?group=cyber`)).json();
		expect(cyber.total).toBe(0);
		expect(JSON.stringify(await platformAudit())).toContain('"group":"cyber"');
	});

	test("filters by what the classifier matched on", async () => {
		const total = async (source: string) =>
			(await (await request(`${BASE}?source=${source}`)).json()).total;
		expect(await total("not_recorded")).toBe(1);
		expect(await total("text_only")).toBe(0);
		await db
			.update(tables.contentFilterFlaggedPayload)
			.set({ matchedInputTypes: ["text"], imageCount: 1 })
			.where(eq(tables.contentFilterFlaggedPayload.id, ROW_ID));
		expect(await total("image_attached")).toBe(1);
		expect(await total("text_only")).toBe(0);
		expect(await total("image")).toBe(0);
		expect(JSON.stringify(await platformAudit())).toContain(
			'"source":"image_attached"',
		);
	});

	test("filters by provider and model and returns the billing email", async () => {
		const all = await (await request(BASE)).json();
		expect(all.items[0].organizationBillingEmail).toBe("flagged@test.example");
		const model = await (await request(`${BASE}?model=gpt-4o`)).json();
		expect(model.total).toBe(1);

		const match = await (
			await request(`${BASE}?provider=openai&model=gpt-4o`)
		).json();
		expect(match.total).toBe(1);
		const miss = await (await request(`${BASE}?provider=anthropic`)).json();
		expect(miss.total).toBe(0);
		expect(JSON.stringify(await platformAudit())).toContain(
			'"provider":"anthropic"',
		);
	});

	test("decrypts on view and records the view first", async () => {
		const res = await request(`${BASE}/${ROW_ID}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = await res.json();
		expect(body.payload.messages).toEqual([{ role: "user", content: PROMPT }]);

		const audit = await platformAudit();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			action: "content_filter_flagged_payload.view",
			resourceId: ROW_ID,
			metadata: { organizationId: ORG_ID },
		});
		// Staff access never appears in the customer's own audit log.
		const customerAudit = await db
			.select()
			.from(tables.auditLog)
			.where(eq(tables.auditLog.organizationId, ORG_ID));
		expect(customerAudit).toHaveLength(0);
	});

	test("returns 404 for an unknown payload", async () => {
		expect((await request(`${BASE}/missing`)).status).toBe(404);
	});

	test("returns a kept image on its own audited request", async () => {
		const data = Buffer.from("not really an image").toString("base64");
		await db
			.update(tables.contentFilterFlaggedPayload)
			.set({
				imageCount: 1,
				imageHashes: [{ index: 0, sha256: "ab", pdq: "cd", stored: true }],
				imagesCiphertext: encryptFlaggedPayloadImages(
					JSON.stringify({
						version: 1,
						images: [{ index: 0, mimeType: "image/png", data }],
					}),
					ROW_ID,
					ORG_ID,
				),
			})
			.where(eq(tables.contentFilterFlaggedPayload.id, ROW_ID));

		const view = await (await request(`${BASE}/${ROW_ID}`)).json();
		expect(view.item).toMatchObject({
			imagesStored: true,
			imageHashes: [{ index: 0, sha256: "ab", pdq: "cd", stored: true }],
		});
		expect(JSON.stringify(view).includes(data)).toBe(false);

		const res = await request(`${BASE}/${ROW_ID}/images/0`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({
			index: 0,
			mimeType: "image/png",
			data,
		});
		expect((await request(`${BASE}/${ROW_ID}/images/1`)).status).toBe(404);
		const imageViews = (await platformAudit()).filter(
			(entry) => entry.action === "content_filter_flagged_payload.view_image",
		);
		expect(imageViews).toHaveLength(2);
		expect(imageViews[0]).toMatchObject({
			resourceId: ROW_ID,
			metadata: { organizationId: ORG_ID, imageIndex: 0 },
		});
	});

	test("returns a recorded MD5, and older entries without one still parse", async () => {
		const imageHashes = [
			{ index: 1, sha256: "ab", md5: "cd", pdq: "ef", stored: false },
			// Stored before MD5 was recorded.
			{ index: 0, sha256: "12", pdq: "34", stored: false },
		];
		await db
			.update(tables.contentFilterFlaggedPayload)
			.set({ imageCount: 2, imageHashes })
			.where(eq(tables.contentFilterFlaggedPayload.id, ROW_ID));
		const res = await request(`${BASE}/${ROW_ID}`);
		expect(res.status).toBe(200);
		const view = await res.json();
		expect(view.item.imageHashes).toEqual(imageHashes);
	});

	test("returns 404 for images of a payload that kept none", async () => {
		const view = await (await request(`${BASE}/${ROW_ID}`)).json();
		expect(view.item).toMatchObject({ imagesStored: false, imageHashes: null });
		expect((await request(`${BASE}/${ROW_ID}/images/0`)).status).toBe(404);
	});

	test("marking reported holds the payload for a year from the first report", async () => {
		const res = await request(`${BASE}/${ROW_ID}/report`, "POST", {
			reportReference: "CT-1",
		});
		expect(res.status).toBe(200);
		const { item } = await res.json();
		expect(item.reportReference).toBe("CT-1");
		const reportedAt = new Date(item.reportedAt).getTime();
		expect(new Date(item.expiresAt).getTime()).toBe(reportedAt + YEAR_MS);

		const again = await request(`${BASE}/${ROW_ID}/report`, "POST", {
			reportReference: "CT-2",
		});
		const updated = (await again.json()).item;
		expect(updated.reportReference).toBe("CT-2");
		expect(updated.reportedAt).toBe(item.reportedAt);
		expect(updated.expiresAt).toBe(item.expiresAt);

		const actions = (await platformAudit()).map((entry) => entry.action);
		expect(actions).toEqual([
			"content_filter_flagged_payload.report",
			"content_filter_flagged_payload.report",
		]);
	});

	test("reporting places the organization on a one-year legal hold", async () => {
		const res = await request(`${BASE}/${ROW_ID}/report`, "POST", {
			reportReference: "CT-1",
		});
		const { item } = await res.json();
		const holdUntil = new Date(item.reportedAt).getTime() + YEAR_MS;
		expect(new Date(item.organizationLegalHoldUntil).getTime()).toBe(holdUntil);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.legalHoldUntil?.getTime()).toBe(holdUntil);
		expect((await platformAudit())[0]?.metadata).toMatchObject({
			legalHoldUntil: new Date(holdUntil).toISOString(),
		});
	});

	test("reporting never shortens a longer legal hold", async () => {
		const longer = new Date("2040-01-01T00:00:00Z");
		await db
			.update(tables.organization)
			.set({ legalHoldUntil: longer })
			.where(eq(tables.organization.id, ORG_ID));
		const res = await request(`${BASE}/${ROW_ID}/report`, "POST", {
			reportReference: "CT-1",
		});
		expect((await res.json()).item.organizationLegalHoldUntil).toBe(
			longer.toISOString(),
		);
	});

	test("places no hold when expiry deleted the payload mid-report", async () => {
		const transaction = db.transaction.bind(db);
		const spy = vi
			.spyOn(db, "transaction")
			.mockImplementationOnce(async (run, config) => {
				await db
					.delete(tables.contentFilterFlaggedPayload)
					.where(eq(tables.contentFilterFlaggedPayload.id, ROW_ID));
				return await transaction(run, config);
			});
		try {
			const res = await request(`${BASE}/${ROW_ID}/report`, "POST", {
				reportReference: "CT-1",
			});
			expect(res.status).toBe(404);
		} finally {
			spy.mockRestore();
		}
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.legalHoldUntil).toBeNull();
	});

	describe("legal hold extension", () => {
		const HOLD = `/admin/organizations/${ORG_ID}/legal-hold`;
		const holdAudit = async () =>
			await db
				.select()
				.from(tables.platformAuditLog)
				.where(eq(tables.platformAuditLog.resourceType, "organization"));

		test("extends the hold and audit-logs it", async () => {
			const current = new Date(Date.now() + YEAR_MS);
			await db
				.update(tables.organization)
				.set({ legalHoldUntil: current })
				.where(eq(tables.organization.id, ORG_ID));
			const until = new Date(Date.now() + TWO_YEARS_MS).toISOString();

			const res = await request(HOLD, "POST", { until, reason: "LE request" });
			expect(res.status).toBe(200);
			expect((await res.json()).legalHoldUntil).toBe(until);

			const audit = await holdAudit();
			expect(audit).toHaveLength(1);
			expect(audit[0]).toMatchObject({
				action: "organization.legal_hold.extend",
				resourceId: ORG_ID,
				metadata: {
					actorEmail: "admin@example.com",
					previousLegalHoldUntil: current.toISOString(),
					legalHoldUntil: until,
					reason: "LE request",
				},
			});
		});

		test("refuses a date that would shorten the hold", async () => {
			await db
				.update(tables.organization)
				.set({ legalHoldUntil: new Date(Date.now() + TWO_YEARS_MS) })
				.where(eq(tables.organization.id, ORG_ID));
			const until = new Date(Date.now() + YEAR_MS).toISOString();
			const res = await request(HOLD, "POST", { until, reason: "typo" });
			expect(res.status).toBe(400);
			expect(await holdAudit()).toHaveLength(0);
		});

		test("refuses the support role", async () => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
			vi.stubEnv("ADMIN_SUPPORT_EMAILS", "admin@example.com");
			const until = new Date(Date.now() + YEAR_MS).toISOString();
			const res = await request(HOLD, "POST", { until, reason: "x" });
			expect(res.status).toBe(403);
		});

		test("returns 404 for an unknown organization", async () => {
			const until = new Date(Date.now() + YEAR_MS).toISOString();
			const res = await request(
				"/admin/organizations/missing/legal-hold",
				"POST",
				{ until, reason: "x" },
			);
			expect(res.status).toBe(404);
		});
	});

	test("rejects an empty report reference", async () => {
		const res = await request(`${BASE}/${ROW_ID}/report`, "POST", {
			reportReference: "  ",
		});
		expect(res.status).toBe(400);
	});

	for (const role of ["support", "viewer"] as const) {
		test(`refuses the ${role} role on every route`, async () => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
			vi.stubEnv(
				role === "support" ? "ADMIN_SUPPORT_EMAILS" : "ADMIN_VIEWER_EMAILS",
				"admin@example.com",
			);
			expect((await request(BASE)).status).toBe(403);
			expect((await request(`${BASE}/${ROW_ID}`)).status).toBe(403);
			expect(
				(
					await request(`${BASE}/${ROW_ID}/report`, "POST", {
						reportReference: "CT-1",
					})
				).status,
			).toBe(403);
			expect(await platformAudit()).toHaveLength(0);
		});
	}

	test("refuses non-admins", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		expect((await request(`${BASE}/${ROW_ID}`)).status).toBe(403);
	});
});
