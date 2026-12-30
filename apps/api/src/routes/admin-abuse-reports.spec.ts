import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

const BASE = "/admin/abuse-reports";
const DESCRIPTION = "a detailed description of the reported abuse";

async function seedReports() {
	const now = Date.now();
	await db.insert(tables.abuseReport).values([
		{
			id: "report-fraud-new",
			createdAt: new Date(now),
			category: "fraud",
			description: DESCRIPTION,
			url: "https://abuse.example",
		},
		{
			id: "report-child-old",
			createdAt: new Date(now - 60_000),
			category: "child_safety",
			description: DESCRIPTION,
		},
		{
			id: "report-closed",
			createdAt: new Date(now - 120_000),
			category: "child_safety",
			description: DESCRIPTION,
			status: "closed",
		},
	]);
}

async function platformAudit() {
	return await db
		.select()
		.from(tables.platformAuditLog)
		.where(eq(tables.platformAuditLog.resourceType, "abuse_report"));
}

describe("admin abuse reports", () => {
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
		await seedReports();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("lists open reports child safety first and audit-logs the listing", async () => {
		const res = await request(BASE);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.total).toBe(2);
		expect(body.items.map((item: { id: string }) => item.id)).toEqual([
			"report-child-old",
			"report-fraud-new",
		]);
		expect(body.items[1]).toMatchObject({ hasUrl: true });
		expect(body.items[1]).not.toHaveProperty("url");
		expect(body.items[1]).not.toHaveProperty("description");

		const audit = await platformAudit();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			action: "abuse_report.list",
			userId: "test-user-id",
			metadata: { actorEmail: "admin@example.com" },
		});
	});

	test("filters by status", async () => {
		const closed = await (await request(`${BASE}?status=closed`)).json();
		expect(closed.total).toBe(1);
		const all = await (await request(`${BASE}?status=all`)).json();
		expect(all.total).toBe(3);
	});

	test("viewing a report is audit-logged", async () => {
		const res = await request(`${BASE}/report-fraud-new`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect((await res.json()).item).toMatchObject({
			description: DESCRIPTION,
			url: "https://abuse.example",
		});
		const audit = await platformAudit();
		expect(audit[0]).toMatchObject({
			action: "abuse_report.view",
			resourceId: "report-fraud-new",
		});
	});

	test("updates status and notes with an audit entry", async () => {
		const res = await request(`${BASE}/report-child-old`, "PATCH", {
			status: "triaged",
			notes: "Escalated to the provider.",
		});
		expect(res.status).toBe(200);
		expect((await res.json()).item).toMatchObject({
			status: "triaged",
			notes: "Escalated to the provider.",
			updatedByEmail: "admin@example.com",
		});
		const audit = await platformAudit();
		expect(audit[0]).toMatchObject({
			action: "abuse_report.update",
			resourceId: "report-child-old",
			metadata: { status: "triaged", notesChanged: true },
		});
	});

	test("a missing report is a 404", async () => {
		expect((await request(`${BASE}/missing`)).status).toBe(404);
	});

	test.each(["ADMIN_SUPPORT_EMAILS", "ADMIN_VIEWER_EMAILS"])(
		"%s cannot read the queue",
		async (role) => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
			vi.stubEnv(role, "admin@example.com");

			expect((await request(BASE)).status).toBe(403);
			expect((await request(`${BASE}/report-child-old`)).status).toBe(403);
			expect(await platformAudit()).toHaveLength(0);
		},
	);
});
