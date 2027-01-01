import { createEmailVerificationToken } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { apiAuth, redisClient } from "@/auth/config.js";
import { CONFIRMATION_NOTICE } from "@/auth/confirm-address.js";
import { app } from "@/index.js";
import {
	getEmailChangeProofRateLimitKeys,
	getEmailChangeRateLimitKeys,
} from "@/lib/email-change.js";
import { verifyProvisionedMembersOnDomains } from "@/lib/sso-domains.js";
import { isolatePasswordResetQuota } from "@/testing-password-reset.js";
import {
	address,
	approveDevice,
	cookies,
	insertPasskey,
	insertProvider,
	linkSocial,
	orgId,
	post,
	providerId,
	registerPasskey,
	signInDevice,
	signInMethods,
	signInWithPasskey,
	signInWithSocial,
	signInWithSso,
	userId,
	waitForLocks,
} from "@/testing-sign-in-methods.js";
import {
	googleIdToken,
	returnFromCompany,
	signInWithGoogle,
} from "@/testing-unverified.js";
import { createTestUser, deleteAll } from "@/testing.js";
import { checkIpAbuse } from "@/utils/abuse-ip.js";
import { notifyUserSignup } from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, sql, tables } from "@llmgateway/db";

// Hoisted above the imports: the auth config reads them at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GITHUB_CLIENT_ID = "test-github-client";
	process.env.GITHUB_CLIENT_SECRET = "test-github-secret";
	process.env.GOOGLE_CLIENT_ID = "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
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

const newAddress = "erin.new@example.com";
const password = "test-password1A";
const dashboard = "http://localhost:3002/dashboard";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const otherOrgId = "other-org";
const otherProviderId = "other-sso";
const allMethods = [
	"credential",
	"github",
	"google",
	otherProviderId,
	"passkey",
	"device",
];

let deviceCode: string;
/** The browser that was signed in before the address was confirmed. */
let earlierCookie: string;

async function signIn(email = address) {
	return await post("/auth/sign-in/email", { email, password });
}

async function storedUser() {
	return (await db.query.user.findFirst({ where: { id: userId } }))!;
}

async function sessionIds() {
	const sessions = await db.query.session.findMany({ where: { userId } });
	return sessions.map(({ id }) => id);
}

/** Whom the browser is signed in as. */
async function signedInAs(cookie: string) {
	const response = await open("/auth/get-session", cookie);
	const session = (await response.json()) as { user: { id: string } } | null;
	return session?.user.id;
}

/** Opens an address of the API in a browser with these cookies. */
async function open(path: string, cookie = "") {
	return await app.request(path, { headers: { Cookie: cookie } });
}

/** The session cookie a browser keeps: the last one that the answer sets. */
function sessionCookie(response: Response) {
	return (
		cookies(response)
			.split("; ")
			.filter((cookie) => /session_token=./.test(cookie))
			.at(-1) ?? ""
	);
}

/** A confirmation link as it is mailed. */
async function mailedLink(expiresIn = 3600) {
	const { secret } = await apiAuth.$context;
	const token = await createEmailVerificationToken(
		secret,
		address,
		undefined,
		expiresIn,
		{ userId },
	);
	return `/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(dashboard)}`;
}

/** Makes the database refuse a statement, as a crash at that point would. */
async function refusing<T>(
	statement: string,
	callback: () => Promise<T>,
): Promise<T> {
	try {
		await db.execute(sql`create or replace function refuse_statement()
			returns trigger
			language plpgsql as $$ begin raise exception 'refused'; end $$`);
		await db.execute(
			sql.raw(`create trigger refuse_statement before ${statement}
				for each row execute function refuse_statement()`),
		);
		return await callback();
	} finally {
		await db.execute(sql`drop function if exists refuse_statement cascade`);
	}
}

/**
 * Runs both requests at once. The first holds the account while it confirms the
 * address, until the second waits for the account as well.
 */
async function together(
	first: () => Promise<Response>,
	second: () => Promise<Response>,
): Promise<[Response, Response]> {
	await db.execute(sql`create or replace function hold_confirmation()
		returns trigger
		language plpgsql as $$ begin
			perform pg_advisory_xact_lock(5749);
			return new;
		end $$`);
	await db.execute(sql`create trigger hold_confirmation
		before update of email_verified on "user"
		for each row execute function hold_confirmation()`);
	try {
		const [one, two] = await db.transaction(async (tx) => {
			await tx.execute(sql`select pg_advisory_xact_lock(5749)`);
			const firstRequest = first();
			await waitForLocks(1);
			const secondRequest = second();
			await waitForLocks(2);
			// In arrays, so that they are awaited only after the release.
			return [[firstRequest], [secondRequest]];
		});
		return [await one[0], await two[0]];
	} finally {
		await db.execute(sql`drop function if exists hold_confirmation cascade`);
	}
}

beforeEach(async () => {
	vi.stubEnv("SSO_ENABLED", "true");
	await createTestUser();
	await db.insert(tables.organization).values(
		[orgId, otherOrgId].map((id) => ({
			id,
			name: id,
			billingEmail: "billing@example.com",
			plan: "enterprise" as const,
			enterpriseFeatures: ["sso" as const],
		})),
	);
	await insertProvider({
		enforced: false,
		providerId: otherProviderId,
		domain: "example.org",
		organizationId: otherOrgId,
	});
	await db
		.insert(tables.user)
		.values({ id: userId, email: address, name: "Erin" });
	await db.insert(tables.account).values([
		{
			accountId: userId,
			providerId: "credential",
			userId,
			password: await hashPassword(password),
		},
		{ accountId: address, providerId: otherProviderId, userId },
		{ accountId: "github-erin", providerId: "github", userId },
		{ accountId: "google-erin", providerId: "google", userId },
	]);
	await insertPasskey();
	earlierCookie = cookies(await signIn());
	deviceCode = await approveDevice(earlierCookie);
	expect(await signInMethods()).toEqual(allMethods);
	vi.mocked(sendTransactionalEmail).mockClear();
	vi.mocked(checkIpAbuse).mockClear();
	vi.mocked(notifyUserSignup).mockClear();
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await redisClient.del(
		...getEmailChangeRateLimitKeys(userId, newAddress),
		...getEmailChangeProofRateLimitKeys(userId, new Headers()),
	);
	await deleteAll();
});

describe("the first confirmation by the mailed link", () => {
	test.each([true, false])(
		"leaves the password and the browser that opened it (signed in before: %s)",
		async (signedInBefore) => {
			await signIn();
			const earlier = await sessionIds();
			expect(earlier).toHaveLength(2);

			const opened = await open(
				await mailedLink(),
				signedInBefore ? earlierCookie : "",
			);

			expect(opened.status).toBe(302);
			expect(opened.headers.get("location")).toBe(dashboard);
			expect((await storedUser()).emailVerified).toBe(true);
			expect(await signInMethods()).toEqual(["credential"]);

			const [session, ...others] = await sessionIds();
			expect(others).toEqual([]);
			expect(earlier).not.toContain(session);
			expect(await signedInAs(sessionCookie(opened))).toBe(userId);
			expect(await signedInAs(earlierCookie)).toBeUndefined();

			expect((await signInWithPasskey()).status).toBe(401);
			expect((await signInDevice(deviceCode)).status).toBe(400);
			for (const refused of [
				await signInWithSocial("github"),
				await signInWithSso(otherProviderId),
			]) {
				expect(refused.headers.get("location")).toContain("error=");
			}
			expect(await sessionIds()).toEqual([session]);
			expect((await signIn()).status).toBe(200);
		},
	);

	test("does what follows a confirmation, once", async () => {
		await open(await mailedLink());
		await open(await mailedLink());

		expect(checkIpAbuse).toHaveBeenCalledOnce();
		expect(notifyUserSignup).toHaveBeenCalledOnce();
	});

	test("keeps the browser signed in when what follows fails", async () => {
		vi.mocked(notifyUserSignup).mockRejectedValueOnce(new Error("down"));

		const opened = await open(await mailedLink(), earlierCookie);

		expect(opened.headers.get("location")).toBe(dashboard);
		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
	});

	test("signs in a browser that belonged to another account", async () => {
		const other = cookies(
			await post("/auth/sign-in/email", {
				email: "admin@example.com",
				password: "admin@example.com1A",
			}),
		);

		const opened = await open(await mailedLink(), other);

		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
		expect(await signedInAs(other)).toBe("test-user-id");
	});

	test("answers with JSON when the link names no page", async () => {
		const link = (await mailedLink()).split("&callbackURL=")[0];

		const opened = await open(link, earlierCookie);

		expect(opened.status).toBe(200);
		expect(await opened.json()).toEqual({ status: true, user: null });
		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
		expect(await signInMethods()).toEqual(["credential"]);
	});

	test("a second click removes nothing and signs nobody in", async () => {
		const link = await mailedLink();
		const opened = await open(link, earlierCookie);
		await insertPasskey();
		await db
			.insert(tables.account)
			.values({ accountId: "github-erin", providerId: "github", userId });
		const sessions = await sessionIds();

		const again = await open(link, sessionCookie(opened));

		expect(again.headers.get("location")).toBe(dashboard);
		expect(again.headers.getSetCookie()).toEqual([]);
		expect(await signInMethods()).toEqual(["credential", "github", "passkey"]);
		expect(await sessionIds()).toEqual(sessions);
		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
	});

	test("an old link changes nothing on an account confirmed before", async () => {
		const link = await mailedLink();
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, userId));
		const sessions = await sessionIds();

		expect((await open(link)).headers.get("location")).toBe(dashboard);

		expect(await signInMethods()).toEqual(allMethods);
		expect(await sessionIds()).toEqual(sessions);
		expect(await signedInAs(earlierCookie)).toBe(userId);
	});

	test.each(["one link", "two links"])(
		"two clicks at once on %s confirm once",
		async (links) => {
			const first = await mailedLink();
			// Links of the same second and lifetime are identical.
			const second = links === "one link" ? first : await mailedLink(1800);

			const responses = await together(
				async () => await open(first, earlierCookie),
				async () => await open(second, earlierCookie),
			);

			expect(responses.map(({ headers }) => headers.get("location"))).toEqual([
				dashboard,
				dashboard,
			]);
			expect(await signInMethods()).toEqual(["credential"]);
			expect(await sessionIds()).toHaveLength(1);
			expect(await signedInAs(sessionCookie(responses[0]))).toBe(userId);
			expect(responses[1].headers.getSetCookie()).toEqual([]);
			expect(notifyUserSignup).toHaveBeenCalledOnce();
		},
	);

	test.each([
		"delete on passkey",
		"delete on device_code",
		"delete on account",
		"delete on session",
		'update of email_verified on "user"',
		"insert on session",
	])("changes nothing when it stops at: %s", async (statement) => {
		const link = await mailedLink();
		const sessions = await sessionIds();

		const failed = await refusing(
			statement,
			async () => await open(link, earlierCookie),
		);

		expect(failed.status).toBe(500);
		expect(sessionCookie(failed)).toBe("");
		expect((await storedUser()).emailVerified).toBe(false);
		expect(await signInMethods()).toEqual(allMethods);
		expect(await sessionIds()).toEqual(sessions);
		expect(notifyUserSignup).not.toHaveBeenCalled();

		const opened = await open(link, earlierCookie);
		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
		expect(await signInMethods()).toEqual(["credential"]);
	});

	test.each<[string, () => Promise<Response>]>([
		["a passkey sign-in", signInWithPasskey],
		["an approved device code", async () => await signInDevice(deviceCode)],
		["a GitHub sign-in", async () => await signInWithSocial("github")],
		["an SSO sign-in", async () => await signInWithSso(otherProviderId)],
		["a new passkey", async () => await registerPasskey(earlierCookie)],
	])(
		"nothing of %s remains that arrives together with it",
		async (_name, request) => {
			const link = await mailedLink();

			const [opened, other] = await together(
				async () => await open(link, earlierCookie),
				request,
			);

			expect(await signInMethods()).toEqual(["credential"]);
			expect(await sessionIds()).toHaveLength(1);
			expect(await signedInAs(sessionCookie(opened))).toBe(userId);
			expect(await signedInAs(cookies(other))).toBeUndefined();
		},
	);

	test.each<[string, () => Promise<Response>]>([
		["the browser", async () => await linkSocial("google", earlierCookie)],
		[
			"an app",
			async () =>
				await post(
					"/auth/link-social",
					{
						provider: "google",
						idToken: {
							token: await googleIdToken(address, { emailVerified: true }),
						},
					},
					{ Cookie: earlierCookie, Origin: "http://localhost:3002" },
				),
		],
	])(
		"a login that is being linked from an earlier session in %s is not added",
		async (_name, link) => {
			const withoutGoogle = allMethods.filter((method) => method !== "google");
			const removeGoogle = async () =>
				await db
					.delete(tables.account)
					.where(eq(tables.account.providerId, "google"));
			await removeGoogle();
			await link();
			expect(await signInMethods()).toEqual(allMethods);
			await removeGoogle();
			expect(await signInMethods()).toEqual(withoutGoogle);
			const confirmation = await mailedLink();

			await together(async () => await open(confirmation, earlierCookie), link);

			expect(await signInMethods()).toEqual(["credential"]);
		},
	);

	test("keeps API keys, memberships and invitations", async () => {
		const member = await db.query.userOrganization.findMany({
			where: { userId },
		});
		expect(member).toHaveLength(1);
		const organizationId = member[0].organizationId;
		const project = await db.query.project.findFirst({
			where: { organizationId },
		});
		await db.insert(tables.apiKey).values({
			tokenHash: "test-hash-erin",
			tokenMasked: "test…",
			projectId: project!.id,
			description: "test",
			createdBy: userId,
		});
		await db.insert(tables.organizationInvite).values({
			organizationId,
			email: "colleague@example.com",
			role: "developer",
			expiresAt: new Date(Date.now() + 60_000),
		});

		await open(await mailedLink());

		expect(
			await db.query.apiKey.findMany({ where: { createdBy: userId } }),
		).toHaveLength(1);
		expect(
			await db.query.userOrganization.findMany({ where: { userId } }),
		).toEqual(member);
		expect(await db.query.organizationInvite.findMany()).toMatchObject([
			{ status: "pending" },
		]);
	});
});

test("password sign-in does not substitute a different domain spelling", async () => {
	const stored = address.replace("example.com", "xn--bcher-kva.de");
	await db
		.update(tables.user)
		.set({ email: stored })
		.where(eq(tables.user.id, userId));
	expect(await signedInAs(cookies(await signIn(stored)))).toBe(userId);
	for (const other of [
		stored + ".",
		stored.replace("xn--bcher-kva", "bücher"),
	]) {
		expect((await signIn(other)).status).toBe(400);
	}
});

describe("the first confirmation by a sign-in with Google or GitHub", () => {
	test.each(["bücher.de", "bücher.de."])(
		"a linked provider confirms the stored %s spelling",
		async (domain) => {
			const email = address.replace("example.com", domain);
			await db
				.update(tables.user)
				.set({ email })
				.where(eq(tables.user.id, userId));
			const response = await signInWithGoogle(email, {
				emailVerified: true,
				accountId: "google-erin",
			});
			expect(await signedInAs(cookies(response))).toBe(userId);
			expect(await storedUser()).toMatchObject({ email, emailVerified: true });
			expect(await signInMethods()).toEqual(["credential", "google"]);
			expect(await signedInAs(earlierCookie)).toBeUndefined();
		},
	);

	test.each([
		[
			"Google",
			"google",
			async () => await signInWithSocial("google"),
			["credential", "google"],
		],
		[
			"GitHub",
			"github",
			async () => await signInWithSocial("github", { email: address }),
			["credential", "github"],
		],
		[
			"Google in an app",
			"google",
			async () =>
				await signInWithGoogle(address, {
					emailVerified: true,
					accountId: "google-erin",
				}),
			["credential", "google"],
		],
	] as const)("%s keeps that login", async (_name, _id, request, methods) => {
		const earlier = await sessionIds();

		const response = await request();

		expect(response.status).toBeLessThan(400);
		expect((await storedUser()).emailVerified).toBe(true);
		expect(await signInMethods()).toEqual(methods);
		const [session, ...others] = await sessionIds();
		expect(others).toEqual([]);
		expect(earlier).not.toContain(session);
		expect(await signedInAs(cookies(response))).toBe(userId);
		expect(await signedInAs(earlierCookie)).toBeUndefined();

		// Signing in that way again removes nothing.
		await insertPasskey();
		await request();
		expect(await signInMethods()).toEqual([...methods, "passkey"]);
		expect(await sessionIds()).toHaveLength(2);
	});

	test.each([
		["does not vouch for the address", { verified: false }],
		["vouches for another address", { email: newAddress }],
	])("a provider that %s changes nothing", async (_name, answer) => {
		const response = await signInWithSocial("google", answer);

		expect(await signedInAs(cookies(response))).toBe(userId);
		expect((await storedUser()).emailVerified).toBe(false);
		expect(await signInMethods()).toEqual(allMethods);
		expect(await signedInAs(earlierCookie)).toBe(userId);
	});

	test.each(["delete on passkey", 'update of email_verified on "user"'])(
		"changes nothing when it stops at: %s",
		async (statement) => {
			const response = await refusing(
				statement,
				async () => await signInWithSocial("google"),
			);

			expect(response.status).toBe(500);
			expect((await storedUser()).emailVerified).toBe(false);
			expect(await signInMethods()).toEqual(allMethods);
			expect(await signedInAs(earlierCookie)).toBe(userId);
		},
	);

	test("a click on the link at the same time removes that login as well", async () => {
		const link = await mailedLink();

		const [opened, signedIn] = await together(
			async () => await open(link),
			async () => await signInWithSocial("google"),
		);

		expect(await signInMethods()).toEqual(["credential"]);
		expect(await sessionIds()).toHaveLength(1);
		expect(await signedInAs(sessionCookie(opened))).toBe(userId);
		expect(await signedInAs(cookies(signedIn))).toBeUndefined();
	});

	test("a sign-up with Google keeps its login and session", async () => {
		await db.delete(tables.user).where(eq(tables.user.id, userId));

		const response = await signInWithSocial("google", { signUp: true });

		const user = await db.query.user.findFirst({ where: { email: address } });
		expect(user?.emailVerified).toBe(true);
		expect(await signedInAs(cookies(response))).toBe(user?.id);
		const again = await signInWithSocial("google");
		expect(await signedInAs(cookies(again))).toBe(user?.id);
		expect(await signedInAs(cookies(response))).toBe(user?.id);
	});

	test("an account confirmed before keeps everything", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, userId));

		await signInWithSocial("google");

		expect(await signInMethods()).toEqual(allMethods);
		expect(await signedInAs(earlierCookie)).toBe(userId);
	});
});

describe("the first confirmation by the company's SSO", () => {
	const companyAddress = "erin@company.example";
	const companyProviderId = `${orgId}-sso`;

	beforeEach(async () => {
		await db
			.update(tables.user)
			.set({ email: companyAddress })
			.where(eq(tables.user.id, userId));
		await db.insert(tables.account).values({
			userId,
			providerId: companyProviderId,
			accountId: companyAddress,
		});
	});

	const signInAtCompany = async (sharedPath: boolean) =>
		await returnFromCompany(companyAddress, orgId, { sharedPath });

	test.each([true, false])(
		"keeps the login of that connection (shared callback address: %s)",
		async (sharedPath) => {
			const response = await signInAtCompany(sharedPath);

			expect(response.headers.get("location")).toBe("/dashboard");
			expect((await storedUser()).emailVerified).toBe(true);
			expect(await signInMethods()).toEqual(["credential", companyProviderId]);
			expect(await sessionIds()).toHaveLength(1);
			expect(await signedInAs(cookies(response))).toBe(userId);
			expect(await signedInAs(earlierCookie)).toBeUndefined();

			await insertPasskey();
			await signInAtCompany(sharedPath);
			expect(await signInMethods()).toEqual([
				"credential",
				companyProviderId,
				"passkey",
			]);
			expect(await sessionIds()).toHaveLength(2);
		},
	);

	test("changes nothing when it stops halfway", async () => {
		const response = await refusing(
			"delete on passkey",
			async () => await signInAtCompany(false),
		);

		expect(response.status).toBe(500);
		expect((await storedUser()).emailVerified).toBe(false);
		expect(await signInMethods()).toEqual([
			...allMethods.slice(0, 1),
			companyProviderId,
			...allMethods.slice(1),
		]);
		expect(await signedInAs(earlierCookie)).toBe(userId);
	});

	test("an earlier session that is only refreshed confirms nothing", async () => {
		await insertProvider({ enforced: false, domain: "company.example" });
		await db
			.insert(tables.account)
			.values({ userId, providerId, accountId: companyAddress });
		const sessions = await sessionIds();
		// Due for its daily refresh.
		await db
			.update(tables.session)
			.set({ expiresAt: new Date(Date.now() + DAY_MS) })
			.where(eq(tables.session.userId, userId));

		// Straight to the auth handler: the app would refresh it before.
		await apiAuth.handler(
			new Request(`http://localhost:4002/auth/sso/saml2/sp/acs/${providerId}`, {
				headers: { Cookie: earlierCookie },
			}),
		);

		const refreshed = await db.query.session.findFirst({ where: { userId } });
		expect(refreshed!.expiresAt.getTime()).toBeGreaterThan(
			Date.now() + DAY_MS + HOUR_MS,
		);
		expect((await storedUser()).emailVerified).toBe(false);
		expect(await signInMethods()).toHaveLength(allMethods.length + 2);
		expect(await sessionIds()).toEqual(sessions);
	});

	test("an address outside the company's domains stays unconfirmed", async () => {
		await insertProvider({ enforced: false, domain: "example.net" });
		await db
			.insert(tables.account)
			.values({ userId, providerId, accountId: address });
		await db
			.update(tables.user)
			.set({ email: address })
			.where(eq(tables.user.id, userId));

		const response = await signInWithSso();

		expect(await signedInAs(cookies(response))).toBe(userId);
		expect((await storedUser()).emailVerified).toBe(false);
		expect(await signInMethods()).toHaveLength(allMethods.length + 2);
		expect(await signedInAs(earlierCookie)).toBe(userId);

		// The link removes that login; the company cannot link it again.
		await open(await mailedLink());
		const refused = await signInWithSso();
		expect(refused.headers.get("location")).toBe(
			`${dashboard}?error=account_not_linked`,
		);
	});
});

describe("the first confirmation by a newly verified company domain", () => {
	beforeEach(async () => {
		await db.delete(tables.account).where(eq(tables.account.userId, userId));
		await db
			.insert(tables.userOrganization)
			.values({ userId, organizationId: orgId, role: "developer" });
	});

	test("removes what the member had added", async () => {
		expect(await verifyProvisionedMembersOnDomains(orgId, "example.com")).toBe(
			1,
		);

		expect((await storedUser()).emailVerified).toBe(true);
		expect(await signInMethods()).toEqual([]);
		expect(await sessionIds()).toEqual([]);

		await insertPasskey();
		expect(await verifyProvisionedMembersOnDomains(orgId, "example.com")).toBe(
			0,
		);
		expect(await signInMethods()).toEqual(["passkey"]);
	});

	test("changes nothing when it stops halfway", async () => {
		await expect(
			refusing(
				'update of email_verified on "user"',
				async () =>
					await verifyProvisionedMembersOnDomains(orgId, "example.com"),
			),
		).rejects.toThrow();

		expect(await signInMethods()).toEqual(["passkey", "device"]);
		expect(await signedInAs(earlierCookie)).toBe(userId);
	});
});

describe("the first confirmation by a corrected address", () => {
	async function requestChange(cookie: string, currentPassword?: string) {
		const response = await app.request("/user/me", {
			method: "PATCH",
			headers: { "Content-Type": "application/json", Cookie: cookie },
			body: JSON.stringify({ email: newAddress, currentPassword }),
		});
		expect(response.status).toBe(200);
		const mail = vi.mocked(sendTransactionalEmail).mock.lastCall![0];
		expect(mail.to).toBe(newAddress);
		return {
			text: mail.text!,
			confirm: async () =>
				await post("/user/email/confirm", {
					token: /#([a-f0-9]{64})/.exec(mail.text!)![1],
				}),
		};
	}

	const notice = "linked logins of the account are removed";

	test("leaves only the password", async () => {
		const change = await requestChange(earlierCookie, password);
		expect(change.text).toContain(notice);
		expect(await signInMethods()).toEqual(allMethods);

		expect((await change.confirm()).status).toBe(200);

		expect(await storedUser()).toMatchObject({
			email: newAddress,
			emailVerified: true,
		});
		expect(await signInMethods()).toEqual(["credential"]);
		expect(await sessionIds()).toEqual([]);
		expect((await signIn(newAddress)).status).toBe(200);
	});

	test("changes nothing when it stops halfway", async () => {
		const change = await requestChange(earlierCookie, password);

		await refusing("delete on passkey", async () => {
			expect((await change.confirm()).status).toBe(500);
		});

		expect(await storedUser()).toMatchObject({
			email: address,
			emailVerified: false,
		});
		expect(await signInMethods()).toEqual(allMethods);
		expect((await change.confirm()).status).toBe(200);
	});

	test("keeps everything but device codes on an account confirmed before", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, userId));
		const change = await requestChange(earlierCookie, password);
		expect(change.text).not.toContain(notice);

		expect((await change.confirm()).status).toBe(200);

		// The change ends every session, and with them their device codes.
		expect(await signInMethods()).toEqual(
			allMethods.filter((method) => method !== "device"),
		);
	});

	describe("without a password", () => {
		let cookie: string;

		beforeEach(async () => {
			await db
				.delete(tables.account)
				.where(eq(tables.account.providerId, "credential"));
			await db
				.delete(tables.account)
				.where(eq(tables.account.providerId, otherProviderId));
			cookie = cookies(await signInWithSocial("github"));
		});

		test("leaves the login that asked for it", async () => {
			const change = await requestChange(cookie);

			expect((await change.confirm()).status).toBe(200);

			expect(await signInMethods()).toEqual(["github"]);
			expect(await sessionIds()).toEqual([]);
			const again = await signInWithSocial("github");
			expect(await signedInAs(cookies(again))).toBe(userId);
		});

		test("a request that names no login has to be repeated", async () => {
			const change = await requestChange(cookie);
			await db.execute(sql`update verification
				set value = (value::jsonb - 'login')::text
				where identifier like 'email-change:%'`);

			expect((await change.confirm()).status).toBe(400);

			expect((await storedUser()).emailVerified).toBe(false);
			expect(await signInMethods()).toEqual([
				"github",
				"google",
				"passkey",
				"device",
			]);
		});
	});
});

describe("a sign-up with a password", () => {
	const email = "frank@example.com";
	const linkIn = (text: string) => {
		const link = new URL(/https?:\/\/\S+verify-email\S+/.exec(text)![0]);
		return `${link.pathname}${link.search}`;
	};
	const clearSignUpLimit = async () => {
		const keys = await redisClient.keys("signup_*");
		if (keys.length) {
			await redisClient.del(...keys);
		}
	};
	const lastMail = () =>
		vi.mocked(sendTransactionalEmail).mock.lastCall![0].text!;

	test("works from the form to the next sign-in", async () => {
		await clearSignUpLimit();
		const signedUp = await post("/auth/sign-up/email", {
			email,
			password,
			name: "Frank",
		});
		expect(signedUp.status).toBe(200);
		const signUpCookie = cookies(signedUp);
		const frank = (await db.query.user.findFirst({ where: { email } }))!;
		expect(await signedInAs(signUpCookie)).toBe(frank.id);
		expect(lastMail()).toContain(CONFIRMATION_NOTICE);
		const link = linkIn(lastMail());

		const opened = await open(link, signUpCookie);
		expect(opened.headers.get("location")).toBe(
			`${dashboard}?emailVerified=true`,
		);
		const cookie = sessionCookie(opened);
		const me = await open("/user/me", cookie);
		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({
			user: { email, emailVerified: true },
		});
		expect(await signedInAs(signUpCookie)).toBeUndefined();
		expect(
			await db.query.userOrganization.findMany({
				where: { userId: frank.id },
			}),
		).toHaveLength(1);

		await open(link, cookie);
		expect(await signedInAs(cookie)).toBe(frank.id);
		const next = await post("/auth/sign-in/email", { email, password });
		expect(next.status).toBe(200);
		expect(await signedInAs(cookie)).toBe(frank.id);
	});

	test("the mail of a repeated request says what the link removes", async () => {
		await post(
			"/auth/send-verification-email",
			{ email: address },
			{ Cookie: earlierCookie, Origin: "http://localhost:3002" },
		);
		expect(lastMail()).toContain(CONFIRMATION_NOTICE);

		await open(linkIn(lastMail()));
		expect(await signInMethods()).toEqual(["credential"]);
	});
});

describe("an account without a password", () => {
	isolatePasswordResetQuota(address);

	const newPassword = "new-test-password1A";

	/** Opens the last mailed link to this path in a browser. */
	const openMailed = async (path: string, cookie = "") => {
		const link = await vi.waitFor(() => {
			const urls = vi
				.mocked(sendTransactionalEmail)
				.mock.calls.filter(([mail]) => mail.to === address)
				.flatMap(([mail]) => mail.text?.match(/https?:\/\/\S+/g) ?? [])
				.filter((url) => url.includes(path));
			expect(urls).not.toEqual([]);
			return new URL(urls.at(-1)!);
		});
		return await open(`${link.pathname}${link.search}`, cookie);
	};

	test.each<[string, () => Promise<Response>]>([
		[
			"GitHub, which does not vouch for the address",
			async () =>
				await signInWithSocial("github", {
					email: address,
					verified: false,
					signUp: true,
				}),
		],
		[
			"company SSO outside a verified domain",
			async () => await signInWithSso(otherProviderId),
		],
	])("gets a new one after the link (%s)", async (_name, signInAgain) => {
		await db.delete(tables.user).where(eq(tables.user.id, userId));
		const logins = async () => {
			const user = (await db.query.user.findFirst({
				where: { email: address },
			}))!;
			const accounts = await db.query.account.findMany({
				where: { userId: user.id },
			});
			return {
				id: user.id,
				confirmed: user.emailVerified,
				providers: accounts.map((account) => account.providerId),
			};
		};

		// The only login of the account starts it, and mails the link.
		const cookie = cookies(await signInAgain());
		const { id, confirmed, providers } = await logins();
		expect(confirmed).toBe(false);
		expect(providers).toHaveLength(1);
		expect(await signedInAs(cookie)).toBe(id);

		const opened = await openMailed("/verify-email", cookie);
		expect(await signedInAs(sessionCookie(opened))).toBe(id);
		expect(await logins()).toEqual({ id, confirmed: true, providers: [] });

		// That session is over, and the login is not linked again.
		await post(
			"/auth/sign-out",
			{},
			{ Cookie: sessionCookie(opened), Origin: "http://localhost:3002" },
		);
		expect(await signedInAs(sessionCookie(opened))).toBeUndefined();
		const refused = await signInAgain();
		expect(refused.headers.get("location")).toContain(
			"error=account_not_linked",
		);

		// "Forgot password", the link in the mail, and the new password.
		const requested = await post("/auth/request-password-reset", {
			email: address,
			redirectTo: "http://localhost:3002/reset-password",
		});
		expect(requested.status).toBe(200);
		const form = await openMailed("/reset-password/");
		const page = new URL(form.headers.get("location")!);
		expect(page.pathname).toBe("/reset-password");
		const reset = await post("/auth/reset-password", {
			token: page.searchParams.get("token"),
			newPassword,
		});
		expect(reset.status).toBe(200);

		const signedIn = await post("/auth/sign-in/email", {
			email: address,
			password: newPassword,
		});
		expect(signedIn.status).toBe(200);
		expect(await signedInAs(cookies(signedIn))).toBe(id);
		expect(await logins()).toEqual({
			id,
			confirmed: true,
			providers: ["credential"],
		});
	});
});
