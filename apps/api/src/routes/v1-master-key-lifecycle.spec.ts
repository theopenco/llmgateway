import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import {
	redisClient,
	swrMirrorKey,
	swrWrap,
	waitForSwrMirrorWrites,
} from "@llmgateway/cache";
import { db, eq, getTableName, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => {
	const offsetMs = days * DAY_MS;
	return new Date(Date.now() + offsetMs);
};

describe("v1/master key expiry and rotation", () => {
	let masterToken: string;

	beforeEach(async () => {
		await createTestUser();

		await db.insert(tables.organization).values([
			{
				id: "test-org-id",
				name: "Test Organization",
				billingEmail: "test@example.com",
				plan: "enterprise",
			},
			{
				id: "other-org-id",
				name: "Other Organization",
				billingEmail: "other@example.com",
				plan: "enterprise",
			},
		]);
		await db.insert(tables.userOrganization).values({
			id: "test-user-org-id",
			userId: "test-user-id",
			organizationId: "test-org-id",
			role: "owner",
		});
		await db.insert(tables.project).values([
			{
				id: "test-project-id",
				name: "Test Project",
				organizationId: "test-org-id",
			},
			{
				id: "other-project-id",
				name: "Other Project",
				organizationId: "other-org-id",
			},
		]);
		await db.insert(tables.apiKey).values([
			{
				id: "test-api-key-id",
				...hashApiKeyForStorage("test-key-token"),
				projectId: "test-project-id",
				description: "Test API Key",
				createdBy: "test-user-id",
			},
			{
				id: "other-api-key-id",
				...hashApiKeyForStorage("other-key-token"),
				projectId: "other-project-id",
				description: "Other Org Key",
				createdBy: "test-user-id",
			},
		]);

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

	test.each(["PATCH", "DELETE"])(
		"master %s immediately unlinks personal bot keys",
		async (method) => {
			const [bot] = await db
				.insert(tables.channelBot)
				.values({
					platform: "slack",
					teamId: "T1",
					channelId: "C1",
					ownerId: "test-user-id",
					label: "Test",
					encryptedWebhook: "unused",
				})
				.returning();
			await db.insert(tables.channelBotLink).values({
				botId: bot.id,
				actorId: "actor",
				userId: "test-user-id",
				apiKeyId: "test-api-key-id",
				encryptedToken: "unused",
			});
			const path = "/v1/master/keys/test-api-key-id";
			const result = await masterRequest(
				path,
				method,
				method === "PATCH" ? { status: "inactive" } : undefined,
			);
			expect(result.status).toBe(200);
			if (method === "PATCH") {
				expect(
					await db.query.channelBotLink.findFirst({ where: { botId: bot.id } }),
				).toBeUndefined();
				await db.insert(tables.channelBotLink).values({
					botId: bot.id,
					actorId: "legacy",
					userId: "test-user-id",
					apiKeyId: "test-api-key-id",
					encryptedToken: "stale",
				});
				expect(
					(await masterRequest(path, "PATCH", { status: "active" })).status,
				).toBe(200);
			}
			expect(
				await db.query.channelBotLink.findFirst({ where: { botId: bot.id } }),
			).toBeUndefined();
		},
	);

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

	test("POST /keys accepts expiresAt and returns it", async () => {
		const expiresAt = inDays(5).toISOString();
		const res = await masterRequest("/v1/master/keys", "POST", {
			projectId: "test-project-id",
			description: "Expiring",
			expiresAt,
		});
		expect(res.status).toBe(201);
		const { apiKey } = await res.json();
		expect(apiKey.expiresAt).toBe(expiresAt);

		const fetched = await masterRequest(`/v1/master/keys/${apiKey.id}`, "GET");
		expect((await fetched.json()).apiKey.expiresAt).toBe(expiresAt);

		const past = await masterRequest("/v1/master/keys", "POST", {
			projectId: "test-project-id",
			description: "Past",
			expiresAt: inDays(-1).toISOString(),
		});
		expect(past.status).toBe(400);
	});

	test("POST /keys enforces the organization maximum lifetime", async () => {
		await setPolicy(30);

		const tooLong = await masterRequest("/v1/master/keys", "POST", {
			projectId: "test-project-id",
			description: "Too long",
			expiresAt: inDays(31).toISOString(),
		});
		expect(tooLong.status).toBe(400);

		const defaulted = await masterRequest("/v1/master/keys", "POST", {
			projectId: "test-project-id",
			description: "Defaulted",
			expiresAt: null,
		});
		expect(defaulted.status).toBe(201);
		expectNear((await defaulted.json()).apiKey.expiresAt, inDays(30));
	});

	test("PATCH /keys/{id} sets and clears expiresAt without a policy", async () => {
		const expiresAt = inDays(3).toISOString();
		const set = await masterRequest(
			"/v1/master/keys/test-api-key-id",
			"PATCH",
			{ expiresAt },
		);
		expect(set.status).toBe(200);
		expect((await set.json()).apiKey.expiresAt).toBe(expiresAt);

		const audit = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: "test-org-id" },
				action: { eq: "api_key.update_status" },
			},
		});
		expect(audit?.metadata).toMatchObject({
			changes: { expiresAt: { old: null, new: expiresAt } },
		});

		const cleared = await masterRequest(
			"/v1/master/keys/test-api-key-id",
			"PATCH",
			{ expiresAt: null },
		);
		expect(cleared.status).toBe(200);
		expect((await cleared.json()).apiKey.expiresAt).toBeNull();
	});

	test("PATCH /keys/{id} cannot clear or extend expiry past the organization maximum", async () => {
		await setPolicy(30);

		for (const expiresAt of [null, inDays(31).toISOString()]) {
			const res = await masterRequest(
				"/v1/master/keys/test-api-key-id",
				"PATCH",
				{ expiresAt },
			);
			expect(res.status).toBe(400);
		}

		const ok = await masterRequest("/v1/master/keys/test-api-key-id", "PATCH", {
			expiresAt: inDays(10).toISOString(),
		});
		expect(ok.status).toBe(200);
		expectNear((await readKey("test-api-key-id"))?.expiresAt, inDays(10));
	});

	test("PATCH /keys/{id} reactivates an expired key only with a compliant expiry", async () => {
		await setPolicy(30);
		await db
			.update(tables.apiKey)
			.set({ status: "inactive", expiresAt: inDays(-1) })
			.where(eq(tables.apiKey.id, "test-api-key-id"));

		const rejected = await masterRequest(
			"/v1/master/keys/test-api-key-id",
			"PATCH",
			{ status: "active" },
		);
		expect(rejected.status).toBe(400);

		const reactivated = await masterRequest(
			"/v1/master/keys/test-api-key-id",
			"PATCH",
			{ status: "active", expiresAt: inDays(7).toISOString() },
		);
		expect(reactivated.status).toBe(200);
		const key = await readKey("test-api-key-id");
		expect(key?.status).toBe("active");
		expectNear(key?.expiresAt, inDays(7));
	});

	test("POST /keys/{id}/roll returns a new secret once and keeps metadata", async () => {
		const expiresAt = inDays(9);
		await db
			.update(tables.apiKey)
			.set({ usage: "12.34", usageLimit: "100", expiresAt })
			.where(eq(tables.apiKey.id, "test-api-key-id"));

		const res = await masterRequest(
			"/v1/master/keys/test-api-key-id/roll",
			"POST",
		);
		expect(res.status).toBe(200);
		const { apiKey } = await res.json();
		expect(typeof apiKey.token).toBe("string");
		expect(apiKey.token).not.toBe("test-key-token");
		expect(apiKey.id).toBe("test-api-key-id");
		expect(apiKey.expiresAt).toBe(expiresAt.toISOString());
		expect(apiKey.usage).toBe("12.34");
		expect(apiKey.usageLimit).toBe("100");
		expect(apiKey.tokenHash).toBeUndefined();

		const stored = await readKey("test-api-key-id");
		expect(stored?.tokenHash).toBe(getApiKeyFingerprint(apiKey.token));
		expect(stored?.description).toBe("Test API Key");

		const audit = await db.query.auditLog.findFirst({
			where: {
				organizationId: { eq: "test-org-id" },
				action: { eq: "api_key.roll" },
			},
		});
		expect(audit?.resourceId).toBe("test-api-key-id");
		expect(audit?.userId).toBe("test-user-id");

		const fetched = await masterRequest(
			"/v1/master/keys/test-api-key-id",
			"GET",
		);
		expect((await fetched.json()).apiKey.token).toBeUndefined();
	});

	test("POST /keys/{id}/roll invalidates the gateway api_key cache", async () => {
		const swrCacheKey = "apiKey:token:master-roll-fingerprint";
		await swrWrap(swrCacheKey, [getTableName(tables.apiKey)], async () => ({
			token: "test-key-token",
		}));
		await waitForSwrMirrorWrites();
		expect(await redisClient.get(swrMirrorKey(swrCacheKey))).not.toBeNull();

		const res = await masterRequest(
			"/v1/master/keys/test-api-key-id/roll",
			"POST",
		);
		expect(res.status).toBe(200);
		expect(await redisClient.get(swrMirrorKey(swrCacheKey))).toBeNull();
	});

	test("POST /keys/{id}/roll is scoped to the master key's organization", async () => {
		const res = await masterRequest(
			"/v1/master/keys/other-api-key-id/roll",
			"POST",
		);
		expect(res.status).toBe(404);
		expect((await readKey("other-api-key-id"))?.tokenHash).toBe(
			getApiKeyFingerprint("other-key-token"),
		);
	});

	test("POST /keys/{id}/roll rejects the playground key", async () => {
		await db
			.update(tables.apiKey)
			.set({ kind: "playground" })
			.where(eq(tables.apiKey.id, "test-api-key-id"));

		const res = await masterRequest(
			"/v1/master/keys/test-api-key-id/roll",
			"POST",
		);
		expect(res.status).toBe(403);
	});
});
