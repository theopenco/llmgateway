import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { isSSOEnforcedForEmail } from "@/auth/config.js";
import { verifyProvisionedMembersOnDomains } from "@/lib/sso-domains.js";
import { returnFromCompany } from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

const orgId = "company-org";
const staff = "staff@company.example";

beforeEach(async () => {
	vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", staff);
	await db.insert(tables.organization).values({
		id: orgId,
		name: "Company",
		billingEmail: "billing@example.com",
		plan: "enterprise",
		enterpriseFeatures: ["sso"],
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await deleteAll();
});

// A verified admin-allowlisted address grants the admin panel, so an org's
// own IdP must not vouch for one on domains it never proved it owns.
describe("an SSO connection without DNS-verified domains", () => {
	test("does not create a verified admin account", async () => {
		expect((await returnFromCompany(staff, orgId)).status).toBe(403);
		const user = await db.query.user.findFirst({ where: { email: staff } });
		expect(user?.emailVerified).toBe(false);
		expect(
			await db.query.session.findMany({ where: { userId: user?.id } }),
		).toEqual([]);
	});

	test("does not sign in to an existing admin account", async () => {
		await db.insert(tables.user).values({
			id: "operator",
			name: "Operator",
			email: staff,
			emailVerified: true,
		});
		expect((await returnFromCompany(staff, orgId)).status).toBe(403);
		expect(
			await db.query.session.findMany({ where: { userId: "operator" } }),
		).toEqual([]);
		expect(
			await db.query.account.findMany({ where: { userId: "operator" } }),
		).toEqual([]);
	});

	test("does not verify a provisioned admin account", async () => {
		await db.insert(tables.user).values({
			id: "operator",
			name: "Operator",
			email: staff,
			emailVerified: false,
		});
		await db.insert(tables.userOrganization).values({
			userId: "operator",
			organizationId: orgId,
			role: "developer",
		});
		expect(
			await verifyProvisionedMembersOnDomains(orgId, "company.example"),
		).toBe(0);
	});

	test("does not lock an admin account out with Require SSO", async () => {
		vi.stubEnv("SSO_ENABLED", "true");
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "company.example",
			providerId: "company-org-enforced",
			organizationId: orgId,
			enforced: true,
			domainVerified: true,
		});
		expect(await isSSOEnforcedForEmail(staff)).toBe(false);
		expect(await isSSOEnforcedForEmail("colleague@company.example")).toBe(true);
	});

	test("still signs in other addresses", async () => {
		const response = await returnFromCompany(
			"colleague@company.example",
			orgId,
		);
		expect(response.headers.get("location")).toBe("/dashboard");
	});
});

test("DNS-verified domains may vouch for an admin account", async () => {
	vi.stubEnv("SSO_REQUIRE_DOMAIN_VERIFICATION", "true");
	const response = await returnFromCompany(staff, orgId);
	expect(response.headers.get("location")).toBe("/dashboard");
});
