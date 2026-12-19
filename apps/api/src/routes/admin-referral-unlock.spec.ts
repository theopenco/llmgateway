import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;

const ORG_ID = "org-referral-unlock-test";

async function updateReferrals(
	cookie: string,
	body: Record<string, unknown>,
): Promise<Response> {
	return await app.request(`/admin/organizations/${ORG_ID}/referral-bonus`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json", Cookie: cookie },
		body: JSON.stringify({ enabled: false, percent: 50, ...body }),
	});
}

async function referralStats(cookie: string) {
	const res = await app.request(`/orgs/${ORG_ID}/referral-stats`, {
		headers: { Cookie: cookie },
	});
	expect(res.status).toBe(200);
	return await res.json();
}

async function readOrg() {
	return await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
}

describe("admin referral unlock", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Referral Unlock Test",
			billingEmail: "referral-unlock@test.example",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
	});

	afterEach(async () => {
		if (originalAdminEmails === undefined) {
			delete process.env.ADMIN_FULL_ACCESS_EMAILS;
		} else {
			process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
		}
		await deleteAll();
	});

	it("unlocks referrals without paid top-ups, keeps the flag when omitted, and clears it", async () => {
		expect(await referralStats(cookie)).toMatchObject({ eligible: false });

		const res = await updateReferrals(cookie, { unlocked: true });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ referralUnlocked: true });
		expect((await readOrg())?.referralUnlocked).toBe(true);
		expect(await referralStats(cookie)).toMatchObject({
			eligible: true,
			netPaidTopUps: "0.00",
		});

		const unchanged = await updateReferrals(cookie, {
			enabled: true,
			percent: 25,
		});
		expect(await unchanged.json()).toMatchObject({
			referralUnlocked: true,
			referralBonusEnabled: true,
		});

		await updateReferrals(cookie, { unlocked: false });
		expect((await readOrg())?.referralUnlocked).toBe(false);
		expect(await referralStats(cookie)).toMatchObject({ eligible: false });
	});

	it("does not report an unlocked but risk-flagged org as eligible", async () => {
		await updateReferrals(cookie, { unlocked: true });
		await db
			.update(tables.organization)
			.set({ riskFlagged: true })
			.where(eq(tables.organization.id, ORG_ID));
		expect(await referralStats(cookie)).toMatchObject({ eligible: false });
	});
});
