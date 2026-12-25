import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";
import { deleteUserUnlessLegalHold } from "@/lib/account-deletion.js";
import {
	getEmailChangeConfirmationRateLimitKey,
	getEmailChangeProofRateLimitKeys,
	getEmailChangeRateLimitKeys,
} from "@/lib/email-change.js";
import { lockOrganizationMembership } from "@/lib/enterprise-seats.js";
import {
	deleteMemberRemovals,
	endMemberRemoval,
	keepMemberRemoval,
	MemberRemovedError,
	readAuditedHistory,
	recordEmailChange,
	recordMemberRemoval,
} from "@/lib/member-removals.js";
import { acceptPendingInvitesForUser } from "@/lib/team-invites.js";
import { createTestUser, deleteAll } from "@/testing.js";
import * as mail from "@/utils/email.js";

import { and, databaseNow, db, eq, sql, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";
import {
	getExternalIdHashes,
	getMailboxHashes,
} from "@llmgateway/shared/email-comparison";

// Hoisted above the imports: the auth config reads these at module load.
vi.hoisted(() => {
	for (const provider of ["GITHUB", "GOOGLE"]) {
		process.env[`${provider}_CLIENT_ID`] = "client-id";
		process.env[`${provider}_CLIENT_SECRET`] = "client-secret";
	}
});

type Transaction = Parameters<typeof recordMemberRemoval>[0];

const ORG_ID = "removal-org";
const PROVIDER_ID = "removal-sso";
const DOMAIN = "removal-spec.dev";
const IDP = `https://idp.${DOMAIN}`;
const UI_URL = "http://localhost:3002";
const email = `jane@${DOMAIN}`;
const newEmail = `jane.new@${DOMAIN}`;
const personalEmail = "jane@personal-mail.dev";
const externalId = "directory-jane";
// The address the sign-in providers and the directory vouch for.
let identity = email;
// Set when the login keeps its id although the address changed.
let lastingId = "";
const password = "Password123!";
const scimToken = "scim_removal_spec_token_0123456789";

const EIGHT_DAYS_MS = 8 * 86_400_000;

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
					sub:
						lastingId ||
						(identity === email ? "google-jane" : `google-${identity}`),
					email: identity,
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
			return [{ email: identity, primary: true, verified: true }];
		case `${IDP}/userinfo`:
			return {
				sub: lastingId || `idp-${identity}`,
				email: identity,
				email_verified: true,
				name: "Jane",
			};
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
// The sign-ins that add a person to an organization by themselves.
const joiningSignIns = ["Google", "SSO"] as const;

async function membership() {
	const user = await db.query.user.findFirst({
		where: { email: { eq: identity } },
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
		identity = email;
		lastingId = "";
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
		vi.unstubAllEnvs();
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

	async function invite(
		role: "admin" | "developer" = "admin",
		projectIds?: string[],
	) {
		const response = await post(
			`/team/${ORG_ID}/members`,
			{ email: identity, role, projectIds },
			ownerCookie,
		);
		expect(response.status).toBe(200);
	}

	// Confirms the new address with the link that is mailed to it.
	async function changeAddress(from: string, to: string) {
		const user = await db.query.user.findFirst({
			where: { email: { eq: from } },
		});
		const keys = [
			...getEmailChangeRateLimitKeys(user!.id, to),
			...getEmailChangeProofRateLimitKeys(user!.id, new Headers()),
			getEmailChangeConfirmationRateLimitKey(new Headers()),
		];
		await redisClient.del(...keys);
		const send = vi.spyOn(mail, "sendTransactionalEmail");
		const login = await post("/auth/sign-in/email", { email: from, password });
		const requested = await app.request("/user/me", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				cookie: login.headers.getSetCookie().join("; "),
			},
			body: JSON.stringify({ email: to, currentPassword: password }),
		});
		expect(requested.status, await requested.clone().text()).toBe(200);
		const text = send.mock.calls
			.map(([message]) => message)
			.filter((message) => message.to === to)
			.at(-1)?.text;
		const token = text?.match(/#([a-f0-9]{64})/)?.[1];
		expect((await post("/user/email/confirm", { token })).status).toBe(200);
		await redisClient.del(...keys);
	}

	const deleteAccount = (address: string) =>
		db.delete(tables.user).where(eq(tables.user.email, address));
	const removals = () =>
		db.query.organizationMemberHistory.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
	const audited = (
		action: "team_member.auto_join_skipped" | "scim.user.provision_failed",
	) =>
		db.query.auditLog.findMany({
			where: { organizationId: { eq: ORG_ID }, action: { eq: action } },
		});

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
	const payload = () => ({
		userName: identity,
		emails: [{ value: identity, primary: true }],
	});
	const patch = (active: boolean) => ({
		Operations: [{ op: "replace", value: { active } }],
	});
	const syncs = {
		POST: async () => await scim("POST", "", { ...payload(), active: true }),
		PUT: async () => await scim("PUT", "/jane", { ...payload(), active: true }),
		PATCH: async () => await scim("PATCH", "/jane", patch(true)),
	};
	type Sync = keyof typeof syncs;
	const syncNames = Object.keys(syncs) as Sync[];

	const signedUp = () =>
		db.$count(tables.user, eq(tables.user.email, identity));
	async function expectOutside() {
		expect(await signedUp()).toBe(1);
		expect(await membership()).toBeUndefined();
	}
	async function removeMember(signIn?: SignIn) {
		if (signIn) {
			await configure(signIn);
		}
		await createAccount();
		await syncs.POST();
		await removeOnTeamPage();
	}

	test.each(joiningSignIns)(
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

	test.each(["password", "GitHub"] as const)(
		"%s sign-in joins by invite only, also with a linked Google login",
		async (signIn) => {
			await configure(signIn);
			await createAccount();
			await signIns.Google();
			await removeOnTeamPage();
			await db.delete(tables.organizationMemberHistory);
			await db.delete(tables.auditLog);

			await signIns[signIn]();
			expect(await membership()).toBeUndefined();
			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test("only a Google login on the domain joins", async () => {
		await configure("Google");
		await createAccount();
		await db.insert(tables.account).values({
			accountId: `google-${personalEmail}`,
			providerId: "google",
			userId: "jane",
		});
		identity = personalEmail;
		await signIns.Google();
		identity = email;
		expect(await membership()).toBeUndefined();

		await signIns.Google();
		expect((await membership())?.role).toBe("developer");
	});

	test("the address of the Google login counts as the person's", async () => {
		await removeMember("Google");
		await db.delete(tables.account).where(eq(tables.account.id, "jane-google"));
		await db.insert(tables.user).values({
			id: "second",
			email: newEmail,
			name: "Jane",
			emailVerified: true,
		});
		await db.insert(tables.account).values({
			accountId: "google-jane",
			providerId: "google",
			userId: "second",
		});
		await signIns.Google();
		identity = newEmail;
		expect(await membership()).toBeUndefined();
	});

	test.each(["Google", "SSO"] as const)(
		"%s sign-up with the address of a removed member needs an invite",
		async (signIn) => {
			await configure(signIn);
			await signIns[signIn]();
			expect((await membership())?.role).toBe("developer");

			await removeOnTeamPage();
			await db.delete(tables.user).where(eq(tables.user.email, email));
			await signIns[signIn]();
			await expectOutside();

			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test("a removal is stored without the address", async () => {
		await removeMember();
		const rows = await removals();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			userId: "jane",
			source: "team",
			mailboxHashes: [getMailboxHashes(email)[0]],
			endedAt: null,
		});
		expect(JSON.stringify(rows)).not.toContain(DOMAIN);
	});

	test.each([
		["Google", "is gone"],
		["SSO", "is gone"],
		["directory", "is gone"],
		["directory", "still exists"],
	] as const)(
		"an address used before the removal is not added (%s) when the account %s",
		async (way, account) => {
			await configure(way === "SSO" ? "SSO" : "Google");
			await createAccount();
			await signIns[way === "SSO" ? "SSO" : "Google"]();
			await changeAddress(email, newEmail);
			identity = newEmail;
			await removeOnTeamPage();
			if (account === "is gone") {
				await deleteAccount(newEmail);
			}

			identity = email;
			if (way === "directory") {
				expect((await syncs.POST()).status).toBe(409);
				expect(await signedUp()).toBe(0);
			} else {
				await signIns[way]();
				expect(await signedUp()).toBe(1);
			}
			expect(await membership()).toBeUndefined();
		},
	);

	test("an address set after the removal is not added", async () => {
		await removeMember("Google");
		await changeAddress(email, newEmail);
		await deleteAccount(newEmail);

		identity = newEmail;
		await signIns.Google();
		await expectOutside();
	});

	const renamed = {
		POST: async () =>
			await scim("POST", "", { ...payload(), externalId, active: true }),
		PUT: async () =>
			await scim("PUT", "/second", { ...payload(), externalId, active: true }),
	};

	test.each([
		["POST", "still exists"],
		["POST", "is gone"],
		["PUT", "still exists"],
	] as const)(
		"directory sync (%s) knows a person by the directory's id when the account %s",
		async (sync, account) => {
			await configure("SSO");
			await createAccount();
			expect((await renamed.POST()).status).toBe(201);
			await removeOnTeamPage();
			const [stored] = await removals();
			expect(stored.externalIdHash).toBe(getExternalIdHashes(externalId)[0]);
			expect(JSON.stringify(stored)).not.toContain(externalId);
			if (account === "is gone") {
				await deleteAccount(email);
			}

			identity = newEmail;
			if (sync === "PUT") {
				await db.insert(tables.user).values({
					id: "second",
					email: newEmail,
					name: "Jane",
					emailVerified: true,
				});
				// Known without a removal, like someone who left.
				await db.insert(tables.organizationMemberHistory).values({
					organizationId: ORG_ID,
					userId: "second",
					mailboxHashes: getMailboxHashes(newEmail),
				});
			}
			expect((await renamed[sync]()).status).toBe(409);
			expect((await renamed[sync]()).status).toBe(409);
			expect(await audited("scim.user.provision_failed")).toHaveLength(1);

			// The rejected push tells the new address.
			await signIns.SSO();
			await expectOutside();

			await invite();
			expect((await renamed.POST()).status).toBe(201);
			expect((await membership())?.role).toBe("admin");
		},
	);

	const patchJane = async (...operations: object[]) =>
		await scim("PATCH", "/jane", { Operations: operations });
	// Each way a directory sends a new address for an account.
	const renames = {
		PUT: syncs.PUT,
		"PUT with userName": async () =>
			await scim("PUT", "/jane", {
				...payload(),
				emails: [{ value: email, primary: true }],
			}),
		"PUT with a primary email": async () =>
			await scim("PUT", "/jane", {
				userName: email,
				emails: [{ value: email }, { value: identity, primary: true }],
			}),
		"PATCH of userName": async () =>
			await patchJane({ op: "Replace", path: "userName", value: identity }),
		"PATCH of an email": async () =>
			await patchJane({
				op: "Add",
				path: 'emails[type eq "work"].value',
				value: identity,
			}),
		"PATCH of the primary email": async () =>
			await patchJane({
				op: "replace",
				path: "emails[primary eq true].value",
				value: identity,
			}),
		"PATCH with a value": async () =>
			await patchJane({
				op: "replace",
				value: { emails: [{ value: identity }] },
			}),
	};
	type Rename = keyof typeof renames;

	test.each(
		(Object.keys(renames) as Rename[]).flatMap((rename) =>
			joiningSignIns.flatMap((signIn) => [
				[rename, "before", signIn] as const,
				[rename, "after", signIn] as const,
			]),
		),
	)(
		"an address the directory sent (%s) %s the removal needs an invite (%s)",
		async (rename, when, signIn) => {
			await configure(signIn);
			await createAccount();
			await syncs.POST();
			if (when === "before") {
				identity = newEmail;
				expect((await renames[rename]()).status).toBe(200);
				identity = email;
				expect(await membership()).toBeDefined();
			}
			await removeOnTeamPage();
			identity = newEmail;
			if (when === "after") {
				expect((await renames[rename]()).ok).toBe(false);
			}
			await db
				.delete(tables.account)
				.where(eq(tables.account.id, "jane-google"));
			await signIns[signIn]();
			await expectOutside();

			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test("a userName that is not the email counts from the first push on", async () => {
		await configure("SSO");
		const response = await scim("POST", "", {
			...payload(),
			userName: newEmail,
			active: true,
		});
		expect(response.status).toBe(201);
		await removeOnTeamPage();
		identity = newEmail;
		await signIns.SSO();
		await expectOutside();
	});

	test("a member whose address the directory changes stays", async () => {
		await configure("SSO");
		await createAccount();
		await syncs.POST();
		identity = newEmail;
		expect((await syncs.PUT()).status).toBe(200);
		await signIns.SSO();
		expect((await membership())?.role).toBe("developer");
		identity = email;
		expect(await membership()).toBeDefined();
		await signIns.SSO();
		expect((await removals()).filter((row) => row.removedAt)).toEqual([]);
		expect(await audited("team_member.auto_join_skipped")).toEqual([]);
	});

	test.each<[string, () => Promise<Response>, number]>([
		["POST", async () => await renamed.POST(), 409],
		[
			"PATCH of the attribute",
			async () =>
				await patchJane({ op: "add", path: "externalId", value: externalId }),
			200,
		],
		[
			"PATCH with a value",
			async () => await patchJane({ op: "replace", value: { externalId } }),
			200,
		],
	])(
		"the directory's id of a current member is kept (%s)",
		async (_name, push, status) => {
			await configure("SSO");
			await createAccount();
			await signIns.SSO();
			expect((await push()).status).toBe(status);
			expect((await membership())?.scimExternalId).toBe(externalId);

			await removeOnTeamPage();
			identity = newEmail;
			expect((await renamed.POST()).status).toBe(409);
			expect(await signedUp()).toBe(0);
		},
	);

	test("a rejected push tells the directory's id", async () => {
		await removeMember("SSO");
		expect((await renamed.POST()).status).toBe(409);
		identity = newEmail;
		expect((await renamed.POST()).status).toBe(409);
		expect(await signedUp()).toBe(0);
	});

	test("an address outside the verified domains accepts no invitation", async () => {
		await configure("SSO");
		await createAccount();
		await signIns.SSO();
		await removeOnTeamPage();
		identity = personalEmail;
		await invite();
		await returns["SSO login"]();
		identity = email;
		expect(await membership()).toBeUndefined();
	});

	test("a second removal holds the earlier account, too", async () => {
		await configure("SSO");
		await createAccount();
		await renamed.POST();
		await removeOnTeamPage();
		identity = newEmail;
		await invite();
		expect((await renamed.POST()).status).toBe(201);
		await removeOnTeamPage();

		identity = email;
		await signIns.SSO();
		expect(await membership()).toBeUndefined();
	});

	test("a deactivation keeps the id and the address sent with it", async () => {
		const deactivate = async () =>
			await scim("PUT", "/jane", { ...payload(), externalId, active: false });
		const known = async () =>
			(await removals()).map((row) => row.externalIdHash);
		const [idHash] = getExternalIdHashes(externalId);
		await removeMember("Google");
		expect(await known()).toEqual([null]);
		expect((await deactivate()).status).toBe(404);
		expect(await known()).toEqual([idHash]);

		await db.delete(tables.organizationMemberHistory);
		await db.delete(tables.auditLog);
		await syncs.POST();
		identity = newEmail;
		expect((await deactivate()).status).toBe(200);
		expect(await known()).toEqual([idHash]);
		await db.delete(tables.account).where(eq(tables.account.id, "jane-google"));
		await signIns.Google();
		await expectOutside();
	});

	// The directory removed the person and sends the address only afterwards.
	test("an address sent with a repeated deactivation is kept", async () => {
		await configure("SSO");
		await createAccount();
		await syncs.POST();
		await scim("DELETE", "/jane");
		identity = newEmail;
		await scim("PUT", "/jane", { ...payload(), active: false });
		await deleteAccount(email);
		await signIns.SSO();
		await expectOutside();
	});

	// The login of the account, after its address changed elsewhere.
	const lastingSignIn = (signIn: "Google" | "SSO", id: string) => async () => {
		lastingId = id;
		await signIns[signIn]();
	};
	const returns = {
		"Google login": lastingSignIn("Google", "google-jane"),
		"SSO login": lastingSignIn("SSO", `idp-${email}`),
		PUT: syncs.PUT,
		"PATCH with the address": async () =>
			await patchJane({
				op: "replace",
				value: { userName: newEmail, active: true },
			}),
		PATCH: syncs.PATCH,
	};

	test.each(Object.keys(returns) as (keyof typeof returns)[])(
		"an invitation to the new address brings the account back (%s)",
		async (way) => {
			await configure(way === "Google login" ? "Google" : "SSO");
			await createAccount();
			await (way === "Google login" ? signIns.Google() : signIns.SSO());
			await syncs.POST();
			await removeOnTeamPage();
			identity = newEmail;
			if (way === "PATCH") {
				expect((await syncs.PUT()).status).toBe(409);
				// Somebody else's push does not change which address is hers.
				expect((await pushJohn({ userName: email })).status).toBe(409);
			}
			await invite();
			await returns[way]();
			identity = email;
			expect((await membership())?.role).toBe("admin");
			const [accepted] = await db.query.organizationInvite.findMany();
			expect(accepted).toMatchObject({
				status: "accepted",
				acceptedByUserId: "jane",
			});
		},
	);

	const john = `john@${DOMAIN}`;
	const shared = `desk@${DOMAIN}`;
	const pushJohn = async (
		{ userName = john, active = true, method = "POST" } = {},
		other = shared,
	) =>
		await scim(method, method === "POST" ? "" : "/john", {
			userName,
			externalId: "directory-john",
			emails: [{ value: john, primary: true }, { value: other }],
			active,
		});
	const pushJane = async (active = true) =>
		await scim("POST", "", {
			...payload(),
			externalId,
			emails: [{ value: email, primary: true }, { value: shared }],
			active,
		});
	const isMember = async (userId: string) =>
		(await db.$count(
			tables.userOrganization,
			and(
				eq(tables.userOrganization.organizationId, ORG_ID),
				eq(tables.userOrganization.userId, userId),
			),
		)) === 1;
	const createJohn = async () =>
		await db
			.insert(tables.user)
			.values({ id: "john", email: john, emailVerified: true });
	const deactivateJohn = async () =>
		await pushJohn({ method: "PUT", active: false });
	const inviteJohn = async () => {
		identity = john;
		await invite();
		identity = email;
	};

	// What happens to a colleague before or after Jane is removed.
	const colleague: Record<string, (() => Promise<unknown>)[]> = {
		"first push": [pushJohn],
		"deactivation and return": [pushJohn, deactivateJohn, pushJohn],
		"removal and invitation": [
			pushJohn,
			async () => await recordAndDelete("john"),
			inviteJohn,
			pushJohn,
		],
	};
	const recordAndDelete = async (userId: string) =>
		await db.transaction(async (tx) => {
			await recordMemberRemoval(tx, ORG_ID, userId, "team");
			await tx
				.delete(tables.userOrganization)
				.where(
					and(
						eq(tables.userOrganization.organizationId, ORG_ID),
						eq(tables.userOrganization.userId, userId),
					),
				);
		});

	test.each(
		Object.entries(colleague).flatMap(([name, steps]) =>
			steps.map((_step, index) => [name, index, steps] as const),
		),
	)(
		"a colleague with the same second address does not matter (%s, removal after step %i)",
		async (_name, removedAfter, steps) => {
			await configure("SSO");
			await createAccount();
			await createJohn();
			await pushJane();
			for (const [index, step] of steps.entries()) {
				if (index === removedAfter) {
					await removeOnTeamPage();
				}
				await step();
			}
			expect(await isMember("john")).toBe(true);
			expect((await pushJane()).status).toBe(409);
			await signIns.SSO();
			expect(await isMember("jane")).toBe(false);

			// Neither does her return change anything for him.
			await recordAndDelete("john");
			await invite();
			expect((await pushJane()).status).toBe(201);
			expect((await pushJohn()).status).toBe(409);
		},
	);

	test("a shared second address of a removed person does not hold a sign-in", async () => {
		await configure("SSO");
		await createAccount();
		await pushJane();
		await patchJane({
			op: "add",
			path: "emails",
			value: [{ value: shared, type: "other" }],
		});
		await removeOnTeamPage();
		identity = shared;
		await signIns.SSO();
		expect((await membership())?.role).toBe("developer");
	});

	test.each(["exists", "is gone"])(
		"a colleague who takes over a former main address changes nothing when the account %s",
		async (account) => {
			await configure("SSO");
			await createAccount();
			await createJohn();
			await pushJohn();
			// Her directory entry had this address before.
			identity = newEmail;
			await syncs.PUT();
			identity = email;
			await syncs.PUT();
			await removeOnTeamPage();
			const taken = { userName: newEmail, method: "PUT" };
			expect((await pushJohn(taken)).status).toBe(200);
			await pushJohn({ ...taken, active: false });
			expect((await pushJohn(taken)).status).toBe(200);
			expect(await isMember("john")).toBe(true);
			await recordAndDelete("john");
			await inviteJohn();
			expect((await pushJohn(taken)).status).toBe(200);

			if (account === "is gone") {
				await deleteAccount(email);
			}
			for (identity of [email, newEmail]) {
				await signIns.SSO();
				await expectOutside();
			}
		},
	);

	test("a new colleague with a former main address needs an invitation once", async () => {
		await configure("SSO");
		await createAccount();
		identity = newEmail;
		await pushJane();
		identity = email;
		await syncs.POST();
		await patchJane({ op: "replace", path: "userName", value: newEmail });
		await removeOnTeamPage();
		const push = async () => await pushJohn({ userName: newEmail });
		expect((await push()).status).toBe(409);
		await inviteJohn();
		expect((await push()).status).toBe(201);
		// His own address was not added to her removal.
		await deleteAccount(john);
		await db.delete(tables.auditLog);
		identity = john;
		await signIns.SSO();
		expect((await membership())?.role).toBe("developer");
		identity = email;
		await signIns.SSO();
		expect(await membership()).toBeUndefined();
	});

	// The directory had `newEmail` for Jane before; now a colleague has it.
	const joinWithFormerMain = async () => {
		await configure("SSO");
		await createAccount();
		identity = newEmail;
		await pushJane();
		identity = email;
		await pushJane();
	};
	const asColleague = async (step: () => Promise<unknown>) => {
		identity = newEmail;
		await step();
		identity = email;
	};
	const pushAs = async (id?: string | null) =>
		await scim("POST", "", { ...payload(), externalId: id, active: true });
	const colleagueSyncs = {
		SSO: signIns.SSO,
		"push without an id": async () => await pushAs(),
		"push with an empty id": async () => await pushAs(""),
		"push with a null id": async () => await pushAs(null),
	};

	test.each(
		Object.entries(colleagueSyncs).flatMap(([name, join]) => [
			[name, "at once", join] as const,
			[name, "on the second try", join] as const,
		]),
	)(
		"a colleague who joins with a former main address (%s, %s) ends no removal but their own",
		async (_name, joined, join) => {
			await joinWithFormerMain();
			await removeOnTeamPage();
			await asColleague(async () => {
				await db
					.insert(tables.user)
					.values({ id: "john", email: newEmail, emailVerified: true });
				if (joined === "on the second try") {
					await join();
					expect(await membership()).toBeUndefined();
				}
				await invite();
				// Not an invitation for her.
				expect((await syncs.PATCH()).status).toBe(409);
				await join();
				expect((await membership())?.role).toBe("admin");
			});
			for (const push of [pushJane, renamed.PUT, syncs.POST]) {
				expect((await push()).ok).toBe(false);
			}
			await deleteAccount(email);
			expect((await pushJane()).status).toBe(409);
			expect(await signedUp()).toBe(0);
		},
	);

	test("a removal revokes the invitations to every address of the person", async () => {
		await joinWithFormerMain();
		await scim("PUT", "/jane", {
			userName: personalEmail,
			emails: [{ value: john, primary: true }],
			active: true,
		});
		const other = `other@${DOMAIN}`;
		for (identity of [newEmail, personalEmail, john, other]) {
			await invite();
		}
		identity = email;
		await removeOnTeamPage();
		const pending = async () => {
			const invites = await db.query.organizationInvite.findMany({
				where: { status: { eq: "pending" } },
				orderBy: { createdAt: "asc" },
			});
			return invites.map((entry) => entry.email);
		};
		expect(await pending()).toEqual([other]);
		await asColleague(invite);
		// A later deactivation leaves the new owner's invitation alone.
		await scim("PUT", "/jane", { active: false });
		expect(await pending()).toEqual([other, newEmail]);
		await signIns.SSO();
		expect(await membership()).toBeUndefined();
		for (identity of [newEmail, other]) {
			await signIns.SSO();
			expect((await membership())?.role).toBe("admin");
		}
	});

	// Gives Jane an earlier address, invites it, and returns it.
	const earlierAddresses = {
		"the directory": async () => {
			identity = newEmail;
			await syncs.PUT();
			await invite();
			identity = email;
			await syncs.PUT();
			return newEmail;
		},
		"the account": async () => {
			await changeAddress(email, newEmail);
			await invite();
			identity = newEmail;
			return email;
		},
	};

	test.each(
		joiningSignIns.flatMap((signIn) =>
			(Object.keys(earlierAddresses) as (keyof typeof earlierAddresses)[]).map(
				(source) => [signIn, source] as const,
			),
		),
	)(
		"%s sign-up with an earlier address in %s needs an invitation from after the removal",
		async (signIn, source) => {
			await configure(signIn);
			await createAccount();
			await signIns[signIn]();
			const earlier = await earlierAddresses[source]();
			await removeOnTeamPage();
			identity = earlier;
			lastingId = "another-login";
			await signIns[signIn]();
			await expectOutside();
			await invite();
			await signIns[signIn]();
			expect((await membership())?.role).toBe("admin");
			expect(await isMember("jane")).toBe(false);
		},
	);

	test("a colleague keeps an earlier invitation to an address of their own", async () => {
		await joinWithFormerMain();
		await createJohn();
		await inviteJohn();
		await removeOnTeamPage();
		await scim("POST", "", {
			userName: newEmail,
			emails: [{ value: john, primary: true }],
			active: true,
		});
		identity = john;
		expect((await membership())?.role).toBe("admin");
	});

	test("a colleague with two earlier addresses of a removed person needs one new invitation", async () => {
		await joinWithFormerMain();
		await scim("PUT", "/jane", { ...payload(), userName: personalEmail });
		await syncs.PUT();
		await asColleague(invite);
		await removeOnTeamPage();
		await createJohn();
		const push = async (userName: string) =>
			(await pushJohn({ userName, method: "PUT" })).status;
		expect(await push(personalEmail)).toBe(409);
		expect(await push(newEmail)).toBe(409);
		await asColleague(invite);
		expect(await push(newEmail)).toBe(200);
		expect(await isMember("john")).toBe(true);
	});

	// Each way an address of Jane's login becomes a former one of the directory.
	const outdated = {
		"PUT of a new address": async () => {
			identity = newEmail;
			await syncs.PUT();
			await invite();
			identity = email;
			await syncs.PUT();
		},
		"PATCH of userName": async () => {
			identity = newEmail;
			await scim("PUT", "/jane", { ...payload(), userName: email });
			await invite();
			await patchJane({
				op: "replace",
				path: "userName",
				value: personalEmail,
			});
			identity = email;
		},
	};

	test.each(
		(Object.keys(outdated) as (keyof typeof outdated)[]).flatMap((way) => [
			[way, "is removed"] as const,
			[way, "is removed and then deactivated"] as const,
		]),
	)(
		"an earlier invitation to a former address adds nobody (%s, %s)",
		async (way, then) => {
			await configure("SSO");
			await createAccount();
			await signIns.SSO();
			await outdated[way]();
			await removeOnTeamPage();
			if (then !== "is removed") {
				await scim("PUT", "/jane", { active: false });
			}

			identity = newEmail;
			await returns["SSO login"]();
			expect(await isMember("jane")).toBe(false);

			lastingId = "";
			await db
				.insert(tables.user)
				.values({ id: "john", email: newEmail, emailVerified: true });
			await signIns.SSO();
			expect(await isMember("john")).toBe(false);
			await invite();
			await signIns.SSO();
			expect((await membership())?.role).toBe("admin");
			expect(await isMember("jane")).toBe(false);
		},
	);

	test.each([
		["Team page", true],
		["Team page", false],
		["directory", true],
		["directory", false],
	])(
		"an earlier invitation is not for the directory's id of a removed person (%s, active: %s)",
		async (removedBy, active) => {
			await configure("SSO");
			await createAccount();
			await outdated["PUT of a new address"]();
			await pushJane();
			if (removedBy === "directory") {
				await scim("PUT", "/jane", { active: false });
			} else {
				await removeOnTeamPage();
			}
			await deleteAccount(email);
			identity = newEmail;
			const push = await scim("POST", "", { ...payload(), externalId, active });
			const isRejected = active && removedBy === "Team page";
			expect(push.status).toBe(isRejected ? 409 : 201);
			// The directory may add again whom it removed, without the invitation.
			expect((await membership())?.role).toBe(
				active && !isRejected ? "developer" : undefined,
			);
		},
	);

	test("an earlier invitation does not count without a stored removal", async () => {
		await configure("SSO");
		await createAccount();
		await signIns.SSO();
		await removeOnTeamPage();
		// An earlier release left the invitation open and stored no removal.
		await db.delete(tables.organizationMemberHistory);
		await invite();
		await db
			.update(tables.organizationInvite)
			.set({ createdAt: new Date(Date.now() - EIGHT_DAYS_MS) });
		await deleteAccount(email);
		await signIns.SSO();
		await expectOutside();
	});

	// Runs the same random events of Jane with and without a colleague who has a
	// former main address of hers.
	test.each(Array.from({ length: 12 }, (_, seed) => seed))(
		"a removed person gets the same result with and without a colleague (order %i)",
		async (seed) => {
			const modulus = 2 ** 31;
			let state = seed;
			const pick = <T>(list: T[]) => {
				const next = state * 1103515245;
				state = (next + 12345) % modulus;
				return list[Math.floor((state * list.length) / modulus)];
			};
			const accountPath = async () => {
				const user = await db.query.user.findFirst({
					where: { email: { eq: identity } },
				});
				return `/${user?.id ?? "nobody"}`;
			};
			const remove = async () => {
				const member = await membership();
				if (member) {
					await recordAndDelete(member.userId);
				}
			};
			const update = async (active: boolean) =>
				await scim("PUT", await accountPath(), {
					...payload(),
					externalId: identity === email ? externalId : "",
					active,
				});
			// Answers with an error while an earlier invitation is open.
			const inviteAgain = async () =>
				await post(
					`/team/${ORG_ID}/members`,
					{ email: identity, role: "admin" },
					ownerCookie,
				);
			const both = [
				["remove", remove],
				["activate", async () => await update(true)],
				["deactivate", async () => await update(false)],
				["delete account", async () => await deleteAccount(identity)],
				["SSO", signIns.SSO],
			] as const;
			const janes = [...both, ["push", pushJane] as const];
			const colleagues = [
				...both,
				...Object.entries(colleagueSyncs),
				["invite", inviteAgain] as const,
				["invite", inviteAgain] as const,
			];
			const first = Array.from({ length: 8 }, () =>
				pick([false, true])
					? { by: "Jane", event: pick(janes) }
					: { by: "colleague", event: pick(colleagues) },
			);
			const order = [
				...first.slice(0, 2),
				{ by: "Jane", event: ["remove", remove] as const },
				...first.slice(2),
				...janes.slice(-2).map((event) => ({ by: "Jane", event })),
			];

			await configure("SSO");
			const play = async (withColleague: boolean) => {
				await createAccount();
				identity = newEmail;
				await pushJane();
				identity = email;
				await pushJane();
				const results: string[] = [];
				for (const { by, event } of order) {
					const [name, run] = event;
					if (by === "Jane") {
						await run();
						results.push(`${name}: ${(await membership())?.role ?? "out"}`);
					} else if (withColleague) {
						await asColleague(run);
					}
				}
				return results;
			};
			const alone = await play(false);
			for (identity of [newEmail, email]) {
				await deleteAccount(identity);
			}
			await db.delete(tables.organizationMemberHistory);
			await db.delete(tables.auditLog);
			expect(
				await play(true),
				order.map(({ by, event }) => `${by}: ${event[0]}`).join(", "),
			).toEqual(alone);
		},
	);

	test.each([
		["POST", ""],
		["POST", null],
		["PUT", ""],
		["PATCH", ""],
		["PATCH", null],
	])("an empty id is the same as none (%s, %j)", async (method, empty) => {
		await configure("SSO");
		await createAccount();
		await createJohn();
		const push = async (who: string, address: string, active = true) => {
			const user = { userName: address, externalId: empty, active };
			return method === "POST" && active
				? await scim("POST", "", user)
				: await scim(method === "PATCH" ? method : "PUT", `/${who}`, {
						...user,
						Operations: [{ op: "replace", value: user }],
					});
		};
		expect((await push("jane", email)).ok).toBe(true);
		// What an earlier release stored.
		await db.update(tables.userOrganization).set({ scimExternalId: "" });
		await removeOnTeamPage();
		expect((await push("jane", email)).status).toBe(409);
		const hashes = (await removals()).map((row) => row.externalIdHash);
		expect(hashes).toEqual([null]);

		for (const active of [true, false, true]) {
			await push("john", john, active);
			expect(await isMember("john")).toBe(active);
		}
		expect((await push("jane", email)).status).toBe(409);

		// Neither does it replace the id that is known.
		await pushJohn({ method: "PUT" });
		await push("john", john);
		identity = john;
		expect((await membership())?.scimExternalId).toBe("directory-john");
	});

	test("a return ends no other removal with the same address", async () => {
		await joinWithFormerMain();
		await removeOnTeamPage();
		await asColleague(async () => {
			await invite();
			await pushAs();
		});
		const [jane] = (await removals()).filter((row) => row.userId === "jane");
		expect(jane).toMatchObject({ source: "team", endedAt: null });
	});

	test("only the removed address counts, not the one without its tag", async () => {
		await configure("SSO");
		identity = `jane+test@${DOMAIN}`;
		await syncs.POST();
		await removeOnTeamPage();
		await signIns.SSO();
		expect(await membership()).toBeUndefined();
		identity = email;
		await signIns.SSO();
		expect((await membership())?.role).toBe("developer");
	});

	// Entries as they are without a stored removal.
	async function auditRemoval(
		targetUserEmail: string,
		daysAgo: number,
		by = "",
		target = by || "earlier",
	) {
		await db.insert(tables.auditLog).values({
			organizationId: ORG_ID,
			userId: by || "test-user-id",
			action: "team_member.remove",
			resourceType: "team_member",
			createdAt: sql`${databaseNow} - make_interval(days => ${daysAgo})`,
			metadata: { targetUserId: target, targetUserEmail },
		});
	}

	test.each([
		["Jane@REMOVAL-spec.dev", `jane+new@${DOMAIN}`, 409],
		[`jane+old@${DOMAIN}`, `jane+old@${DOMAIN}`, 409],
		[`jane+old@${DOMAIN}`, email, 201],
		["J.Ane@GoogleMail.com", "ja.ne@gmail.com", 409],
		["jane+old@gmail.com", "jane@gmail.com", 201],
	])(
		"an entry of the audit log about %s counts for a push of %s (%i)",
		async (removed, address, status) => {
			await auditRemoval(removed, 30);
			identity = address;
			expect((await syncs.POST()).status).toBe(status);
			expect(await signedUp()).toBe(status === 201 ? 1 : 0);
			expect((await syncs.POST()).status).toBe(409);
			expect(await audited("scim.user.provision_failed")).toHaveLength(1);
		},
	);

	test("an entry about another account with the address does not end a removal", async () => {
		await createAccount();
		await auditRemoval(email, 30, "", "jane");
		await db.insert(tables.auditLog).values({
			organizationId: ORG_ID,
			userId: "test-user-id",
			action: "team_member.invite_accept",
			resourceType: "team_member",
			metadata: { targetUserId: "john", targetUserEmail: email },
		});
		// Neither at the join, which reads the newest entries again.
		const person = { id: "jane", email };
		const history = await readAuditedHistory(ORG_ID, person);
		await expect(
			db.transaction(async (tx) => {
				await endMemberRemoval(tx, ORG_ID, person, history);
			}),
		).rejects.toThrow(MemberRemovedError);
		expect((await syncs.POST()).status).toBe(409);
	});

	test("a removal holds the account after a change of the hash secret", async () => {
		await removeMember("Google");
		await db
			.update(tables.organizationMemberHistory)
			.set({ mailboxHashes: ["hash of a dropped secret"] });
		await db.delete(tables.auditLog);
		await signIns.Google();
		await expectOutside();
	});

	test("who left by themselves after an earlier removal joins again", async () => {
		await configure("Google");
		await createAccount();
		await auditRemoval(email, 30);
		await auditRemoval(email, 20, "jane");
		// Somebody else's removal with the address does not matter then.
		await db.insert(tables.organizationMemberHistory).values({
			organizationId: ORG_ID,
			userId: "former",
			mailboxHashes: getMailboxHashes(email),
			source: "team",
			removedAt: new Date(0),
		});
		await signIns.Google();
		expect((await membership())?.role).toBe("developer");
	});

	test.each([
		[0, 8],
		[-8, 0],
	])(
		"the week between audit entries is the database's (%i and %i days off)",
		async (first, second) => {
			await removeMember();
			const { rows } = await db.execute<{ now: number }>(
				sql`SELECT extract(epoch FROM now())::float8 * 1000 AS now`,
			);
			for (const days of [first, second]) {
				const offsetMs = days * 86_400_000;
				vi.useFakeTimers({
					toFake: ["Date"],
					now: rows[0].now + offsetMs,
				});
				try {
					expect((await syncs.POST()).status).toBe(409);
				} finally {
					vi.useRealTimers();
				}
			}
			expect(await audited("scim.user.provision_failed")).toHaveLength(1);
		},
	);

	test.each(["table", "audit log"])(
		"addresses of one mailbox count as one person (%s)",
		async (record) => {
			await removeMember("Google");
			if (record === "audit log") {
				await db.delete(tables.organizationMemberHistory);
			}

			identity = `jane+2@${DOMAIN}`;
			await signIns.Google();
			await expectOutside();

			// An invitation is for the exact address.
			identity = email;
			await invite();
			identity = `jane+2@${DOMAIN}`;
			await signIns.Google();
			expect(await membership()).toBeUndefined();
			identity = email;
			await signIns.Google();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test.each<[string, () => Promise<void>]>([
		["the Team page", removeOnTeamPage],
		[
			"the directory",
			async () => {
				expect((await scim("DELETE", "/jane")).status).toBe(204);
			},
		],
	])("a removal by %s revokes pending invitations", async (_name, remove) => {
		await configure("Google");
		await createAccount();
		await db.insert(tables.userOrganization).values({
			userId: "jane",
			organizationId: ORG_ID,
			role: "developer",
		});
		await db.insert(tables.organizationInvite).values(
			[email, `jane+2@${DOMAIN}`, `john@${DOMAIN}`].map((address) => ({
				organizationId: ORG_ID,
				email: address,
				role: "admin" as const,
				expiresAt: new Date(Date.now() + 86_400_000),
			})),
		);
		await remove();
		const invites = await db.query.organizationInvite.findMany({
			orderBy: { email: "asc" },
		});
		expect(invites.map((entry) => entry.status)).toEqual([
			"revoked",
			"revoked",
			"pending",
		]);

		await signIns.Google();
		expect(await membership()).toBeUndefined();
	});

	test.each(syncNames)(
		"directory sync (%s) applies the role and projects of an invitation",
		async (sync) => {
			await configure("SSO");
			await createAccount();
			await db.insert(tables.project).values(
				["first", "invited"].map((id) => ({
					id: `removal-${id}`,
					name: id,
					organizationId: ORG_ID,
				})),
			);
			await syncs.POST();
			await removeOnTeamPage();
			await invite("developer", ["removal-invited"]);
			expect((await syncs[sync]()).ok).toBe(true);
			const member = await membership();
			const projects = await db.query.userProject.findMany({
				where: { userOrganizationId: { eq: member!.id } },
			});
			expect(projects.map((grant) => grant.projectId)).toEqual([
				"removal-invited",
			]);

			await removeOnTeamPage();
			await invite("admin");
			expect((await syncs[sync]()).ok).toBe(true);
			expect((await membership())?.role).toBe("admin");
			await signIns.SSO();
			expect((await membership())?.role).toBe("admin");
		},
	);

	test.each([
		[true, "admin"],
		[false, "developer"],
	])(
		"a directory sync applies an invitation only to a confirmed address (%s: %s)",
		async (emailVerified, role) => {
			await db.insert(tables.user).values({ id: "jane", email, emailVerified });
			await invite("admin");
			expect((await syncs.POST()).status).toBe(201);
			expect((await membership())?.role).toBe(role);
		},
	);

	// Pending although the person was removed after it was sent.
	const insertOlderInvite = async () =>
		await db.insert(tables.organizationInvite).values({
			organizationId: ORG_ID,
			email,
			role: "admin",
			createdAt: new Date(Date.now() - EIGHT_DAYS_MS),
			expiresAt: new Date(Date.now() + 86_400_000),
		});

	test.each(["Google", "SSO", ...syncNames] as const)(
		"an expired invitation or one from before the removal adds nobody (%s)",
		async (way) => {
			await removeMember(way === "SSO" ? "SSO" : "Google");
			await insertOlderInvite();
			await db.insert(tables.organizationInvite).values({
				organizationId: ORG_ID,
				email,
				role: "admin",
				expiresAt: new Date(Date.now() - 1000),
			});
			if (way === "Google" || way === "SSO") {
				await signIns[way]();
			} else {
				expect((await syncs[way]()).status).toBe(409);
			}
			expect(await membership()).toBeUndefined();
		},
	);

	test("a new invitation decides the role, not an earlier one", async () => {
		await removeMember();
		await insertOlderInvite();
		await db.insert(tables.organizationInvite).values({
			organizationId: ORG_ID,
			email,
			role: "developer",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
		await signIns.password();
		expect((await membership())?.role).toBe("developer");
	});

	test("a newer removal in the audit log counts more than an older row", async () => {
		await createAccount();
		await syncs.POST();
		expect((await scim("DELETE", "/jane")).status).toBe(204);
		const [stored] = await removals();
		await syncs.POST();
		await removeOnTeamPage();
		await db.delete(tables.organizationMemberHistory);
		await db.insert(tables.organizationMemberHistory).values(stored);

		expect((await syncs.POST()).status).toBe(409);
		expect(await membership()).toBeUndefined();
	});

	test("members who remove themselves can join again", async () => {
		await configure("Google");
		await createAccount();
		await signIns.Google();
		const member = await membership();
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.id, member!.id));
		const login = await post("/auth/sign-in/email", { email, password });
		const response = await app.request(
			`/team/${ORG_ID}/members/${member!.id}`,
			{
				method: "DELETE",
				headers: { cookie: login.headers.getSetCookie().join("; ") },
			},
		);
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await membership()).toBeUndefined();

		await signIns.Google();
		expect((await membership())?.role).toBe("developer");
	});

	test.each(["an invitation", "the directory"])(
		"a removal ends when %s adds the person",
		async (way) => {
			await configure("Google");
			await createAccount();
			await syncs.POST();
			if (way === "an invitation") {
				await removeOnTeamPage();
				await invite();
				await signIns.Google();
			} else {
				await scim("DELETE", "/jane");
				await syncs.POST();
			}
			expect(await membership()).toBeDefined();
			expect((await removals()).every((row) => row.endedAt)).toBe(true);
			await db.delete(tables.auditLog);

			await deleteAccount(email);
			await signIns.Google();
			expect((await membership())?.role).toBe("developer");
		},
	);

	test.each(["is a member", "left"])(
		"a return with a new account counts for the directory's id when the person %s",
		async (now) => {
			await configure("SSO");
			await createAccount();
			await renamed.POST();
			await removeOnTeamPage();
			identity = newEmail;
			await invite();
			expect((await renamed.POST()).status).toBe(201);
			if (now === "left") {
				const member = await membership();
				await db
					.delete(tables.userOrganization)
					.where(eq(tables.userOrganization.id, member!.id));
			}
			identity = `jane.third@${DOMAIN}`;
			expect((await renamed.POST()).status).toBe(201);
		},
	);

	test("a return with a new account counts for the next one, too", async () => {
		await removeMember("Google");
		for (const invited of [true, false]) {
			await deleteAccount(email);
			if (invited) {
				await invite();
			}
			await db.delete(tables.auditLog);
			await signIns.Google();
			expect((await membership())?.role).toBe(invited ? "admin" : "developer");
		}
	});

	test("the audit log says once per week that a person was not added", async () => {
		await removeMember("Google");
		await signIns.Google();
		await signIns.Google();
		expect((await syncs.POST()).status).toBe(409);
		const [skipped, ...more] = await audited("team_member.auto_join_skipped");
		expect(more).toEqual([]);
		expect(skipped).toMatchObject({
			resourceId: "jane",
			metadata: {
				targetUserId: "jane",
				targetUserEmail: email,
				reason: "removed_member",
			},
		});
		expect(await audited("scim.user.provision_failed")).toEqual([]);

		await db
			.update(tables.organizationMemberHistory)
			.set({ reportedAt: new Date(Date.now() - EIGHT_DAYS_MS) });
		expect(
			await Promise.all(
				syncNames.map(async (sync) => (await syncs[sync]()).status),
			),
		).toEqual([409, 409, 409]);
		expect(await audited("scim.user.provision_failed")).toHaveLength(1);
		await signIns.Google();
		expect(await audited("team_member.auto_join_skipped")).toHaveLength(1);
	});

	test("a pushed address keeps the audit entry without the account", async () => {
		await removeMember();
		expect((await syncs.POST()).status).toBe(409);
		identity = newEmail;
		expect((await syncs.PUT()).status).toBe(409);
		await deleteAccount(email);
		expect((await syncs.POST()).status).toBe(409);
		expect(await audited("scim.user.provision_failed")).toHaveLength(1);
	});

	test.each([
		"team_member.invite_accept",
		"scim.user.provision",
		"scim.user.activate",
	] as const)(
		"an entry of an earlier %s written after a removal does not end it",
		async (action) => {
			await removeMember("Google");
			await db.insert(tables.auditLog).values({
				organizationId: ORG_ID,
				userId: "jane",
				action,
				resourceType: "team_member",
				metadata: { targetUserId: "jane", targetUserEmail: email },
			});
			expect((await syncs.POST()).status).toBe(409);
			await signIns.Google();
			expect(await membership()).toBeUndefined();
		},
	);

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
			"an inactive POST",
			async () => await scim("POST", "", { ...payload(), active: false }),
			true,
		],
		[
			"PUT",
			async () => await scim("PUT", "/jane", { ...payload(), active: false }),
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
			await removeMember();
			await send();

			expect((await syncs.POST()).ok).toBe(added);
			expect((await membership()) !== undefined).toBe(added);
		},
	);

	const waitForBlockedQuery = async () =>
		await vi.waitFor(async () => {
			const waiting = await db.execute<{ pid: number }>(
				sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
			);
			expect(waiting.rows).toHaveLength(1);
		});

	// Runs a change of the membership while `join` waits for its turn.
	async function whileWaiting(
		join: () => Promise<unknown>,
		change: (tx: Transaction) => Promise<void>,
	) {
		let joining: Promise<unknown> | undefined;
		await db.transaction(async (tx) => {
			await lockOrganizationMembership(tx, ORG_ID);
			joining = join();
			await vi.waitFor(
				async () => {
					const waiting = await db.execute<{ pid: number }>(
						sql`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
					);
					expect(waiting.rows).toHaveLength(1);
				},
				{ timeout: 3000 },
			);
			await change(tx);
		});
		return await joining;
	}

	test.each<[string, () => Promise<unknown>]>([
		["Google sign-in", async () => await signIns.Google()],
		...Object.entries(syncs),
	])(
		"%s does not add a person who is removed at the same time",
		async (_name, join) => {
			await configure("Google");
			await createAccount();
			const response = await whileWaiting(join, async (tx) => {
				await recordMemberRemoval(tx, ORG_ID, "jane", "team");
			});
			expect(await membership()).toBeUndefined();
			if (response) {
				expect((response as Response).status).toBe(409);
				// Counts as this week's audit entry.
				await join();
				expect(await audited("scim.user.provision_failed")).toHaveLength(1);
			}
		},
	);

	test("a new address is kept when the member is removed at the same time", async () => {
		await configure("SSO");
		await createAccount();
		await syncs.POST();
		identity = newEmail;
		const response = await whileWaiting(syncs.PUT, async (tx) => {
			await recordMemberRemoval(tx, ORG_ID, "jane", "team");
			await tx
				.delete(tables.userOrganization)
				.where(eq(tables.userOrganization.userId, "jane"));
		});
		expect((response as Response).status).toBe(409);
		await signIns.SSO();
		expect(await membership()).toBeUndefined();
	});

	test.each<[string, (tx: Transaction) => Promise<void>]>([
		[
			"a removal",
			async (tx) => await recordMemberRemoval(tx, ORG_ID, "jane", "team"),
		],
		[
			"a rejected push",
			async () =>
				await keepMemberRemoval(
					ORG_ID,
					{ id: "jane", email, pushedEmails: [newEmail] },
					{ userId: "jane", source: "team", removedAt: new Date() },
				),
		],
	])("%s stores nothing once the organization closes", async (_name, store) => {
		await createAccount();
		await db.insert(tables.organizationMemberHistory).values({
			organizationId: ORG_ID,
			userId: "jane",
			mailboxHashes: [getMailboxHashes(email)[0]],
			source: "team",
			removedAt: new Date(0),
			endedAt: new Date(0),
		});
		let removing: Promise<void> | undefined;
		await db.transaction(async (tx) => {
			await tx
				.update(tables.organization)
				.set({ status: "deleted" })
				.where(eq(tables.organization.id, ORG_ID));
			await deleteMemberRemovals(tx, ORG_ID);
			removing = db.transaction(async (other) => {
				await store(other);
			});
			await waitForBlockedQuery();
			await tx
				.update(tables.user)
				.set({ status: "deactivated" })
				.where(eq(tables.user.id, "jane"));
		});
		await removing;
		expect(await removals()).toEqual([]);
	});

	test("a removal waits for an address change and holds the new address", async () => {
		await createAccount();
		await syncs.POST();
		let removing: Promise<void> | undefined;
		await db.transaction(async (tx) => {
			await recordEmailChange(tx, { id: "jane", email }, newEmail);
			await tx
				.update(tables.user)
				.set({ email: newEmail })
				.where(eq(tables.user.id, "jane"));
			removing = db.transaction(async (other) => {
				await recordMemberRemoval(other, ORG_ID, "jane", "team");
			});
			await waitForBlockedQuery();
		});
		await removing;
		expect(
			(await removals()).flatMap((row) => row.mailboxHashes).sort(),
		).toEqual(
			[email, newEmail].map((address) => getMailboxHashes(address)[0]).sort(),
		);
	});

	test("a join reads only new entries of the audit log under the lock", async () => {
		await createAccount();
		const end = async () =>
			await db.transaction(async (tx) => {
				await endMemberRemoval(
					tx,
					ORG_ID,
					{ id: "jane", email },
					{ change: null, readAt: performance.now() },
				);
			});
		const entry = {
			organizationId: ORG_ID,
			userId: "test-user-id",
			action: "team_member.remove" as const,
			resourceType: "team_member" as const,
			metadata: { targetUserId: "jane", targetUserEmail: email },
		};
		await db.insert(tables.auditLog).values({
			...entry,
			createdAt: new Date(Date.now() - EIGHT_DAYS_MS),
		});
		await expect(end()).resolves.toBeUndefined();
		await db.insert(tables.auditLog).values(entry);
		await expect(end()).rejects.toThrow(MemberRemovedError);
	});

	test("an invitation does not add a person who is removed at the same time", async () => {
		await createAccount();
		await invite();
		await whileWaiting(
			async () =>
				await acceptPendingInvitesForUser(
					{ id: "jane", email },
					{ organizationId: ORG_ID, email },
				),
			async (tx) => {
				await recordMemberRemoval(tx, ORG_ID, "jane", "team");
			},
		);
		expect(await membership()).toBeUndefined();
	});

	test("a directory removal does not hold a person who joins at the same time", async () => {
		await removeMember();
		await whileWaiting(
			async () => await scim("DELETE", "/jane"),
			async (tx) => {
				await tx
					.update(tables.organizationMemberHistory)
					.set({ endedAt: databaseNow });
			},
		);
		expect((await removals()).filter((row) => !row.endedAt)).toEqual([]);
	});

	test.each([
		["Team page", removeOnTeamPage],
		["directory", async () => await scim("DELETE", "/jane")],
	])("a removal on the %s waits for a join", async (_name, remove) => {
		await createAccount();
		await syncs.POST();
		await whileWaiting(remove, async () => {
			expect(await membership()).toBeDefined();
		});
		expect(await membership()).toBeUndefined();
	});

	test.each<[string, () => Promise<Response>]>([
		["DELETE", async () => await scim("DELETE", "/jane")],
		["PATCH", async () => await scim("PATCH", "/jane", patch(false))],
		[
			"PUT",
			async () => await scim("PUT", "/jane", { ...payload(), active: false }),
		],
	])(
		"%s from the directory revokes API keys a former member still has",
		async (_name, send) => {
			await createAccount();
			await db
				.insert(tables.project)
				.values({ id: "removal-project", name: "P", organizationId: ORG_ID });
			const key = {
				projectId: "removal-project",
				description: "key",
				createdBy: "jane",
			};
			await db.insert(tables.apiKey).values([
				{
					...key,
					id: "personal",
					...hashApiKeyForStorage("one"),
					keyType: "user",
				},
				{
					...key,
					id: "platform",
					...hashApiKeyForStorage("two"),
					keyType: "platform_secret",
				},
			]);
			await send();

			const keys = await db.query.apiKey.findMany({
				where: { projectId: { eq: "removal-project" } },
				columns: { id: true, status: true },
			});
			expect(Object.fromEntries(keys.map((k) => [k.id, k.status]))).toEqual({
				personal: "deleted",
				platform: "active",
			});
		},
	);

	const asOwner = (method: string, path: string, body?: object) =>
		app.request(path, {
			method,
			headers: { "Content-Type": "application/json", cookie: ownerCookie },
			body: body && JSON.stringify(body),
		});

	test("an account can be deleted while the member is removed", async () => {
		await createAccount();
		await syncs.POST();
		let deleting: Promise<boolean> | undefined;
		await db.transaction(async (tx) => {
			await recordMemberRemoval(tx, ORG_ID, "jane", "team");
			deleting = deleteUserUnlessLegalHold("jane");
			await waitForBlockedQuery();
			await tx
				.delete(tables.userOrganization)
				.where(eq(tables.userOrganization.userId, "jane"));
		});
		expect(await deleting).toBe(true);
		expect(await signedUp()).toBe(0);
		expect(await removals()).toHaveLength(1);
	});

	test("a push does not add to the history of an account that is being deleted", async () => {
		await createAccount();
		await syncs.POST();
		let pushing: Promise<Response> | undefined;
		await db.transaction(async (tx) => {
			await tx
				.select({ id: tables.user.id })
				.from(tables.user)
				.where(eq(tables.user.id, "jane"))
				.for("update");
			await tx.delete(tables.organizationMemberHistory);
			pushing = Promise.resolve(syncs.POST());
			await waitForBlockedQuery();
			await tx.delete(tables.user).where(eq(tables.user.id, "jane"));
		});
		await pushing;
		expect(await removals()).toEqual([]);
	});

	test("only the history of a removed member outlives the account", async () => {
		await createAccount();
		await syncs.POST();
		expect(await removals()).toHaveLength(1);
		for (const kept of [0, 1]) {
			if (kept) {
				await removeMember();
			}
			const login = await post("/auth/sign-in/email", { email, password });
			const response = await app.request("/user/me", {
				method: "DELETE",
				headers: { cookie: login.headers.getSetCookie().join("; ") },
			});
			expect(response.status, await response.clone().text()).toBe(200);
			expect(await removals()).toHaveLength(kept);
		}
	});

	test.each<[string, () => Promise<Response>]>([
		["its owner", async () => await asOwner("DELETE", `/orgs/${ORG_ID}`)],
		[
			"the deletion of its last account",
			async () => await asOwner("DELETE", "/user/me"),
		],
		[
			"an admin",
			async () =>
				await asOwner("PATCH", `/admin/organizations/${ORG_ID}/status`, {
					status: "deleted",
					category: "other",
					internalComment: "Test",
				}),
		],
		[
			"an admin's block",
			async () =>
				await asOwner("POST", `/admin/organizations/${ORG_ID}/block`, {
					category: "other",
					internalComment: "Test",
					reason: "Activity that violates our Terms of Use",
				}),
		],
		[
			"an admin's block of its only member",
			async () => {
				await createAccount();
				await db
					.update(tables.userOrganization)
					.set({ userId: "jane" })
					.where(eq(tables.userOrganization.organizationId, ORG_ID));
				await db.insert(tables.userOrganization).values({
					userId: "jane",
					organizationId: "removal-blocked",
					role: "owner",
				});
				return await asOwner(
					"POST",
					"/admin/organizations/removal-blocked/block",
					{
						category: "other",
						internalComment: "Test",
						reason: "Activity that violates our Terms of Use",
					},
				);
			},
		],
	])("an organization closed by %s keeps no removals", async (_name, close) => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		await db.insert(tables.organization).values(
			["removal-blocked", "removal-open"].map((id) => ({
				id,
				name: id,
				billingEmail: `owner@${DOMAIN}`,
			})),
		);
		await db.insert(tables.organizationMemberHistory).values(
			[ORG_ID, "removal-open"].map((organizationId) => ({
				organizationId,
				userId: "former-member",
				mailboxHashes: ["hash"],
				source: "team" as const,
				removedAt: new Date(),
			})),
		);
		const response = await close();
		expect(response.status, await response.clone().text()).toBe(200);
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(organization?.status).toBe("deleted");
		await db.transaction(async (tx) => {
			await recordEmailChange(tx, { id: "test-user-id", email }, newEmail);
		});
		expect(await removals()).toEqual([]);
		expect(
			await db.$count(
				tables.organizationMemberHistory,
				eq(tables.organizationMemberHistory.organizationId, "removal-open"),
			),
		).toBe(1);
	});
});
