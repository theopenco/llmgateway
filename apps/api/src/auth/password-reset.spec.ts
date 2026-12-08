import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	getPasswordResetRecipientRateLimitKey,
	PASSWORD_RESET_EMAILS_PER_HOUR,
	redisClient,
} from "@/auth/config.js";
import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as email from "@/utils/email.js";

import { db } from "@llmgateway/db";

const origin = process.env.UI_URL ?? "http://localhost:3002";
const recipients = ["admin@example.com", "nobody@example.com"];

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
	beforeEach(async () => {
		await createTestUser();
		await redisClient.del(
			...recipients.map(getPasswordResetRecipientRateLimitKey),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await redisClient.del(
			...recipients.map(getPasswordResetRecipientRateLimitKey),
		);
		await deleteAll();
	});

	test("stops mailing one recipient past the hourly cap with an unchanged response", async () => {
		const sendEmail = vi
			.spyOn(email, "sendTransactionalEmail")
			.mockResolvedValue(undefined);
		const accepted = await (await requestReset("admin@example.com")).json();
		for (let i = 1; i < PASSWORD_RESET_EMAILS_PER_HOUR; i++) {
			expect((await requestReset("ADMIN@example.com")).status).toBe(200);
		}
		expect(sendEmail).toHaveBeenCalledTimes(PASSWORD_RESET_EMAILS_PER_HOUR);

		const throttled = await requestReset("admin@example.com");
		expect(throttled.status).toBe(200);
		expect(await throttled.json()).toEqual(accepted);
		expect(sendEmail).toHaveBeenCalledTimes(PASSWORD_RESET_EMAILS_PER_HOUR);
		const tokens = await db.query.verification.findMany();
		expect(
			tokens.filter((row) => row.identifier.startsWith("reset-password:")),
		).toHaveLength(PASSWORD_RESET_EMAILS_PER_HOUR);
	});

	test("a capped recipient can still reset with the last link before the window expires", async () => {
		vi.spyOn(email, "sendTransactionalEmail").mockResolvedValue(undefined);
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

	test("unknown addresses get the same response once throttled", async () => {
		const accepted = await (await requestReset("nobody@example.com")).json();
		for (let i = 1; i < PASSWORD_RESET_EMAILS_PER_HOUR; i++) {
			await requestReset("nobody@example.com");
		}
		const throttled = await requestReset("nobody@example.com");
		expect(throttled.status).toBe(200);
		expect(await throttled.json()).toEqual(accepted);
	});
});
