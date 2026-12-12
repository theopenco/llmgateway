import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, inArray, tables } from "@llmgateway/db";
import { randomInt } from "@llmgateway/shared/random";

import {
	apiAuth,
	getSignupAccountsPerIpLimit,
	isSelfServeSignupMethod,
	redisClient,
} from "./config.js";

// Hoisted above the imports: the auth config names the header at module load.
vi.hoisted(() => {
	process.env.CLIENT_IP_HEADER = "X-Client-Ip";
});

const created: string[] = [];
const ip = `198.51.100.${randomInt(1, 254)}`;

/** Clears the separate exponential per-IP sign-up backoff between sign-ups. */
async function clearBackoff(address: string) {
	await redisClient.del(
		`signup_rate_limit:${address}`,
		`signup_rate_limit_attempts:${address}`,
	);
}

async function signUp(address: string) {
	await clearBackoff(address);
	const email = `test-ip-limit-${Date.now()}-${randomInt(1, 1_000_000)}@example.com`;
	created.push(email);
	return await apiAuth.handler(
		new Request("http://localhost:4002/auth/sign-up/email", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Client-Ip": address },
			body: JSON.stringify({
				email,
				password: "Password123!",
				name: "Test User",
			}),
		}),
	);
}

beforeEach(async () => {
	await redisClient.del(`signup_accounts_per_ip:${ip}`);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	if (created.length > 0) {
		await db
			.delete(tables.user)
			.where(inArray(tables.user.email, created.splice(0)));
	}
});

describe("per-IP account creation limit", () => {
	test("defaults to 3 accounts per IP per 24 hours", () => {
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 3,
			windowSeconds: 86_400,
		});
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "5");
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS", "6");
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 5,
			windowSeconds: 21_600,
		});
	});

	test("covers email and social sign-ups, not SSO or SCIM", () => {
		expect(isSelfServeSignupMethod("email")).toBe(true);
		expect(isSelfServeSignupMethod("google")).toBe(true);
		expect(isSelfServeSignupMethod("github")).toBe(true);
		expect(isSelfServeSignupMethod("sso")).toBe(false);
		expect(isSelfServeSignupMethod("scim")).toBe(false);
	});

	test("rejects the fourth account from one IP and keeps others open", async () => {
		for (let i = 0; i < 3; i++) {
			expect((await signUp(ip)).status).toBe(200);
		}

		const blocked = await signUp(ip);
		expect(blocked.status).toBe(429);
		expect(JSON.stringify(await blocked.json())).toContain(
			"Too many accounts have been created from your network",
		);
		const blockedEmail = created.at(-1)!;
		expect(
			await db.query.user.findFirst({
				where: { email: { eq: blockedEmail } },
			}),
		).toBeUndefined();

		const otherIp = `203.0.113.${randomInt(1, 254)}`;
		await redisClient.del(`signup_accounts_per_ip:${otherIp}`);
		expect((await signUp(otherIp)).status).toBe(200);
	});

	test("a limit of 0 disables the cap", async () => {
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "0");
		for (let i = 0; i < 4; i++) {
			expect((await signUp(ip)).status).toBe(200);
		}
	});
});
