import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { app } from "@/index.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import { isolatePasswordResetQuota } from "@/testing-password-reset.js";
import {
	readSamlRequest,
	signedSamlResponse,
	testIdp,
} from "@/testing-saml.js";
import { codeOf, expectRefused } from "@/testing-unverified.js";
import { createTestUser, deleteAll } from "@/testing.js";
import { checkIpAbuse } from "@/utils/abuse-ip.js";
import { notifyUserSignup } from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

// Hoisted above the imports: the auth config reads them at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GITHUB_CLIENT_ID ??= "test-github-client";
	process.env.GITHUB_CLIENT_SECRET ??= "test-github-secret";
	process.env.GOOGLE_CLIENT_ID ??= "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET ??= "test-google-secret";
});

vi.mock(import("@/utils/email.js"), async (importOriginal) => ({
	...(await importOriginal()),
	sendTransactionalEmail: vi.fn(async () => true),
}));
vi.mock(import("@/utils/abuse-ip.js"), async (importOriginal) => ({
	...(await importOriginal()),
	checkIpAbuse: vi.fn(async () => null),
}));
vi.mock(import("@/utils/discord.js"), async (importOriginal) => ({
	...(await importOriginal()),
	notifyUserSignup: vi.fn(async () => {}),
}));

const userId = "erin";
const address = "erin@example.com";
const changedAddress = "erin.new@example.com";
const orgId = "reset-org";
const oldPassword = "old-test-password1A";
const newPassword = "new-test-password1A";
const providerId = "reset-sso";
const otherOrgId = "other-org";
const otherProviderId = "other-sso";
const deviceClientId = "llmgateway-cli";
const apiUrl = getApiBaseUrl();
const scimToken = ["scim", "reset", "test"].join("_");
let adminCookie: string;

async function post(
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

/** Asks for a reset and returns the token in the mail. */
async function requestLink(email = address): Promise<string> {
	const response = await post("/auth/request-password-reset", { email });
	expect(response.status).toBe(200);
	const mail = vi.mocked(sendTransactionalEmail).mock.lastCall?.[0];
	expect(mail?.to).toBe(email);
	const token = mail?.text?.match(/\/reset-password\/([^?\s]+)/)?.[1];
	expect(token).toBeTruthy();
	return token!;
}

async function reset(token: string, password = newPassword) {
	return await post("/auth/reset-password", { token, newPassword: password });
}

async function signIn(password: string) {
	return await post("/auth/sign-in/email", { email: address, password });
}

async function isConfirmed() {
	const user = await db.query.user.findFirst({ where: { id: userId } });
	return user?.emailVerified;
}

async function membership() {
	return await db.query.userOrganization.findFirst({
		where: { userId, organizationId: orgId },
	});
}

async function auditActions() {
	const entries = await db.query.auditLog.findMany({
		where: { organizationId: orgId },
	});
	return entries.map((entry) => entry.action);
}

async function invite(status: "pending" | "accepted" = "pending") {
	await db.insert(tables.organizationInvite).values({
		organizationId: orgId,
		email: address,
		role: "developer",
		status,
		expiresAt: new Date(Date.now() + 60_000),
	});
}

isolatePasswordResetQuota(address, changedAddress);

beforeEach(async () => {
	adminCookie = await createTestUser();
	vi.mocked(sendTransactionalEmail).mockClear();
	vi.mocked(checkIpAbuse).mockClear();
	vi.mocked(notifyUserSignup).mockClear();
	await db.insert(tables.organization).values({
		id: orgId,
		name: "Reset Org",
		billingEmail: "billing@example.com",
		plan: "enterprise",
		enterpriseFeatures: ["sso", "access_control"],
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: orgId,
		role: "owner",
	});
	await db
		.insert(tables.user)
		.values({ id: userId, email: address, name: "Erin" });
	await db.insert(tables.account).values({
		accountId: userId,
		providerId: "credential",
		userId,
		password: await hashPassword(oldPassword),
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await deleteAll();
});

describe("password reset confirms the address", () => {
	test("a completed reset confirms it and does what the confirmation link does", async () => {
		await invite();
		const token = await requestLink();
		expect(await isConfirmed()).toBe(false);

		expect((await reset(token)).status).toBe(200);

		expect(await isConfirmed()).toBe(true);
		expect((await membership())?.role).toBe("developer");
		expect(checkIpAbuse).toHaveBeenCalledOnce();
		expect(notifyUserSignup).toHaveBeenCalledExactlyOnceWith(
			address,
			"Erin",
			"Email",
			undefined,
		);

		// Neither another reset nor the next sign-in repeats any of it.
		expect((await reset(await requestLink(), oldPassword)).status).toBe(200);
		expect((await signIn(oldPassword)).status).toBe(200);
		expect(
			(await auditActions()).filter((a) => a === "team_member.invite_accept"),
		).toHaveLength(1);
		expect(notifyUserSignup).toHaveBeenCalledOnce();
	});

	test("only a Google sign-in after the reset joins the organization of the address's domain, once", async () => {
		await db
			.update(tables.organization)
			.set({ ssoAutoJoinDomain: "example.com" })
			.where(eq(tables.organization.id, orgId));
		await insertProvider({ enforced: false });

		await db
			.insert(tables.account)
			.values({ accountId: "google-erin", providerId: "google", userId });

		expect((await reset(await requestLink())).status).toBe(200);
		expect((await signIn(newPassword)).status).toBe(200);
		expect(await membership()).toBeUndefined();

		// The reset removed the Google login; signing in with it links it again.
		for (let i = 0; i < 2; i++) {
			const signedIn = await signInWithSocial("google");
			expect(signedIn.headers.get("location")).toBe(
				"http://localhost:3002/dashboard",
			);
		}

		expect((await membership())?.role).toBe("developer");
		expect(
			(await auditActions()).filter((a) => a === "team_member.auto_join"),
		).toHaveLength(1);
	});

	test("the restriction of an unverified account ends with the reset", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		const createProject = async (signedIn: Response) =>
			await post(
				"/projects",
				{ name: "Reset Project", organizationId: orgId },
				{ Cookie: cookies(signedIn) },
			);
		await invite();
		await expectRefused(await createProject(await signIn(oldPassword)));

		expect((await reset(await requestLink())).status).toBe(200);

		const allowed = await createProject(await signIn(newPassword));
		expect(await codeOf(allowed)).toBeUndefined();
		expect((await membership())?.role).toBe("developer");
	});

	test("a pending address change does not survive the reset", async () => {
		const cookie = { Cookie: cookies(await signIn(oldPassword)) };
		const requested = await app.request("/user/me", {
			method: "PATCH",
			headers: { "Content-Type": "application/json", ...cookie },
			body: JSON.stringify({
				email: changedAddress,
				currentPassword: oldPassword,
			}),
		});
		expect(requested.status).toBe(200);
		const mail = vi.mocked(sendTransactionalEmail).mock.lastCall?.[0];
		expect(mail?.to).toBe(changedAddress);
		const token = mail?.text?.match(/#([a-f0-9]{64})/)?.[1];
		expect(token).toBeTruthy();

		expect((await reset(await requestLink())).status).toBe(200);

		expect((await post("/user/email/confirm", { token })).status).toBe(400);
		const user = await db.query.user.findFirst({ where: { id: userId } });
		expect(user).toMatchObject({ email: address, emailVerified: true });
	});

	test("a link sent before the address changed does not confirm the new address", async () => {
		const token = await requestLink();
		await db
			.update(tables.user)
			.set({ email: changedAddress })
			.where(eq(tables.user.id, userId));

		expect((await reset(token)).status).toBe(200);
		expect(await isConfirmed()).toBe(false);
		expect(notifyUserSignup).not.toHaveBeenCalled();

		expect((await reset(await requestLink(changedAddress))).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
	});

	test("a used or expired link confirms nothing", async () => {
		const used = await requestLink();
		expect((await reset(used)).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, userId));
		expect((await reset(used)).status).toBe(400);
		expect(await isConfirmed()).toBe(false);

		const expired = await requestLink();
		await db
			.update(tables.verification)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(tables.verification.identifier, `reset-password:${expired}`));
		expect((await reset(expired)).status).toBe(400);
		expect(await isConfirmed()).toBe(false);
	});

	test("a token that was not mailed to the address confirms nothing", async () => {
		await db.insert(tables.verification).values({
			identifier: "reset-password:not-mailed",
			value: userId,
			expiresAt: new Date(Date.now() + 60_000),
		});
		expect((await reset("not-mailed")).status).toBe(200);
		expect(await isConfirmed()).toBe(false);

		expect((await reset(await requestLink())).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
	});

	test("a link mailed before a secret rotation confirms the address", async () => {
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "retained-test-secret");
		const token = await requestLink();
		vi.stubEnv(
			"GATEWAY_API_KEY_HASH_SECRET",
			"current-test-secret,retained-test-secret",
		);

		expect((await reset(token)).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
	});

	test("the other steps run when the invitations cannot be read", async () => {
		await invite();
		const token = await requestLink();
		const invitations = vi
			.spyOn(db.query.organizationInvite, "findMany")
			.mockRejectedValueOnce(new Error("unavailable"));

		try {
			expect((await reset(token)).status).toBe(200);
		} finally {
			invitations.mockRestore();
		}
		expect(await isConfirmed()).toBe(true);
		expect(checkIpAbuse).toHaveBeenCalledOnce();
		expect(notifyUserSignup).toHaveBeenCalledOnce();

		expect((await signIn(newPassword)).status).toBe(200);
		expect((await membership())?.role).toBe("developer");
	});

	test("one link opened twice at once confirms once", async () => {
		await invite();
		const token = await requestLink();
		const responses = await Promise.all([reset(token), reset(token)]);

		expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
		expect(await isConfirmed()).toBe(true);
		expect(notifyUserSignup).toHaveBeenCalledOnce();
	});

	test("two links opened at once confirm once", async () => {
		const tokens = [await requestLink(), await requestLink()];
		const responses = await Promise.all(tokens.map((token) => reset(token)));

		expect(responses.map((r) => r.status)).toEqual([200, 200]);
		expect(await isConfirmed()).toBe(true);
		expect(notifyUserSignup).toHaveBeenCalledOnce();
	});

	test("the password stays and the link still works when the address cannot be confirmed", async () => {
		const token = await requestLink();
		try {
			await db.execute(sql`create or replace function refuse_confirmation()
				returns trigger
				language plpgsql as $$ begin raise exception 'refused'; end $$`);
			await db.execute(sql`create trigger refuse_confirmation
				before update of email_verified on "user"
				for each row execute function refuse_confirmation()`);
			expect((await reset(token)).status).toBe(500);
		} finally {
			await db.execute(
				sql`drop function if exists refuse_confirmation cascade`,
			);
		}
		expect(await isConfirmed()).toBe(false);
		expect((await signIn(newPassword)).status).toBe(401);
		expect((await signIn(oldPassword)).status).toBe(200);

		expect((await reset(token)).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
	});

	test("a blocked account stays blocked and unconfirmed", async () => {
		await invite();
		const token = await requestLink();
		await db
			.update(tables.user)
			.set({ status: "deactivated" })
			.where(eq(tables.user.id, userId));

		expect((await reset(token)).status).toBe(200);

		expect(await isConfirmed()).toBe(false);
		expect(await membership()).toBeUndefined();
		expect((await signIn(newPassword)).status).toBe(403);

		await db
			.update(tables.user)
			.set({ status: "active" })
			.where(eq(tables.user.id, userId));
		expect((await reset(await requestLink())).status).toBe(200);
		expect(await isConfirmed()).toBe(true);
	});

	test("a removed member stays out", async () => {
		await invite("accepted");
		const [member] = await db
			.insert(tables.userOrganization)
			.values({ userId, organizationId: orgId, role: "developer" })
			.returning();
		const removal = await app.request(`/team/${orgId}/members/${member.id}`, {
			method: "DELETE",
			headers: { Cookie: adminCookie },
		});
		expect(removal.status).toBe(200);

		expect((await reset(await requestLink())).status).toBe(200);
		expect((await signIn(newPassword)).status).toBe(200);

		expect(await isConfirmed()).toBe(true);
		expect(await membership()).toBeUndefined();
	});
});

async function insertProvider({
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

function cookies(response: Response) {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

async function signInWithSso(id = providerId) {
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

async function insertPasskey() {
	await db.insert(tables.passkey).values({
		userId,
		publicKey: passkeyPublicKey().toString("base64"),
		credentialID: passkeyId,
		counter: 0,
		deviceType: "singleDevice",
		backedUp: false,
	});
}

async function signInWithPasskey() {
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
async function registerPasskey(cookie: string) {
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

/** Signs in through the provider, whose token and profile endpoints are stubbed. */
async function signInWithSocial(provider: "github" | "google") {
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
					return Response.json([
						{ email: "erin@example.net", primary: true, verified: true },
					]);
				case "https://oauth2.googleapis.com/token":
					return Response.json({
						access_token: "test",
						token_type: "bearer",
						id_token: [
							{ alg: "none" },
							{
								sub: "google-erin",
								email: address,
								email_verified: true,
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
		const started = await post("/auth/sign-in/social", {
			provider,
			callbackURL: "http://localhost:3002/dashboard",
		});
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

/** Approves a device in the browser and returns the code it signs in with. */
async function approveDevice(cookie: string): Promise<string> {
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

async function signInDevice(deviceCode: string) {
	return await post("/auth/device/token", {
		client_id: deviceClientId,
		device_code: deviceCode,
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
	});
}

describe("sign-in methods after a password reset", () => {
	let sessionCookie: string;
	let deviceCode: string;

	beforeEach(async () => {
		vi.stubEnv("SSO_ENABLED", "true");
		await db.insert(tables.organization).values({
			id: otherOrgId,
			name: "Other Org",
			billingEmail: "billing@example.org",
			plan: "enterprise",
			enterpriseFeatures: ["sso"],
		});
		await insertProvider({
			enforced: false,
			providerId: otherProviderId,
			domain: "example.org",
			organizationId: otherOrgId,
		});
		await db.insert(tables.account).values([
			{ accountId: address, providerId: otherProviderId, userId },
			{ accountId: "github-erin", providerId: "github", userId },
			{ accountId: "google-erin", providerId: "google", userId },
		]);
		await insertPasskey();
		const signedIn = await signIn(oldPassword);
		expect(signedIn.status).toBe(200);
		sessionCookie = cookies(signedIn);
		deviceCode = await approveDevice(sessionCookie);
	});

	async function signInMethods() {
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

	const allMethods = [
		"credential",
		"github",
		"google",
		otherProviderId,
		"passkey",
		"device",
	];

	async function sessionUser() {
		const response = await app.request("/auth/get-session", {
			headers: { Cookie: sessionCookie },
		});
		return await response.json();
	}

	test.each([true, false])(
		"only the new password remains when the reset confirms the address (Require SSO: %s)",
		async (enforced) => {
			await insertProvider({ enforced });
			expect(await signInMethods()).toEqual(allMethods);

			expect((await reset(await requestLink())).status).toBe(200);

			expect(await isConfirmed()).toBe(true);
			expect(await signInMethods()).toEqual(["credential"]);
			expect(await sessionUser()).toBeNull();
			expect((await signIn(oldPassword)).status).toBe(enforced ? 403 : 401);
			expect((await signInWithPasskey()).status).toBe(401);
			const device = await signInDevice(deviceCode);
			expect(device.status).toBe(400);
			expect(await device.json()).toMatchObject({ error: "invalid_grant" });
			const sso = await signInWithSso(otherProviderId);
			expect(sso.headers.get("location")).toContain("error=");
			expect(await db.query.session.findMany({ where: { userId } })).toEqual(
				[],
			);

			expect((await signIn(newPassword)).status).toBe(enforced ? 403 : 200);
		},
	);

	test("an account whose address was confirmed before keeps them", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, userId));

		expect((await reset(await requestLink())).status).toBe(200);

		expect(await signInMethods()).toEqual(allMethods);
		expect(await sessionUser()).toBeNull();
		expect((await signInWithPasskey()).status).toBe(200);
		expect((await signInDevice(deviceCode)).status).toBe(200);
		const sso = await signInWithSso(otherProviderId);
		expect(sso.headers.get("location")).toBe("http://localhost:3002/dashboard");
	});

	test("a reset that does not confirm the address keeps them", async () => {
		const token = await requestLink();
		await db
			.update(tables.user)
			.set({ email: changedAddress })
			.where(eq(tables.user.id, userId));

		expect((await reset(token)).status).toBe(200);

		expect(await isConfirmed()).toBe(false);
		expect(await signInMethods()).toEqual(allMethods);
	});

	test("methods added after the reset stay after another reset", async () => {
		expect((await reset(await requestLink())).status).toBe(200);
		await insertPasskey();
		await db
			.insert(tables.account)
			.values({ accountId: "github-erin", providerId: "github", userId });

		expect((await reset(await requestLink(), oldPassword)).status).toBe(200);

		expect(await signInMethods()).toEqual(["credential", "github", "passkey"]);
	});

	test("nothing changes when a sign-in method cannot be removed", async () => {
		const token = await requestLink();
		try {
			await db.execute(sql`create or replace function refuse_removal()
				returns trigger
				language plpgsql as $$ begin raise exception 'refused'; end $$`);
			await db.execute(sql`create trigger refuse_removal
				before delete on passkey
				for each row execute function refuse_removal()`);
			expect((await reset(token)).status).toBe(500);
		} finally {
			await db.execute(sql`drop function if exists refuse_removal cascade`);
		}

		expect(await isConfirmed()).toBe(false);
		expect(await signInMethods()).toEqual(allMethods);
		expect((await signIn(oldPassword)).status).toBe(200);
	});

	const sessionCount = async () =>
		await db.$count(tables.session, eq(tables.session.userId, userId));

	/** Resolves once this many requests wait for a database lock. */
	async function waitForLocks(count: number) {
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

	/** Sends the request together with a reset; the reset completes first. */
	async function sendWithReset(request: () => Promise<Response>) {
		const token = await requestLink();
		await db.execute(sql`create or replace function hold_reset() returns trigger
			language plpgsql as $$ begin
				perform pg_advisory_xact_lock(5748);
				return new;
			end $$`);
		await db.execute(sql`create trigger hold_reset
			before update of password on account
			for each row execute function hold_reset()`);
		try {
			const [resetting, sent] = await db.transaction(async (tx) => {
				await tx.execute(sql`select pg_advisory_xact_lock(5748)`);
				const resetRequest = reset(token);
				await waitForLocks(1);
				const otherRequest = request();
				await waitForLocks(2);
				// In arrays, so that they are awaited only after the release.
				return [[resetRequest], [otherRequest]];
			});
			expect((await resetting[0]).status).toBe(200);
			return await sent[0];
		} finally {
			await db.execute(sql`drop function if exists hold_reset cascade`);
		}
	}

	const requests: [string, () => Promise<Response>, number][] = [
		["a passkey sign-in", signInWithPasskey, 401],
		["an approved device code", () => signInDevice(deviceCode), 400],
		["a GitHub sign-in", () => signInWithSocial("github"), 302],
		["an SSO sign-in", () => signInWithSso(otherProviderId), 302],
		["a new passkey", () => registerPasskey(sessionCookie), 401],
		["a password sign-in", () => signIn(oldPassword), 401],
	];

	test.each(requests)(
		"only the new password remains when %s arrives together with the reset",
		async (_name, request, status) => {
			await invite();

			const response = await sendWithReset(request);

			expect(response.status).toBe(status);
			expect(await isConfirmed()).toBe(true);
			expect(await signInMethods()).toEqual(["credential"]);
			expect(await sessionCount()).toBe(0);
			const me = await app.request("/user/me", {
				headers: { Cookie: cookies(response) },
			});
			expect(me.status).toBe(401);
			expect((await signIn(newPassword)).status).toBe(200);
		},
	);

	test.each(requests.slice(0, 4))(
		"%s starts a session and keeps the others",
		async (_name, request) => {
			expect(await sessionCount()).toBe(1);

			const response = await request();

			expect(response.status).toBeLessThan(400);
			expect(response.headers.get("location") ?? "").not.toContain("error=");
			expect(await sessionCount()).toBe(2);
			expect(await sessionUser()).toMatchObject({ user: { id: userId } });
		},
	);

	test("a signed-in member adds a passkey", async () => {
		expect((await registerPasskey(sessionCookie)).status).toBe(200);

		expect(await signInMethods()).toEqual([
			...allMethods.slice(0, 5),
			"passkey",
			"device",
		]);
		expect(await sessionUser()).toMatchObject({ user: { id: userId } });
	});

	test.each([
		[
			"passkey",
			signInWithPasskey,
			() => vi.spyOn(db.query.passkey, "findFirst"),
		],
		[
			"GitHub",
			() => signInWithSocial("github"),
			() => vi.spyOn(db.query.account, "findFirst"),
		],
		[
			"SSO",
			() => signInWithSso(otherProviderId),
			() => vi.spyOn(db.query.account, "findFirst"),
		],
	] as const)(
		"no %s session starts when the check fails",
		async (_name, request, spyOnCheck) => {
			const check = spyOnCheck().mockRejectedValue(new Error("unavailable"));
			let response: Response;
			try {
				response = await request();
				expect(check).toHaveBeenCalled();
			} finally {
				check.mockRestore();
			}

			expect(response.status).toBe(500);
			expect(cookies(response)).not.toContain("session_token");
			expect(await sessionCount()).toBe(1);
		},
	);

	test.each([
		["passkey is added", () => registerPasskey(sessionCookie)],
		["device signs in", () => signInDevice(deviceCode)],
	])("no %s when the account cannot be locked", async (_name, request) => {
		const transaction = vi
			.spyOn(db, "transaction")
			.mockRejectedValueOnce(new Error("unavailable"));
		try {
			expect((await request()).status).toBe(500);
		} finally {
			transaction.mockRestore();
		}

		expect(await signInMethods()).toEqual(allMethods);
		expect(await sessionCount()).toBe(1);
	});

	test("a device is approved only while the session exists", async () => {
		const started = await post("/auth/device/code", {
			client_id: deviceClientId,
		});
		const { user_code: userCode } = (await started.json()) as {
			user_code: string;
		};
		await app.request(`/auth/device?user_code=${userCode}`, {
			headers: { Cookie: sessionCookie },
		});

		const approval = await db.transaction(async (tx) => {
			await tx.execute(
				sql`select id from "user" where id = ${userId} for update`,
			);
			await tx.execute(sql`lock table device_code in access exclusive mode`);
			const request = post(
				"/auth/device/approve",
				{ userCode },
				{ Cookie: sessionCookie, Origin: "http://localhost:3002" },
			);
			await waitForLocks(1);
			await tx.delete(tables.session).where(eq(tables.session.userId, userId));
			return [request];
		});

		expect((await approval[0]).status).toBe(401);
		const code = await db.query.deviceCode.findFirst({ where: { userCode } });
		expect(code?.status).toBe("pending");
	});

	test("a device that waits for approval is told to keep polling", async () => {
		const started = await post("/auth/device/code", {
			client_id: deviceClientId,
		});
		const { device_code: waiting, user_code: userCode } =
			(await started.json()) as { device_code: string; user_code: string };
		const unclaimed = await signInDevice(waiting);
		expect(await unclaimed.json()).toMatchObject({
			error: "authorization_pending",
		});
		await app.request(`/auth/device?user_code=${userCode}`, {
			headers: { Cookie: sessionCookie },
		});
		await db
			.update(tables.deviceCode)
			.set({ lastPolledAt: null })
			.where(eq(tables.deviceCode.userCode, userCode));
		const claimed = await signInDevice(waiting);
		expect(await claimed.json()).toMatchObject({
			error: "authorization_pending",
		});
		// The refused poll still counts towards the polling interval.
		const early = await signInDevice(waiting);
		expect(await early.json()).toMatchObject({ error: "slow_down" });
	});

	const removalNotice = "add them again";

	test("the mail says so when the reset confirms the address", async () => {
		await requestLink();
		const text = vi.mocked(sendTransactionalEmail).mock.lastCall?.[0].text;
		expect(text).toContain(removalNotice);
		expect(text).toContain("add and verify its domain on the SSO connection");
		expect(text).toContain("Your API keys stay active. Review them");
		expect(text).toContain(
			"Also review the members of your organization: people who were added before stay members.",
		);
	});

	test.each([{ emailVerified: true }, { status: "deactivated" as const }])(
		"the mail does not say so for an account with %o",
		async (values) => {
			await db
				.update(tables.user)
				.set(values)
				.where(eq(tables.user.id, userId));
			await requestLink();
			expect(
				vi.mocked(sendTransactionalEmail).mock.lastCall?.[0].text,
			).not.toContain(removalNotice);
		},
	);
});

describe("directory sync after a password reset", () => {
	beforeEach(async () => {
		vi.stubEnv("SSO_ENABLED", "true");
		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint(scimToken),
			maskedToken: "scim…",
			organizationId: orgId,
			createdBy: "test-user-id",
		});
	});

	async function push() {
		return await post(
			"/scim/v2/Users",
			{ userName: address, active: true },
			{ Authorization: `Bearer ${scimToken}` },
		);
	}

	async function currentUser(response: Response) {
		const me = await app.request("/user/me", {
			headers: { Cookie: cookies(response) },
		});
		expect(me.status).toBe(200);
		return ((await me.json()) as { user: { id: string } }).user.id;
	}

	test.each([true, false])(
		"the push succeeds and the person signs in with SSO (Require SSO: %s)",
		async (enforced) => {
			await insertProvider({ enforced });
			const refused = await push();
			expect(refused.status).toBe(409);
			expect(((await refused.json()) as { detail: string }).detail).toBe(
				"The email address of the existing account is not confirmed. Ask the person to reset their password, then retry.",
			);

			expect((await reset(await requestLink())).status).toBe(200);

			expect((await push()).status).toBe(201);
			expect((await membership())?.role).toBe("developer");
			expect((await signIn(newPassword)).status).toBe(enforced ? 403 : 200);

			const signedIn = await signInWithSso();
			expect(signedIn.headers.get("location")).toBe(
				"http://localhost:3002/dashboard",
			);
			expect(await currentUser(signedIn)).toBe(userId);
		},
	);

	test("a blocked account is not told to reset the password", async () => {
		await db
			.update(tables.user)
			.set({ status: "deactivated" })
			.where(eq(tables.user.id, userId));

		const refused = await push();

		expect(refused.status).toBe(409);
		expect(((await refused.json()) as { detail: string }).detail).toBe(
			"The email address of the existing account is not confirmed, and a password reset does not confirm it. Contact support, then retry.",
		);
	});

	test("the directory links a person whose invitation the reset accepted", async () => {
		const headers = { Authorization: `Bearer ${scimToken}` };
		await invite();
		expect((await push()).status).toBe(409);

		expect((await reset(await requestLink())).status).toBe(200);

		// A directory looks a person up before it creates or updates them.
		const filter = encodeURIComponent(`userName eq "${address}"`);
		const found = await app.request(`/scim/v2/Users?filter=${filter}`, {
			headers,
		});
		expect(await found.json()).toMatchObject({
			totalResults: 1,
			Resources: [{ id: userId, active: true }],
		});
		const linked = await app.request(`/scim/v2/Users/${userId}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({
				userName: address,
				externalId: "directory-erin",
				active: true,
			}),
		});
		expect(linked.status).toBe(200);
		expect((await membership())?.scimExternalId).toBe("directory-erin");
	});
});
