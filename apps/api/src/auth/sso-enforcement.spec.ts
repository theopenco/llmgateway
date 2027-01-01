import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { deleteAll } from "@/testing.js";

import { db, tables } from "@llmgateway/db";

import { isSSOEnforcedForEmail } from "./config.js";

async function signIn(email: string) {
	return await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email, password: "Password123!" }),
	});
}

describe("Require SSO", () => {
	beforeEach(async () => {
		await deleteAll();
		vi.stubEnv("SSO_ENABLED", "true");
		const [org] = await db
			.insert(tables.organization)
			.values({
				name: "Enforced SSO",
				billingEmail: "billing@example.com",
				plan: "enterprise",
				enterpriseFeatures: ["sso"],
			})
			.returning();
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "example.com",
			providerId: "enforced-sso",
			organizationId: org.id,
			enforced: true,
			domainVerified: true,
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	// The connection routes, links and vouches for subdomains of its domains, so
	// enforcement has to cover the same addresses.
	test.each(["member@example.com", "member@eu.example.com"])(
		"covers %s",
		async (email) => {
			expect(await isSSOEnforcedForEmail(email)).toBe(true);
			expect((await signIn(email)).status).toBe(403);
		},
	);

	test.each(["member@notexample.com", "member@example.com.test"])(
		"leaves %s alone",
		async (email) => {
			expect(await isSSOEnforcedForEmail(email)).toBe(false);
		},
	);
});
