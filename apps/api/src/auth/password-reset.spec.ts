import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	getPasswordResetRecipientRateLimitKey,
	PASSWORD_RESET_EMAILS_PER_HOUR,
	redisClient,
} from "@/auth/config.js";
import { app } from "@/index.js";
import { isolatePasswordResetQuota } from "@/testing-password-reset.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as email from "@/utils/email.js";

import { db, eq, tables } from "@llmgateway/db";

const origin = process.env.UI_URL ?? "http://localhost:3002";

async function requestReset(address: string) {
	return await app.request("/auth/request-password-reset", {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: origin },
		body: JSON.stringify({
			email: address,
			redirectTo: `${origin}/reset-password`,
		}),
	});
}

describe("password reset recipient limit", () => {
	isolatePasswordResetQuota("admin@example.com", "nobody@example.com");

	beforeEach(async () => {
		await createTestUser();
		vi.spyOn(email, "sendTransactionalEmail").mockResolvedValue(true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	test("stops mailing one recipient past the hourly cap with an unchanged response", async () => {
		const key = getPasswordResetRecipientRateLimitKey("admin@example.com");
		const accepted = await (await requestReset("admin@example.com")).json();
		for (let i = 1; i < PASSWORD_RESET_EMAILS_PER_HOUR; i++) {
			expect((await requestReset("ADMIN@example.com")).status).toBe(200);
		}
		expect(email.sendTransactionalEmail).toHaveBeenCalledTimes(
			PASSWORD_RESET_EMAILS_PER_HOUR,
		);

		await redisClient.expire(key, 60);
		const throttled = await requestReset("admin@example.com");
		expect(throttled.status).toBe(200);
		expect(await throttled.json()).toEqual(accepted);
		expect(email.sendTransactionalEmail).toHaveBeenCalledTimes(
			PASSWORD_RESET_EMAILS_PER_HOUR,
		);
		const remaining = await redisClient.ttl(key);
		expect(remaining).toBeGreaterThan(0);
		expect(remaining).toBeLessThanOrEqual(60);
		const tokens = await db.query.verification.findMany();
		expect(
			tokens.filter((row) => row.identifier.startsWith("reset-password:")),
		).toHaveLength(PASSWORD_RESET_EMAILS_PER_HOUR);

		await redisClient.expire(key, 0);
		expect((await requestReset("admin@example.com")).status).toBe(200);
		expect(email.sendTransactionalEmail).toHaveBeenCalledTimes(
			PASSWORD_RESET_EMAILS_PER_HOUR + 1,
		);
	});

	test("a capped recipient can still reset with the last link before the window expires", async () => {
		for (let i = 0; i <= PASSWORD_RESET_EMAILS_PER_HOUR; i++) {
			await requestReset("admin@example.com");
		}
		const ttl = await redisClient.ttl(
			getPasswordResetRecipientRateLimitKey("admin@example.com"),
		);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(60 * 60);

		const tokens = await db.query.verification.findMany({
			orderBy: { createdAt: "desc" },
		});
		const latest = tokens.find((row) =>
			row.identifier.startsWith("reset-password:"),
		);
		// The link outlives the cap window, so the lockout never strands the user.
		const ttlMs = ttl * 1000;
		const windowEndsAt = Date.now() + ttlMs;
		expect(latest!.expiresAt.getTime()).toBeGreaterThanOrEqual(
			windowEndsAt - 1000,
		);
		const reset = await app.request("/auth/reset-password", {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify({
				token: latest!.identifier.slice("reset-password:".length),
				newPassword: "new-test-password1A",
			}),
		});
		expect(reset.status).toBe(200);
	});

	test("counts unknown recipients without affecting another address", async () => {
		const address = "nobody@example.com";
		const accepted = await (await requestReset(address)).json();
		for (let i = 1; i < PASSWORD_RESET_EMAILS_PER_HOUR; i++) {
			await requestReset(address);
		}
		expect(
			await redisClient.get(getPasswordResetRecipientRateLimitKey(address)),
		).toBe(String(PASSWORD_RESET_EMAILS_PER_HOUR));
		const throttled = await requestReset(address);
		expect(throttled.status).toBe(200);
		expect(await throttled.json()).toEqual(accepted);
		expect(email.sendTransactionalEmail).not.toHaveBeenCalled();

		const known = await requestReset("admin@example.com");
		expect(await known.json()).toEqual(accepted);
		expect(email.sendTransactionalEmail).toHaveBeenCalledOnce();
	});

	test("still sends the reset email when the recipient counter fails", async () => {
		const counter = vi
			.spyOn(redisClient, "eval")
			.mockRejectedValueOnce(new Error("Redis unavailable"));
		const response = await requestReset("admin@example.com");
		expect(response.status).toBe(200);
		expect(counter).toHaveBeenCalledOnce();
		expect(email.sendTransactionalEmail).toHaveBeenCalledOnce();
	});
});

describe("password reset on a self-hosted install", () => {
	isolatePasswordResetQuota("admin@example.com");

	beforeEach(async () => {
		await createTestUser();
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test.each([
		{ allowlist: "", confirmed: true },
		{ allowlist: "admin@example.com", confirmed: false },
	])(
		"confirms the address and removes other sign-in methods: $confirmed (admin list: $allowlist)",
		async ({ allowlist, confirmed }) => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", allowlist);
			await db.insert(tables.passkey).values({
				userId: "test-user-id",
				publicKey: "key",
				credentialID: "credential",
				counter: 0,
			});
			const send = vi
				.spyOn(email, "sendTransactionalEmail")
				.mockResolvedValue(true);
			await requestReset("admin@example.com");
			const text = send.mock.lastCall?.[0].text;
			expect(text?.includes("add them again")).toBe(confirmed);
			const token = text?.match(/\/reset-password\/([^?\s]+)/)?.[1];

			const reset = await app.request("/auth/reset-password", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify({ token, newPassword: "new-test-password1A" }),
			});

			expect(reset.status).toBe(200);
			const user = await db.query.user.findFirst({
				where: { id: "test-user-id" },
			});
			expect(user?.emailVerified).toBe(confirmed);
			const passkeys = await db.query.passkey.findMany({
				where: { userId: "test-user-id" },
			});
			expect(passkeys).toHaveLength(confirmed ? 0 : 1);
		},
	);
});
