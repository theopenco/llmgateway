import { randomUUID } from "node:crypto";

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import {
	getEmailChangeRateLimitKeys,
	getEmailChangeProofRateLimitKeys,
} from "@/lib/email-change.js";
import { fakeResendContacts } from "@/testing-resend.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { cdb, db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("user passkey deletion", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();

		// Insert two passkeys for the test user
		await db.insert(tables.passkey).values([
			{
				id: "passkey-1",
				publicKey: "pk-1",
				userId: "test-user-id",
				credentialID: "cred-1",
				counter: 0,
			},
			{
				id: "passkey-2",
				publicKey: "pk-2",
				userId: "test-user-id",
				credentialID: "cred-2",
				counter: 0,
			},
		]);
	});

	afterEach(async () => {
		await db.delete(tables.passkey);
		await deleteAll();
	});

	it("DELETE /me/passkeys/:id should only delete the specified passkey", async () => {
		// Delete passkey-1
		const res = await app.request("/user/me/passkeys/passkey-1", {
			method: "DELETE",
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.message).toBe("Passkey deleted successfully");

		// Verify passkey-1 is gone
		const deletedPasskey = await db.query.passkey.findFirst({
			where: {
				id: {
					eq: "passkey-1",
				},
			},
		});
		expect(deletedPasskey).toBeUndefined();

		// Verify passkey-2 still exists
		const remainingPasskey = await db.query.passkey.findFirst({
			where: {
				id: {
					eq: "passkey-2",
				},
			},
		});
		expect(remainingPasskey).toBeDefined();
		expect(remainingPasskey!.id).toBe("passkey-2");
	});

	it("DELETE /me/passkeys/:id should not delete passkeys belonging to other users", async () => {
		// Create another user and their passkey
		await db.insert(tables.user).values({
			id: "other-user-id",
			name: "Other User",
			email: "other@example.com",
			emailVerified: true,
		});

		await db.insert(tables.passkey).values({
			id: "passkey-other",
			publicKey: "pk-other",
			userId: "other-user-id",
			credentialID: "cred-other",
			counter: 0,
		});

		// Attempt to delete the other user's passkey as the test user
		const res = await app.request("/user/me/passkeys/passkey-other", {
			method: "DELETE",
			headers: {
				Cookie: token,
			},
		});

		// The request completes (no row matched both conditions)
		expect(res.status).toBe(200);

		// The other user's passkey should still exist
		const otherPasskey = await db.query.passkey.findFirst({
			where: {
				id: {
					eq: "passkey-other",
				},
			},
		});
		expect(otherPasskey).toBeDefined();
		expect(otherPasskey!.userId).toBe("other-user-id");

		// Clean up
		await db
			.delete(tables.passkey)
			.where(eq(tables.passkey.id, "passkey-other"));
		await db.delete(tables.user).where(eq(tables.user.id, "other-user-id"));
	});

	it("DELETE /me/passkeys/:id should require authentication", async () => {
		const res = await app.request("/user/me/passkeys/passkey-1", {
			method: "DELETE",
		});
		expect(res.status).toBe(401);
	});
});

describe("user account deletion", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	it("DELETE /user/me should delete the user and clear the session cookie", async () => {
		const res = await app.request("/user/me", {
			method: "DELETE",
			headers: {
				Cookie: token,
			},
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.message).toBe("Account deleted successfully");

		const deletedUser = await db.query.user.findFirst({
			where: {
				id: {
					eq: "test-user-id",
				},
			},
		});
		expect(deletedUser).toBeUndefined();

		const setCookies = res.headers.getSetCookie();
		const sessionCookie = setCookies.find((cookie) =>
			cookie.includes("session_token="),
		);
		expect(sessionCookie).toBeDefined();
		// Cleared cookies are set to an empty value with an immediate expiry.
		expect(sessionCookie).toMatch(/session_token=;|Max-Age=0/);
	});

	it("DELETE /user/me evicts cached lookups of the user's API keys", async () => {
		await db.insert(tables.organization).values({
			id: "deleted-user-org",
			name: "Shared Org",
			billingEmail: "shared@example.com",
		});
		await db.insert(tables.project).values({
			id: "deleted-user-project",
			name: "Project",
			organizationId: "deleted-user-org",
		});
		// Fresh per run: the cached lookup outlives deleteAll() in Redis.
		const stored = hashApiKeyForStorage(`deleted-user-token-${randomUUID()}`);
		await db.insert(tables.apiKey).values({
			id: "deleted-user-key",
			...stored,
			projectId: "deleted-user-project",
			description: "Key",
			createdBy: "test-user-id",
		});
		const readCached = async () =>
			await cdb
				.select()
				.from(tables.apiKey)
				.where(eq(tables.apiKey.tokenHash, stored.tokenHash))
				.limit(1);
		expect(await readCached()).toHaveLength(1);

		const res = await app.request("/user/me", {
			method: "DELETE",
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);

		expect(await readCached()).toHaveLength(0);
	});

	it("DELETE /user/me should require authentication", async () => {
		const res = await app.request("/user/me", {
			method: "DELETE",
		});
		expect(res.status).toBe(401);
	});

	describe("mailing list", () => {
		const subscriber = { unsubscribed: false, topics: {}, segments: [] };
		let list: ReturnType<typeof fakeResendContacts>;

		beforeEach(() => {
			vi.stubEnv("RESEND_API_KEY", "test-resend-key");
			list = fakeResendContacts(globalThis.fetch);
			list.contacts.set("admin@example.com", subscriber);
			vi.spyOn(globalThis, "fetch").mockImplementation(list.fetch);
		});

		afterEach(() => {
			vi.mocked(globalThis.fetch).mockRestore();
			vi.unstubAllEnvs();
		});

		function deleteAccount() {
			return app.request("/user/me", {
				method: "DELETE",
				headers: { Cookie: token },
			});
		}

		it("removes the contact of a deleted account", async () => {
			expect((await deleteAccount()).status).toBe(200);
			expect(list.contacts.size).toBe(0);
		});

		it("leaves the contact at an address the account never verified", async () => {
			await db
				.update(tables.user)
				.set({ emailVerified: false })
				.where(eq(tables.user.id, "test-user-id"));

			expect((await deleteAccount()).status).toBe(200);
			expect(Object.fromEntries(list.contacts)).toEqual({
				"admin@example.com": subscriber,
			});
		});

		it("removes the contact once a rate-limited list answers again", async () => {
			list.failure = "rate-limited";
			list.failures = 1;

			expect((await deleteAccount()).status).toBe(200);
			expect(list.contacts.size).toBe(0);
		});

		it("deletes the account while the list is down", async () => {
			list.failure = "down";

			expect((await deleteAccount()).status).toBe(200);
			expect(
				await db.query.user.findFirst({ where: { id: "test-user-id" } }),
			).toBeUndefined();
		});
	});
});

describe("mailing list profile sync", () => {
	let token: string;
	let list: ReturnType<typeof fakeResendContacts>;

	beforeEach(async () => {
		token = await createTestUser();
		vi.stubEnv("RESEND_API_KEY", "test-resend-key");
		list = fakeResendContacts(globalThis.fetch);
		vi.spyOn(globalThis, "fetch").mockImplementation(list.fetch);
	});

	afterEach(async () => {
		vi.mocked(globalThis.fetch).mockRestore();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	function send(method: string, path: string, body: unknown) {
		return app.request(path, {
			method,
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	function rename() {
		return send("PATCH", "/user/me", { name: "Ada Lovelace King" });
	}

	function finishOnboarding() {
		return send("POST", "/user/me/complete-onboarding", {});
	}

	function join() {
		list.contacts.set("admin@example.com", {
			unsubscribed: false,
			topics: {},
			segments: [],
		});
	}

	it("sends a member's new name to their contact", async () => {
		join();

		expect((await rename()).status).toBe(200);
		expect(list.updated).toEqual([
			{
				email: "admin@example.com",
				body: { first_name: "Ada", last_name: "Lovelace King" },
			},
		]);
	});

	it("records a member's finished onboarding on their contact", async () => {
		join();

		expect((await finishOnboarding()).status).toBe(200);
		expect(list.updated).toEqual([
			{
				email: "admin@example.com",
				body: { properties: { onboarding_completed: "true" } },
			},
		]);
	});

	it("leaves the contact at an address the account never verified", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));
		join();

		expect((await rename()).status).toBe(200);
		expect((await finishOnboarding()).status).toBe(200);
		expect(list.updated).toEqual([]);
	});

	it.each([
		["a user who is not a contact", () => undefined],
		[
			"a down list",
			() => {
				join();
				list.failure = "down";
			},
		],
		[
			"a rate-limited list",
			() => {
				join();
				list.failure = "rate-limited";
			},
		],
	])("a name change and onboarding still work for %s", async (_, arrange) => {
		arrange();

		expect((await rename()).status).toBe(200);
		expect((await finishOnboarding()).status).toBe(200);
		expect(list.updated).toEqual([]);
		expect(list.contacts.size).toBe(list.failure ? 1 : 0);
	});
});

describe("user accounts and email editability", () => {
	let token: string;
	const emailRateLimitKeys = [
		...getEmailChangeProofRateLimitKeys("test-user-id", new Headers()),
		...getEmailChangeRateLimitKeys("test-user-id", "changed@example.com"),
		...getEmailChangeRateLimitKeys("test-user-id", "mixed.case@example.com"),
	];

	beforeEach(async () => {
		await redisClient.del(...emailRateLimitKeys);
		token = await createTestUser();
	});

	afterEach(async () => {
		await redisClient.del(...emailRateLimitKeys);
		await db.delete(tables.passkey);
		await db.delete(tables.ssoProvider);
		await deleteAll();
	});

	it("GET /user/me should return accounts array with provider info", async () => {
		const res = await app.request("/user/me", {
			method: "GET",
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.accounts).toBeDefined();
		expect(Array.isArray(json.user.accounts)).toBe(true);
		expect(json.user.accounts).toContainEqual({ providerId: "credential" });
		expect(json.enterpriseLicense).toEqual({
			status: "development",
			enterpriseEnabled: true,
			whiteLabelEnabled: true,
			kind: "white_label",
			organizationId: null,
			expiresAt: null,
			graceEndsAt: null,
		});
	});

	it("GET /user/me should return isSsoUser false for a non-SSO user", async () => {
		const res = await app.request("/user/me", {
			method: "GET",
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.isSsoUser).toBe(false);
	});

	it("GET /user/me should return isSsoUser true when an account matches an SSO connection", async () => {
		await db.insert(tables.ssoProvider).values({
			id: "sso-provider-test",
			issuer: "https://idp.example.com",
			domain: "example.com",
			providerId: "acme-okta",
		});
		await db.insert(tables.account).values({
			id: "sso-account-id",
			providerId: "acme-okta",
			accountId: "acme-okta-123",
			userId: "test-user-id",
		});

		const res = await app.request("/user/me", {
			method: "GET",
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.isSsoUser).toBe(true);
	});

	it("GET /user/me should return hasPasskeys false when no passkeys exist", async () => {
		const res = await app.request("/user/me", {
			method: "GET",
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.hasPasskeys).toBe(false);
	});

	it("GET /user/me should return hasPasskeys true when passkeys exist", async () => {
		await db.insert(tables.passkey).values({
			id: "passkey-test",
			publicKey: "pk-test",
			userId: "test-user-id",
			credentialID: "cred-test",
			counter: 0,
		});

		const res = await app.request("/user/me", {
			method: "GET",
			headers: { Cookie: token },
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.hasPasskeys).toBe(true);
	});

	it("PATCH /user/me should allow email change for credential users", async () => {
		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: "Updated Name" }),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.name).toBe("Updated Name");
		expect(json.user.accounts).toBeDefined();
		expect(json.user.hasPasskeys).toBeDefined();
	});

	it("PATCH /user/me should block email change for social-only users", async () => {
		// Replace the credential account with a social one
		await db
			.delete(tables.account)
			.where(eq(tables.account.id, "test-account-id"));
		await db.insert(tables.account).values({
			id: "social-account-id",
			providerId: "github",
			accountId: "github-123",
			userId: "test-user-id",
		});

		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ email: "new@example.com" }),
		});

		expect(res.status).toBe(400);
	});

	it("PATCH /user/me should allow name change for social-only users", async () => {
		// Replace the credential account with a social one
		await db
			.delete(tables.account)
			.where(eq(tables.account.id, "test-account-id"));
		await db.insert(tables.account).values({
			id: "social-account-id",
			providerId: "github",
			accountId: "github-123",
			userId: "test-user-id",
		});

		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: "New Name" }),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.name).toBe("New Name");
	});

	it("PATCH /user/me should allow email change for users with both credential and social accounts", async () => {
		// Add a social account alongside the existing credential account
		await db.insert(tables.account).values({
			id: "social-account-id",
			providerId: "github",
			accountId: "github-123",
			userId: "test-user-id",
		});

		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: "Updated Name" }),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.accounts).toHaveLength(2);
	});

	it("PATCH /user/me should preserve the current identity until email confirmation", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "changed@example.com");
		try {
			const res = await app.request("/user/me", {
				method: "PATCH",
				headers: {
					Cookie: token,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					email: "changed@example.com",
					currentPassword: "admin@example.com1A",
				}),
			});

			expect(res.status).toBe(200);
			const json = await res.json();
			expect(json.user.email).toBe("admin@example.com");
			expect(json.user.emailVerified).toBe(true);
			expect(json.user.isAdmin).toBe(false);

			const stored = await db.query.user.findFirst({
				where: { id: { eq: "test-user-id" } },
			});
			expect(stored!.emailVerified).toBe(true);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("PATCH /user/me should keep emailVerified when the email is unchanged", async () => {
		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ email: "admin@example.com", name: "Same Email" }),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.emailVerified).toBe(true);
	});

	it("PATCH /user/me should store a pending email lowercased", async () => {
		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				email: "Mixed.Case@Example.COM",
				currentPassword: "admin@example.com1A",
			}),
		});

		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.user.email).toBe("admin@example.com");
		const pending = await db.query.verification.findFirst({
			where: { id: "email-change:test-user-id" },
		});
		expect(JSON.parse(pending!.value).newEmail).toBe("mixed.case@example.com");
		expect(json.user.emailVerified).toBe(true);
	});

	it("PATCH /user/me should not take a case variant of another account's email", async () => {
		await db.insert(tables.user).values({
			id: "taken-user-id",
			name: "Taken",
			email: "taken@example.com",
			emailVerified: true,
		});

		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				email: "TAKEN@example.com",
				currentPassword: "admin@example.com1A",
			}),
		});

		// The same answer as for a free address, so it does not tell.
		expect(res.status).toBe(200);
		expect(await db.query.verification.findMany()).toEqual([]);

		const stored = await db.query.user.findFirst({
			where: { id: { eq: "test-user-id" } },
		});
		expect(stored!.email).toBe("admin@example.com");

		await db.delete(tables.user).where(eq(tables.user.id, "taken-user-id"));
	});

	it("PATCH /user/me should not take an email already used by another account", async () => {
		await db.insert(tables.user).values({
			id: "taken-user-id",
			name: "Taken",
			email: "taken@example.com",
			emailVerified: true,
		});

		const res = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				Cookie: token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				email: "taken@example.com",
				currentPassword: "admin@example.com1A",
			}),
		});

		// The same answer as for a free address, so it does not tell.
		expect(res.status).toBe(200);
		expect(await db.query.verification.findMany()).toEqual([]);

		const stored = await db.query.user.findFirst({
			where: { id: { eq: "test-user-id" } },
		});
		expect(stored!.email).toBe("admin@example.com");

		await db.delete(tables.user).where(eq(tables.user.id, "taken-user-id"));
	});
});
