import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { getApiBaseUrl } from "@/lib/api-url.js";
import { isolatePasswordResetQuota } from "@/testing-password-reset.js";
import {
	readSamlRequest,
	signedSamlResponse,
	testIdp,
} from "@/testing-saml.js";
import { createTestUser, deleteAll } from "@/testing.js";
import { checkIpAbuse } from "@/utils/abuse-ip.js";
import { notifyUserSignup } from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, sql, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

// Hoisted above the imports: the auth config reads it at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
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

	test("the sign-in after a reset joins the organization of the address's domain once", async () => {
		await db
			.update(tables.organization)
			.set({ ssoAutoJoinDomain: "example.com" })
			.where(eq(tables.organization.id, orgId));
		await insertProvider({ enforced: false });

		expect((await reset(await requestLink())).status).toBe(200);
		await db
			.insert(tables.account)
			.values({ accountId: "google-erin", providerId: "google", userId });
		expect((await signIn(newPassword)).status).toBe(200);
		expect((await signIn(newPassword)).status).toBe(200);

		expect((await membership())?.role).toBe("developer");
		expect(
			(await auditActions()).filter((a) => a === "team_member.auto_join"),
		).toHaveLength(1);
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

async function insertPasskey() {
	const { x, y } = passkeyPair.publicKey.export({ format: "jwk" });
	// COSE: { kty: EC2, alg: ES256, crv: P-256, x, y }
	const publicKey = Buffer.concat([
		Buffer.from("a5010203262001215820", "hex"),
		Buffer.from(x!, "base64url"),
		Buffer.from("225820", "hex"),
		Buffer.from(y!, "base64url"),
	]).toString("base64");
	await db.insert(tables.passkey).values({
		userId,
		publicKey,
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

	const removalNotice = "add them again";

	test("the mail says so when the reset confirms the address", async () => {
		await requestLink();
		expect(vi.mocked(sendTransactionalEmail).mock.lastCall?.[0].text).toContain(
			removalNotice,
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
