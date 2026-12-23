import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";

// Hoisted above the imports: the auth config reads these at module load.
vi.hoisted(() => {
	for (const provider of ["GITHUB", "GOOGLE"]) {
		process.env[`${provider}_CLIENT_ID`] = "client-id";
		process.env[`${provider}_CLIENT_SECRET`] = "client-secret";
	}
});

const ORG_ID = "removal-org";
const PROVIDER_ID = "removal-sso";
const DOMAIN = "removal-spec.dev";
const IDP = `https://idp.${DOMAIN}`;
const UI_URL = "http://localhost:3002";
const email = `jane@${DOMAIN}`;
const password = "Password123!";
const scimToken = "scim_removal_spec_token_0123456789";

const encode = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

// Answers of the sign-in providers; nothing here may reach a third party.
function providerAnswer(url: string): unknown {
	switch (url) {
		case "https://oauth2.googleapis.com/token":
			return {
				access_token: "token",
				token_type: "bearer",
				id_token: `${encode({ alg: "none" })}.${encode({
					sub: "google-jane",
					email,
					email_verified: true,
					name: "Jane",
				})}.x`,
			};
		case "https://github.com/login/oauth/access_token":
		case `${IDP}/token`:
			return { access_token: "token", token_type: "bearer" };
		case "https://api.github.com/user":
			return { id: 1, login: "jane" };
		case "https://api.github.com/user/emails":
			return [{ email, primary: true, verified: true }];
		case `${IDP}/userinfo`:
			return { sub: "idp-jane", email, email_verified: true, name: "Jane" };
		default:
			throw new Error(`Unexpected request to ${url}`);
	}
}

async function post(path: string, body: unknown, cookie = "") {
	return await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", cookie },
		body: JSON.stringify(body),
	});
}

// Goes to the provider and back, as the login page does.
async function signInAt(start: string, body: unknown, callback: string) {
	const started = await post(start, body);
	expect(started.status, await started.clone().text()).toBe(200);
	const { url } = (await started.json()) as { url: string };
	const state = new URL(url).searchParams.get("state") ?? "";
	const response = await app.request(
		`${callback}?code=code&state=${encodeURIComponent(state)}`,
		{
			headers: {
				cookie: started.headers
					.getSetCookie()
					.map((cookie) => cookie.split(";")[0])
					.join("; "),
			},
		},
	);
	expect(response.status).toBe(302);
	expect(response.headers.get("location")).toBe(`${UI_URL}/dashboard`);
}

const social = (provider: string) => () =>
	signInAt(
		"/auth/sign-in/social",
		{ provider, requestSignUp: true, callbackURL: `${UI_URL}/dashboard` },
		`/auth/callback/${provider}`,
	);

const signIns = {
	Google: social("google"),
	GitHub: social("github"),
	password: async () => {
		const response = await post("/auth/sign-in/email", { email, password });
		expect(response.status).toBe(200);
	},
	SSO: () =>
		signInAt(
			"/auth/sign-in/sso",
			{ providerId: PROVIDER_ID, callbackURL: `${UI_URL}/dashboard` },
			`/auth/sso/callback/${PROVIDER_ID}`,
		),
};

type SignIn = keyof typeof signIns;
const signInNames = Object.keys(signIns) as SignIn[];

async function membership() {
	const user = await db.query.user.findFirst({
		where: { email: { eq: email } },
		columns: { id: true },
	});
	return user
		? await db.query.userOrganization.findFirst({
				where: {
					organizationId: { eq: ORG_ID },
					userId: { eq: user.id },
				},
			})
		: undefined;
}

describe("return of a removed member", () => {
	let ownerCookie = "";

	beforeEach(async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
			Response.json(
				providerAnswer(input instanceof Request ? input.url : String(input)),
			),
		);
		ownerCookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Removal Org",
			billingEmail: `owner@${DOMAIN}`,
			plan: "enterprise",
			seats: 50,
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORG_ID,
			role: "owner",
		});
		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint(scimToken),
			maskedToken: "scim_...",
			organizationId: ORG_ID,
			createdBy: "test-user-id",
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await deleteAll();
	});

	// An organization has either an SSO connection or the Google domain.
	async function configure(signIn: SignIn) {
		if (signIn === "SSO") {
			await db.insert(tables.ssoProvider).values({
				issuer: IDP,
				domain: DOMAIN,
				providerId: PROVIDER_ID,
				organizationId: ORG_ID,
				domainVerified: true,
				oidcConfig: JSON.stringify({
					issuer: IDP,
					clientId: "client-id",
					clientSecret: "client-secret",
					authorizationEndpoint: `${IDP}/authorize`,
					tokenEndpoint: `${IDP}/token`,
					userInfoEndpoint: `${IDP}/userinfo`,
					jwksEndpoint: `${IDP}/jwks`,
					tokenEndpointAuthentication: "client_secret_post",
					discoveryEndpoint: `${IDP}/.well-known/openid-configuration`,
					pkce: false,
				}),
			});
		} else {
			await db
				.update(tables.organization)
				.set({ ssoAutoJoinDomain: DOMAIN, ssoAutoJoinVerifiedDomain: DOMAIN })
				.where(eq(tables.organization.id, ORG_ID));
		}
	}

	// An account that can use every sign-in; the Google login allows auto-join.
	async function createAccount(id = "jane") {
		await db
			.insert(tables.user)
			.values({ id, email, name: "Jane", emailVerified: true });
		await db.insert(tables.account).values([
			{
				id: `${id}-credential`,
				accountId: id,
				providerId: "credential",
				userId: id,
				password: await hashPassword(password),
			},
			{
				id: `${id}-google`,
				accountId: "google-jane",
				providerId: "google",
				userId: id,
			},
		]);
	}

	async function removeOnTeamPage() {
		const member = await membership();
		const response = await app.request(
			`/team/${ORG_ID}/members/${member?.id}`,
			{ method: "DELETE", headers: { cookie: ownerCookie } },
		);
		expect(response.status).toBe(200);
		expect(await membership()).toBeUndefined();
	}

	async function invite() {
		const response = await post(
			`/team/${ORG_ID}/members`,
			{ email, role: "admin" },
			ownerCookie,
		);
		expect(response.status).toBe(200);
	}

	async function scim(method: string, path = "", body?: object) {
		return await app.request(`/scim/v2/Users${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${scimToken}`,
				"Content-Type": "application/scim+json",
			},
			body: body && JSON.stringify(body),
		});
	}
	const payload = {
		userName: email,
		emails: [{ value: email, primary: true }],
	};
	const patch = (active: boolean) => ({
		Operations: [{ op: "replace", value: { active } }],
	});
	const syncs = {
		POST: async () => await scim("POST", "", { ...payload, active: true }),
		PUT: async () => await scim("PUT", "/jane", { ...payload, active: true }),
		PATCH: async () => await scim("PATCH", "/jane", patch(true)),
	};
	type Sync = keyof typeof syncs;
	const syncNames = Object.keys(syncs) as Sync[];

	const signedUp = () => db.$count(tables.user, eq(tables.user.email, email));

	test.each(signInNames)(
		"%s sign-in joins once, and after a removal only by invite",
		async (signIn) => {
			await configure(signIn);
			await createAccount();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("developer");

			await removeOnTeamPage();
			await signIns[signIn]();
			expect(await membership()).toBeUndefined();

			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test.each(["Google", "SSO"] as const)(
		"%s sign-up with the address of a removed member needs an invite",
		async (signIn) => {
			await configure(signIn);
			await signIns[signIn]();
			expect((await membership())?.role).toBe("developer");

			await removeOnTeamPage();
			await db.delete(tables.user).where(eq(tables.user.email, email));
			await signIns[signIn]();
			expect(await signedUp()).toBe(1);
			expect(await membership()).toBeUndefined();

			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test("a new address does not end a removal", async () => {
		await configure("Google");
		await createAccount();
		await signIns.Google();
		await removeOnTeamPage();
		const removal = await db.query.organizationMemberRemoval.findFirst();
		expect(removal).toMatchObject({ userId: "jane", email, source: "team" });

		await db
			.update(tables.organizationMemberRemoval)
			.set({ email: `jane.old@${DOMAIN}` });
		await signIns.Google();
		expect(await membership()).toBeUndefined();
	});

	test("a removal that is only in the audit log counts", async () => {
		await configure("Google");
		await createAccount();
		await signIns.Google();
		await removeOnTeamPage();
		await db.delete(tables.organizationMemberRemoval);

		await signIns.Google();
		expect(await membership()).toBeUndefined();

		await db.delete(tables.user).where(eq(tables.user.email, email));
		await signIns.Google();
		expect(await signedUp()).toBe(1);
		expect(await membership()).toBeUndefined();
	});

	test.each(syncNames)(
		"directory sync (%s) does not add a member removed on the Team page",
		async (sync) => {
			await createAccount();
			expect((await syncs[sync]()).ok).toBe(true);
			await removeOnTeamPage();

			const response = await syncs[sync]();
			expect(response.status).toBe(409);
			expect(((await response.json()) as { detail: string }).detail).toContain(
				"Invite them there",
			);
			expect(await membership()).toBeUndefined();
			const [failure] = await db.query.auditLog.findMany({
				where: { action: { eq: "scim.user.provision_failed" } },
			});
			expect(failure?.metadata).toMatchObject({
				targetUserId: "jane",
				reason: "removed_member",
			});

			// Either way back is an administrator's decision.
			await invite();
			expect((await syncs[sync]()).ok).toBe(true);
			expect(await membership()).toBeDefined();
		},
	);

	test.each(syncNames)(
		"directory sync (%s) adds a member again after the directory removed them",
		async (sync) => {
			await configure("Google");
			await createAccount();
			expect((await syncs[sync]()).ok).toBe(true);
			expect((await scim("PATCH", "/jane", patch(false))).status).toBe(200);
			expect(await membership()).toBeUndefined();

			await signIns.Google();
			expect(await membership()).toBeUndefined();

			expect((await syncs[sync]()).ok).toBe(true);
			expect((await membership())?.role).toBe("developer");
		},
	);

	test.each<[string, () => Promise<Response>, boolean]>([
		["DELETE", async () => await scim("DELETE", "/jane"), true],
		["PATCH", async () => await scim("PATCH", "/jane", patch(false)), true],
		[
			"PUT",
			async () => await scim("PUT", "/jane", { ...payload, active: false }),
			true,
		],
		[
			"a profile change",
			async () =>
				await scim("PATCH", "/jane", {
					Operations: [{ op: "replace", path: "displayName", value: "J" }],
				}),
			false,
		],
	])(
		"%s from the directory decides whether its next assignment adds a removed member",
		async (_name, send, added) => {
			await createAccount();
			await syncs.POST();
			await removeOnTeamPage();
			await send();

			expect((await syncs.POST()).ok).toBe(added);
			expect((await membership()) !== undefined).toBe(added);
		},
	);
});
