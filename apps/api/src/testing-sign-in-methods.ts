import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { expect, vi } from "vitest";

import { app } from "@/index.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import {
	readSamlRequest,
	signedSamlResponse,
	testIdp,
} from "@/testing-saml.js";

import { db, sql, tables } from "@llmgateway/db";

/** Whom the sign-ins below belong to. */
export const userId = "erin";
export const address = "erin@example.com";

/** The organization and the id of a connection made without naming others. */
export const orgId = "erin-org";
export const providerId = "erin-sso";

export const deviceClientId = "llmgateway-cli";
const apiUrl = getApiBaseUrl();

export async function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) {
	return await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

export async function insertProvider({
	enforced,
	providerId: id = providerId,
	domain = "example.com",
	organizationId = orgId,
}: {
	enforced: boolean;
	providerId?: string;
	domain?: string;
	organizationId?: string;
}) {
	await db.insert(tables.ssoProvider).values({
		issuer: `${apiUrl}/auth/sso/saml2/sp/metadata?providerId=${id}`,
		domain,
		providerId: id,
		organizationId,
		enforced,
		domainVerified: true,
		samlConfig: JSON.stringify({
			entryPoint: testIdp.entryPoint,
			cert: testIdp.certificate,
			callbackUrl: `${apiUrl}/auth/sso/saml2/sp/acs/${id}`,
			spMetadata: {},
			idpMetadata: { entityID: testIdp.entityId },
			wantAssertionsSigned: true,
			identifierFormat:
				"urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
		}),
	});
}

export function cookies(response: Response) {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

export async function signInWithSso(id = providerId) {
	const started = await post("/auth/sign-in/sso", {
		providerId: id,
		callbackURL: "http://localhost:3002/dashboard",
	});
	expect(started.status).toBe(200);
	const { url } = (await started.json()) as { url: string };
	const request = readSamlRequest(url);
	const relayState = new URL(url).searchParams.get("RelayState");
	const acsUrl = `${apiUrl}/auth/sso/saml2/sp/acs/${id}`;
	return await app.request(new URL(acsUrl).pathname, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Cookie: cookies(started),
		},
		body: new URLSearchParams({
			SAMLResponse: signedSamlResponse({
				email: address,
				acsUrl,
				audience: request.issuer,
				inResponseTo: request.id,
			}),
			...(relayState ? { RelayState: relayState } : {}),
		}).toString(),
	});
}

const passkeyId = Buffer.from("erin-passkey").toString("base64url");
const passkeyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });

/** COSE: { kty: EC2, alg: ES256, crv: P-256, x, y } */
function passkeyPublicKey() {
	const { x, y } = passkeyPair.publicKey.export({ format: "jwk" });
	return Buffer.concat([
		Buffer.from("a5010203262001215820", "hex"),
		Buffer.from(x!, "base64url"),
		Buffer.from("225820", "hex"),
		Buffer.from(y!, "base64url"),
	]);
}

export async function insertPasskey() {
	await db.insert(tables.passkey).values({
		userId,
		publicKey: passkeyPublicKey().toString("base64"),
		credentialID: passkeyId,
		counter: 0,
		deviceType: "singleDevice",
		backedUp: false,
	});
}

export async function signInWithPasskey() {
	const started = await app.request(
		"/auth/passkey/generate-authenticate-options",
	);
	const { challenge, rpId } = (await started.json()) as {
		challenge: string;
		rpId: string;
	};
	const origin = "http://localhost:3002";
	const clientData = Buffer.from(
		JSON.stringify({ type: "webauthn.get", challenge, origin }),
	);
	const authenticatorData = Buffer.concat([
		createHash("sha256").update(rpId).digest(),
		Buffer.from("0500000001", "hex"), // user present and verified, counter 1
	]);
	const signature = sign(
		"sha256",
		Buffer.concat([
			authenticatorData,
			createHash("sha256").update(clientData).digest(),
		]),
		passkeyPair.privateKey,
	);
	return await post(
		"/auth/passkey/verify-authentication",
		{
			response: {
				id: passkeyId,
				rawId: passkeyId,
				type: "public-key",
				clientExtensionResults: {},
				response: {
					clientDataJSON: clientData.toString("base64url"),
					authenticatorData: authenticatorData.toString("base64url"),
					signature: signature.toString("base64url"),
				},
			},
		},
		{ Cookie: cookies(started), Origin: origin },
	);
}

/** Registers another passkey with the signed-in browser. */
export async function registerPasskey(cookie: string) {
	const started = await app.request("/auth/passkey/generate-register-options", {
		headers: { Cookie: cookie },
	});
	expect(started.status).toBe(200);
	const { challenge, rp } = (await started.json()) as {
		challenge: string;
		rp: { id: string };
	};
	const id = Buffer.from("erin-second-passkey");
	const origin = "http://localhost:3002";
	const authData = Buffer.concat([
		createHash("sha256").update(rp.id).digest(),
		Buffer.from("4500000000", "hex"), // user verified, new credential, counter 0
		Buffer.alloc(16),
		Buffer.from([0, id.length]),
		id,
		passkeyPublicKey(),
	]);
	// CBOR: { fmt: "none", attStmt: {}, authData }
	const attestation = Buffer.concat([
		Buffer.from("a363666d74646e6f6e656761747453746d74a0", "hex"),
		Buffer.from("686175746844617461", "hex"),
		Buffer.from([0x58, authData.length]),
		authData,
	]);
	return await post(
		"/auth/passkey/verify-registration",
		{
			response: {
				id: id.toString("base64url"),
				rawId: id.toString("base64url"),
				type: "public-key",
				clientExtensionResults: {},
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({ type: "webauthn.create", challenge, origin }),
					).toString("base64url"),
					attestationObject: attestation.toString("base64url"),
					transports: ["internal"],
				},
			},
		},
		{ Cookie: `${cookie}; ${cookies(started)}`, Origin: origin },
	);
}

type SocialProvider = "github" | "google";

/** What the provider says about the address of the person who signs in. */
interface ProviderAnswer {
	email?: string;
	verified?: boolean;
}

/**
 * Goes to the provider with the request that starts it, and returns with the
 * browser. The token and profile endpoints of the provider are stubbed.
 */
async function returnFromProvider(
	provider: SocialProvider,
	start: () => Promise<Response>,
	{
		email = provider === "github" ? "erin@example.net" : address,
		verified = true,
	}: ProviderAnswer,
) {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			switch (url) {
				case "https://github.com/login/oauth/access_token":
					return Response.json({ access_token: "test", token_type: "bearer" });
				case "https://api.github.com/user":
					return Response.json({ id: "github-erin", login: "erin" });
				case "https://api.github.com/user/emails":
					return Response.json([{ email, primary: true, verified }]);
				case "https://oauth2.googleapis.com/token":
					return Response.json({
						access_token: "test",
						token_type: "bearer",
						id_token: [
							{ alg: "none" },
							{
								sub: "google-erin",
								email,
								email_verified: verified,
								name: "Erin",
							},
							{},
						]
							.map((part) =>
								Buffer.from(JSON.stringify(part)).toString("base64url"),
							)
							.join("."),
					});
				default:
					throw new Error(`Unexpected request to ${url}`);
			}
		});
	try {
		const started = await start();
		const { url } = (await started.json()) as { url: string };
		const state = new URL(url).searchParams.get("state");
		return await app.request(
			`/auth/callback/${provider}?code=test&state=${state}`,
			{ headers: { Cookie: cookies(started) } },
		);
	} finally {
		fetchMock.mockRestore();
	}
}

const dashboard = "http://localhost:3002/dashboard";

export async function signInWithSocial(
	provider: SocialProvider,
	answer: ProviderAnswer & { signUp?: boolean } = {},
) {
	return await returnFromProvider(
		provider,
		async () =>
			await post("/auth/sign-in/social", {
				provider,
				callbackURL: dashboard,
				...(answer.signUp && { requestSignUp: true }),
			}),
		answer,
	);
}

/** Links the provider's login to the account the browser is signed in to. */
export async function linkSocial(provider: SocialProvider, cookie: string) {
	return await returnFromProvider(
		provider,
		async () =>
			await post(
				"/auth/link-social",
				{ provider, callbackURL: dashboard },
				{ Cookie: cookie, Origin: "http://localhost:3002" },
			),
		{ email: address },
	);
}

/** Approves a device in the browser and returns the code it signs in with. */
export async function approveDevice(cookie: string): Promise<string> {
	const started = await post("/auth/device/code", {
		client_id: deviceClientId,
	});
	const code = (await started.json()) as {
		device_code: string;
		user_code: string;
	};
	const claimed = await app.request(
		`/auth/device?user_code=${code.user_code}`,
		{ headers: { Cookie: cookie } },
	);
	expect(claimed.status).toBe(200);
	const approved = await post(
		"/auth/device/approve",
		{ userCode: code.user_code },
		{ Cookie: cookie, Origin: "http://localhost:3002" },
	);
	expect(approved.status).toBe(200);
	return code.device_code;
}

export async function signInDevice(deviceCode: string) {
	return await post("/auth/device/token", {
		client_id: deviceClientId,
		device_code: deviceCode,
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
	});
}

export async function signInMethods() {
	const [accounts, passkeys, devices] = await Promise.all([
		db.query.account.findMany({ where: { userId } }),
		db.query.passkey.findMany({ where: { userId } }),
		db.query.deviceCode.findMany({ where: { userId } }),
	]);
	return [
		...accounts.map((account) => account.providerId).sort(),
		...passkeys.map(() => "passkey"),
		...devices.map(() => "device"),
	];
}

/** Resolves once this many requests wait for a database lock. */
export async function waitForLocks(count: number) {
	await vi.waitFor(
		async () => {
			const { rows } = await db.execute<{ waiting: number }>(
				sql`select count(*)::int as waiting from pg_stat_activity
					where datname = current_database() and wait_event_type = 'Lock'`,
			);
			expect(rows[0].waiting).toBeGreaterThanOrEqual(count);
		},
		{ timeout: 10_000, interval: 20 },
	);
}
