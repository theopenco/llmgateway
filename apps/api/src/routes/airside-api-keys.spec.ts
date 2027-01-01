import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	listAirsideKeys,
	MAX_AIRSIDE_API_KEYS,
} from "@/lib/airside-api-keys.js";
import {
	seedAirsideCompany,
	seedAirsideKey,
	type SeededCompany,
} from "@/testing-airside.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

const USER_ID = "test-user-id";
const OTHER_ID = "other-owner-id";

let cookie: string;
let own: SeededCompany;

async function call(method: string, path: string, body?: unknown) {
	return await app.request(`/airside${path}`, {
		method,
		headers: { Cookie: cookie, "Content-Type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

const keysOf = (company: { id: string }) => `/companies/${company.id}/api-keys`;
const NEW_KEY = { name: "Price sync", access: "read_write" };

async function setRole(role: "owner" | "member") {
	await db
		.update(tables.providerCompanyMember)
		.set({ role })
		.where(eq(tables.providerCompanyMember.userId, USER_ID));
}

beforeEach(async () => {
	cookie = await createTestUser();
	await db.insert(tables.user).values({
		id: OTHER_ID,
		name: "Other Owner",
		email: "other@example.com",
		emailVerified: true,
	});
	own = await seedAirsideCompany({ ownerId: USER_ID, providerId: "mistral" });
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await deleteAll();
});

describe("Airside API keys in the console", () => {
	it("shows a new key once and stores only its hash", async () => {
		const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
		const created = await call("POST", keysOf(own), { ...NEW_KEY, expiresAt });
		expect(created.status).toBe(201);
		expect(created.headers.get("cache-control")).toBe("no-store");
		const { id, token } = await created.json();
		expect(token).toMatch(/^llmgair_[0-9A-Za-z]{40}$/);

		const row = await db.query.providerCompanyApiKey.findFirst({
			where: { id: { eq: id } },
		});
		expect(row?.tokenHash).toBe(getApiKeyFingerprint(token));
		expect(JSON.stringify(row).includes(token)).toBe(false);

		const listed = await call("GET", keysOf(own));
		const text = await listed.text();
		expect(text.includes(token)).toBe(false);
		expect(text.includes(row!.tokenHash)).toBe(false);
		expect(JSON.parse(text)).toMatchObject({
			limit: MAX_AIRSIDE_API_KEYS,
			apiKeys: [
				{
					id,
					name: "Price sync",
					access: "read_write",
					status: "active",
					expiresAt,
					lastUsedAt: null,
					createdByEmail: "admin@example.com",
				},
			],
		});
	});

	it("revokes a key for good", async () => {
		const { id, token } = await seedAirsideKey(own);
		const use = () =>
			app.request("/v1/airside/key", {
				headers: { Authorization: `Bearer ${token}` },
			});
		expect((await use()).status).toBe(200);
		expect((await call("DELETE", `${keysOf(own)}/${id}`)).status).toBe(200);
		expect((await use()).status).toBe(401);
		expect((await call("DELETE", `${keysOf(own)}/${id}`)).status).toBe(404);
		const { apiKeys } = await (await call("GET", keysOf(own))).json();
		expect(apiKeys).toEqual([
			expect.objectContaining({
				id,
				name: "read_write key",
				status: "revoked",
				revokedAt: expect.any(String),
			}),
		]);
		expect(JSON.stringify(apiKeys)).not.toContain(token);
	});

	it("is for owners only", async () => {
		const { id } = await seedAirsideKey(own);
		await setRole("member");
		expect((await call("GET", keysOf(own))).status).toBe(403);
		expect((await call("POST", keysOf(own), NEW_KEY)).status).toBe(403);
		expect((await call("DELETE", `${keysOf(own)}/${id}`)).status).toBe(403);
	});

	it("hides other companies and their keys", async () => {
		const other = await seedAirsideCompany({
			ownerId: OTHER_ID,
			providerId: "groq",
		});
		const { id } = await seedAirsideKey(other);
		expect((await call("GET", keysOf(other))).status).toBe(404);
		expect((await call("POST", keysOf(other), NEW_KEY)).status).toBe(404);
		expect((await call("DELETE", `${keysOf(other)}/${id}`)).status).toBe(404);
		// Through the caller's own company, too.
		expect((await call("DELETE", `${keysOf(own)}/${id}`)).status).toBe(404);
	});

	it("holds a company to its limit, also under parallel requests", async () => {
		await Promise.all(
			Array.from({ length: MAX_AIRSIDE_API_KEYS - 1 }, () =>
				seedAirsideKey(own),
			),
		);
		// An expired key takes no place.
		await seedAirsideKey(own, "read", new Date(Date.now() - 1000));
		const answers = await Promise.all(
			[1, 2, 3].map(() => call("POST", keysOf(own), NEW_KEY)),
		);
		expect(answers.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
	});

	it("creates no key for somebody who stops being an owner meanwhile", async () => {
		await setRole("member");
		await expect(seedAirsideKey(own)).rejects.toThrow(/owners/);
		expect(await db.query.providerCompanyApiKey.findMany()).toEqual([]);
	});

	it("needs an approved provider and a future expiry", async () => {
		const past = await call("POST", keysOf(own), {
			...NEW_KEY,
			expiresAt: "2020-01-01T00:00:00.000Z",
		});
		expect(past.status).toBe(400);
		await db
			.update(tables.providerClaim)
			.set({ status: "pending" })
			.where(eq(tables.providerClaim.id, own.claimId));
		expect((await call("POST", keysOf(own), NEW_KEY)).status).toBe(409);
	});

	it("marks a key whose creator is no longer an owner", async () => {
		await seedAirsideKey(own);
		await db.insert(tables.providerCompanyMember).values({
			providerCompanyId: own.id,
			userId: OTHER_ID,
			role: "owner",
		});
		await db
			.update(tables.providerCompanyApiKey)
			.set({ createdBy: null })
			.where(eq(tables.providerCompanyApiKey.providerCompanyId, own.id));
		const { apiKeys } = await (await call("GET", keysOf(own))).json();
		expect(apiKeys[0]).toMatchObject({ status: "blocked" });
	});
});

describe("Airside API activity for our admins", () => {
	it.each([{ status: "deactivated" as const }, { emailVerified: false }])(
		"shows a key as blocked while its creator has %j",
		async (change) => {
			await seedAirsideKey(own);
			expect((await listAirsideKeys(own.id))[0].status).toBe("active");
			await db
				.update(tables.user)
				.set(change)
				.where(eq(tables.user.id, USER_ID));
			expect((await listAirsideKeys(own.id))[0].status).toBe("blocked");
		},
	);

	const activity = async () =>
		await app.request(`/admin/airside/companies/${own.id}/api-activity`, {
			headers: { Cookie: cookie },
		});

	it("is closed to carriers and to support, who may not see our margin", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "");
		expect((await activity()).status).toBe(403);
		vi.stubEnv("ADMIN_SUPPORT_EMAILS", "admin@example.com");
		expect((await activity()).status).toBe(403);
	});

	it("lists every key, revoked ones included, without its token", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		const { id, token } = await seedAirsideKey(own);
		await call("DELETE", `${keysOf(own)}/${id}`);
		const res = await activity();
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(JSON.parse(text).apiKeys).toMatchObject([{ id, status: "revoked" }]);
		expect(text.includes(token)).toBe(false);
	});
});
