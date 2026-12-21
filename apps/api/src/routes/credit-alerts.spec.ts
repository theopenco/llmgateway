import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as emailUtils from "@/utils/email.js";

import { db, eq, tables } from "@llmgateway/db";

const ORG_ID = "credit-alerts-org";
const BILLING_EMAIL = "billing-alerts@llmgateway.io";
const MEMBER_EMAIL = "finance-alerts@llmgateway.io";
const UNVERIFIED_EMAIL = "pending-alerts@llmgateway.io";

describe("credit balance alerts", () => {
	let cookie: string;

	beforeEach(async () => {
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Credit Alerts Org",
			billingEmail: BILLING_EMAIL,
			credits: "10",
		});
		await db.insert(tables.user).values([
			{
				id: "member-user",
				name: "Member",
				email: MEMBER_EMAIL,
				emailVerified: true,
			},
			{
				id: "unverified-user",
				name: "Unverified",
				email: UNVERIFIED_EMAIL,
				emailVerified: false,
			},
		]);
		await db.insert(tables.userOrganization).values([
			{ organizationId: ORG_ID, userId: "test-user-id", role: "owner" },
			{ organizationId: ORG_ID, userId: "member-user", role: "developer" },
			{ organizationId: ORG_ID, userId: "unverified-user", role: "developer" },
		]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		await deleteAll();
	});

	function request(path: string, method = "GET", body?: unknown) {
		return app.request(path, {
			method,
			headers: { Cookie: cookie, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	const orgPath = `/orgs/${ORG_ID}/credit-alerts`;

	test("an org without thresholds reads empty settings and the default recipient", async () => {
		const res = await request(orgPath);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.thresholds).toEqual([]);
		expect(body.recipients).toEqual([]);
		expect(body.defaultRecipient).toBe(BILLING_EMAIL);
		expect(body.eligibleRecipients).toEqual(
			["admin@example.com", BILLING_EMAIL, MEMBER_EMAIL].sort(),
		);
		expect(body.eligibleRecipients).not.toContain(UNVERIFIED_EMAIL);
	});

	test("an owner saves thresholds and recipients, audited", async () => {
		const res = await request(orgPath, "PUT", {
			thresholds: [2000, 5000, 2000],
			recipients: [MEMBER_EMAIL.toUpperCase(), BILLING_EMAIL],
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(
			body.thresholds.map((t: { threshold: string }) => t.threshold),
		).toEqual(["5000.00", "2000.00"]);
		expect(body.recipients).toEqual([MEMBER_EMAIL, BILLING_EMAIL]);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.creditAlertRecipients).toEqual([MEMBER_EMAIL, BILLING_EMAIL]);
		const audit = await db.query.auditLog.findFirst({
			where: { action: { eq: "credit_alert.settings_update" } },
		});
		expect(audit?.organizationId).toBe(ORG_ID);
	});

	test("kept thresholds keep their alert history", async () => {
		await request(orgPath, "PUT", { thresholds: [5000, 2000], recipients: [] });
		const alertedAt = new Date("2026-01-01T00:00:00Z");
		await db
			.update(tables.creditBalanceAlert)
			.set({ lastAlertedAt: alertedAt, lastAlertedBalance: "1999" })
			.where(eq(tables.creditBalanceAlert.threshold, "2000.00"));

		const res = await request(orgPath, "PUT", {
			thresholds: [2000, 1000],
			recipients: [],
		});
		const body = await res.json();
		expect(body.thresholds).toEqual([
			{
				threshold: "2000.00",
				lastAlertedAt: alertedAt.toISOString(),
				lastAlertedBalance: "1999.00",
				armed: false,
			},
			{
				threshold: "1000.00",
				lastAlertedAt: null,
				lastAlertedBalance: null,
				armed: false,
			},
		]);
	});

	test("a threshold saved above the balance waits until the balance is back above it", async () => {
		const res = await request(orgPath, "PUT", {
			thresholds: [2000, 5],
			recipients: [],
		});
		const body = await res.json();
		expect(
			body.thresholds.map((t: { threshold: string; armed: boolean }) => [
				t.threshold,
				t.armed,
			]),
		).toEqual([
			["2000.00", false],
			["5.00", true],
		]);
		expect(body.thresholds[0].lastAlertedAt).toBeNull();
	});

	test("concurrent saves leave exactly one of them", async () => {
		const [first, second] = await Promise.all([
			request(orgPath, "PUT", {
				thresholds: [5000, 4000, 3000],
				recipients: [],
			}),
			request(orgPath, "PUT", { thresholds: [2000, 1000], recipients: [] }),
		]);
		expect([first.status, second.status]).toEqual([200, 200]);
		const stored = (await db.query.creditBalanceAlert.findMany())
			.map((row) => Number(row.threshold))
			.sort((x, y) => y - x);
		expect([
			[5000, 4000, 3000],
			[2000, 1000],
		]).toContainEqual(stored);
	});

	test("rejects recipients outside the organization", async () => {
		for (const recipient of [
			UNVERIFIED_EMAIL,
			"outsider-alerts@llmgateway.io",
		]) {
			const res = await request(orgPath, "PUT", {
				thresholds: [100],
				recipients: [recipient],
			});
			expect(res.status).toBe(400);
		}
		expect(await db.query.creditBalanceAlert.findMany()).toEqual([]);
	});

	test("enforces count and value limits", async () => {
		const tooMany = await request(orgPath, "PUT", {
			thresholds: [1, 2, 3, 4, 5, 6],
			recipients: [],
		});
		expect(tooMany.status).toBe(400);
		const tooLow = await request(orgPath, "PUT", {
			thresholds: [0.5],
			recipients: [],
		});
		expect(tooLow.status).toBe(400);
	});

	test("a non-admin member can neither read nor change the settings", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));

		expect((await request(orgPath)).status).toBe(403);
		const res = await request(orgPath, "PUT", {
			thresholds: [2000],
			recipients: [],
		});
		expect(res.status).toBe(403);
		expect(await db.query.creditBalanceAlert.findMany()).toEqual([]);
	});

	test("an org admin can change the settings", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));

		const res = await request(orgPath, "PUT", {
			thresholds: [2000],
			recipients: [],
		});
		expect(res.status).toBe(200);
	});

	test("staff edit the settings from the admin dashboard; others cannot", async () => {
		const adminPath = `/admin/organizations/${ORG_ID}/credit-alerts`;
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, "test-user-id"));

		const denied = await request(adminPath, "PUT", {
			thresholds: [2000],
			recipients: [],
		});
		expect(denied.status).toBe(403);

		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		const res = await request(adminPath, "PUT", {
			thresholds: [2000],
			recipients: [BILLING_EMAIL],
		});
		expect(res.status).toBe(200);
		const body = await (await request(adminPath)).json();
		expect(body.thresholds[0].threshold).toBe("2000.00");
		expect(body.recipients).toEqual([BILLING_EMAIL]);
	});

	test("manual credits set the percentage alert baseline and re-arm it", async () => {
		vi.spyOn(emailUtils, "sendTransactionalEmail").mockResolvedValue(true);
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		await db.insert(tables.followUpEmail).values([
			{
				organizationId: ORG_ID,
				emailType: "low_balance_20",
				sentTo: BILLING_EMAIL,
			},
			{
				organizationId: ORG_ID,
				emailType: "low_balance_5",
				sentTo: BILLING_EMAIL,
			},
		]);

		const res = await request(
			`/admin/organizations/${ORG_ID}/manual-credits`,
			"POST",
			{ creditAmount: 2500, paymentMethod: "wire" },
		);
		expect(res.status).toBe(200);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(Number(org?.lastTopUpAmount)).toBe(2500);
		expect(await db.query.followUpEmail.findMany()).toEqual([]);
	});
});
