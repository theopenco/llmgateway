import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import {
	getEmailChangeProofRateLimitKeys,
	getEmailChangeRateLimitKeys,
} from "@/lib/email-change.js";
import { fakeResendContacts } from "@/testing-resend.js";
import {
	createUnverifiedUser,
	expectRefused,
	send,
	signInWithGoogle,
} from "@/testing-unverified.js";
import { createTestUser, deleteAll } from "@/testing.js";
import { setBlockedSignupEmailDomains } from "@/utils/email-domain-blocking.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, tables } from "@llmgateway/db";

vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GOOGLE_CLIENT_ID = "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET = "test-google-client-value";
});

vi.mock(import("@/utils/email.js"), async (importOriginal) => ({
	...(await importOriginal()),
	sendTransactionalEmail: vi.fn(async () => true),
}));

const wrong = "typo@example.com";
const right = "right@example.com";
const free = "free@example.com";
const HOUR_MS = 60 * 60 * 1000;

describe("an unverified account without a password", () => {
	let cookie: { Cookie: string };
	let userId: string;

	const user = async () =>
		(await db.query.user.findFirst({ where: { id: { eq: userId } } }))!;
	const correct = async (email = right, headers = cookie) =>
		await send("PATCH", "/user/me", { email }, headers);
	const mails = () =>
		vi.mocked(sendTransactionalEmail).mock.calls.map(([mail]) => mail);
	const token = () =>
		mails()
			.filter(({ to, text }) => to === right && text?.includes("#"))
			.at(-1)
			?.text?.match(/#([a-f0-9]{64})/)?.[1];
	const confirm = async (value: string) =>
		await send("POST", "/user/email/confirm", { token: value });
	const stubProduction = () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("RESEND_API_KEY", "test");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "test-hash-value");
	};
	const removePending = async () =>
		await redisClient.del(
			...getEmailChangeRateLimitKeys(userId, right),
			...getEmailChangeRateLimitKeys(userId, free),
			...getEmailChangeProofRateLimitKeys(userId, new Headers()),
		);

	beforeEach(async () => {
		await deleteAll();
		await setSignInProtection({ unverifiedActions: "all" });
		const response = await signInWithGoogle(wrong);
		expect(response.status).toBe(200);
		cookie = { Cookie: response.headers.get("set-cookie")! };
		userId = (await db.query.user.findFirst({
			where: { email: { eq: wrong } },
		}))!.id;
		vi.mocked(sendTransactionalEmail).mockReset().mockResolvedValue(true);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await removePending();
		await deleteAll();
	});

	test("corrects its address, verifies only by the link there, and signs in again", async () => {
		await db.insert(tables.organization).values({
			id: "inviting-org",
			name: "Inviting",
			billingEmail: "owner@example.com",
		});
		await db.insert(tables.organizationInvite).values({
			organizationId: "inviting-org",
			email: right,
			role: "admin",
			expiresAt: new Date(Date.now() + HOUR_MS),
		});
		expect((await correct()).status).toBe(200);
		expect(await user()).toMatchObject({ email: wrong, emailVerified: false });
		await expectRefused(await send("POST", "/projects", {}, cookie));

		expect((await confirm(token()!)).status).toBe(200);
		expect(await user()).toMatchObject({ email: right, emailVerified: true });
		expect((await send("GET", "/user/me", undefined, cookie)).status).toBe(401);

		// The provider still reports the old address; the account is the same.
		const again = await signInWithGoogle(wrong);
		expect(again.status).toBe(200);
		const me = await send("GET", "/user/me", undefined, {
			Cookie: again.headers.get("set-cookie")!,
		});
		expect((await me.json()).user).toMatchObject({ id: userId, email: right });
		expect(await db.query.user.findMany()).toHaveLength(1);
		// That sign-in also joins the team that invited the corrected address.
		expect(
			await db.query.userOrganization.findFirst({
				where: {
					userId: { eq: userId },
					organizationId: { eq: "inviting-org" },
				},
			}),
		).toBeDefined();
	});

	test("needs a recent sign-in with the provider, not just a session", async () => {
		const session = await db.query.session.findFirst({
			where: { userId: { eq: userId } },
		});
		await redisClient.del(`email-change:sign-in-provider:${session!.id}`);
		const response = await correct();
		expect(response.status).toBe(403);
		expect((await response.json()).message).toContain("sign in again");
		expect(mails()).toEqual([]);
	});

	test("cannot take another account's address, nor learn that it exists", async () => {
		await createUnverifiedUser("other", right, { verified: true });
		const taken = await correct();
		const takenBody = await taken.text();
		const untaken = await correct(free);
		expect([taken.status, takenBody]).toEqual([
			untaken.status,
			(await untaken.text()).replaceAll(free, right),
		]);
		expect(taken.status).toBe(200);
		expect(token()).toBeUndefined();
		expect(await user()).toMatchObject({ email: wrong, emailVerified: false });
	});

	test("does not write back profile fields that were changed meanwhile", async () => {
		await db
			.update(tables.user)
			.set({ username: "someone", profilePublic: true })
			.where(eq(tables.user.id, userId));
		vi.mocked(sendTransactionalEmail).mockImplementationOnce(async () => {
			const down = { profilePublic: false, profileHidePicture: true };
			expect((await send("PATCH", "/user/me", down, cookie)).status).toBe(200);
			return true;
		});
		// The form sends the unchanged profile fields along.
		const response = await send(
			"PATCH",
			"/user/me",
			{
				email: right,
				username: "someone",
				profilePublic: true,
				profileHidePicture: false,
			},
			cookie,
		);
		expect(response.status).toBe(200);
		expect(await user()).toMatchObject({
			profilePublic: false,
			profileHidePicture: true,
		});
	});

	test("sends an empty name along without storing it", async () => {
		await db
			.update(tables.user)
			.set({ name: null })
			.where(eq(tables.user.id, userId));
		const body = { email: right, name: "" };
		const response = await send("PATCH", "/user/me", body, cookie);
		expect(response.status).toBe(200);
		expect((await user()).name).toBeNull();
	});

	test("is told when mail to the new address is skipped", async () => {
		vi.mocked(sendTransactionalEmail).mockResolvedValue(false);
		stubProduction();
		// Mail quotas in Redis outlive a test.
		const response = await correct(`${crypto.randomUUID()}@llmgateway.io`);
		expect(response.status).toBe(503);
		expect((await response.json()).message).toContain("could not send");
		expect(await db.query.verification.findMany()).toEqual([]);
	});

	test("cannot move to a domain that never gets mail, taken or not", async () => {
		await createUnverifiedUser("other", right);
		stubProduction();
		const answers = [];
		for (const address of [
			right,
			free,
			"someone@mail.invalid",
			free.replace(".", "。"),
		]) {
			const response = await correct(address);
			answers.push([response.status, (await response.json()).message]);
		}
		expect(answers).toEqual(
			Array(4).fill([400, expect.stringContaining("cannot receive mail")]),
		);
		expect(mails()).toEqual([]);
		expect(await db.query.verification.findMany()).toEqual([]);
		expect((await user()).email).toBe(wrong);
	});

	test("cannot confirm an address somebody registered meanwhile", async () => {
		await correct();
		await createUnverifiedUser("other", right);
		expect((await confirm(token()!)).status).toBe(400);
		expect((await user()).email).toBe(wrong);
	});

	test("cannot move to an address that sign-up refuses", async () => {
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "reserved-domain.test");
		for (const address of [
			"someone@mailinator.com",
			"someone+alias@example.com",
			"someone@mail.reserved-domain.test",
		]) {
			expect((await correct(address)).status, address).toBe(400);
		}
		expect(mails()).toEqual([]);
	});

	test("cannot move to a domain that was reserved or blocked meanwhile", async () => {
		await correct();
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "example.com");
		expect((await confirm(token()!)).status).toBe(400);
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "none");
		await setBlockedSignupEmailDomains(["example.com"]);
		expect((await confirm(token()!)).status).toBe(400);
		expect(await user()).toMatchObject({ email: wrong, emailVerified: false });
		// A refused link is not used up.
		await setBlockedSignupEmailDomains([]);
		expect((await confirm(token()!)).status).toBe(200);
	});

	test("cannot free its address or come back through the link once blocked", async () => {
		await correct();
		await db
			.update(tables.user)
			.set({ status: "deactivated" })
			.where(eq(tables.user.id, userId));
		expect((await confirm(token()!)).status).toBe(400);
		expect((await user()).email).toBe(wrong);
	});

	test("cannot move to a domain that began to require SSO", async () => {
		vi.stubEnv("SSO_ENABLED", "true");
		await correct();
		await db.insert(tables.organization).values({
			id: "sso-org",
			name: "SSO",
			billingEmail: "owner@example.com",
			plan: "enterprise",
			enterpriseFeatures: ["sso"],
		});
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "example.com",
			providerId: "test-sso",
			organizationId: "sso-org",
			enforced: true,
			domainVerified: true,
		});
		const response = await confirm(token()!);
		expect(response.status).toBe(400);
		expect((await response.json()).message).toContain("SSO");
		expect(await user()).toMatchObject({ email: wrong, emailVerified: false });
		// Its provider sign-in would no longer work there, so it stays signed in.
		expect((await send("GET", "/user/me", undefined, cookie)).status).toBe(200);
	});

	test("a changed sign-in method voids the pending link", async () => {
		await correct();
		await db.insert(tables.account).values({
			id: "another",
			providerId: "github",
			accountId: "another",
			userId,
		});
		expect((await confirm(token()!)).status).toBe(400);
		expect((await user()).email).toBe(wrong);
	});

	test("a later request voids the pending link, whether its address is taken or free", async () => {
		// Mail quotas in Redis outlive a test.
		const run = crypto.randomUUID();
		await createUnverifiedUser("other", `taken-${run}@example.com`);
		for (const later of [
			`taken-${run}@example.com`,
			`free-${run}@example.com`,
		]) {
			await correct();
			expect((await correct(later)).status).toBe(200);
			// Or a link that still works would tell that the address is taken.
			expect((await confirm(token()!)).status, later).toBe(400);
			await removePending();
		}
		expect((await user()).email).toBe(wrong);
	});

	test("is limited to a few requests an hour", async () => {
		const statuses = [];
		for (let attempt = 0; attempt < 4; attempt++) {
			statuses.push((await correct()).status);
		}
		expect(statuses).toEqual([200, 200, 200, 429]);
	});

	test("can no longer change the address once it is verified", async () => {
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, userId));
		expect((await correct()).status).toBe(400);
		expect(mails()).toEqual([]);
	});

	test("hears when the link could not be sent, and nothing stays pending", async () => {
		vi.mocked(sendTransactionalEmail).mockImplementation(async ({ to }) => {
			if (to === right) {
				throw new Error("mail provider down");
			}
			return true;
		});
		const response = await correct();
		expect(response.status).toBe(503);
		expect((await response.json()).message).toContain("could not send");
		expect(await db.query.verification.findMany()).toEqual([]);
	});
});

describe("a profile saved while the change mail is being sent", () => {
	const userId = "test-user-id";
	let cookie: { Cookie: string };

	const removeQuotas = async () =>
		await redisClient.del(
			...getEmailChangeRateLimitKeys(userId, right),
			...getEmailChangeProofRateLimitKeys(userId, new Headers()),
		);
	const user = async () =>
		(await db.query.user.findFirst({ where: { id: { eq: userId } } }))!;
	/** Saves `body` with a new address, and `meanwhile` while its mail is sent. */
	const saveWith = async (body: object, meanwhile: object) => {
		vi.mocked(sendTransactionalEmail).mockImplementationOnce(async () => {
			const other = await send("PATCH", "/user/me", meanwhile, cookie);
			expect(other.status).toBe(200);
			return true;
		});
		const change = { email: right, currentPassword: "admin@example.com1A" };
		const saved = await send(
			"PATCH",
			"/user/me",
			{ ...change, ...body },
			cookie,
		);
		expect(saved.status).toBe(200);
	};

	beforeEach(async () => {
		await deleteAll();
		cookie = { Cookie: await createTestUser() };
		await db
			.update(tables.user)
			.set({ name: "Alice", username: "someone" })
			.where(eq(tables.user.id, userId));
		vi.mocked(sendTransactionalEmail).mockReset().mockResolvedValue(true);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await removeQuotas();
		await deleteAll();
	});

	test("does not send an unchanged name to the mailing list", async () => {
		vi.stubEnv("RESEND_API_KEY", "test-resend-key");
		const list = fakeResendContacts(globalThis.fetch);
		list.contacts.set("admin@example.com", {
			unsubscribed: false,
			topics: {},
			segments: [],
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(list.fetch);

		await saveWith({ name: "Alice" }, { name: "Bob" });

		expect((await user()).name).toBe("Bob");
		expect(list.updated.map(({ body }) => body)).toEqual([
			{ first_name: "Bob" },
		]);
	});

	test.each([
		{
			name: "published with its username while that is cleared",
			body: { username: "someone", profilePublic: true },
			meanwhile: { username: null },
			expected: { username: "someone", profilePublic: true },
		},
		{
			name: "published alone while its username is cleared",
			body: { profilePublic: true },
			meanwhile: { username: null },
			expected: { username: null, profilePublic: false },
		},
		{
			name: "kept private without a username while it is published",
			body: { username: null, profilePublic: false },
			meanwhile: { profilePublic: true },
			expected: { username: null, profilePublic: false },
		},
		{
			name: "cleared of its username while it is published",
			body: { username: null },
			meanwhile: { profilePublic: true },
			expected: { username: null, profilePublic: false },
		},
	])("is never public without a username: $name", async (row) => {
		await saveWith(row.body, row.meanwhile);
		expect(await user()).toMatchObject(row.expected);
	});

	test("keeps a new username when it is published", async () => {
		await saveWith({ profilePublic: true }, { username: "renamed" });
		expect(await user()).toMatchObject({
			username: "renamed",
			profilePublic: true,
		});
	});

	test("is taken down although it was private when that was sent", async () => {
		await db
			.update(tables.user)
			.set({ profileHidePicture: true })
			.where(eq(tables.user.id, userId));
		await saveWith(
			{ profilePublic: false, profileHidePicture: true },
			{ profilePublic: true, profileHidePicture: false },
		);
		expect(await user()).toMatchObject({
			username: "someone",
			profilePublic: false,
			profileHidePicture: true,
		});
	});
});
