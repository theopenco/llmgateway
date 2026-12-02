import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

const PLATFORM_SECRET = "sk_test_session_auth";

async function mintSessionToken(): Promise<string> {
	const res = await app.request("/v1/sessions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${PLATFORM_SECRET}`,
		},
		body: JSON.stringify({ customer: "customer-a" }),
	});
	expect(res.status).toBe(201);
	const body = (await res.json()) as { sessionToken: string };
	return body.sessionToken;
}

async function withSession(token: string, path: string, method = "GET") {
	return await app.request(path, {
		method,
		headers: { Authorization: `Bearer ${token}` },
	});
}

describe("endUserSessionAuth organization lifecycle", () => {
	beforeEach(async () => {
		await createTestUser();
		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
		});
		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Test Project",
			organizationId: "test-org-id",
			endUserEnabled: true,
		});
		await db.insert(tables.apiKey).values({
			id: "test-platform-secret-key-id",
			...hashApiKeyForStorage(PLATFORM_SECRET),
			projectId: "test-project-id",
			description: "Platform secret",
			keyType: "platform_secret",
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("accepts a session of an active organization", async () => {
		const token = await mintSessionToken();
		const res = await withSession(token, "/v1/wallet/balance");
		expect(res.status).toBe(200);
	});

	test.each([
		["deleted", { status: "deleted" as const }],
		[
			"blocked",
			{ status: "deleted" as const, blockReason: "Blocked for testing" },
		],
		["risk-flagged", { riskFlagged: true }],
	])(
		"rejects wallet and refresh calls once the organization is %s",
		async (_label, update) => {
			const token = await mintSessionToken();

			await db
				.update(tables.organization)
				.set(update)
				.where(eq(tables.organization.id, "test-org-id"));

			const balance = await withSession(token, "/v1/wallet/balance");
			expect(balance.status).toBe(403);

			const refresh = await withSession(token, "/v1/sessions/refresh", "POST");
			expect(refresh.status).toBe(403);

			const sessions = await db.query.endUserSession.findMany({
				where: { status: { eq: "active" } },
			});
			expect(sessions).toHaveLength(1);
		},
	);
});
