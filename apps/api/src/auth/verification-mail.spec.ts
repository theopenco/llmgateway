import { readFile, unlink } from "node:fs/promises";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient, apiAuth } from "@/auth/config.js";
import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { drainBackgroundTasks } from "@/lib/background-tasks.js";
import { signInWithSocial } from "@/testing-sign-in-methods.js";
import { signUp } from "@/testing-signup-newsletter.js";
import {
	codeOf,
	createUnverifiedUser,
	openSession,
	send,
	TEST_PASSWORD,
	signInWithGoogle,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";
import { EmailTimeoutError } from "@/utils/email.js";

import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GITHUB_CLIENT_ID = "test-github-client";
	process.env.GITHUB_CLIENT_SECRET = "test-github-secret";
	process.env.GOOGLE_CLIENT_ID = "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
});

const provider = vi.hoisted(() => ({ send: vi.fn() }));

// Fails at the provider's client, below everything that could hide it.
vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getResendClient: () =>
		process.env.RESEND_API_KEY ? { emails: provider } : null,
}));

// Not a reserved domain, which production mail skips.
let email: string;
const NOT_SENT = "Verification email not sent";

const refuseMail = () =>
	provider.send.mockResolvedValue({
		data: null,
		error: { name: "daily_quota_exceeded", message: `quota for ${email}` },
	});

const resend = async (address: string, headers?: Record<string, string>) =>
	await send(
		"POST",
		"/auth/send-verification-email",
		{ email: address, callbackURL: "/dashboard" },
		headers,
	);

describe("verification mail", () => {
	let session: Awaited<ReturnType<typeof openSession>>;
	let error: ReturnType<typeof vi.spyOn>;
	let info: ReturnType<typeof vi.spyOn>;

	const notSent = () =>
		error.mock.calls.filter(([message]: unknown[]) => message === NOT_SENT);

	beforeEach(async () => {
		await deleteAll();
		// Mail quotas in Redis outlive a test.
		email = `unverified-${crypto.randomUUID()}@mail-test.dev`;
		await createUnverifiedUser("unverified", email);
		session = await openSession(email);
		provider.send.mockReset().mockResolvedValue({ data: { id: "mail" } });
		error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
		info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("RESEND_API_KEY", "test");
		vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "test-hash-value");
	});

	afterEach(async () => {
		await drainBackgroundTasks(3000);
		error.mockRestore();
		info.mockRestore();
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("refuses reserved domains before looking up or creating an account", async () => {
		await setSignInProtection({ verification: "all" });
		const taken = email.replace("mail-test.dev", "example.com");
		await createUnverifiedUser("existing", taken);
		for (const domain of [
			"example.com",
			"sub.Example.ORG",
			"domain.test",
			"example。com",
			"ｅxample.net",
		]) {
			const address = email.replace("mail-test.dev", domain);
			const response = await signUp(address);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: "reserved_email",
				message: expect.stringContaining("different email address"),
			});
		}
		await drainBackgroundTasks(3000);
		expect(
			await db.query.user.findMany({ columns: { id: true } }),
		).toHaveLength(2);
		expect(provider.send).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	test("redacts the repeat sign-up event when info logging is enabled", () => {
		apiAuth.options.logger?.log?.(
			"info",
			`Sign-up attempt for existing email: ${email}`,
		);
		expect(info).toHaveBeenCalledWith(
			"[Better Auth] Sign-up attempt for existing email",
		);
		expect(inspect(info.mock.calls)).not.toContain(email);
	});

	test.each(["google", "github"] as const)(
		"links the same verified internationalized address after %s signup",
		async (first) => {
			const address = email.replace("mail-test.dev", "bücher.de");
			const ascii = email.replace("mail-test.dev", "xn--bcher-kva.de");
			const second = first === "google" ? "github" : "google";
			for (const method of [first, second, first] as const) {
				if (method === "google") {
					const response = await signInWithGoogle(address, {
						emailVerified: true,
					});
					expect(response.status).toBe(200);
				} else {
					const response = await signInWithSocial(method, {
						email: address,
						signUp: true,
					});
					expect(response.headers.get("location")).toBe(
						"http://localhost:3002/dashboard",
					);
				}
			}
			const user = await db.query.user.findFirst({
				where: { email: { eq: ascii } },
			});
			expect(user).toBeDefined();
			const accounts = await db.query.account.findMany({
				where: { userId: { eq: user!.id } },
				columns: { providerId: true },
			});
			expect(accounts.map(({ providerId }) => providerId).sort()).toEqual([
				"github",
				"google",
			]);
		},
	);

	test.each(["NFC", "NFD"] as const)(
		"a second provider links to a legacy %s address without rewriting it",
		async (form) => {
			const address = email.replace(
				"mail-test.dev",
				"bücher.de".normalize(form),
			);
			await createUnverifiedUser("legacy", address, { verified: true });
			const response = await signInWithGoogle(address, { emailVerified: true });
			expect(response.status).toBe(200);
			expect(
				await db.query.account.findFirst({
					where: { providerId: { eq: "google" } },
					columns: { userId: true },
				}),
			).toEqual({ userId: "legacy" });
			expect(
				await db.query.user.findFirst({ where: { email: { eq: address } } }),
			).toBeDefined();
		},
	);

	test.each(["NFC", "NFD"] as const)(
		"a new provider cannot choose between ASCII and %s accounts",
		async (form) => {
			const address = email.replace(
				"mail-test.dev",
				"bücher.de".normalize(form),
			);
			await createUnverifiedUser("legacy", address, { verified: true });
			await createUnverifiedUser(
				"ascii",
				email.replace("mail-test.dev", "xn--bcher-kva.de"),
				{ verified: true },
			);
			const response = await signInWithGoogle(address, { emailVerified: true });
			expect(response.status).toBe(409);
			expect(
				await db.query.account.findFirst({
					where: { providerId: { eq: "google" } },
				}),
			).toBeUndefined();
		},
	);

	test("refuses a reserved address supplied by a social provider", async () => {
		const address = email.replace("mail-test.dev", "example。net");
		const response = await signInWithGoogle(address, { emailVerified: true });
		expect(response.status).toBe(400);
		expect(await codeOf(response)).toBe("reserved_email");
		expect(await db.query.user.findMany({ columns: { email: true } })).toEqual([
			{ email },
		]);
		expect(provider.send).not.toHaveBeenCalled();
	});

	test("rejects an invalid internationalized domain without creating or mailing a user", async () => {
		const invalid = email.replace("mail-test.dev", "bad\u200d.de");
		const response = await signUp(invalid);
		expect(response.status).toBe(400);
		expect(await codeOf(response)).toBe("INVALID_EMAIL");
		expect(
			await db.query.user.findFirst({ where: { email: { eq: invalid } } }),
		).toBeUndefined();
		expect(provider.send).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	test("stores and delivers a real internationalized domain in its ASCII spelling", async () => {
		const address = email.replace("mail-test.dev", "bücher.de");
		const ascii = email.replace("mail-test.dev", "xn--bcher-kva.de");
		expect((await signUp(address)).status).toBe(200);
		await drainBackgroundTasks(3000);
		expect(
			await db.query.user.findFirst({ where: { email: { eq: ascii } } }),
		).toBeDefined();
		expect(provider.send).toHaveBeenCalledWith(
			expect.objectContaining({ to: [ascii] }),
		);
		await openSession(address);
	});

	test("sends the link for a deliverable address without logging the recipient", async () => {
		const address = `signup-${email}`;
		expect((await signUp(address)).status).toBe(200);
		await drainBackgroundTasks(3000);
		expect(
			await db.query.user.findFirst({ where: { email: { eq: address } } }),
		).toBeDefined();
		expect(provider.send).toHaveBeenCalledWith(
			expect.objectContaining({ to: [address] }),
		);
		expect(inspect(info.mock.calls)).not.toContain(address);
		expect(inspect(info.mock.calls)).not.toMatch(/token=|previewPath/);
		expect(notSent()).toEqual([]);
	});

	test("keeps existing sign-ins and never reports a skipped verification as a delivery failure", async () => {
		const address = email.replace("mail-test.dev", "example.com");
		await createUnverifiedUser("existing", address);
		const owner = await openSession(address);
		expect((await resend(address, owner.cookie)).status).toBe(400);
		expect((await resend(address)).status).toBe(200);
		await drainBackgroundTasks(3000);
		await setSignInProtection({ verification: "all" });
		const response = await send("POST", "/auth/sign-in/email", {
			email: address,
			password: TEST_PASSWORD,
		});
		expect(response.status).toBe(403);
		expect(await codeOf(response)).toBe("EMAIL_NOT_VERIFIED");
		expect(provider.send).not.toHaveBeenCalled();
		expect(inspect(info.mock.calls)).not.toContain(address);
		expect(error).not.toHaveBeenCalled();
	});

	test("development points to a private preview instead of claiming delivery", async () => {
		vi.stubEnv("NODE_ENV", "development");
		const response = await resend(email, session.cookie);
		expect(response.status).toBe(400);
		expect(await codeOf(response)).toBe("verification_preview");
		const preview = info.mock.calls.find(
			([message]: unknown[]) =>
				message === "Verification email preview (not sent)",
		);
		expect(preview).toBeDefined();
		const { previewPath } = preview![1] as { previewPath: string };
		try {
			const link = new URL(await readFile(previewPath, "utf8"));
			expect(link.pathname).toBe("/auth/verify-email");
			expect(link.searchParams.has("token")).toBe(true);
		} finally {
			await unlink(previewPath);
		}
		expect(provider.send).not.toHaveBeenCalled();
		expect(inspect(info.mock.calls)).not.toContain("token=");
		expect(error).not.toHaveBeenCalled();
	});

	test("a missing mail key is a failure, not a skip", async () => {
		vi.stubEnv("RESEND_API_KEY", "");
		expect((await resend(email, session.cookie)).status).toBe(503);
		expect(notSent()).toEqual([[NOT_SENT, { flow: "resend" }]]);
		expect(inspect(error.mock.calls)).not.toContain(email);
	});

	test.each(["cookie", "bearer"] as const)(
		"tells the signed-in owner that it was not sent (%s)",
		async (way) => {
			expect((await resend(email, session[way])).status).toBe(200);
			expect(notSent()).toEqual([]);

			refuseMail();
			const refused = await resend(email, session[way]);
			expect(refused.status).toBe(503);
			expect(await refused.json()).toMatchObject({
				message: expect.stringContaining("could not send"),
			});
			expect(notSent()).toEqual([[NOT_SENT, { flow: "resend" }]]);
			expect(inspect(error.mock.calls)).not.toContain(email);
		},
	);

	test("counts a provider that does not answer as not sent", async () => {
		provider.send.mockRejectedValue(new Error(`connection reset for ${email}`));
		expect((await resend(email, session.cookie)).status).toBe(503);
		expect(notSent()).toEqual([[NOT_SENT, { flow: "resend" }]]);
		expect(inspect(error.mock.calls)).not.toContain(email);
	});

	test("answers a visitor the same for every address, and only logs", async () => {
		await createUnverifiedUser("verified", "verified@mail-test.dev", {
			verified: true,
		});
		refuseMail();
		const answers = [];
		for (const address of [
			email,
			"verified@mail-test.dev",
			"nobody@mail-test.dev",
		]) {
			const response = await resend(address);
			answers.push([response.status, await response.text()]);
		}
		expect(answers[0][0]).toBe(200);
		expect(answers[1]).toEqual(answers[0]);
		expect(answers[2]).toEqual(answers[0]);
		await drainBackgroundTasks(3000);
		expect(notSent()).toEqual([[NOT_SENT, { flow: "resend" }]]);
	});

	test("a visitor's answer does not wait for the provider", async () => {
		let release: () => void = () => undefined;
		provider.send.mockReturnValue(
			new Promise((resolve) => {
				release = () => resolve({ data: { id: "mail" } });
			}),
		);
		expect((await resend(email)).status).toBe(200);
		release();
	});

	test.each(["off", "all"] as const)(
		"does not break sign-up (sign-in verification %s)",
		async (verification) => {
			await setSignInProtection({ verification });
			refuseMail();
			const response = await send(
				"POST",
				"/auth/sign-up/email",
				{
					email: "new@mail-test.dev",
					password: TEST_PASSWORD,
					name: "New User",
				},
				// Sign-ups are limited per address.
				{
					"x-forwarded-for":
						verification === "off" ? "198.18.7.1" : "198.18.7.2",
				},
			);
			expect(response.status).toBe(200);
			expect(
				await db.query.user.findFirst({
					where: { email: { eq: "new@mail-test.dev" } },
				}),
			).toBeDefined();
			await drainBackgroundTasks(3000);
			expect(notSent()).toEqual([[NOT_SENT, { flow: "sign-up" }]]);
		},
	);

	test("sign-in does not claim a link that was not sent", async () => {
		await setSignInProtection({ verification: "all" });
		const signIn = async () =>
			await send("POST", "/auth/sign-in/email", {
				email,
				password: TEST_PASSWORD,
			});
		const sent = await signIn();
		expect(sent.status).toBe(403);
		expect((await sent.clone().json()).message).toContain("We sent");
		expect(await codeOf(sent)).toBe("EMAIL_NOT_VERIFIED");

		refuseMail();
		// Past the three mails an hour: only delivered ones count.
		for (let attempt = 0; attempt < 4; attempt++) {
			const refused = await signIn();
			expect(refused.status).toBe(403);
			expect((await refused.clone().json()).message).toContain(
				"could not send",
			);
			expect(await codeOf(refused)).toBe("EMAIL_NOT_VERIFIED");
		}
		expect(notSent()).toHaveLength(4);
		expect(notSent()[0]).toEqual([NOT_SENT, { flow: "sign-in" }]);
	});

	test("sign-in does not claim a new link when none was attempted", async () => {
		await setSignInProtection({ verification: "all" });
		const messages = [];
		for (let attempt = 0; attempt < 4; attempt++) {
			const response = await send("POST", "/auth/sign-in/email", {
				email,
				password: TEST_PASSWORD,
			});
			expect(response.status).toBe(403);
			messages.push((await response.json()).message);
		}
		expect(provider.send).toHaveBeenCalledTimes(3);
		expect(messages[2]).toContain("We sent");
		expect(messages[3]).not.toContain("We sent");
		expect(messages[3]).toContain("latest link in your inbox");
	});

	test("a mail the provider may still deliver counts against the limit", async () => {
		await setSignInProtection({ verification: "all" });
		provider.send.mockRejectedValue(new EmailTimeoutError("no answer in time"));
		for (let attempt = 0; attempt < 5; attempt++) {
			const response = await send("POST", "/auth/sign-in/email", {
				email,
				password: TEST_PASSWORD,
			});
			expect(response.status).toBe(403);
			expect((await response.json()).message).not.toContain("We sent");
		}
		expect(provider.send).toHaveBeenCalledTimes(3);
		expect(notSent()).toHaveLength(3);
		// The signed-in owner asking for a link still gets a clean answer.
		expect((await resend(email, session.cookie)).status).toBe(503);
	});

	test("a refused mail gives nothing back to the next hour's quota", async () => {
		await setSignInProtection({ verification: "all" });
		const signIn = async () =>
			await send("POST", "/auth/sign-in/email", {
				email,
				password: TEST_PASSWORD,
			});
		const before = await redisClient.keys("auth:sign-in:verification-email:*");
		await signIn();
		const [quota] = (
			await redisClient.keys("auth:sign-in:verification-email:*")
		).filter((key) => !before.includes(key));
		// The hour ends while the provider is still answering.
		await redisClient.expire(quota, 5);
		provider.send.mockImplementation(async () => {
			await redisClient.set(quota, 1, "EX", 60 * 60);
			return { data: null, error: { name: "quota", message: "quota" } };
		});
		await signIn();
		expect(await redisClient.get(quota)).toBe("1");
	});
});
