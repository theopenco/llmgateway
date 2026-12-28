import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { app } from "@/index.js";
import {
	createUnverifiedUser,
	expectRefused,
	MONTH_MS,
	openSession,
	send,
	signInThroughCompany,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";
import { notifyOrgLimitReached } from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import {
	db,
	decideChildSafetyReviewCase,
	eq,
	openChildSafetyReviewCase,
	tables,
} from "@llmgateway/db";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";

// Where the per-user organization limit meets the other rules about who may be
// in an organization: verification, removals and blocks.

// Hoisted above the imports: the auth config reads these at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GOOGLE_CLIENT_ID = "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET = "test-google-client-value";
});

// No mail leaves the test; the verification link is read from the call.
vi.mock(import("@/utils/email.js"), async (importOriginal) => ({
	...(await importOriginal()),
	sendTransactionalEmail: vi.fn(async () => true),
}));

// Our own channel, not the organization's.
vi.mock(import("@/utils/discord.js"), async (importOriginal) => ({
	...(await importOriginal()),
	notifyOrgLimitReached: vi.fn(async () => {}),
}));

const TEAM = "team-org";
const OWNER = "team-owner";
const PERSON = "person";
const EMAIL = "jane@company.example";
const GOOGLE_ID = "google-jane";
const SCIM_TOKEN = "scim_limit_joins_spec_token";
const NOT_NOW =
	"This person can't be added right now. Ask them to contact support.";

let ownerCookie: { Cookie: string };

type Role = "owner" | "admin" | "developer";

async function addOrganization(
	id: string,
	members: [userId: string, role: Role][],
	values: Partial<typeof tables.organization.$inferInsert> = {},
) {
	await db.insert(tables.organization).values({
		id,
		name: id,
		billingEmail: `${id}@example.com`,
		...values,
	});
	for (const [userId, role] of members) {
		await db
			.insert(tables.userOrganization)
			.values({ userId, organizationId: id, role });
	}
}

/** Puts the person in this many organizations of their colleague. */
async function fillSlots(count: number) {
	for (let i = 1; i <= count; i++) {
		await addOrganization(`filled-${i}`, [
			[OWNER, "owner"],
			[PERSON, "developer"],
		]);
	}
}

const setLimit = (organizationLimit: number | null) =>
	db
		.update(tables.user)
		.set({ organizationLimit })
		.where(eq(tables.user.id, PERSON));

async function organizationsOf(userId = PERSON) {
	const rows = await db.query.userOrganization.findMany({
		where: { userId: { eq: userId } },
	});
	return rows.map((row) => row.organizationId).sort();
}

const membership = () =>
	db.query.userOrganization.findFirst({
		where: { userId: { eq: PERSON }, organizationId: { eq: TEAM } },
	});

const limitAlerts = () =>
	db.query.notification.findMany({
		where: { type: { eq: "org_limit" } },
	});

async function insertInvite(organizationId: string, createdAt: Date) {
	await db.insert(tables.organizationInvite).values({
		organizationId,
		email: EMAIL,
		role: "admin",
		createdAt,
		expiresAt: new Date(Date.now() + MONTH_MS),
	});
}

async function inviteStatus(organizationId: string) {
	const invites = await db.query.organizationInvite.findMany({
		where: { organizationId: { eq: organizationId } },
		orderBy: { createdAt: "desc" },
	});
	return invites[0]?.status;
}

async function provisioningFailures() {
	const entries = await db.query.auditLog.findMany({
		where: {
			organizationId: { eq: TEAM },
			action: { eq: "scim.user.provision_failed" },
		},
	});
	return entries.map((entry) => entry.metadata?.reason);
}

async function scim(method: string, path: string, body?: unknown) {
	return await send(method, `/scim/v2/Users${path}`, body, {
		Authorization: `Bearer ${SCIM_TOKEN}`,
	});
}

const createOrganization = (headers: Record<string, string>) =>
	send("POST", "/orgs", { name: "New Organization" }, headers);

/** Goes to Google and back, as the login page does. */
async function signInAtGoogle(emailVerified = true) {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const started = await send("POST", "/auth/sign-in/social", {
		provider: "google",
		callbackURL: "http://localhost:3002/dashboard",
	});
	expect(started.status).toBe(200);
	const { url } = (await started.json()) as { url: string };
	const state = new URL(url).searchParams.get("state") ?? "";
	const google = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
		Response.json({
			access_token: "test",
			token_type: "bearer",
			id_token: `${encode({ alg: "none" })}.${encode({
				sub: GOOGLE_ID,
				email: EMAIL,
				email_verified: emailVerified,
				name: "Jane",
			})}.x`,
		}),
	);
	try {
		const response = await app.request(
			`/auth/callback/google?code=code&state=${encodeURIComponent(state)}`,
			{
				headers: {
					Cookie: started.headers
						.getSetCookie()
						.map((cookie) => cookie.split(";")[0])
						.join("; "),
				},
			},
		);
		expect(response.headers.getSetCookie().join()).toContain("session_token");
	} finally {
		google.mockRestore();
	}
}

/** Every way a person is added to an organization without an invite. */
const joins = {
	SSO: async () => {
		await signInThroughCompany(EMAIL, TEAM);
		return undefined;
	},
	Google: async () => {
		await signInAtGoogle();
		return undefined;
	},
	"SCIM POST": async () =>
		await scim("POST", "", { userName: EMAIL, active: true }),
	"SCIM PUT": async () =>
		await scim("PUT", `/${PERSON}`, { userName: EMAIL, active: true }),
	"SCIM PATCH": async () =>
		await scim("PATCH", `/${PERSON}`, {
			Operations: [{ op: "replace", value: { active: true } }],
		}),
};
type Join = keyof typeof joins;
const joinNames = Object.keys(joins) as Join[];
const pushNames = joinNames.filter((name) => name.startsWith("SCIM"));

async function expectPushRefused(
	response: Response | undefined,
	detail: string,
) {
	if (response) {
		expect(response.status).toBe(409);
		expect((await response.json()).detail).toContain(detail);
	}
}

async function createPerson(verified: boolean) {
	await createUnverifiedUser(PERSON, EMAIL, { verified });
	await db.insert(tables.account).values([
		{
			id: "person-google",
			accountId: GOOGLE_ID,
			providerId: "google",
			userId: PERSON,
		},
		{
			id: "person-sso",
			accountId: EMAIL,
			providerId: `${TEAM}-sso`,
			userId: PERSON,
		},
	]);
}

beforeEach(async () => {
	await deleteAll();
	vi.mocked(sendTransactionalEmail).mockClear();
	vi.mocked(notifyOrgLimitReached).mockClear();
	await createUnverifiedUser(OWNER, "owner@staff.example", { verified: true });
	await addOrganization(TEAM, [[OWNER, "owner"]], {
		plan: "enterprise",
		enterpriseFeatures: [...ENTERPRISE_FEATURES],
		seats: 50,
		ssoAutoJoinDomain: "company.example",
		ssoAutoJoinVerifiedDomain: "company.example",
	});
	ownerCookie = (await openSession("owner@staff.example")).cookie;
	await db.insert(tables.scimToken).values({
		tokenHash: getApiKeyFingerprint(SCIM_TOKEN),
		maskedToken: "scim_...",
		organizationId: TEAM,
		createdBy: OWNER,
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await deleteAll();
});

describe("an account held back until its email is verified", () => {
	beforeEach(async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		await createPerson(false);
	});

	/** Returns the session that the link starts. */
	const verify = async (headers: Record<string, string>) => {
		await send(
			"POST",
			"/auth/send-verification-email",
			{ email: EMAIL },
			headers,
		);
		const text = vi.mocked(sendTransactionalEmail).mock.calls.at(-1)![0].text!;
		const link = new URL(/https?:\/\/\S+verify-email\S+/.exec(text)![0]);
		const opened = await app.request(`${link.pathname}${link.search}`);
		return { Cookie: opened.headers.get("set-cookie")! };
	};

	test.each([
		["with a free slot", 2, 200],
		["at the limit", 3, 403],
	])(
		"creates no organization %s, and the limit decides only afterwards",
		async (_, filled, afterwards) => {
			await fillSlots(filled);
			const { cookie } = await openSession(EMAIL);

			await expectRefused(await createOrganization(cookie));
			expect(await organizationsOf()).toHaveLength(filled);

			const response = await createOrganization(await verify(cookie));
			expect(response.status).toBe(afterwards);
			expect(await response.text()).not.toContain("email_not_verified");
			expect(await organizationsOf()).toHaveLength(3);
		},
	);

	test("uses no slot for its invites, and a higher limit does not let it in earlier", async () => {
		await fillSlots(2);
		await addOrganization("newer-org", [[OWNER, "owner"]]);
		await insertInvite("newer-org", new Date(Date.now() - 1000));
		await insertInvite(TEAM, new Date(Date.now() - 60_000));

		await setLimit(10);
		await openSession(EMAIL);
		await signInAtGoogle(false);
		expect(await organizationsOf()).toEqual(["filled-1", "filled-2"]);
		expect(await inviteStatus(TEAM)).toBe("pending");
		expect(await limitAlerts()).toHaveLength(0);

		// Verifying accepts them oldest first, until the slots are used up.
		await setLimit(null);
		await verify((await openSession(EMAIL)).cookie);
		expect(await organizationsOf()).toEqual(["filled-1", "filled-2", TEAM]);
		expect(await inviteStatus("newer-org")).toBe("pending");
		expect((await limitAlerts()).map((alert) => alert.organizationId)).toEqual([
			"newer-org",
		]);
	});

	test.each(pushNames)(
		"%s checks the email first and the limit second",
		async (name) => {
			await fillSlots(3);
			await expectPushRefused(await joins[name](), "is not confirmed");
			// Not let in by a free slot either.
			await setLimit(4);
			await expectPushRefused(await joins[name](), "is not confirmed");
			expect(await limitAlerts()).toHaveLength(0);

			await db
				.update(tables.user)
				.set({ emailVerified: true })
				.where(eq(tables.user.id, PERSON));
			await setLimit(3);
			await expectPushRefused(await joins[name](), NOT_NOW);
			expect(await membership()).toBeUndefined();
			expect(await provisioningFailures()).toEqual([
				"email_unverified",
				"email_unverified",
				"cannot_be_added",
			]);

			await setLimit(4);
			await joins[name]();
			expect(await membership()).toBeDefined();
		},
	);
});

// The company's own login vouches for them, so verification is not asked for.
test("an account from the company's login joins unverified, but only with a free slot", async () => {
	await setSignInProtection({ unverifiedActions: "all" });
	const address = "contractor@elsewhere.example";
	await createUnverifiedUser(PERSON, address);
	await db.delete(tables.account).where(eq(tables.account.userId, PERSON));
	await db.insert(tables.account).values({
		accountId: address,
		providerId: `${TEAM}-sso`,
		userId: PERSON,
	});
	await fillSlots(3);

	const refused = await signInThroughCompany(address, TEAM);
	expect(await membership()).toBeUndefined();
	expect(await limitAlerts()).toHaveLength(1);
	// Not a member, so no company vouches for them: still held back.
	await expectRefused(await createOrganization(refused));

	await setLimit(4);
	await signInThroughCompany(address, TEAM);
	expect((await membership())?.role).toBe("developer");
	const person = await db.query.user.findFirst({
		where: { id: { eq: PERSON } },
	});
	expect(person?.emailVerified).toBe(false);
});

describe("a member removed on the Team page", () => {
	beforeEach(async () => {
		await createPerson(true);
	});

	async function joinAndRemove() {
		await joins["SCIM POST"]();
		const member = await membership();
		const response = await send(
			"DELETE",
			`/team/${TEAM}/members/${member!.id}`,
			undefined,
			ownerCookie,
		);
		expect(response.status).toBe(200);
		expect(await membership()).toBeUndefined();
	}

	it.each(joinNames)(
		"stays out over %s, at the limit and with a free slot",
		async (name) => {
			await joinAndRemove();
			await fillSlots(3);
			await expectPushRefused(await joins[name](), "was removed");
			expect(await membership()).toBeUndefined();
			// The removal is the reason, so nobody is told to raise a limit.
			expect(await limitAlerts()).toHaveLength(0);

			await setLimit(4);
			await expectPushRefused(await joins[name](), "was removed");
			expect(await membership()).toBeUndefined();
		},
	);

	it.each(joinNames)(
		"returns over %s with a new invite once a slot is free, with its role",
		async (name) => {
			await joinAndRemove();
			await fillSlots(3);
			const invited = await send(
				"POST",
				`/team/${TEAM}/members`,
				{ email: EMAIL, role: "admin" },
				ownerCookie,
			);
			expect(invited.status).toBe(200);

			await expectPushRefused(await joins[name](), NOT_NOW);
			expect(await membership()).toBeUndefined();
			expect(await inviteStatus(TEAM)).toBe("pending");
			// A push reports the invite and itself: each is retried differently.
			expect(await limitAlerts()).toHaveLength(name.startsWith("SCIM") ? 2 : 1);

			await setLimit(4);
			await joins[name]();
			expect((await membership())?.role).toBe("admin");
			expect(await inviteStatus(TEAM)).toBe("accepted");
		},
	);

	it.each(pushNames)(
		"by the directory: %s refused by the limit does not end the removal",
		async (name) => {
			await joins["SCIM POST"]();
			expect((await scim("DELETE", `/${PERSON}`)).status).toBe(204);
			await fillSlots(3);
			await expectPushRefused(await joins[name](), NOT_NOW);

			await setLimit(4);
			await joins.SSO();
			await joins.Google();
			expect(await membership()).toBeUndefined();

			await joins[name]();
			expect(await membership()).toBeDefined();
		},
	);
});

describe("restoring a blocked organization", () => {
	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "staff@staff.example");
		await createUnverifiedUser("staff", "staff@staff.example", {
			verified: true,
		});
		await createPerson(true);
	});

	async function admin(method: string, path: string, body?: unknown) {
		const { cookie } = await openSession("staff@staff.example");
		const response = await send(
			method,
			`/admin/organizations/${path}`,
			body,
			cookie,
		);
		expect(response.status, await response.clone().text()).toBe(200);
		return await response.json();
	}

	const ways = {
		"block and unblock": {
			block: () =>
				admin("POST", "blocked-org/block", {
					category: "content_policy",
					internalComment: "Test block",
					reason: "Content that violates our Terms of Use",
				}),
			restore: () =>
				admin("POST", "blocked-org/unblock", {
					internalComment: "Test unblock",
				}),
			deactivates: true,
		},
		"disable and re-enable": {
			block: () =>
				admin("PATCH", "blocked-org/status", {
					status: "deleted",
					category: "other",
					internalComment: "Test disable",
				}),
			restore: () => admin("PATCH", "blocked-org/status", { status: "active" }),
			deactivates: false,
		},
	};

	it.each(Object.keys(ways) as (keyof typeof ways)[])(
		"keeps a member who took the free slot meanwhile: %s",
		async (way) => {
			const { block, restore, deactivates } = ways[way];
			await fillSlots(1);
			// Its owner is nobody else's colleague: a block deactivates them, too.
			await createUnverifiedUser("stranger", "stranger@other.example", {
				verified: true,
			});
			await addOrganization("blocked-org", [
				["stranger", "owner"],
				[PERSON, "developer"],
			]);
			// Only theirs, so blocking the other one takes it along.
			await addOrganization("sole-org", [[PERSON, "owner"]]);
			const before = await db.query.userOrganization.findMany({
				where: { userId: { eq: PERSON } },
			});
			await expectPushRefused(await joins["SCIM POST"](), NOT_NOW);

			await block();
			const person = async () =>
				await db.query.user.findFirst({ where: { id: { eq: PERSON } } });
			expect((await person())?.status).toBe(
				deactivates ? "deactivated" : "active",
			);
			expect((await joins["SCIM POST"]()).status).toBe(201);

			await restore();
			expect((await person())?.status).toBe("active");
			const after = await db.query.userOrganization.findMany({
				where: { userId: { eq: PERSON } },
				with: { organization: true },
			});
			expect(after).toHaveLength(4);
			expect(after.map((row) => row.id)).toEqual(
				expect.arrayContaining(before.map((row) => row.id)),
			);
			expect(after.map((row) => row.organization?.status)).toEqual(
				Array(4).fill("active"),
			);
			const { members } = (await admin("GET", "blocked-org/members")) as {
				members: { userId: string; user: { organizations: unknown } }[];
			};
			expect(
				members.find((member) => member.userId === PERSON)?.user.organizations,
			).toEqual({ count: 4, limit: 3, limitOverride: null });

			// Over the limit, so nothing new until they are below it again.
			const { cookie } = await openSession(EMAIL);
			expect(await organizationsOf()).toHaveLength(4);
			expect((await createOrganization(cookie)).status).toBe(403);
			for (const [organizationId, status] of [
				[TEAM, 403],
				["filled-1", 200],
			] as const) {
				await db
					.delete(tables.userOrganization)
					.where(eq(tables.userOrganization.organizationId, organizationId));
				expect((await createOrganization(cookie)).status).toBe(status);
			}
		},
	);

	it("counts one suspended for a child-safety review the whole time", async () => {
		await fillSlots(3);
		const { caseId } = await openChildSafetyReviewCase({
			organizationId: "filled-1",
			source: "content_filter",
			trigger: "minors_and_csam",
			requestId: "req-limit",
			score: 0.99,
		});
		const reviewer = { userId: "staff", email: "staff@staff.example" };
		await decideChildSafetyReviewCase(caseId, "suspend", reviewer, null);
		await expectPushRefused(await joins["SCIM POST"](), NOT_NOW);
		await decideChildSafetyReviewCase(caseId, "restore", reviewer, null);
		expect(await organizationsOf()).toEqual([
			"filled-1",
			"filled-2",
			"filled-3",
		]);
	});
});

// An invite needs only an address, so the organization must not learn from the
// refusal how many organizations its holder belongs to.
describe("what a refused join tells the organization", () => {
	const REVEALING = /limit|maximum|too ?many|belong|organization_|\b[34]\b/i;

	beforeEach(async () => {
		await createPerson(true);
		await fillSlots(3);
	});

	it.each(["invite", ...joinNames] as const)(
		"%s: the alert says only that they can't be added, our channel says why",
		async (way) => {
			if (way === "invite") {
				await insertInvite(TEAM, new Date());
				await openSession(EMAIL);
			} else {
				await joins[way]();
			}
			expect(await membership()).toBeUndefined();

			const listed = await send(
				"GET",
				"/notifications",
				undefined,
				ownerCookie,
			);
			const { notifications } = (await listed.json()) as {
				notifications: { title: string; message: string }[];
			};
			expect(notifications).toHaveLength(1);
			expect(notifications[0]).toMatchObject({
				title: `${EMAIL} can't be added`,
				message: NOT_NOW,
			});
			expect(vi.mocked(notifyOrgLimitReached).mock.calls).toEqual([
				[
					{
						organizationId: TEAM,
						organizationName: TEAM,
						title: "A user could not join: organization limit reached",
						detail: "User organizations: 3/3",
					},
				],
			]);
		},
	);

	it.each(pushNames)("%s: the directory gets a plain 409", async (name) => {
		const response = await joins[name]();
		expect(response?.status).toBe(409);
		const body = await response!.json();
		expect(body).toEqual({
			schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
			status: "409",
			detail: NOT_NOW,
		});
	});

	it("the audit log names the reason only in the admin area", async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "staff@staff.example");
		await createUnverifiedUser("staff", "staff@staff.example", {
			verified: true,
		});
		await joins["SCIM POST"]();

		const refusals = async (path: string, headers: Record<string, string>) => {
			const response = await send("GET", path, undefined, headers);
			expect(response.status).toBe(200);
			const { auditLogs } = (await response.json()) as {
				auditLogs: { action: string; metadata: { reason?: string } }[];
			};
			return auditLogs.filter(
				(entry) => entry.action === "scim.user.provision_failed",
			);
		};
		// Neutral as stored, so no other reader or version can show the reason.
		const stored = await db.query.auditLog.findMany({
			where: { action: { eq: "scim.user.provision_failed" } },
		});
		expect(stored).toHaveLength(1);
		expect(stored[0].metadata?.reason).toBe("cannot_be_added");
		expect(JSON.stringify(stored[0])).not.toMatch(REVEALING);

		const [shown] = await refusals(`/audit-logs/${TEAM}`, ownerCookie);
		expect(shown.metadata.reason).toBe("cannot_be_added");
		expect(JSON.stringify(shown.metadata)).not.toMatch(REVEALING);

		const [internal] = await refusals(
			`/admin/organizations/${TEAM}/audit-logs`,
			(await openSession("staff@staff.example")).cookie,
		);
		expect(internal.metadata).toEqual({
			...shown.metadata,
			reason: "organization_limit",
		});
	});

	it("the invite list shows an ordinary waiting invite", async () => {
		await insertInvite(TEAM, new Date());
		const list = async () => {
			const response = await send(
				"GET",
				`/team/${TEAM}/members`,
				undefined,
				ownerCookie,
			);
			return ((await response.json()) as { invites: unknown[] }).invites;
		};
		const before = await list();
		expect(before).toHaveLength(1);
		await openSession(EMAIL);
		expect(await limitAlerts()).toHaveLength(1);
		expect(await list()).toEqual(before);
	});

	it("the person still reads the real reason", async () => {
		const { cookie } = await openSession(EMAIL);
		const response = await createOrganization(cookie);
		expect(response.status).toBe(403);
		expect(((await response.json()) as { message: string }).message).toContain(
			"limit of 3 organizations",
		);
	});
});
