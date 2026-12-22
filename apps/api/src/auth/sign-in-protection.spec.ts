import { getCurrentAdapter } from "@better-auth/core/context";
import { hashPassword } from "better-auth/crypto";
import { Redis } from "ioredis";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { apiAuth, redisClient } from "@/auth/config.js";
import {
	getSignInProtection,
	SIGN_IN_PROTECTION_SETTING_ID,
} from "@/auth/sign-in-protection-settings.js";
import {
	accountAttemptsKey,
	ACCOUNT_FREE_ATTEMPTS,
	consumeAccountAttempt,
	forgetSignInClients,
	hashSignInEmail,
	isKnownSignInClient,
	KNOWN_DEVICE_COOKIE,
	knownIpMember,
	knownIpsKey,
	passwordFingerprint,
	recordSignInFailure,
} from "@/auth/sign-in-protection.js";
import { app } from "@/index.js";

import { db, eq, inArray, tables } from "@llmgateway/db";
import { randomInt } from "@llmgateway/shared/random";
import {
	SIGN_IN_CHALLENGE_HEADER,
	SIGN_IN_CHALLENGE_REQUIRED_CODE,
	solveSignInChallenge,
} from "@llmgateway/shared/sign-in-challenge";

// A pass-through, so a spec can run the owner's reset at the start of a hook.
vi.mock(
	import("@/auth/sign-in-protection-settings.js"),
	async (importOriginal) => {
		const original = await importOriginal();
		return {
			...original,
			getSignInProtection: vi.fn(original.getSignInProtection),
		};
	},
);

// Hoisted above the imports: the auth config names the header at module load.
vi.hoisted(() => {
	process.env.CLIENT_IP_HEADER = "X-Client-Ip";
});

const password = "Password123!";
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const BRAKE_BUCKET_MS = 5 * 60 * 1000;
const createdUsers: string[] = [];
const run = `${Date.now()}-${randomInt(1, 1_000_000)}`;
let ipCounter = 0;

/** A fresh documentation-range address per call: every attempt rotates IPs. */
function freshIp(): string {
	ipCounter++;
	return `198.18.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

async function createUser(label: string): Promise<string> {
	const email = `sign-in-protection-${label}-${run}@example.com`;
	const id = `sip-${label}-${run}`;
	const createdAt = new Date(Date.now() - MONTH_MS);
	await db.insert(tables.user).values({
		id,
		email,
		name: "Test User",
		emailVerified: true,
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
	createdUsers.push(id);
	return email;
}

function signIn(
	email: string,
	pw: string,
	ip: string,
	extraHeaders: Record<string, string> = {},
) {
	return app.request("/auth/sign-in/email", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Client-Ip": ip,
			...extraHeaders,
		},
		body: JSON.stringify({ email, password: pw }),
	});
}

function deviceCookie(response: Response): string {
	const cookie = response.headers
		.getSetCookie()
		.find((value) => value.startsWith(`${KNOWN_DEVICE_COOKIE}=`));
	expect(cookie).toBeDefined();
	return cookie!.split(";")[0]!;
}

/** Whether a Redis EVAL is the device epoch update for this email. */
function isDeviceEpochCall(args: unknown[], emailHash: string): boolean {
	return String(args[2]) === `auth:sign-in:device-epoch:${emailHash}`;
}

/** The value of a `name=value` cookie pair. */
function cookieValue(pair: string): string {
	return pair.slice(pair.indexOf("=") + 1);
}

function sessionCookies(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
}

async function sessionCountFor(userId: string): Promise<number> {
	return (
		await db.query.session.findMany({ where: { userId: { eq: userId } } })
	).length;
}

async function flood(email: string, attempts = ACCOUNT_FREE_ATTEMPTS + 5) {
	for (let i = 0; i < attempts; i++) {
		await signIn(email, "wrong-password", freshIp());
	}
}

async function challengeFor(email: string, ip: string): Promise<string> {
	const response = await signIn(email, password, ip);
	expect(response.status).toBe(429);
	const body = (await response.json()) as {
		challenge: { challenge: string; difficulty: number };
	};
	return await solveSignInChallenge(body.challenge);
}

async function engageBrake() {
	for (let i = 0; i < 20; i++) {
		await recordSignInFailure(redisClient);
	}
}

beforeEach(async () => {
	vi.stubEnv("SIGN_IN_ACCOUNT_LIMIT", "enforce");
	vi.stubEnv("SIGN_IN_BRAKE", "auto");
	vi.stubEnv("SIGN_IN_CHALLENGE_DIFFICULTY", "8");
	// Per-address caps outlive one run (the daily sign-in cap, the sign-up
	// limits), and the specs reuse addresses.
	const keys = [
		...(await redisClient.keys("auth:sign-in:*")),
		...(await redisClient.keys("sign_in_daily:*")),
		...(await redisClient.keys("signup_*")),
	];
	if (keys.length > 0) {
		await redisClient.del(...keys);
	}
});

afterEach(async () => {
	vi.unstubAllEnvs();
	if (createdUsers.length > 0) {
		await db
			.delete(tables.user)
			.where(inArray(tables.user.id, createdUsers.splice(0)));
	}
});

describe("per-account sign-in limit", () => {
	test("rotation across many IPs against one account is stopped", async () => {
		const email = await createUser("rotation");

		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS; i++) {
			expect((await signIn(email, "wrong-password", freshIp())).status).toBe(
				401,
			);
		}
		// Every further address is refused before the password is checked,
		// even with the right password: rotation buys nothing.
		for (let i = 0; i < 5; i++) {
			const response = await signIn(email, password, freshIp());
			expect(response.status).toBe(429);
			expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
		}
	});

	test("the owner on a known device or address still gets in during an attack", async () => {
		const email = await createUser("owner");
		const homeIp = freshIp();
		const first = await signIn(email, password, homeIp);
		expect(first.status).toBe(200);
		const cookie = deviceCookie(first);

		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS + 5; i++) {
			await signIn(email, "wrong-password", freshIp());
		}
		await engageBrake();
		expect((await signIn(email, password, freshIp())).status).toBe(429);

		// Known browser on a new network, and the known address without the cookie.
		expect(
			(await signIn(email, password, freshIp(), { Cookie: cookie })).status,
		).toBe(200);
		expect((await signIn(email, password, homeIp)).status).toBe(200);
	});

	test("a password change forgets devices that signed in with the old one", async () => {
		const email = await createUser("rotated");
		const first = await signIn(email, password, freshIp());
		expect(first.status).toBe(200);
		const cookie = deviceCookie(first);
		const sessionCookie = first.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");

		const changed = await app.request("/auth/change-password", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: sessionCookie },
			body: JSON.stringify({
				currentPassword: password,
				newPassword: "NewPassword123!",
			}),
		});
		expect(changed.status).toBe(200);

		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS; i++) {
			await signIn(email, "wrong-password", freshIp());
		}
		expect(
			(await signIn(email, "NewPassword123!", freshIp(), { Cookie: cookie }))
				.status,
		).toBe(429);
	});

	test("an unknown email and a known email answer the same", async () => {
		const known = await createUser("known");
		const unknown = `sign-in-protection-nobody-${run}@example.com`;

		const answers = async (email: string) => {
			const results: { status: number; body: unknown }[] = [];
			for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS + 2; i++) {
				const response = await signIn(email, "wrong-password", freshIp());
				const body = (await response.json()) as Record<string, unknown>;
				delete body.retryAfter;
				results.push({ status: response.status, body });
			}
			return results;
		};

		const knownAnswers = await answers(known);
		expect(knownAnswers.at(-1)?.status).toBe(429);
		expect(await answers(unknown)).toEqual(knownAnswers);
	});

	test("a deactivated account with a wrong password answers like a missing one", async () => {
		const email = await createUser("deactivated");
		await db
			.update(tables.user)
			.set({ status: "deactivated" })
			.where(inArray(tables.user.email, [email]));

		const deactivated = await signIn(email, "wrong-password", freshIp());
		const missing = await signIn(
			`sign-in-protection-missing-${run}@example.com`,
			"wrong-password",
			freshIp(),
		);
		expect(deactivated.status).toBe(401);
		expect(await deactivated.json()).toEqual(await missing.json());
		// The right password still learns the account is deactivated.
		expect((await signIn(email, password, freshIp())).status).toBe(403);
	});

	test("many successful sign-ins from one address are untouched", async () => {
		const email = await createUser("cli");
		const cliIp = freshIp();
		expect((await signIn(email, password, cliIp)).status).toBe(200);
		await engageBrake();

		// A scripted client without a cookie jar, during an attack.
		for (let i = 0; i < 30; i++) {
			expect((await signIn(email, password, cliIp)).status).toBe(200);
		}
	});

	test("an IPv6 address with a live session from before this shipped is known", async () => {
		const email = await createUser("ipv6");
		// Better Auth stores the session's address as a zero-padded /64.
		expect((await signIn(email, password, "2001:db8:51:7::1")).status).toBe(
			200,
		);
		// As if that sign-in predates this check: only the session remains.
		await redisClient.del(`auth:sign-in:known-ips:${hashSignInEmail(email)}`);

		await flood(email);
		await engageBrake();
		expect((await signIn(email, password, freshIp())).status).toBe(429);
		expect(
			(await signIn(email, password, "2001:db8:51:7:abcd::99")).status,
		).toBe(200);
	});

	test("the owner who completes a reset gets in despite a flood", async () => {
		const email = await createUser("reset");
		const userId = `sip-reset-${run}`;
		const homeIp = freshIp();
		const first = await signIn(email, password, homeIp);
		expect(first.status).toBe(200);
		const oldCookie = deviceCookie(first);
		// As if that sign-in predates this check: only the session remains,
		// and the reset revokes it.
		await redisClient.del(`auth:sign-in:known-ips:${hashSignInEmail(email)}`);
		await flood(email);

		const token = `reset-token-${run}`;
		await db.insert(tables.verification).values({
			id: `verification-${run}`,
			identifier: `reset-password:${token}`,
			value: userId,
			expiresAt: new Date(Date.now() + HOUR_MS),
		});
		const resetIp = freshIp();
		const reset = await app.request("/auth/reset-password", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Client-Ip": resetIp,
				Cookie: oldCookie,
			},
			body: JSON.stringify({ token, newPassword: "NewPassword123!" }),
		});
		expect(reset.status).toBe(200);
		const resetCookie = deviceCookie(reset);

		// The attacker spends the attempts the reset freed first.
		await flood(email);
		const newPassword = "NewPassword123!";
		// A cookie from before the reset works from no new address.
		expect(
			(await signIn(email, newPassword, freshIp(), { Cookie: oldCookie }))
				.status,
		).toBe(429);
		// Nor does the address of a session the reset revoked.
		expect((await signIn(email, newPassword, homeIp)).status).toBe(429);
		expect(
			(await signIn(email, newPassword, freshIp(), { Cookie: resetCookie }))
				.status,
		).toBe(200);
		expect((await signIn(email, newPassword, resetIp)).status).toBe(200);
	});

	test("a reset leaves an intruder's address and browser unknown", async () => {
		const email = await createUser("intruded");
		const userId = `sip-intruded-${run}`;
		const emailHash = hashSignInEmail(email);
		const ownerIp = freshIp();
		const owner = await signIn(email, password, ownerIp);
		expect(owner.status).toBe(200);
		// The intruder got in with the old password before the reset.
		const intruderIp = freshIp();
		const intruder = await signIn(email, password, intruderIp);
		expect(intruder.status).toBe(200);
		const intruderCookie = deviceCookie(intruder);

		const token = `reset-token-intruded-${run}`;
		await db.insert(tables.verification).values({
			id: `verification-intruded-${run}`,
			identifier: `reset-password:${token}`,
			value: userId,
			expiresAt: new Date(Date.now() + HOUR_MS),
		});
		const resetIp = freshIp();
		const reset = await app.request("/auth/reset-password", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Client-Ip": resetIp,
				Cookie: deviceCookie(owner),
			},
			body: JSON.stringify({ token, newPassword: "NewPassword123!" }),
		});
		expect(reset.status).toBe(200);
		const resetCookie = deviceCookie(reset);
		vi.stubEnv("SIGN_IN_BRAKE", "always");

		// Unknown, so the new-device alert fires and the brake and limit apply.
		expect(
			await isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash,
				ip: intruderIp,
				deviceCookie: intruderCookie.split("=")[1],
			}),
		).toBe(false);
		const guess = await signIn(email, "wrong-password", intruderIp, {
			Cookie: intruderCookie,
		});
		expect(guess.status).toBe(429);
		expect(((await guess.json()) as { code: string }).code).toBe(
			SIGN_IN_CHALLENGE_REQUIRED_CODE,
		);

		// The owner on the resetting browser still gets in during a flood.
		vi.stubEnv("SIGN_IN_BRAKE", "off");
		await flood(email);
		vi.stubEnv("SIGN_IN_BRAKE", "always");
		expect((await signIn(email, "wrong-password", intruderIp)).status).toBe(
			429,
		);
		expect(
			(
				await signIn(email, "NewPassword123!", freshIp(), {
					Cookie: resetCookie,
				})
			).status,
		).toBe(200);
		expect((await signIn(email, "NewPassword123!", resetIp)).status).toBe(200);
	});

	test.each(["on", "off"])(
		"a session that survives a password change never vouches again (measures %s at the change)",
		async (measures) => {
			const email = await createUser(`survivor-${measures}`);
			const userId = `sip-survivor-${measures}-${run}`;
			const emailHash = hashSignInEmail(email);
			const intruderIp = freshIp();
			expect((await signIn(email, password, intruderIp)).status).toBe(200);
			// As if the intruder got in before this shipped: only the session.
			await redisClient.del(`auth:sign-in:known-ips:${emailHash}`);
			const known = (ip: string) =>
				isKnownSignInClient({
					redis: redisClient,
					email,
					emailHash,
					ip,
					deviceCookie: null,
				});
			// A user who never changed the password: a live session vouches.
			expect(await known(intruderIp)).toBe(true);

			const ownerIp = freshIp();
			const owner = await signIn(email, password, ownerIp);
			const passwordRow = () =>
				db.query.account.findFirst({
					where: { userId: { eq: userId }, providerId: { eq: "credential" } },
				});
			const before = await passwordRow();
			if (measures === "off") {
				vi.stubEnv("SIGN_IN_ACCOUNT_LIMIT", "off");
				vi.stubEnv("SIGN_IN_BRAKE", "off");
			}
			const changed = await app.request("/auth/change-password", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Client-Ip": ownerIp,
					Cookie: sessionCookies(owner),
				},
				// Other sessions survive, the intruder's included.
				body: JSON.stringify({
					currentPassword: password,
					newPassword: "NewPassword123!",
				}),
			});
			expect(changed.status).toBe(200);
			// Better Auth bumps the credential row, which the check reads.
			expect((await passwordRow())!.updatedAt!.getTime()).toBeGreaterThan(
				(before!.updatedAt ?? before!.createdAt).getTime(),
			);

			vi.stubEnv("SIGN_IN_ACCOUNT_LIMIT", "enforce");
			vi.stubEnv("SIGN_IN_BRAKE", "auto");
			// Our routes revoke other sessions on a change; one can still survive,
			// for example a password set by an admin. Stand in for it.
			await db.insert(tables.session).values({
				id: `${userId}-survivor`,
				token: `${userId}-survivor-token`,
				userId,
				ipAddress: intruderIp,
				expiresAt: new Date(Date.now() + MONTH_MS),
				createdAt: new Date(Date.now() - HOUR_MS),
				updatedAt: new Date(),
			});
			expect(await known(intruderIp)).toBe(false);
			// No Redis state behind it, so nothing can expire or be lost.
			const keys = await redisClient.keys("auth:sign-in:*");
			if (keys.length > 0) {
				await redisClient.del(...keys);
			}
			expect(await known(intruderIp)).toBe(false);
			// A session created after the change vouches again.
			const fresh = await signIn(email, "NewPassword123!", ownerIp);
			expect(fresh.status).toBe(200);
			await redisClient.del(`auth:sign-in:known-ips:${emailHash}`);
			expect(await known(ownerIp)).toBe(true);
		},
	);

	test("an account without a password still counts its live sessions", async () => {
		const id = `sip-social-${run}`;
		const email = `sign-in-protection-social-${run}@example.com`;
		const createdAt = new Date(Date.now() - MONTH_MS);
		await db.insert(tables.user).values({
			id,
			email,
			name: "Social User",
			emailVerified: true,
			createdAt,
			updatedAt: createdAt,
		});
		createdUsers.push(id);
		const ip = freshIp();
		await db.insert(tables.session).values({
			id: `${id}-session`,
			token: `${id}-token`,
			userId: id,
			ipAddress: ip,
			expiresAt: new Date(Date.now() + MONTH_MS),
			createdAt,
			updatedAt: createdAt,
		});
		expect(
			await isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash: hashSignInEmail(email),
				ip,
				deviceCookie: null,
			}),
		).toBe(true);
		// There is no password to guess.
		expect((await signIn(email, "wrong-password", ip)).status).toBe(401);
	});

	test("a sign-in that began before a reset and ended after it is refused and not remembered", async () => {
		const email = await createUser("race");
		const userId = `sip-race-${run}`;
		const emailHash = hashSignInEmail(email);
		const context = await apiAuth.$context;
		const { internalAdapter } = context;
		const createSession = internalAdapter.createSession.bind(internalAdapter);
		// The owner's reset lands after the old password was checked: its write,
		// the new hash on the credential row, through the sign-in's own
		// transaction, which holds the row lock a separate reset would wait on.
		const newHash = await hashPassword("NewPassword123!");
		const spy = vi
			.spyOn(internalAdapter, "createSession")
			.mockImplementationOnce(async (...args) => {
				const adapter = await getCurrentAdapter(context.adapter);
				await adapter.update({
					model: "account",
					where: [
						{ field: "userId", value: userId },
						{ field: "providerId", value: "credential" },
					],
					update: { password: newHash, updatedAt: new Date() },
				});
				return await createSession(...args);
			});
		const intruderIp = freshIp();
		try {
			const raced = await signIn(email, password, intruderIp);
			expect(spy).toHaveBeenCalled();
			expect(raced.status).toBe(401);
			const wrong = await signIn(email, "wrong-password", freshIp());
			expect(await raced.json()).toEqual(await wrong.json());
			expect(sessionCookies(raced)).not.toContain(`${KNOWN_DEVICE_COOKIE}=`);
		} finally {
			spy.mockRestore();
		}
		expect(await sessionCountFor(userId)).toBe(0);
		expect(
			await isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash,
				ip: intruderIp,
				deviceCookie: null,
			}),
		).toBe(false);
	});

	test("a reset that lands between the alert lookup and the remember leaves the client unknown", async () => {
		vi.stubEnv("SIGN_IN_NEW_DEVICE_ALERTS", "true");
		const email = await createUser("late-reset");
		const userId = `sip-late-reset-${run}`;
		const emailHash = hashSignInEmail(email);
		const newHash = await hashPassword("NewPassword123!");
		const zscore = redisClient.zscore.bind(redisClient);
		// The second read of the known addresses is the alert lookup in the after
		// hook (the first is the limit's, before the password check); the owner's
		// reset commits and forgets right then, after the session was created.
		let reads = 0;
		const spy = vi
			.spyOn(redisClient, "zscore")
			.mockImplementation(async (...args: Parameters<typeof zscore>) => {
				reads++;
				if (reads !== 2) {
					return await zscore(...args);
				}
				await db
					.update(tables.account)
					.set({ password: newHash, updatedAt: new Date() })
					.where(eq(tables.account.userId, userId));
				await db
					.delete(tables.session)
					.where(eq(tables.session.userId, userId));
				await forgetSignInClients(redisClient, email);
				return await zscore(...args);
			});
		const intruderIp = freshIp();
		let signedIn: Response;
		try {
			signedIn = await signIn(email, password, intruderIp);
			expect(reads).toBeGreaterThanOrEqual(2);
		} finally {
			spy.mockRestore();
		}
		expect(signedIn.status).toBe(401);
		expect(sessionCookies(signedIn)).not.toContain(`${KNOWN_DEVICE_COOKIE}=`);
		expect(await sessionCountFor(userId)).toBe(0);
		expect(
			await isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash,
				ip: intruderIp,
				deviceCookie: null,
			}),
		).toBe(false);
	});

	test("an old-password sign-in caught late keeps an address the reset earned", async () => {
		vi.stubEnv("SIGN_IN_NEW_DEVICE_ALERTS", "true");
		const email = await createUser("late-reset-shared");
		const userId = `sip-late-reset-shared-${run}`;
		const emailHash = hashSignInEmail(email);
		const newHash = await hashPassword("NewPassword123!");
		const sharedIp = freshIp();
		const zscore = redisClient.zscore.bind(redisClient);
		// As above, but the reset's browser shares the address: the reset
		// forgets, then remembers that address as earned with the new password.
		let reads = 0;
		const spy = vi
			.spyOn(redisClient, "zscore")
			.mockImplementation(async (...args: Parameters<typeof zscore>) => {
				reads++;
				if (reads !== 2) {
					return await zscore(...args);
				}
				await db
					.update(tables.account)
					.set({ password: newHash, updatedAt: new Date() })
					.where(eq(tables.account.userId, userId));
				await db
					.delete(tables.session)
					.where(eq(tables.session.userId, userId));
				await forgetSignInClients(redisClient, email);
				await redisClient.zadd(
					knownIpsKey(emailHash),
					Date.now(),
					knownIpMember(passwordFingerprint(newHash), sharedIp),
				);
				return await zscore(...args);
			});
		let signedIn: Response;
		try {
			signedIn = await signIn(email, password, sharedIp);
			expect(reads).toBeGreaterThanOrEqual(2);
		} finally {
			spy.mockRestore();
		}
		expect(signedIn.status).toBe(401);
		expect(sessionCookies(signedIn)).not.toContain(`${KNOWN_DEVICE_COOKIE}=`);
		expect(await sessionCountFor(userId)).toBe(0);
		expect(
			await isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash,
				ip: sharedIp,
				deviceCookie: null,
			}),
		).toBe(true);
	});

	describe("an intruder's password change racing the owner's reset", () => {
		const newPassword = "NewPassword123!";
		const intruderPassword = "IntruderPassword123!";
		let resets = 0;

		async function resetFrom(userId: string, ip: string): Promise<Response> {
			const token = `race-reset-${run}-${++resets}`;
			await db.insert(tables.verification).values({
				id: `verification-${token}`,
				identifier: `reset-password:${token}`,
				value: userId,
				expiresAt: new Date(Date.now() + HOUR_MS),
			});
			return await app.request("/auth/reset-password", {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Client-Ip": ip },
				body: JSON.stringify({ token, newPassword }),
			});
		}

		function changePassword(sessionCookie: string, ip: string) {
			return app.request("/auth/change-password", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: sessionCookie,
					"X-Client-Ip": ip,
				},
				body: JSON.stringify({
					currentPassword: password,
					newPassword: intruderPassword,
				}),
			});
		}

		async function expectOwnerKeepsAndIntruderLoses(params: {
			email: string;
			userId: string;
			ownerIp: string;
			ownerCookie: string;
			intruderIp: string;
			intruderCookie: string | undefined;
		}) {
			const emailHash = hashSignInEmail(params.email);
			const known = (ip: string, cookie: string | null) =>
				isKnownSignInClient({
					redis: redisClient,
					email: params.email,
					emailHash,
					ip,
					deviceCookie: cookie && cookieValue(cookie),
				});
			expect(await known(params.ownerIp, null)).toBe(true);
			expect(await known(freshIp(), params.ownerCookie)).toBe(true);
			expect(await known(params.intruderIp, null)).toBe(false);
			if (params.intruderCookie) {
				expect(await known(freshIp(), params.intruderCookie)).toBe(false);
			}
			expect(await sessionCountFor(params.userId)).toBe(0);
		}

		const cookieFrom = (response: Response) =>
			response.headers
				.getSetCookie()
				.find((value) => value.startsWith(`${KNOWN_DEVICE_COOKIE}=`))
				?.split(";")[0];

		test("the reset lands before the change's hook", async () => {
			const email = await createUser("race-change-before");
			const userId = `sip-race-change-before-${run}`;
			const intruderIp = freshIp();
			const ownerIp = freshIp();
			const signedIn = await signIn(email, password, intruderIp);
			expect(signedIn.status).toBe(200);

			let reset: Response | undefined;
			const original = vi.mocked(getSignInProtection).getMockImplementation()!;
			// The hook's first step: the owner's reset commits and finishes here.
			vi.mocked(getSignInProtection).mockImplementationOnce(async () => {
				reset = await resetFrom(userId, ownerIp);
				return await original();
			});
			const changed = await changePassword(
				sessionCookies(signedIn),
				intruderIp,
			);
			expect(changed.status).toBe(200);
			expect(reset?.status).toBe(200);

			await expectOwnerKeepsAndIntruderLoses({
				email,
				userId,
				ownerIp,
				ownerCookie: cookieFrom(reset!)!,
				intruderIp,
				intruderCookie: cookieFrom(changed),
			});
		});

		test("the reset lands inside the change's hook", async () => {
			const email = await createUser("race-change-inside");
			const userId = `sip-race-change-inside-${run}`;
			const emailHash = hashSignInEmail(email);
			const intruderIp = freshIp();
			const ownerIp = freshIp();
			const signedIn = await signIn(email, password, intruderIp);
			expect(signedIn.status).toBe(200);

			const evaluate = redisClient.eval.bind(redisClient);
			let pending: Promise<Response> | undefined;
			const spy = vi
				.spyOn(redisClient, "eval")
				.mockImplementation(async (...args: Parameters<typeof evaluate>) => {
					if (!pending && isDeviceEpochCall(args, emailHash)) {
						// The owner's reset starts inside the hook's remember, after
						// its address write. It waits for the user lock if the hook
						// holds one.
						pending = resetFrom(userId, ownerIp);
						await Promise.race([
							pending,
							new Promise((resolve) => setTimeout(resolve, 1000)),
						]);
					}
					return await evaluate(...args);
				});
			let changed: Response;
			let reset: Response;
			try {
				changed = await changePassword(sessionCookies(signedIn), intruderIp);
				expect(pending).toBeDefined();
				reset = await pending!;
			} finally {
				spy.mockRestore();
			}
			expect(changed.status).toBe(200);
			expect(reset.status).toBe(200);

			await expectOwnerKeepsAndIntruderLoses({
				email,
				userId,
				ownerIp,
				ownerCookie: cookieFrom(reset)!,
				intruderIp,
				intruderCookie: cookieFrom(changed),
			});
		});

		// The dashboard, playground and admin change passwords through the API's
		// own route, which calls Better Auth without a request.
		function changeThroughRoute(sessionCookie: string, ip: string) {
			return app.request("/user/password", {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: sessionCookie,
					"X-Client-Ip": ip,
				},
				body: JSON.stringify({
					currentPassword: password,
					newPassword: intruderPassword,
				}),
			});
		}

		test("PUT /user/password earns its browser and lifts the backoff", async () => {
			const email = await createUser("route-change");
			const emailHash = hashSignInEmail(email);
			const signedIn = await signIn(email, password, freshIp());
			expect(signedIn.status).toBe(200);
			await flood(email);
			expect(await redisClient.exists(accountAttemptsKey(emailHash))).toBe(1);

			const changed = await changeThroughRoute(
				sessionCookies(signedIn),
				freshIp(),
			);
			expect(changed.status).toBe(200);
			expect(await redisClient.exists(accountAttemptsKey(emailHash))).toBe(0);

			// During a flood, that browser still gets in from a new address.
			await flood(email);
			const again = await signIn(email, intruderPassword, freshIp(), {
				Cookie: deviceCookie(changed),
			});
			expect(again.status).toBe(200);
		});

		test("the reset lands inside an intruder's change through PUT /user/password", async () => {
			const email = await createUser("race-route-inside");
			const userId = `sip-race-route-inside-${run}`;
			const emailHash = hashSignInEmail(email);
			const intruderIp = freshIp();
			const ownerIp = freshIp();
			const signedIn = await signIn(email, password, intruderIp);
			expect(signedIn.status).toBe(200);

			const evaluate = redisClient.eval.bind(redisClient);
			let pending: Promise<Response> | undefined;
			const spy = vi
				.spyOn(redisClient, "eval")
				.mockImplementation(async (...args: Parameters<typeof evaluate>) => {
					if (!pending && isDeviceEpochCall(args, emailHash)) {
						// Inside the change's remember, after its address write.
						pending = resetFrom(userId, ownerIp);
						await Promise.race([
							pending,
							new Promise((resolve) => setTimeout(resolve, 1000)),
						]);
					}
					return await evaluate(...args);
				});
			let changed: Response;
			let reset: Response;
			try {
				changed = await changeThroughRoute(
					sessionCookies(signedIn),
					intruderIp,
				);
				expect(pending).toBeDefined();
				reset = await pending!;
			} finally {
				spy.mockRestore();
			}
			expect(changed.status).toBe(200);
			expect(reset.status).toBe(200);

			await expectOwnerKeepsAndIntruderLoses({
				email,
				userId,
				ownerIp,
				ownerCookie: cookieFrom(reset)!,
				intruderIp,
				intruderCookie: cookieFrom(changed),
			});
		});

		describe("a slow or stuck Redis holds no database lock", () => {
			const later = (ms: number) =>
				new Promise<void>((resolve) => setTimeout(resolve, ms));

			test("parallel sign-ins to one account do not wait on each other", async () => {
				const email = await createUser("slow-redis-parallel");
				const emailHash = hashSignInEmail(email);
				const evaluate = redisClient.eval.bind(redisClient);
				// Every remember of this email takes a second in Redis.
				const spy = vi
					.spyOn(redisClient, "eval")
					.mockImplementation(async (...args: Parameters<typeof evaluate>) => {
						if (isDeviceEpochCall(args, emailHash)) {
							await later(1000);
						}
						return await evaluate(...args);
					});
				const start = Date.now();
				let answers: Response[];
				try {
					answers = await Promise.all(
						Array.from({ length: 4 }, () => signIn(email, password, freshIp())),
					);
				} finally {
					spy.mockRestore();
				}
				expect(answers.map((answer) => answer.status)).toEqual([
					200, 200, 200, 200,
				]);
				// One after another, behind a lock, they would take four seconds.
				expect(Date.now() - start).toBeLessThan(2500);
			});

			test("a password change answers at once while another transaction holds the user row", async () => {
				const email = await createUser("locked-change");
				const userId = `sip-locked-change-${run}`;
				const signedIn = await signIn(email, password, freshIp());
				expect(signedIn.status).toBe(200);

				let release = () => {};
				let locked: Promise<void> | undefined;
				const original = vi
					.mocked(getSignInProtection)
					.getMockImplementation()!;
				// The hook's first step: another transaction takes the user row
				// and keeps it for up to 3 s.
				vi.mocked(getSignInProtection).mockImplementationOnce(async () => {
					await new Promise<void>((held) => {
						locked = db.transaction(async (tx) => {
							await tx
								.select({ id: tables.user.id })
								.from(tables.user)
								.where(eq(tables.user.id, userId))
								.for("update");
							held();
							await Promise.race([
								new Promise<void>((resolve) => {
									release = resolve;
								}),
								later(3000),
							]);
						});
					});
					return await original();
				});
				const start = Date.now();
				const changed = await changePassword(
					sessionCookies(signedIn),
					freshIp(),
				);
				const took = Date.now() - start;
				release();
				await locked;
				expect(changed.status).toBe(200);
				expect(took).toBeLessThan(2000);
				// The browser that changed it is known under the new password.
				expect(
					await isKnownSignInClient({
						redis: redisClient,
						email,
						emailHash: hashSignInEmail(email),
						ip: freshIp(),
						deviceCookie: cookieValue(deviceCookie(changed)),
					}),
				).toBe(true);
			});

			test("an old-password sign-in stuck in Redis does not hold up the owner's reset", async () => {
				const email = await createUser("stuck-sign-in");
				const userId = `sip-stuck-sign-in-${run}`;
				const emailHash = hashSignInEmail(email);
				const intruderIp = freshIp();
				const ownerIp = freshIp();
				const evaluate = redisClient.eval.bind(redisClient);
				let hung = false;
				let unstick = () => {};
				let reached = () => {};
				const inRemember = new Promise<void>((resolve) => {
					reached = resolve;
				});
				// The intruder's remember hangs in Redis for up to 5 s.
				const spy = vi
					.spyOn(redisClient, "eval")
					.mockImplementation(async (...args: Parameters<typeof evaluate>) => {
						if (!hung && isDeviceEpochCall(args, emailHash)) {
							hung = true;
							reached();
							await Promise.race([
								new Promise<void>((resolve) => {
									unstick = resolve;
								}),
								later(5000),
							]);
						}
						return await evaluate(...args);
					});
				let intruder: Response;
				let reset: Response;
				let took: number;
				try {
					const signingIn = signIn(email, password, intruderIp);
					await inRemember;
					const start = Date.now();
					reset = await resetFrom(userId, ownerIp);
					took = Date.now() - start;
					unstick();
					intruder = await signingIn;
				} finally {
					spy.mockRestore();
				}
				expect(reset.status).toBe(200);
				expect(took).toBeLessThan(1500);
				// Its session went with the reset, and what it wrote is dead.
				await expectOwnerKeepsAndIntruderLoses({
					email,
					userId,
					ownerIp,
					ownerCookie: cookieFrom(reset)!,
					intruderIp,
					intruderCookie: cookieFrom(intruder),
				});
			});
		});
	});

	test("an old-password sign-in keeps the address of a reset from it that lands after its remember", async () => {
		const email = await createUser("late-reset-after");
		const userId = `sip-late-reset-after-${run}`;
		const emailHash = hashSignInEmail(email);
		const sharedIp = freshIp();
		const token = `late-reset-after-${run}`;
		await db.insert(tables.verification).values({
			id: `verification-${token}`,
			identifier: `reset-password:${token}`,
			value: userId,
			expiresAt: new Date(Date.now() + HOUR_MS),
		});
		const evaluate = redisClient.eval.bind(redisClient);
		let pending: Promise<Response> | undefined;
		// Inside the sign-in's remember (its device epoch), after its address
		// write: the owner's reset from the same address starts and, unless the
		// user lock holds it, finishes.
		const spy = vi
			.spyOn(redisClient, "eval")
			.mockImplementation(async (...args: Parameters<typeof evaluate>) => {
				if (
					!pending &&
					String(args[2]).includes(emailHash) &&
					String(args[2]).includes("epoch")
				) {
					pending = Promise.resolve(
						app.request("/auth/reset-password", {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								"X-Client-Ip": sharedIp,
							},
							body: JSON.stringify({ token, newPassword: "NewPassword123!" }),
						}),
					);
					await Promise.race([
						pending,
						new Promise((resolve) => setTimeout(resolve, 1000)),
					]);
				}
				return await evaluate(...args);
			});
		let signedIn: Response;
		let reset: Response;
		try {
			signedIn = await signIn(email, password, sharedIp);
			expect(pending).toBeDefined();
			reset = await pending!;
		} finally {
			spy.mockRestore();
		}
		expect(reset.status).toBe(200);
		const resetCookie = deviceCookie(reset);
		const known = (ip: string, cookie: string | null) =>
			isKnownSignInClient({
				redis: redisClient,
				email,
				emailHash,
				ip,
				deviceCookie: cookie && cookieValue(cookie),
			});
		// The reset earned the address and its cookie; the sign-in's cookie,
		// if any, is dead and its session gone.
		expect(await known(sharedIp, null)).toBe(true);
		expect(await known(freshIp(), resetCookie)).toBe(true);
		const signInCookie = signedIn.headers
			.getSetCookie()
			.find((value) => value.startsWith(`${KNOWN_DEVICE_COOKIE}=`))
			?.split(";")[0];
		if (signInCookie) {
			expect(await known(freshIp(), signInCookie)).toBe(false);
		}
		expect(await sessionCountFor(userId)).toBe(0);
	});

	test("with no configuration, nothing sets a cookie or writes to Redis", async () => {
		// No env and no stored setting: a default install.
		for (const name of [
			"SIGN_IN_ACCOUNT_LIMIT",
			"SIGN_IN_BRAKE",
			"SIGN_IN_EMAIL_VERIFICATION",
			"SIGN_IN_EMAIL_VERIFICATION_SINCE",
			"SIGN_IN_NEW_DEVICE_ALERTS",
			"SIGNUP_RESERVED_EMAIL_DOMAINS",
		]) {
			vi.stubEnv(name, undefined);
		}
		await db
			.delete(tables.systemSetting)
			.where(eq(tables.systemSetting.id, SIGN_IN_PROTECTION_SETTING_ID));
		const noDeviceCookie = (response: Response) =>
			expect(sessionCookies(response)).not.toContain(KNOWN_DEVICE_COOKIE);

		const signUpEmail = `sign-in-protection-signup-${run}@example.com`;
		const signedUp = await app.request("/auth/sign-up/email", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Client-Ip": freshIp() },
			body: JSON.stringify({ email: signUpEmail, password, name: "New User" }),
		});
		expect(signedUp.status).toBe(200);
		noDeviceCookie(signedUp);
		const signedUpUser = await db.query.user.findFirst({
			where: { email: { eq: signUpEmail } },
		});
		createdUsers.push(signedUpUser!.id);

		const email = await createUser("untracked");
		const ip = freshIp();
		const first = await signIn(email, password, ip);
		expect(first.status).toBe(200);
		noDeviceCookie(first);
		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS + 2; i++) {
			expect((await signIn(email, "wrong-password", freshIp())).status).toBe(
				401,
			);
		}

		const changed = await app.request("/auth/change-password", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Client-Ip": ip,
				Cookie: sessionCookies(first),
			},
			body: JSON.stringify({
				currentPassword: password,
				newPassword: "NewPassword123!",
			}),
		});
		expect(changed.status).toBe(200);
		noDeviceCookie(changed);

		const token = `reset-token-untracked-${run}`;
		await db.insert(tables.verification).values({
			id: `verification-untracked-${run}`,
			identifier: `reset-password:${token}`,
			value: `sip-untracked-${run}`,
			expiresAt: new Date(Date.now() + HOUR_MS),
		});
		const reset = await app.request("/auth/reset-password", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Client-Ip": ip },
			body: JSON.stringify({ token, newPassword: "OtherPassword123!" }),
		});
		expect(reset.status).toBe(200);
		noDeviceCookie(reset);

		expect(await redisClient.keys("auth:sign-in:*")).toEqual([]);
	});

	test("a device cookie counts only while its epoch exists", async () => {
		const email = await createUser("epoch");
		const first = await signIn(email, password, freshIp());
		const cookie = deviceCookie(first);
		await redisClient.del(
			`auth:sign-in:device-epoch:${hashSignInEmail(email)}`,
		);
		await flood(email);
		expect(
			(await signIn(email, password, freshIp(), { Cookie: cookie })).status,
		).toBe(429);
	});

	test("monitor mode records but never blocks", async () => {
		vi.stubEnv("SIGN_IN_ACCOUNT_LIMIT", "monitor");
		const email = await createUser("monitor");
		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS + 5; i++) {
			expect((await signIn(email, "wrong-password", freshIp())).status).toBe(
				401,
			);
		}
		expect((await signIn(email, password, freshIp())).status).toBe(200);
	});

	test("the limit holds across API instances sharing Redis", async () => {
		const email = await createUser("instances");
		for (let i = 0; i < ACCOUNT_FREE_ATTEMPTS; i++) {
			await signIn(email, "wrong-password", freshIp());
		}
		// A second instance has its own Redis connection and process state.
		const otherInstance = new Redis({
			host: process.env.REDIS_HOST ?? "localhost",
			port: Number(process.env.REDIS_PORT) || 6379,
			password: process.env.REDIS_PASSWORD,
			db: Number(process.env.REDIS_DB) || 0,
		});
		try {
			const result = await consumeAccountAttempt(
				otherInstance,
				hashSignInEmail(email),
				"enforce",
			);
			expect(result.allowed).toBe(false);
			expect(
				await otherInstance.hget(
					accountAttemptsKey(hashSignInEmail(email)),
					"count",
				),
			).toBe(String(ACCOUNT_FREE_ATTEMPTS));
		} finally {
			otherInstance.disconnect();
		}
	});
});

describe("global sign-in brake", () => {
	test("stays out of the way until failed sign-ins spike", async () => {
		const email = await createUser("calm");
		expect((await signIn(email, password, freshIp())).status).toBe(200);
	});

	test("asks unknown clients for proof of work once failures spike", async () => {
		const email = await createUser("brake");
		await engageBrake();

		const askedIp = freshIp();
		const asked = await signIn(email, password, askedIp);
		expect(asked.status).toBe(429);
		const body = (await asked.json()) as {
			code: string;
			challenge: { challenge: string; difficulty: number };
		};
		expect(body.code).toBe(SIGN_IN_CHALLENGE_REQUIRED_CODE);

		const solution = await solveSignInChallenge(body.challenge);
		// Accepted: the password is checked (a success would make the address
		// known, and the replay below would need no challenge).
		const solved = await signIn(email, "wrong-password", askedIp, {
			[SIGN_IN_CHALLENGE_HEADER]: solution,
		});
		expect(solved.status).toBe(401);

		// A solution answers one attempt only, from any instance.
		const replay = await signIn(email, password, askedIp, {
			[SIGN_IN_CHALLENGE_HEADER]: solution,
		});
		expect(replay.status).toBe(429);
		expect(((await replay.json()) as { code: string }).code).toBe(
			SIGN_IN_CHALLENGE_REQUIRED_CODE,
		);
	});

	test("rejects a forged or unsolved challenge", async () => {
		const email = await createUser("forged");
		vi.stubEnv("SIGN_IN_BRAKE", "always");
		const forged = `${Date.now() + 60_000}.1.abcd.not-a-signature:0`;
		expect(
			(
				await signIn(email, password, freshIp(), {
					[SIGN_IN_CHALLENGE_HEADER]: forged,
				})
			).status,
		).toBe(429);
	});

	test("holds while a client keeps failing to solve, instead of lapsing", async () => {
		// One second into the next bucket, so the steps below land in known ones.
		const nextBucket = Math.ceil(Date.now() / BRAKE_BUCKET_MS);
		const bucketStart = nextBucket * BRAKE_BUCKET_MS;
		const start = bucketStart + 1000;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(start);
			await engageBrake();
			const tool = `sign-in-protection-tool-${run}@example.com`;
			const attack = async () => {
				for (let i = 0; i < 20; i++) {
					expect((await signIn(tool, "guess", freshIp())).status).toBe(429);
				}
			};
			await attack();
			vi.setSystemTime(start + BRAKE_BUCKET_MS);
			await attack();
			// The failures that engaged it have left the window; the refused
			// attempts keep it engaged.
			const twoBuckets = BRAKE_BUCKET_MS * 2;
			vi.setSystemTime(start + twoBuckets);
			expect((await signIn(tool, "guess", freshIp())).status).toBe(429);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a solution answers only the email and address it was issued for", async () => {
		const email = await createUser("bound");
		const other = await createUser("bound-other");
		await engageBrake();
		const ip = freshIp();
		const header = (solution: string) => ({
			[SIGN_IN_CHALLENGE_HEADER]: solution,
		});

		const solution = await challengeFor(email, ip);
		expect(
			(await signIn(email, password, freshIp(), header(solution))).status,
		).toBe(429);
		expect((await signIn(other, password, ip, header(solution))).status).toBe(
			429,
		);
		expect((await signIn(email, password, ip, header(solution))).status).toBe(
			200,
		);
	});

	test("an unknown email gets the same challenge as a known one", async () => {
		await engageBrake();
		const response = await signIn(
			`sign-in-protection-ghost-${run}@example.com`,
			password,
			freshIp(),
		);
		expect(response.status).toBe(429);
		expect(((await response.json()) as { code: string }).code).toBe(
			SIGN_IN_CHALLENGE_REQUIRED_CODE,
		);
	});
});

describe("sign out of all devices", () => {
	test("revokes every session of the account, the current one included", async () => {
		const email = await createUser("sign-out-all");
		const laptop = await signIn(email, password, freshIp());
		const phone = await signIn(email, password, freshIp());
		expect(laptop.status).toBe(200);
		expect(phone.status).toBe(200);
		const userId = `sip-sign-out-all-${run}`;
		const sessions = () =>
			db.query.session.findMany({ where: { userId: { eq: userId } } });
		expect(await sessions()).toHaveLength(2);

		const revoked = await app.request("/auth/revoke-sessions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: sessionCookies(laptop),
			},
			body: "{}",
		});
		expect(revoked.status).toBe(200);
		expect(await sessions()).toHaveLength(0);
		const phoneSession = await app.request("/auth/get-session", {
			headers: { Cookie: sessionCookies(phone) },
		});
		expect(await phoneSession.json()).toBeNull();
	});
});

afterAll(async () => {
	const keys = await redisClient.keys("auth:sign-in:*");
	if (keys.length > 0) {
		await redisClient.del(...keys);
	}
});
