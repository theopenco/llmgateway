import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@/auth/config.js";
import {
	SIGN_IN_PROTECTION_SETTING_ID,
	setSignInProtection,
} from "@/auth/sign-in-protection-settings.js";
import {
	KNOWN_DEVICE_COOKIE,
	SIGN_UP_ANSWER_MS,
} from "@/auth/sign-in-protection.js";
import {
	getReservedSignupDomains,
	isReservedDomain,
} from "@/auth/signup-domain-guard.js";
import { app } from "@/index.js";
import { drainBackgroundTasks } from "@/lib/background-tasks.js";
import {
	drainSignInRecords,
	setSignInRecordsEnabled,
} from "@/lib/sign-in-record.js";
import { checkIpAbuse } from "@/utils/abuse-ip.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, inArray, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { randomInt } from "@llmgateway/shared/random";

// Hoisted above the imports: the auth config reads both at module load.
vi.hoisted(() => {
	process.env.CLIENT_IP_HEADER = "X-Client-Ip";
	process.env.HOSTED = "true";
});

// No mail leaves the test; the calls are asserted instead.
vi.mock(import("@/utils/email.js"), async (importOriginal) => ({
	...(await importOriginal()),
	sendTransactionalEmail: vi.fn(async () => true),
}));

// The real lookup returns null without an API key; specs slow it down.
vi.mock(import("@/utils/abuse-ip.js"), async (importOriginal) => {
	const original = await importOriginal();
	return { ...original, checkIpAbuse: vi.fn(original.checkIpAbuse) };
});

const password = "Password123!";
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const run = `${Date.now()}-${randomInt(1, 1_000_000)}`;
const createdEmails: string[] = [];
let ipCounter = 0;

function freshIp(): string {
	ipCounter++;
	return `198.19.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function emailFor(label: string) {
	const email = `sign-in-verification-${label}-${run}@example.com`;
	createdEmails.push(email);
	return email;
}

async function createUser(
	label: string,
	{ verified, createdAt }: { verified: boolean; createdAt: Date },
): Promise<{ id: string; email: string }> {
	const email = emailFor(label);
	const id = `siv-${label}-${run}`;
	await db.insert(tables.user).values({
		id,
		email,
		name: "Test User",
		emailVerified: verified,
		createdAt,
		updatedAt: createdAt,
	});
	await db.insert(tables.account).values({
		id: `${id}-credential`,
		accountId: id,
		providerId: "credential",
		userId: id,
		password: await hashPassword(password),
		// Set here, not by the database clock, which may run ahead of ours.
		createdAt,
		updatedAt: createdAt,
	});
	return { id, email };
}

const monthAgo = () => new Date(Date.now() - MONTH_MS);

function post(
	path: string,
	body: Record<string, unknown>,
	ip: string,
	headers: Record<string, string> = {},
) {
	return app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Client-Ip": ip,
			...headers,
		},
		body: JSON.stringify(body),
	});
}

/** What a sign-up answer reveals besides its body: status and header names. */
function answerShape(response: Response) {
	return {
		status: response.status,
		headers: [...response.headers.keys()]
			.filter((name) => name !== "date" && name !== "content-length")
			.sort(),
		cookies: response.headers.getSetCookie(),
	};
}

const comparableUser = ({
	id: _id,
	email: _email,
	createdAt: _createdAt,
	updatedAt: _updatedAt,
	...rest
}: Record<string, unknown>) => rest;

async function sessionCount(userId: string) {
	return (
		await db.query.session.findMany({ where: { userId: { eq: userId } } })
	).length;
}

function sentSubjects(): string[] {
	return vi
		.mocked(sendTransactionalEmail)
		.mock.calls.map(([options]) => options.subject);
}

beforeEach(async () => {
	vi.mocked(sendTransactionalEmail).mockClear();
	vi.mocked(checkIpAbuse).mockClear();
	vi.stubEnv("SIGN_IN_BRAKE", "off");
	const keys = await redisClient.keys("auth:sign-in:*");
	if (keys.length > 0) {
		await redisClient.del(...keys);
	}
	const signupKeys = await redisClient.keys("signup_*");
	if (signupKeys.length > 0) {
		await redisClient.del(...signupKeys);
	}
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.systemSetting)
		.where(eq(tables.systemSetting.id, SIGN_IN_PROTECTION_SETTING_ID));
	if (createdEmails.length > 0) {
		await db
			.delete(tables.user)
			.where(inArray(tables.user.email, createdEmails.splice(0)));
	}
});

describe("email verification at sign-in", () => {
	test("off by default: an unverified account signs in as today", async () => {
		const user = await createUser("default", {
			verified: false,
			createdAt: monthAgo(),
		});
		expect(
			(
				await post(
					"/auth/sign-in/email",
					{ email: user.email, password },
					freshIp(),
				)
			).status,
		).toBe(200);
	});

	test("a refused sign-in leaves no sign-in record", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		await setSignInRecordsEnabled(true);
		try {
			const refused = await createUser("record-refused", {
				verified: false,
				createdAt: monthAgo(),
			});
			const accepted = await createUser("record-accepted", {
				verified: true,
				createdAt: monthAgo(),
			});
			const statuses: number[] = [];
			for (const { email } of [refused, accepted]) {
				const response = await post(
					"/auth/sign-in/email",
					{ email, password },
					freshIp(),
				);
				statuses.push(response.status);
			}
			expect(statuses).toEqual([403, 200]);
			await drainSignInRecords(10_000);
			const records = await db.query.signInRecord.findMany({
				where: { userId: { in: [refused.id, accepted.id] } },
				columns: { userId: true },
			});
			expect(records).toEqual([{ userId: accepted.id }]);
		} finally {
			await setSignInRecordsEnabled(false);
		}
	});

	test("`all` sends a link instead of a session to an unverified account", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		const user = await createUser("all", {
			verified: false,
			createdAt: monthAgo(),
		});

		const response = await post(
			"/auth/sign-in/email",
			{ email: user.email, password },
			freshIp(),
		);
		expect(response.status).toBe(403);
		expect(((await response.json()) as { code: string }).code).toBe(
			"EMAIL_NOT_VERIFIED",
		);
		expect(await sessionCount(user.id)).toBe(0);
		expect(sentSubjects()).toEqual([
			"Verify your email to sign in to LLM Gateway",
		]);

		// A wrong password learns nothing and mails nothing.
		vi.mocked(sendTransactionalEmail).mockClear();
		expect(
			(
				await post(
					"/auth/sign-in/email",
					{ email: user.email, password: "wrong-password" },
					freshIp(),
				)
			).status,
		).toBe(401);
		expect(sentSubjects()).toEqual([]);

		const verified = await createUser("all-verified", {
			verified: true,
			createdAt: monthAgo(),
		});
		expect(
			(
				await post(
					"/auth/sign-in/email",
					{ email: verified.email, password },
					freshIp(),
				)
			).status,
		).toBe(200);
	});

	test("`new` leaves accounts created before it was switched on alone", async () => {
		await setSignInProtection({ verification: "new" });
		const old = await createUser("old", {
			verified: false,
			createdAt: monthAgo(),
		});
		const fresh = await createUser("fresh", {
			verified: false,
			createdAt: new Date(Date.now() + 1000),
		});

		expect(
			(
				await post(
					"/auth/sign-in/email",
					{ email: old.email, password },
					freshIp(),
				)
			).status,
		).toBe(200);
		expect(
			(
				await post(
					"/auth/sign-in/email",
					{ email: fresh.email, password },
					freshIp(),
				)
			).status,
		).toBe(403);
	});
});

describe("sign-up while verification is required", () => {
	test("issues no session and answers an existing email like a new one", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		const existing = await createUser("taken", {
			verified: true,
			createdAt: monthAgo(),
		});
		const newEmail = emailFor("new-signup");

		const timed = async (email: string) => {
			const start = Date.now();
			const response = await post(
				"/auth/sign-up/email",
				{ email, password, name: "New User", image: "x" },
				freshIp(),
			);
			return { response, ms: Date.now() - start };
		};
		const { response: created, ms: createdMs } = await timed(newEmail);
		const { response: duplicate, ms: duplicateMs } = await timed(
			existing.email,
		);

		expect(created.status).toBe(200);
		// Both take at least the floor, so time does not tell them apart.
		expect(createdMs).toBeGreaterThanOrEqual(SIGN_UP_ANSWER_MS - 5);
		expect(duplicateMs).toBeGreaterThanOrEqual(SIGN_UP_ANSWER_MS - 5);
		// Headers too: no session cookie or bearer token for either.
		expect(answerShape(duplicate)).toEqual(answerShape(created));
		expect(answerShape(created).cookies).toEqual([]);
		expect(created.headers.get("set-auth-token")).toBeNull();
		const createdBody = (await created.json()) as {
			token: unknown;
			user: Record<string, unknown>;
		};
		const duplicateBody = (await duplicate.json()) as typeof createdBody;
		expect(createdBody.token).toBeNull();
		expect(duplicateBody.token).toBeNull();
		expect(Object.keys(duplicateBody.user).sort()).toEqual(
			Object.keys(createdBody.user).sort(),
		);
		expect(comparableUser(duplicateBody.user)).toEqual(
			comparableUser(createdBody.user),
		);

		const user = await db.query.user.findFirst({
			where: { email: { eq: newEmail } },
		});
		expect(user).toBeDefined();
		expect(await sessionCount(user!.id)).toBe(0);
	});

	test("a slow mail provider does not tell a new email from a taken one", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		const existing = await createUser("taken-slow-mail", {
			verified: true,
			createdAt: monthAgo(),
		});
		let delivered = false;
		vi.mocked(sendTransactionalEmail).mockImplementationOnce(
			async () =>
				await new Promise<boolean>((resolve) =>
					setTimeout(() => {
						delivered = true;
						resolve(true);
					}, 1500),
				),
		);
		const timed = async (email: string) => {
			const start = Date.now();
			const response = await post(
				"/auth/sign-up/email",
				{ email, password, name: "New User" },
				freshIp(),
			);
			expect(response.status).toBe(200);
			return Date.now() - start;
		};
		const newMs = await timed(emailFor("new-slow-mail"));
		// Still sending after the answer; shutdown waits for it.
		expect(delivered).toBe(false);
		await drainBackgroundTasks(3000);
		expect(delivered).toBe(true);
		const takenMs = await timed(existing.email);

		// The mail goes out in the background; both answers take the floor.
		expect(sentSubjects()).toContain(
			"Welcome to LLM Gateway — verify your email",
		);
		for (const ms of [newMs, takenMs]) {
			expect(ms).toBeGreaterThanOrEqual(SIGN_UP_ANSWER_MS - 5);
			expect(ms).toBeLessThan(1400);
		}
		// The background send has a timeout.
		expect(sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({ timeoutMs: expect.any(Number) }),
		);
	});

	test("a slow abuse lookup does not tell a new email from a taken one", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		const existing = await createUser("taken-slow-abuse", {
			verified: true,
			createdAt: monthAgo(),
		});
		vi.mocked(checkIpAbuse).mockImplementationOnce(
			async () =>
				await new Promise<null>((resolve) =>
					setTimeout(() => resolve(null), 1500),
				),
		);
		const timed = async (email: string) => {
			const start = Date.now();
			const response = await post(
				"/auth/sign-up/email",
				{ email, password, name: "New User" },
				freshIp(),
			);
			expect(response.status).toBe(200);
			return Date.now() - start;
		};
		const newMs = await timed(emailFor("new-slow-abuse"));
		const takenMs = await timed(existing.email);

		// The lookup still runs for the new account, after the answer.
		expect(checkIpAbuse).toHaveBeenCalledTimes(1);
		for (const ms of [newMs, takenMs]) {
			expect(ms).toBeGreaterThanOrEqual(SIGN_UP_ANSWER_MS - 5);
			expect(ms).toBeLessThan(1400);
		}
		await drainBackgroundTasks(3000);
	});

	test("verification off: a new sign-up still awaits the abuse lookup", async () => {
		// Longer than the sign-up itself, so only an awaited lookup can have
		// finished when the answer arrives.
		let finished = false;
		vi.mocked(checkIpAbuse).mockImplementationOnce(
			async () =>
				await new Promise<null>((resolve) =>
					setTimeout(() => {
						finished = true;
						resolve(null);
					}, 1500),
				),
		);
		const response = await post(
			"/auth/sign-up/email",
			{ email: emailFor("new-off-abuse"), password, name: "New User" },
			freshIp(),
		);
		expect(response.status).toBe(200);
		expect(checkIpAbuse).toHaveBeenCalledTimes(1);
		expect(finished).toBe(true);
		await drainBackgroundTasks(3000);
	});

	test("a failed background verification mail is logged and does not change the answer", async () => {
		vi.stubEnv("SIGN_IN_EMAIL_VERIFICATION", "all");
		vi.mocked(sendTransactionalEmail).mockRejectedValueOnce(
			new Error("mail provider down"),
		);
		const error = vi.spyOn(logger, "error");
		const response = await post(
			"/auth/sign-up/email",
			{ email: emailFor("new-failed-mail"), password, name: "New User" },
			freshIp(),
		);
		expect(response.status).toBe(200);
		await vi.waitFor(() =>
			expect(error).toHaveBeenCalledWith("Verification email not sent", {
				flow: "sign-up",
			}),
		);
		error.mockRestore();
	});

	test("off: an existing email is still told apart (the remaining leak)", async () => {
		const existing = await createUser("taken-off", {
			verified: true,
			createdAt: monthAgo(),
		});
		const duplicate = await post(
			"/auth/sign-up/email",
			{ email: existing.email, password, name: "New User" },
			freshIp(),
		);
		expect(duplicate.status).toBe(422);
	});
});

describe("own-domain sign-up", () => {
	test("refuses the reserved domain unless staff, answering both alike", async () => {
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "reserved-domain.test");
		const outsider = `outsider-${run}@reserved-domain.test`;
		const staff = `staff-${run}@mail.reserved-domain.test`;
		createdEmails.push(outsider, staff);
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", staff);

		const refused = await post(
			"/auth/sign-up/email",
			{ email: outsider, password, name: "Someone" },
			freshIp(),
		);
		expect(
			await db.query.user.findFirst({ where: { email: { eq: outsider } } }),
		).toBeUndefined();

		// Staff may sign up, but must verify the mailbox before a session.
		const admitted = await post(
			"/auth/sign-up/email",
			{ email: staff, password, name: "Someone" },
			freshIp(),
		);
		expect(admitted.status).toBe(200);
		expect(answerShape(refused)).toEqual(answerShape(admitted));
		const admittedBody = (await admitted.json()) as {
			token: unknown;
			user: Record<string, unknown>;
		};
		const refusedBody = (await refused.json()) as typeof admittedBody;
		expect(admittedBody.token).toBeNull();
		expect(refusedBody.token).toBeNull();
		expect(comparableUser(refusedBody.user)).toEqual(
			comparableUser(admittedBody.user),
		);
		const staffUser = await db.query.user.findFirst({
			where: { email: { eq: staff } },
		});
		expect(await sessionCount(staffUser!.id)).toBe(0);

		// A request the endpoint rejects is rejected alike for both.
		const attempt = async (email: string, extra: object) => {
			const response = await post(
				"/auth/sign-up/email",
				{ email, password, name: "Someone", ...extra },
				freshIp(),
			);
			return { ...answerShape(response), body: await response.json() };
		};
		for (const rejected of [
			{ password: "short" },
			// A field of the account that no request may set.
			{ newsletterRequestedFor: "somebody@example.com" },
		]) {
			const refusedAttempt = await attempt(
				`outsider-2-${run}@reserved-domain.test`,
				rejected,
			);
			expect(refusedAttempt.status).toBe(400);
			// `staff` is allowlisted, so this compares refused with allowed.
			expect(refusedAttempt).toEqual(await attempt(staff, rejected));
		}
	});

	test("is off by default, else the cookie domain or the configured list", async () => {
		vi.stubEnv("COOKIE_DOMAIN", ".example-gateway.test");
		const ownDomain = `someone-${run}@example-gateway.test`;
		createdEmails.push(ownDomain);
		const allowed = await post(
			"/auth/sign-up/email",
			{ email: ownDomain, password, name: "Someone" },
			freshIp(),
		);
		expect(allowed.status).toBe(200);
		expect(
			await db.query.user.findFirst({ where: { email: { eq: ownDomain } } }),
		).toBeDefined();

		expect(getReservedSignupDomains(false)).toEqual([]);
		expect(getReservedSignupDomains(true)).toEqual(["example-gateway.test"]);
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "a.test, .b.test");
		expect(getReservedSignupDomains(true)).toEqual(["a.test", "b.test"]);
		vi.stubEnv("SIGNUP_RESERVED_EMAIL_DOMAINS", "none");
		expect(getReservedSignupDomains(true)).toEqual([]);
		expect(isReservedDomain("a@sub.example.test", ["example.test"])).toBe(true);
		expect(isReservedDomain("a@notexample.test", ["example.test"])).toBe(false);
	});
});

describe("new-device sign-in alerts", () => {
	test("mail the owner once per new network, never for a known device", async () => {
		vi.stubEnv("SIGN_IN_NEW_DEVICE_ALERTS", "true");
		const user = await createUser("alerts", {
			verified: true,
			createdAt: monthAgo(),
		});
		const alertSubject = "New sign-in to your LLM Gateway account";
		const homeIp = freshIp();

		const first = await post(
			"/auth/sign-in/email",
			{ email: user.email, password },
			homeIp,
		);
		expect(first.status).toBe(200);
		expect(sentSubjects()).toEqual([alertSubject]);
		const cookie = first.headers
			.getSetCookie()
			.find((value) => value.startsWith(`${KNOWN_DEVICE_COOKIE}=`))!
			.split(";")[0]!;

		vi.mocked(sendTransactionalEmail).mockClear();
		await post("/auth/sign-in/email", { email: user.email, password }, homeIp);
		await post(
			"/auth/sign-in/email",
			{ email: user.email, password },
			freshIp(),
			{ Cookie: cookie },
		);
		expect(sentSubjects()).toEqual([]);

		await post(
			"/auth/sign-in/email",
			{ email: user.email, password },
			freshIp(),
		);
		expect(sentSubjects()).toEqual([alertSubject]);
	});

	test("are off by default", async () => {
		const user = await createUser("alerts-off", {
			verified: true,
			createdAt: monthAgo(),
		});
		await post(
			"/auth/sign-in/email",
			{ email: user.email, password },
			freshIp(),
		);
		expect(sentSubjects()).toEqual([]);
	});
});
