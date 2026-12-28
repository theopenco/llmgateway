import { createSign, generateKeyPairSync } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { expect, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { app } from "@/index.js";

import { db, tables } from "@llmgateway/db";
import { EMAIL_NOT_VERIFIED_CODE } from "@llmgateway/shared/unverified-accounts";

export const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
export const TEST_PASSWORD = "Password123!";

export async function createUnverifiedUser(
	id: string,
	address: string,
	{ verified = false, createdAt = new Date(Date.now() - MONTH_MS) } = {},
) {
	await db.insert(tables.user).values({
		id,
		name: "Test User",
		email: address,
		emailVerified: verified,
		createdAt,
	});
	await db.insert(tables.account).values({
		id: `${id}-credential`,
		providerId: "credential",
		accountId: id,
		userId: id,
		password: await hashPassword(TEST_PASSWORD),
	});
}

export async function send(
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<Response> {
	return await app.request(path, {
		method,
		headers: { "Content-Type": "application/json", ...headers },
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

/** Signs in with the password and returns the session both ways it is sent. */
export async function openSession(address: string) {
	const response = await send("POST", "/auth/sign-in/email", {
		email: address,
		password: TEST_PASSWORD,
	});
	expect(response.status).toBe(200);
	return {
		cookie: { Cookie: response.headers.get("set-cookie")! },
		bearer: {
			Authorization: `Bearer ${response.headers.get("set-auth-token")!}`,
		},
	};
}

/** The stable `code` of an answer, or undefined when it has none. */
export async function codeOf(response: Response): Promise<unknown> {
	const text = await response.text();
	try {
		return (JSON.parse(text) as { code?: unknown }).code;
	} catch {
		return undefined;
	}
}

export async function expectRefused(response: Response) {
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({
		code: EMAIL_NOT_VERIFIED_CODE,
		message: expect.stringContaining("verify"),
	});
}

/** An ID token of Google that the API accepts. */
export async function googleIdToken(
	address: string,
	{ emailVerified = false, accountId = "google-account" } = {},
): Promise<string> {
	const context = await apiAuth.$context;
	const google = context.socialProviders.find(({ id }) => id === "google")!;
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	});
	Object.assign(google.idToken!, { jwks: async () => publicKey });
	const now = Math.floor(Date.now() / 1000);
	const unsigned = [
		{ alg: "RS256", kid: "test" },
		{
			iss: "https://accounts.google.com",
			aud: "test-google-client",
			sub: accountId,
			name: "Google User",
			email: address,
			email_verified: emailVerified,
			iat: now,
			exp: now + 600,
		},
	]
		.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
		.join(".");
	const signature = createSign("RSA-SHA256")
		.update(unsigned)
		.sign(privateKey, "base64url");
	return `${unsigned}.${signature}`;
}

/**
 * Signs in or up with Google. Its signing key is ours here; the rest of the
 * check is real. Needs GOOGLE_CLIENT_ID to be `test-google-client`.
 */
export async function signInWithGoogle(
	address: string,
	answer: Parameters<typeof googleIdToken>[1] = {},
): Promise<Response> {
	return await send("POST", "/auth/sign-in/social", {
		provider: "google",
		requestSignUp: true,
		idToken: { token: await googleIdToken(address, answer) },
	});
}

const cookiesOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");

/**
 * Returns from a company's own identity provider. Its answers are ours here;
 * the plugin, the account it creates and the join are real. `sharedPath` uses
 * the callback address that does not name the connection.
 */
export async function returnFromCompany(
	address: string,
	organizationId: string,
	{ sharedPath = false } = {},
): Promise<Response> {
	const providerId = `${organizationId}-sso`;
	const issuer = "https://idp.example.com";
	await db
		.insert(tables.ssoProvider)
		.values({
			issuer,
			domain: "company.example",
			domainVerified: true,
			providerId,
			organizationId,
			oidcConfig: JSON.stringify({
				issuer,
				clientId: "test-client",
				clientSecret: "test-client-value",
				discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
				authorizationEndpoint: `${issuer}/authorize`,
				tokenEndpoint: `${issuer}/token`,
				userInfoEndpoint: `${issuer}/userinfo`,
				jwksEndpoint: `${issuer}/jwks`,
				tokenEndpointAuthentication: "client_secret_post",
				pkce: false,
			}),
		})
		.onConflictDoNothing();
	const realFetch = globalThis.fetch;
	const idp = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === `${issuer}/token`) {
				return Response.json({ access_token: "test", token_type: "Bearer" });
			}
			if (url === `${issuer}/userinfo`) {
				return Response.json({
					sub: address,
					email: address,
					name: "Colleague",
				});
			}
			return await realFetch(input, init);
		});
	try {
		const start = await send("POST", "/auth/sign-in/sso", {
			providerId,
			callbackURL: "/dashboard",
		});
		expect(start.status).toBe(200);
		const { url } = (await start.json()) as { url: string };
		const state = new URL(url).searchParams.get("state")!;
		const path = `/auth/sso/callback${sharedPath ? "" : `/${providerId}`}`;
		return await app.request(`${path}?code=test&state=${state}`, {
			headers: { Cookie: cookiesOf(start) },
		});
	} finally {
		idp.mockRestore();
	}
}

/** Signs in through a company's own identity provider. */
export async function signInThroughCompany(
	address: string,
	organizationId: string,
): Promise<{ Cookie: string }> {
	const Cookie = cookiesOf(await returnFromCompany(address, organizationId));
	expect(Cookie).toContain("session_token");
	return { Cookie };
}
