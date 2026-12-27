import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { app } from "@/index.js";
import { verifyNewsletterToken } from "@/lib/newsletter.js";
import {
	newAddress,
	newsletterRecipients,
	sentMails,
	signUp,
	stubNewsletterEnv,
} from "@/testing-signup-newsletter.js";
import {
	createUnverifiedUser,
	send,
	TEST_PASSWORD,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";
import { EmailTimeoutError } from "@/utils/email.js";
import * as rateLimit from "@/utils/public-rate-limit.js";

import { db, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

// Ways the newsletter box of the sign-up can go wrong: its mail arrives next to
// the account's and is taken for it, is sent twice (another click, a parallel
// one, another link, a password reset, a provider's sign-in), goes to an
// address that was not confirmed or that nobody asked for, holds up or breaks
// the confirmation, puts the address in a log line, or tells a stranger who
// has an account.

vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GITHUB_CLIENT_ID ??= "test-github-client";
	process.env.GITHUB_CLIENT_SECRET ??= "test-github-secret";
	process.env.GOOGLE_CLIENT_ID ??= "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET ??= "test-google-secret";
});

const provider = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getResendClient: () => ({ emails: provider }),
}));

// Production asks for a license before it offers SSO.
vi.mock("@llmgateway/shared/enterprise-license", async (importOriginal) => ({
	...(await importOriginal<object>()),
	hasDeploymentEnterpriseAccess: () => true,
	hasOrganizationEnterpriseFeature: () => true,
}));

const isNewsletter = ({ html }: { html?: string }) => html !== undefined;
const delivered = { data: { id: "mail" } };

/** The newsletter's mail fails; the account's goes out. */
function failNewsletter(outcome: () => Promise<unknown>) {
	provider.send.mockImplementation(async (mail: { html?: string }) =>
		isNewsletter(mail) ? await outcome() : delivered,
	);
}

const dashboard = "http://localhost:3002/dashboard";
const IDP = "https://idp.mail-test.dev";
let address: string;
const logs: ReturnType<typeof vi.spyOn>[] = [];

const newsletters = async () => await newsletterRecipients(provider.send);

/** The confirmation links mailed to an address, oldest first. */
async function links(to = address): Promise<string[]> {
	return (await sentMails(provider.send))
		.filter((mail) => mail.to[0] === to)
		.flatMap(({ text }) => text?.match(/\S+\/auth\/verify-email\?\S+/) ?? [])
		.map((link) => {
			const url = new URL(link);
			return url.pathname + url.search;
		});
}

async function open(link: string): Promise<void> {
	const response = await app.request(link);
	expect(response.status).toBe(302);
	expect(response.headers.get("location")).not.toContain("error=");
}

const signIn = async (email = address) =>
	await send("POST", "/auth/sign-in/email", { email, password: TEST_PASSWORD });

const account = async (email = address) =>
	await db.query.user.findFirst({ where: { email: { eq: email } } });

/** An organization's own SSO for the domain of the test addresses. */
async function connectSso(): Promise<void> {
	await db.insert(tables.organization).values({
		id: "newsletter-org",
		name: "Newsletter Org",
		billingEmail: "owner@mail-test.dev",
		plan: "enterprise",
	});
	await db.insert(tables.ssoProvider).values({
		issuer: IDP,
		domain: "mail-test.dev",
		providerId: "sso",
		organizationId: "newsletter-org",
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
}

/** Signs up or in at the provider, whose answers are ours here. */
async function returnFrom(name: "github" | "google" | "sso", email: string) {
	const profile = { sub: email, email, email_verified: true, name: "Member" };
	const answers: Record<string, unknown> = {
		"https://github.com/login/oauth/access_token": {
			access_token: "test",
			token_type: "bearer",
		},
		"https://api.github.com/user": { id: email, login: "member" },
		"https://api.github.com/user/emails": [
			{ email, primary: true, verified: true },
		],
		[`${IDP}/token`]: { access_token: "test", token_type: "bearer" },
		[`${IDP}/userinfo`]: profile,
		"https://oauth2.googleapis.com/token": {
			access_token: "test",
			token_type: "bearer",
			id_token: [{ alg: "none" }, profile, {}]
				.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
				.join("."),
		},
	};
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!(url in answers)) {
				throw new Error(`Unexpected request to ${url}`);
			}
			return Response.json(answers[url]);
		});
	try {
		const sso = name === "sso";
		const started = await send(
			"POST",
			`/auth/sign-in/${sso ? "sso" : "social"}`,
			{
				...(sso
					? { providerId: name }
					: { provider: name, requestSignUp: true }),
				callbackURL: dashboard,
				// The form's box is no part of these sign-ups.
				newsletter: true,
			},
		);
		expect(started.status, await started.clone().text()).toBe(200);
		const { url } = (await started.json()) as { url: string };
		const state = new URL(url).searchParams.get("state");
		const response = await app.request(
			`/auth/${sso ? "sso/" : ""}callback/${name}?code=test&state=${encodeURIComponent(state ?? "")}`,
			{
				headers: {
					Cookie: started.headers
						.getSetCookie()
						.map((cookie) => cookie.split(";")[0])
						.join("; "),
				},
			},
		);
		return response.headers.get("location");
	} finally {
		fetchMock.mockRestore();
	}
}

beforeEach(async () => {
	await deleteAll();
	address = newAddress();
	provider.send.mockReset().mockResolvedValue(delivered);
	logs.push(
		vi.spyOn(logger, "error").mockImplementation(() => undefined),
		vi.spyOn(logger, "warn").mockImplementation(() => undefined),
	);
	stubNewsletterEnv();
});

afterEach(async () => {
	await sentMails(provider.send);
	logs.splice(0).forEach((spy) => spy.mockRestore());
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await deleteAll();
});

describe("the box is ticked", () => {
	test.each(["off", "all"] as const)(
		"one mail at sign-up, the newsletter's after the click (verification %s)",
		async (verification) => {
			await setSignInProtection({ verification });
			expect((await signUp(address, { newsletter: true })).status).toBe(200);
			expect((await sentMails(provider.send)).map((m) => m.subject)).toEqual([
				"Welcome to LLM Gateway — verify your email",
			]);

			await open((await links())[0]);

			expect(await newsletters()).toEqual([address]);
			const mail = (await sentMails(provider.send)).find(isNewsletter);
			const token = /confirm\?token=([^"]+)"/.exec(mail?.html ?? "")?.[1];
			expect(verifyNewsletterToken(decodeURIComponent(token ?? ""))).toBe(
				address,
			);
		},
	);

	test("another click and the sign-ins after it send nothing more", async () => {
		await signUp(address, { newsletter: true });
		const [link] = await links();
		await open(link);
		await open(link);
		expect((await signIn()).status).toBe(200);
		expect(await newsletters()).toEqual([address]);
	});

	test("parallel clicks on two links send one", async () => {
		await signUp(address, { newsletter: true });
		await send("POST", "/auth/send-verification-email", { email: address });
		const mailed = await links();
		expect(mailed).toHaveLength(2);
		await Promise.all([...mailed, ...mailed, ...mailed].map(open));
		expect(await newsletters()).toEqual([address]);
	});

	test("a password reset that confirms the address sends it, once", async () => {
		await signUp(address, { newsletter: true });
		await send("POST", "/auth/request-password-reset", { email: address });
		const token = (await sentMails(provider.send))
			.map(({ text }) => text?.match(/\/reset-password\/([^?\s]+)/)?.[1])
			.find(Boolean);
		expect(await newsletters()).toEqual([]);

		const reset = await send("POST", "/auth/reset-password", {
			token,
			newPassword: TEST_PASSWORD,
		});
		expect(reset.status).toBe(200);
		expect(await newsletters()).toEqual([address]);

		await open((await links())[0]);
		expect(await newsletters()).toEqual([address]);
	});

	test("a provider's sign-in sends none before or after the click", async () => {
		await signUp(address, { newsletter: true });
		// Refused: the account's address is not confirmed.
		expect(await returnFrom("google", address)).toContain("account_not_linked");
		expect(await newsletters()).toEqual([]);

		await open((await links())[0]);
		expect(await returnFrom("google", address)).toBe(dashboard);
		expect(await newsletters()).toEqual([address]);
	});

	test("an SSO sign-in that confirms the address sends it, once", async () => {
		await connectSso();
		await signUp(address, { newsletter: true });
		// Refused unless this login already belongs to the account.
		expect(await returnFrom("sso", address)).toContain("account+not+linked");
		expect(await newsletters()).toEqual([]);

		await db.insert(tables.account).values({
			accountId: address,
			providerId: "sso",
			userId: (await account())!.id,
		});
		expect(await returnFrom("sso", address)).toBe(dashboard);
		expect((await account())?.emailVerified).toBe(true);
		expect(await newsletters()).toEqual([address]);

		expect(await returnFrom("sso", address)).toBe(dashboard);
		await open((await links())[0]);
		expect(await newsletters()).toEqual([address]);
	});

	test("a changed address gets none, and neither does the old one", async () => {
		await signUp(address, { newsletter: true });
		const [oldLink] = await links();
		const session = await signIn();
		const changed = newAddress();
		const requested = await send(
			"PATCH",
			"/user/me",
			{ email: changed, currentPassword: TEST_PASSWORD },
			{ Cookie: session.headers.get("set-cookie")! },
		);
		expect(requested.status).toBe(200);
		const token = (await sentMails(provider.send))
			.map(({ text }) => text?.match(/#([a-f0-9]{64})/)?.[1])
			.find(Boolean);
		expect((await send("POST", "/user/email/confirm", { token })).status).toBe(
			200,
		);

		await app.request(oldLink);
		expect((await signIn(changed)).status).toBe(200);
		expect((await account(changed))?.emailVerified).toBe(true);
		expect(await newsletters()).toEqual([]);
	});
});

test.each([[undefined], [false], ["true"], [1]])(
	"no newsletter mail without a ticked box (%s)",
	async (newsletter) => {
		expect((await signUp(address, { newsletter })).status).toBe(200);
		await open((await links())[0]);
		expect((await signIn()).status).toBe(200);
		expect(await newsletters()).toEqual([]);
	},
);

describe("the newsletter's mail cannot go out", () => {
	const loggedAddress = () =>
		logs
			.flatMap((spy) => spy.mock.calls)
			.some((call: unknown[]) =>
				call.some((part) =>
					(part instanceof Error
						? `${part.message} ${String(part.cause)}`
						: JSON.stringify(part)
					)?.includes(address),
				),
			);

	test("the account is confirmed, and the next sign-in sends the mail", async () => {
		// The provider's refusal quotes the address.
		failNewsletter(async () => ({
			data: null,
			error: {
				name: "invalid_to_address",
				statusCode: 422,
				message: `bad address ${address}`,
			},
		}));
		await signUp(address, { newsletter: true });
		await open((await links())[0]);
		expect((await account())?.emailVerified).toBe(true);
		expect(await newsletters()).not.toEqual([]);
		expect(logs[0]).toHaveBeenCalled();
		expect(loggedAddress()).toBe(false);

		provider.send.mockClear().mockResolvedValue(delivered);
		await signIn();
		await signIn();
		expect(await newsletters()).toEqual([address]);
	});

	// The provider may have taken the mail before its answer got lost.
	test.each([
		[
			"no answer in time",
			async () => {
				throw new EmailTimeoutError("no answer in time");
			},
		],
		[
			"a dropped connection",
			async () => ({
				data: null,
				error: { name: "application_error", statusCode: null },
			}),
		],
		[
			"a server error",
			async () => ({
				data: null,
				error: { name: "internal_server_error", statusCode: 500 },
			}),
		],
	])("a mail that may still arrive is not sent again: %s", async (_, fail) => {
		failNewsletter(fail);
		await signUp(address, { newsletter: true });
		await open((await links())[0]);
		await signIn();
		expect(await newsletters()).toEqual([address]);
	});

	test("nothing is sent while the mailbox limits cannot be read", async () => {
		await signUp(address, { newsletter: true });
		const limit = vi
			.spyOn(rateLimit, "tryConsumeRateLimit")
			.mockResolvedValue("unavailable");
		await open((await links())[0]);
		expect((await account())?.emailVerified).toBe(true);
		expect(await newsletters()).toEqual([]);

		limit.mockRestore();
		await signIn();
		expect(await newsletters()).toEqual([address]);
	});

	test("a mail that a later limit stopped takes no slot of the others", async () => {
		await signUp(address, { newsletter: true });
		const [link] = await links();
		const consume = rateLimit.tryConsumeRateLimit;
		const limit = vi
			.spyOn(rateLimit, "tryConsumeRateLimit")
			.mockImplementation(async (key, ...rest) =>
				key.includes(":day:") ? "unavailable" : await consume(key, ...rest),
			);
		await open(link);
		await sentMails(provider.send);
		await signIn();
		expect(await newsletters()).toEqual([]);

		limit.mockRestore();
		await signIn();
		expect(await newsletters()).toEqual([address]);
	});

	test("the wish waits while the newsletter is not configured", async () => {
		await signUp(address, { newsletter: true });
		vi.stubEnv("RESEND_NEWSLETTER_TOPIC_ID", "");
		await open((await links())[0]);
		expect(await newsletters()).toEqual([]);

		vi.stubEnv("RESEND_NEWSLETTER_TOPIC_ID", "topic-newsletter");
		await signIn();
		expect(await newsletters()).toEqual([address]);
	});

	test("the account is confirmed when the store fails", async () => {
		await signUp(address, { newsletter: true });
		const [link] = await links();
		try {
			await db.execute(sql`create or replace function refuse_newsletter()
				returns trigger
				language plpgsql as $$ begin raise exception 'refused'; end $$`);
			await db.execute(sql`create trigger refuse_newsletter
				before update of newsletter_requested_for on "user"
				for each row execute function refuse_newsletter()`);
			await open(link);
			expect(await newsletters()).toEqual([]);
		} finally {
			await db.execute(sql`drop function if exists refuse_newsletter cascade`);
		}
		expect((await account())?.emailVerified).toBe(true);
		expect(logs[0]).toHaveBeenCalled();
		expect(loggedAddress()).toBe(false);
	});

	test("the click does not wait for a slow provider", async () => {
		let release: () => void = () => undefined;
		const slow = new Promise((resolve) => {
			release = () => resolve(delivered);
		});
		failNewsletter(async () => await slow);
		await signUp(address, { newsletter: true });
		const [link] = await links();
		const answered = await Promise.race([
			open(link).then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
		]);
		release();
		expect(answered).toBe(true);
		expect(await newsletters()).toEqual([address]);
	});

	test("the limits per mailbox count the forms and the sign-up together", async () => {
		await signUp(address, { newsletter: true });
		const [link] = await links();
		for (let i = 0; i < 2; i++) {
			await send("POST", "/public/newsletter/subscribe", { email: address });
		}
		await open(link);
		expect(await newsletters()).toEqual([address, address]);
	});
});

describe("a stranger learns nothing and asks for nothing", () => {
	test("a taken address gets the same answer and no mail", async () => {
		await setSignInProtection({ verification: "all" });
		const [verified, unverified] = [newAddress(), newAddress()];
		await createUnverifiedUser("verified", verified, { verified: true });
		await createUnverifiedUser("unverified", unverified);

		const answers = [];
		for (const email of [address, verified, unverified]) {
			const started = Date.now();
			const response = await signUp(email, { newsletter: true });
			const body = (await response.json()) as { user: object };
			answers.push([
				response.status,
				Object.keys(body.user).sort(),
				[...response.headers.keys()].sort(),
				Date.now() - started >= 1000,
			]);
		}
		expect(answers[1]).toEqual(answers[0]);
		expect(answers[2]).toEqual(answers[0]);
		expect((await sentMails(provider.send)).flatMap(({ to }) => to)).toEqual([
			address,
		]);

		// The wish of somebody else does not stick to the account.
		await send("POST", "/auth/send-verification-email", { email: unverified });
		await open((await links(unverified))[0]);
		await signIn(verified);
		expect(await newsletters()).toEqual([]);
	});

	test("the stored wish is neither shown nor set from outside", async () => {
		const response = await signUp(address, { newsletter: true });
		const session = await signIn();
		const cookie = { Cookie: session.headers.get("set-cookie")! };
		const shown = [
			await response.text(),
			await session.text(),
			await (
				await app.request("/auth/get-session", { headers: cookie })
			).text(),
			await (await app.request("/user/me", { headers: cookie })).text(),
		];
		expect(shown.join()).toContain(address);
		expect(shown.join()).not.toMatch(/newsletterRequestedFor/i);

		const other = newAddress();
		const refused = await signUp(other, { newsletterRequestedFor: other });
		expect(refused.status).toBe(400);
		expect(await account(other)).toBeUndefined();
		await send(
			"POST",
			"/auth/update-user",
			{ newsletterRequestedFor: "somebody@mail-test.dev" },
			cookie,
		);
		expect((await account())?.newsletterRequestedFor).toBe(address);
	});
});

test.each(["github", "google"] as const)(
	"a sign-up with %s asks for no newsletter",
	async (name) => {
		expect(await returnFrom(name, address)).toBe(dashboard);
		expect(await returnFrom(name, address)).toBe(dashboard);
		expect((await account())?.emailVerified).toBe(true);
		expect(await sentMails(provider.send)).toEqual([]);
	},
);

test("a page from before this change gets its mail at once and only once", async () => {
	await signUp(address);
	await send("POST", "/public/newsletter/subscribe", { email: address });
	expect(await newsletters()).toEqual([address]);
	await open((await links())[0]);
	expect(await newsletters()).toEqual([address]);
});
