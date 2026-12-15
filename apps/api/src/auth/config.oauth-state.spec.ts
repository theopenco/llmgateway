import { getAuthStateVerificationIdentifier } from "better-auth";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

// Hoisted above the imports: the auth config registers GitHub at module load.
vi.hoisted(() => {
	process.env.GITHUB_CLIENT_ID = "github-client-id";
	process.env.GITHUB_CLIENT_SECRET = "github-client-secret";
});

const CODE_URL = "http://localhost:3004";
const email = "octocat@example.com";

type SignUp = Awaited<ReturnType<typeof startSignUp>>;

function stateCookie(response: Response): string {
	return (
		response.headers
			.getSetCookie()
			.find((cookie) => /^(?:__Secure-)?better-auth\.state=/.test(cookie)) ?? ""
	);
}

async function startSignUp() {
	const response = await app.request("/auth/sign-in/social", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			provider: "github",
			requestSignUp: true,
			callbackURL: `${CODE_URL}/dashboard`,
			errorCallbackURL: `${CODE_URL}/signup`,
		}),
	});
	expect(response.status).toBe(200);
	const { url } = (await response.json()) as { url: string };
	const cookie = stateCookie(response);
	expect(cookie).toContain("Max-Age=");
	const maxAgeMs = Number(/Max-Age=(\d+)/i.exec(cookie)?.[1]) * 1000;
	return {
		state: new URL(url).searchParams.get("state") ?? "",
		cookie: cookie.split(";")[0],
		cookieExpiresAt: Date.now() + maxAgeMs,
	};
}

// A browser only sends back the cookies it still holds.
function returnFromGitHub(
	signUp: SignUp,
	sendCookie = Date.now() < signUp.cookieExpiresAt,
) {
	return app.request(
		`/auth/callback/github?code=provider-code&state=${signUp.state}`,
		{ headers: sendCookie ? { cookie: signUp.cookie } : {} },
	);
}

function signedUpUsers() {
	return db.$count(tables.user, eq(tables.user.email, email));
}

function advanceClock(minutes: number) {
	const elapsedMs = minutes * 60_000;
	vi.setSystemTime(Date.now() + elapsedMs);
}

describe("GitHub sign-up state", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// The API loads the developer's .env, so nothing here may reach a real
		// third party.
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			switch (url) {
				case "https://github.com/login/oauth/access_token":
					return Response.json({
						access_token: "provider-access-token",
						token_type: "bearer",
						scope: "read:user,user:email",
					});
				case "https://api.github.com/user":
					return Response.json({ id: 583231, login: "octocat" });
				case "https://api.github.com/user/emails":
					return Response.json([{ email, primary: true, verified: true }]);
				default:
					throw new Error(`Unexpected request to ${url}`);
			}
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await deleteAll();
	});

	test.each([1, 9])(
		"completes a sign-up that spends %i min at GitHub",
		async (minutes) => {
			const signUp = await startSignUp();
			advanceClock(minutes);

			const response = await returnFromGitHub(signUp);

			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toBe(`${CODE_URL}/dashboard`);
			expect(stateCookie(response)).toContain("Max-Age=0");
			expect(await signedUpUsers()).toBe(1);
		},
	);

	test("keeps the state cookie as long as the state it guards", async () => {
		const signUp = await startSignUp();

		const [stored] = await db
			.select()
			.from(tables.verification)
			.where(
				eq(
					tables.verification.identifier,
					getAuthStateVerificationIdentifier(signUp.state),
				),
			);

		expect(signUp.cookieExpiresAt).toBeGreaterThanOrEqual(
			stored.expiresAt.getTime(),
		);
	});

	test("rejects a callback from a browser that did not start the sign-up", async () => {
		const signUp = await startSignUp();

		const response = await returnFromGitHub(signUp, false);

		expect(response.headers.get("location")).toBe(
			`${CODE_URL}/signup?error=state_mismatch`,
		);
		expect(await signedUpUsers()).toBe(0);
	});

	test("rejects a callback after the state expired", async () => {
		const signUp = await startSignUp();
		advanceClock(11);

		// Even when the browser still presents the cookie.
		const response = await returnFromGitHub(signUp, true);

		expect(response.headers.get("location")).toBe(
			`${CODE_URL}/signup?error=state_mismatch`,
		);
		expect(await signedUpUsers()).toBe(0);
	});
});
