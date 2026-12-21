import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { posthog } from "@/posthog.js";

import { db, inArray, tables } from "@llmgateway/db";
import { randomInt } from "@llmgateway/shared/random";

import {
	apiAuth,
	getSignupAccountsPerIpLimit,
	redisClient,
	SIGNUP_IP_LIMIT_ERROR_CODE,
} from "./config.js";
import {
	isSelfServeSignupMethod,
	resolveSignupMethod,
} from "./signup-method.js";

// Hoisted above the imports: the auth config names the header and registers
// the social providers at module load.
vi.hoisted(() => {
	process.env.CLIENT_IP_HEADER = "X-Client-Ip";
	process.env.GITHUB_CLIENT_ID ??= "test-github-client";
	process.env.GITHUB_CLIENT_SECRET ??= "test-github-secret";
});

const created: string[] = [];
const ip = `198.51.100.${randomInt(1, 254)}`;
const counterKey = (bucket: string) => `signup_accounts_per_ip:${bucket}`;

function newEmail() {
	const email = `test-ip-limit-${Date.now()}-${randomInt(1, 1_000_000)}@example.com`;
	created.push(email);
	return email;
}

/** Clears the separate exponential per-IP sign-up backoff between sign-ups. */
async function clearBackoff(address: string) {
	await redisClient.del(
		`signup_rate_limit:${address}`,
		`signup_rate_limit_attempts:${address}`,
	);
}

async function signUp(address: string, email = newEmail()) {
	await clearBackoff(address);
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

function jsonResponse(body: unknown) {
	return new Response(JSON.stringify(body), {
		headers: { "Content-Type": "application/json" },
	});
}

/**
 * Runs a GitHub sign-up through the real `/sign-in/social` and
 * `/callback/github` routes, with GitHub's token and profile endpoints stubbed.
 */
async function signUpWithGithub(
	address: string,
	email = newEmail(),
	appUrl = "http://localhost:3002",
) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.startsWith("https://github.com/login/oauth/access_token")) {
				return jsonResponse({
					access_token: "test-access-token",
					token_type: "bearer",
					scope: "read:user,user:email",
				});
			}
			if (url === "https://api.github.com/user") {
				return jsonResponse({
					// Stable per address, so a repeat is the same GitHub account.
					id: Number(/-(\d+)@/.exec(email)![1]),
					login: "test-user",
					name: "Test User",
					email,
				});
			}
			if (url === "https://api.github.com/user/emails") {
				return jsonResponse([{ email, primary: true, verified: true }]);
			}
			return jsonResponse({});
		}),
	);

	const start = await apiAuth.handler(
		new Request("http://localhost:4002/auth/sign-in/social", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: appUrl,
				"X-Client-Ip": address,
			},
			body: JSON.stringify({
				provider: "github",
				requestSignUp: true,
				disableRedirect: true,
				callbackURL: `${appUrl}/dashboard`,
				newUserCallbackURL: `${appUrl}/dashboard?signup_method=github`,
				errorCallbackURL: `${appUrl}/signup`,
			}),
		}),
	);
	expect(start.status).toBe(200);
	const { url } = (await start.json()) as { url: string };
	const state = new URL(url).searchParams.get("state")!;
	const cookie = start.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");

	return await apiAuth.handler(
		new Request(
			`http://localhost:4002/auth/callback/github?code=test-code&state=${encodeURIComponent(state)}`,
			{ headers: { Cookie: cookie, "X-Client-Ip": address } },
		),
	);
}

async function userExists(email: string) {
	return (
		(await db.query.user.findFirst({ where: { email: { eq: email } } })) !==
		undefined
	);
}

beforeEach(async () => {
	await redisClient.del(counterKey(ip));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	if (created.length > 0) {
		await db
			.delete(tables.user)
			.where(inArray(tables.user.email, created.splice(0)));
	}
});

describe("per-IP account creation limit", () => {
	test("defaults to 5 accounts per IP per 24 hours", () => {
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 5,
			windowSeconds: 86_400,
		});
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "7");
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS", "6");
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 7,
			windowSeconds: 21_600,
		});
	});

	test("a blank or invalid setting keeps the default instead of disabling", () => {
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "");
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS", " ");
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 5,
			windowSeconds: 86_400,
		});
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "many");
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS", "-1");
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 5,
			windowSeconds: 86_400,
		});
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "2.9");
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_WINDOW_HOURS", "0.5");
		expect(getSignupAccountsPerIpLimit()).toEqual({
			limit: 2,
			windowSeconds: 1800,
		});
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "0.5");
		expect(getSignupAccountsPerIpLimit().limit).toBe(1);
	});

	test("covers every sign-up route except SSO, SCIM and internal creations", () => {
		for (const path of [
			"/sign-up/email",
			"/callback/google",
			"/callback/github",
			"/callback/microsoft",
			// ID-token sign-in creates the user without a callback.
			"/sign-in/social",
		]) {
			expect(isSelfServeSignupMethod(resolveSignupMethod(path))).toBe(true);
		}
		for (const path of [
			"/sso/callback/acme",
			"/sso/saml2/sp/acs/acme",
			"/scim/v2/Users",
			undefined,
		]) {
			expect(isSelfServeSignupMethod(resolveSignupMethod(path))).toBe(false);
		}
	});

	test("rejects the sixth account from one IP and keeps others open", async () => {
		for (let i = 0; i < 5; i++) {
			expect((await signUp(ip)).status).toBe(200);
		}

		const blocked = await signUp(ip);
		expect(blocked.status).toBe(429);
		expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
		const body = (await blocked.json()) as { code: string; message: string };
		expect(body.code).toBe(SIGNUP_IP_LIMIT_ERROR_CODE);
		expect(body.message).toContain(
			"Too many accounts have been created from your network",
		);
		expect(await userExists(created.at(-1)!)).toBe(false);

		const otherIp = `203.0.113.${randomInt(1, 254)}`;
		await redisClient.del(counterKey(otherIp));
		expect((await signUp(otherIp)).status).toBe(200);
	});

	test("a limit of 0 disables the cap", async () => {
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "0");
		for (let i = 0; i < 6; i++) {
			expect((await signUp(ip)).status).toBe(200);
		}
	});

	test("a sign-up for an existing email does not use up the allowance", async () => {
		const email = newEmail();
		expect((await signUp(ip, email)).status).toBe(200);
		expect((await signUp(ip, email)).status).toBe(422);
		expect(await redisClient.get(counterKey(ip))).toBe("1");
	});

	test("rejected attempts do not extend the window", async () => {
		await redisClient.set(counterKey(ip), 5, "EX", 600);
		expect((await signUp(ip)).status).toBe(429);
		expect(await redisClient.ttl(counterKey(ip))).toBeLessThanOrEqual(600);
	});

	test("counts IPv6 addresses per /64", async () => {
		vi.stubEnv("SIGNUP_ACCOUNTS_PER_IP_LIMIT", "1");
		const subnet = `2001:db8:${randomInt(1, 0xffff).toString(16)}:1`;
		const otherSubnet = `${subnet.slice(0, -1)}2`;
		await redisClient.del(
			counterKey(`${subnet}::/64`),
			counterKey(`${otherSubnet}::/64`),
		);

		expect((await signUp(`${subnet}::1`)).status).toBe(200);
		expect((await signUp(`${subnet}:aaaa:bbbb:cccc:dddd`)).status).toBe(429);
		expect((await signUp(`${otherSubnet}::1`)).status).toBe(200);
	});

	test("counts a social sign-up on the OAuth callback", async () => {
		const response = await signUpWithGithub(ip);

		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(
			"http://localhost:3002/dashboard?signup_method=github",
		);
		expect(await userExists(created.at(-1)!)).toBe(true);
		expect(await redisClient.get(counterKey(ip))).toBe("1");
	});

	test("reports a social sign-up once, with its provider and app", async () => {
		const capture = vi.spyOn(posthog, "capture");
		const devpassUrl = process.env.CODE_URL ?? "http://localhost:3004";
		const email = newEmail();
		try {
			const first = await signUpWithGithub(ip, email, devpassUrl);
			expect(first.headers.get("Location")).toBe(
				`${devpassUrl}/dashboard?signup_method=github`,
			);
			// The same GitHub account again is a sign-in, not a sign-up.
			const again = await signUpWithGithub(ip, email, devpassUrl);
			expect(again.headers.get("Location")).toBe(`${devpassUrl}/dashboard`);

			const user = await db.query.user.findFirst({
				where: { email: { eq: email } },
			});
			expect(
				capture.mock.calls
					.map(([message]) => message)
					.filter((message) => message.event === "account_created"),
			).toEqual([
				{
					distinctId: user!.id,
					event: "account_created",
					properties: expect.objectContaining({
						method: "github",
						app: "devpass",
					}),
				},
			]);
		} finally {
			capture.mockRestore();
		}
	});

	test("a tracking failure does not fail the sign-up", async () => {
		const capture = vi.spyOn(posthog, "capture").mockImplementation(() => {
			throw new Error("capture failed");
		});
		try {
			expect((await signUp(ip)).status).toBe(200);
			expect(capture).toHaveBeenCalled();
			expect(await userExists(created.at(-1)!)).toBe(true);
		} finally {
			capture.mockRestore();
		}
	});

	test("sends a social sign-up over the cap back to the sign-up page", async () => {
		await redisClient.set(counterKey(ip), 5, "EX", 600);

		const response = await signUpWithGithub(ip);

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location")!);
		expect(location.origin + location.pathname).toBe(
			"http://localhost:3002/signup",
		);
		expect(location.searchParams.get("error")).toBe(SIGNUP_IP_LIMIT_ERROR_CODE);
		expect(await userExists(created.at(-1)!)).toBe(false);
	});
});
