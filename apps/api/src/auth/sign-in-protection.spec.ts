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

import { redisClient } from "@/auth/config.js";
import {
	accountAttemptsKey,
	ACCOUNT_FREE_ATTEMPTS,
	consumeAccountAttempt,
	hashSignInEmail,
	KNOWN_DEVICE_COOKIE,
	recordSignInFailure,
} from "@/auth/sign-in-protection.js";
import { app } from "@/index.js";

import { db, inArray, tables } from "@llmgateway/db";
import { randomInt } from "@llmgateway/shared/random";
import {
	SIGN_IN_CHALLENGE_HEADER,
	SIGN_IN_CHALLENGE_REQUIRED_CODE,
	solveSignInChallenge,
} from "@llmgateway/shared/sign-in-challenge";

// Hoisted above the imports: the auth config names the header at module load.
vi.hoisted(() => {
	process.env.CLIENT_IP_HEADER = "X-Client-Ip";
});

const password = "Password123!";
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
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

async function engageBrake() {
	for (let i = 0; i < 20; i++) {
		await recordSignInFailure(redisClient);
	}
}

beforeEach(async () => {
	vi.stubEnv("SIGN_IN_ACCOUNT_LIMIT", "enforce");
	vi.stubEnv("SIGN_IN_BRAKE", "auto");
	vi.stubEnv("SIGN_IN_CHALLENGE_DIFFICULTY", "8");
	const keys = await redisClient.keys("auth:sign-in:*");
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

		const asked = await signIn(email, password, freshIp());
		expect(asked.status).toBe(429);
		const body = (await asked.json()) as {
			code: string;
			challenge: { challenge: string; difficulty: number };
		};
		expect(body.code).toBe(SIGN_IN_CHALLENGE_REQUIRED_CODE);

		const solution = await solveSignInChallenge(body.challenge);
		const ip = freshIp();
		expect(
			(
				await signIn(email, password, ip, {
					[SIGN_IN_CHALLENGE_HEADER]: solution,
				})
			).status,
		).toBe(200);

		// A solution answers one attempt only, from any instance.
		const replay = await signIn(email, password, freshIp(), {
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

afterAll(async () => {
	const keys = await redisClient.keys("auth:sign-in:*");
	if (keys.length > 0) {
		await redisClient.del(...keys);
	}
});
