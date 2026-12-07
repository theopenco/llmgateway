import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => {
	const offsetMs = days * DAY_MS;
	return new Date(Date.now() + offsetMs);
};

describe("organization maximum API key lifetime", () => {
	let token: string;
	let masterToken: string;

	beforeEach(async () => {
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
			plan: "enterprise",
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
		});
		// Predates the policy: no expiry.
		await db.insert(tables.apiKey).values({
			id: "legacy-key-id",
			...hashApiKeyForStorage("legacy-key-token"),
			projectId: "test-project-id",
			description: "Legacy Key",
			createdBy: "test-user-id",
		});

		masterToken = `mk-${crypto.randomUUID()}`;
		await db.insert(tables.masterKey).values({
			id: "test-master-key-id",
			tokenHash: getApiKeyFingerprint(masterToken),
			maskedToken: "mk-****",
			description: "Test Master Key",
			status: "active",
			organizationId: "test-org-id",
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	function request(path: string, method: string, body?: unknown) {
		return app.request(path, {
			method,
			headers: { "Content-Type": "application/json", Cookie: token },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	function masterRequest(path: string, method: string, body?: unknown) {
		return app.request(path, {
			method,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${masterToken}`,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function setPolicy(days: number | null) {
		await db
			.update(tables.organization)
			.set({ maxApiKeyLifetimeDays: days })
			.where(eq(tables.organization.id, "test-org-id"));
	}

	async function readKey(id: string) {
		return await db.query.apiKey.findFirst({ where: { id: { eq: id } } });
	}

	function expectNear(
		actual: Date | string | null | undefined,
		expected: Date,
	) {
		expect(actual).toBeTruthy();
		expect(
			Math.abs(new Date(actual!).getTime() - expected.getTime()),
		).toBeLessThan(60_000);
	}

	test("setting a limit requires the access control enterprise feature; clearing does not", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "free", maxApiKeyLifetimeDays: 30 })
			.where(eq(tables.organization.id, "test-org-id"));

		const denied = await request("/orgs/test-org-id", "PATCH", {
			maxApiKeyLifetimeDays: 60,
		});
		expect(denied.status).toBe(403);

		const cleared = await request("/orgs/test-org-id", "PATCH", {
			maxApiKeyLifetimeDays: null,
		});
		expect(cleared.status).toBe(200);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(org?.maxApiKeyLifetimeDays).toBeNull();
	});

	test("rejects out-of-range limits", async () => {
		for (const value of [0, 3651, 1.5]) {
			const res = await request("/orgs/test-org-id", "PATCH", {
				maxApiKeyLifetimeDays: value,
			});
			expect(res.status).toBe(400);
		}
	});

	test("admins set the limit, it is returned, and the change is audit-logged", async () => {
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, "test-user-org-id"));

		const res = await request("/orgs/test-org-id", "PATCH", {
			maxApiKeyLifetimeDays: 30,
		});
		expect(res.status).toBe(200);
		expect((await res.json()).organization.maxApiKeyLifetimeDays).toBe(30);

		const logs = await db.query.auditLog.findMany({
			where: { organizationId: { eq: "test-org-id" } },
		});
		const entry = logs.find(
			(log) => log.action === "organization.api_key_lifetime.update",
		);
		expect(entry?.metadata).toEqual({
			changes: { maxApiKeyLifetimeDays: { old: null, new: 30 } },
		});
		expect(logs.some((log) => log.action === "organization.update")).toBe(
			false,
		);
	});

	test("dashboard create defaults the expiry to the maximum and rejects a later one", async () => {
		await setPolicy(30);

		const defaulted = await request("/keys/api", "POST", {
			description: "Defaulted",
			projectId: "test-project-id",
		});
		expect(defaulted.status).toBe(200);
		expectNear((await defaulted.json()).apiKey.expiresAt, inDays(30));

		const tooLong = await request("/keys/api", "POST", {
			description: "Too long",
			projectId: "test-project-id",
			expiresAt: inDays(31).toISOString(),
		});
		expect(tooLong.status).toBe(400);
		expect((await tooLong.json()).message).toContain("within 30 days");

		const shorter = await request("/keys/api", "POST", {
			description: "Shorter",
			projectId: "test-project-id",
			expiresAt: inDays(7).toISOString(),
		});
		expect(shorter.status).toBe(200);
		expectNear((await shorter.json()).apiKey.expiresAt, inDays(7));
	});

	test("dashboard update cannot remove or extend the expiry past the maximum", async () => {
		await setPolicy(30);
		await db
			.update(tables.apiKey)
			.set({ expiresAt: inDays(10) })
			.where(eq(tables.apiKey.id, "legacy-key-id"));

		for (const expiresAt of [null, inDays(31).toISOString()]) {
			const res = await request("/keys/api/legacy-key-id", "PATCH", {
				expiresAt,
			});
			expect(res.status).toBe(400);
		}
		expectNear((await readKey("legacy-key-id"))?.expiresAt, inDays(10));

		const ok = await request("/keys/api/legacy-key-id", "PATCH", {
			expiresAt: inDays(20).toISOString(),
		});
		expect(ok.status).toBe(200);
		expectNear((await readKey("legacy-key-id"))?.expiresAt, inDays(20));
	});

	test("existing keys are left untouched but flagged and counted", async () => {
		await setPolicy(30);

		// Non-expiry edits still work on a non-compliant key.
		const renamed = await request("/keys/api/legacy-key-id", "PATCH", {
			description: "Renamed",
		});
		expect(renamed.status).toBe(200);
		const key = await readKey("legacy-key-id");
		expect(key?.status).toBe("active");
		expect(key?.expiresAt).toBeNull();

		const list = await request("/keys/api?organizationId=test-org-id", "GET");
		expect(list.status).toBe(200);
		const listed = (await list.json()).apiKeys.find(
			(apiKey: { id: string }) => apiKey.id === "legacy-key-id",
		);
		expect(listed.exceedsMaxLifetime).toBe(true);

		const compliance = await request(
			"/orgs/test-org-id/api-key-lifetime",
			"GET",
		);
		expect(compliance.status).toBe(200);
		expect(await compliance.json()).toEqual({
			maxApiKeyLifetimeDays: 30,
			nonCompliantKeyCount: 1,
		});

		await request("/keys/api/legacy-key-id", "PATCH", {
			expiresAt: inDays(5).toISOString(),
		});
		const after = await request("/orgs/test-org-id/api-key-lifetime", "GET");
		expect((await after.json()).nonCompliantKeyCount).toBe(0);
	});

	test("reactivation requires a compliant expiry", async () => {
		await setPolicy(30);
		await db
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(eq(tables.apiKey.id, "legacy-key-id"));

		const rejected = await request("/keys/api/legacy-key-id", "PATCH", {
			status: "active",
		});
		expect(rejected.status).toBe(400);
		expect((await rejected.json()).message).toContain(
			"to reactivate this API key",
		);

		const bulk = await request("/keys/api/bulk", "POST", {
			action: "reactivate",
			ids: ["legacy-key-id"],
		});
		expect(bulk.status).toBe(200);
		expect((await bulk.json()).failed).toEqual([
			expect.objectContaining({
				id: "legacy-key-id",
				reason: "lifetime_policy",
			}),
		]);

		const reactivated = await request("/keys/api/legacy-key-id", "PATCH", {
			status: "active",
			expiresAt: inDays(14).toISOString(),
		});
		expect(reactivated.status).toBe(200);
		expect((await readKey("legacy-key-id"))?.status).toBe("active");
	});

	test("a key with a compliant expiry reactivates without a new one", async () => {
		await setPolicy(30);
		await db
			.update(tables.apiKey)
			.set({ status: "inactive", expiresAt: inDays(12) })
			.where(eq(tables.apiKey.id, "legacy-key-id"));

		const dashboard = await request("/keys/api/legacy-key-id", "PATCH", {
			status: "active",
		});
		expect(dashboard.status).toBe(200);
		expect((await readKey("legacy-key-id"))?.status).toBe("active");

		await db
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(eq(tables.apiKey.id, "legacy-key-id"));
		const master = await masterRequest(
			"/v1/master/keys/legacy-key-id",
			"PATCH",
			{ status: "active" },
		);
		expect(master.status).toBe(200);
		expect((await readKey("legacy-key-id"))?.status).toBe("active");
	});

	test("roll keeps the existing expiry", async () => {
		await setPolicy(30);

		const res = await request("/keys/api/legacy-key-id/roll", "POST");
		expect(res.status).toBe(200);
		expect((await readKey("legacy-key-id"))?.expiresAt).toBeNull();
	});

	test("master API create defaults the expiry and reactivation is enforced", async () => {
		await setPolicy(30);

		const created = await masterRequest("/v1/master/keys", "POST", {
			projectId: "test-project-id",
			description: "Master Created",
		});
		expect(created.status).toBe(201);
		const { apiKey } = await created.json();
		expectNear((await readKey(apiKey.id))?.expiresAt, inDays(30));

		await db
			.update(tables.apiKey)
			.set({ status: "inactive" })
			.where(eq(tables.apiKey.id, "legacy-key-id"));
		const reactivate = await masterRequest(
			"/v1/master/keys/legacy-key-id",
			"PATCH",
			{ status: "active" },
		);
		expect(reactivate.status).toBe(400);
		expect((await readKey("legacy-key-id"))?.status).toBe("inactive");
	});
});
