import { createSign, generateKeyPairSync } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { VERIFIED_ONLY_AUTH_PATHS } from "@/auth/sign-in-protection.js";
import { app } from "@/index.js";
import {
	isExemptForUnverified,
	UNVERIFIED_EXEMPT_ROUTES,
} from "@/lib/unverified-account-gate.js";
import { routes } from "@/routes/index.js";
import { deleteAll } from "@/testing.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { db, eq, tables } from "@llmgateway/db";
import {
	getApiKeyFingerprint,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";
import { ENTERPRISE_FEATURES } from "@llmgateway/shared/enterprise-features";
import { EMAIL_NOT_VERIFIED_CODE } from "@llmgateway/shared/unverified-accounts";

// Hoisted above the imports: the auth config reads these at module load.
vi.hoisted(() => {
	process.env.HOSTED = "true";
	process.env.GOOGLE_CLIENT_ID = "test-google-client";
	process.env.GOOGLE_CLIENT_SECRET = "test-google-client-value";
});

// No mail leaves the test; the calls are asserted instead.
vi.mock(import("@/utils/email.js"), async (importOriginal) => ({
	...(await importOriginal()),
	sendTransactionalEmail: vi.fn(async () => true),
}));

const password = "Password123!";
const email = "unverified@example.com";
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Mutating routes outside the session group, by path prefix. A new one fails
 * the coverage test below until it is listed here with the reason.
 */
const OUTSIDE_SESSION_GROUP: Record<string, string> = {
	"/v1/master": "gated: writes act for the master key's issuer",
	"/v1/connect": "gated: writes act for the platform key's creator",
	"/v1/webhooks": "gated: writes act for the platform key's creator",
	"/v1/sessions/refresh": "exempt: the end user's own session token",
	"/v1/sessions": "key traffic: follows unverifiedKeys",
	"/v1/wallets": "key traffic: follows unverifiedKeys",
	"/v1/wallet": "exempt: the end user's own wallet",
	"/mcp": "exempt: reads usage",
	"/scim/v2": "exempt: the identity provider's token, no account acts",
	"/stripe": "exempt: signed Stripe webhook",
	"/user/email/confirm": "exempt: confirms an email address",
	"/public": "exempt: open to visitors without an account",
	"/beacon": "exempt: anonymous install telemetry",
	"/referral": "exempt: sets a cookie before sign-up",
};

let cookie: string;

async function createUser(
	id: string,
	address: string,
	{ verified = false, createdAt = new Date(Date.now() - MONTH_MS) } = {},
) {
	await db.insert(tables.user).values({
		id,
		name: "Test User",
		email: address,
		emailVerified: verified,
		createdAt,
	});
	await db.insert(tables.account).values({
		id: `${id}-credential`,
		providerId: "credential",
		accountId: id,
		userId: id,
		password: await hashPassword(password),
	});
}

async function signIn(address: string): Promise<string> {
	const response = await app.request("/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: address, password }),
	});
	expect(response.status).toBe(200);
	return response.headers.get("set-cookie")!;
}

function request(
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = { Cookie: cookie },
) {
	return app.request(path, {
		method,
		headers: { "Content-Type": "application/json", ...headers },
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

async function codeOf(response: Response): Promise<unknown> {
	const text = await response.text();
	try {
		return (JSON.parse(text) as { code?: unknown }).code;
	} catch {
		return undefined;
	}
}

async function organizationOf(userId: string): Promise<string> {
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: { eq: userId } },
	});
	return membership!.organizationId;
}

const createProject = async (
	userId = "unverified",
	headers?: { Cookie: string },
) =>
	await request(
		"POST",
		"/projects",
		{ name: "New project", organizationId: await organizationOf(userId) },
		headers,
	);

async function expectRefused(response: Response) {
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({
		code: EMAIL_NOT_VERIFIED_CODE,
		message: expect.stringContaining("verify your email address"),
	});
}

/** `METHOD /path` of every handler of an app that may write. */
function mutatingRoutes(owner: { routes: { method: string; path: string }[] }) {
	return [
		...new Set(
			owner.routes
				.filter(({ method }) =>
					["POST", "PUT", "PATCH", "DELETE"].includes(method),
				)
				.map(({ method, path }) => `${method} ${path}`),
		),
	];
}

beforeEach(async () => {
	await deleteAll();
	vi.mocked(sendTransactionalEmail).mockClear();
	await createUser("unverified", email);
	cookie = await signIn(email);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await deleteAll();
});

describe("account actions before the email is verified", () => {
	test("are allowed while the setting is off, its default", async () => {
		expect((await createProject()).status).toBe(201);
	});

	test("are refused in an open session once every account is covered", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		await expectRefused(await createProject());
		expect(
			await db.query.project.findMany({
				where: { name: { eq: "New project" } },
			}),
		).toHaveLength(0);
	});

	test("`new` covers only accounts created after it was switched on", async () => {
		await setSignInProtection({ unverifiedActions: "new" });
		expect((await createProject()).status).toBe(201);

		await createUser("newcomer", "newcomer@example.com", {
			createdAt: new Date(Date.now() + 1000),
		});
		const newcomer = { Cookie: await signIn("newcomer@example.com") };
		await expectRefused(await createProject("newcomer", newcomer));
	});

	test("are allowed again the moment the link is opened, which also accepts the invite", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		await db.insert(tables.organization).values({
			id: "inviting-org",
			name: "Inviting",
			billingEmail: "owner@example.com",
		});
		await db.insert(tables.organizationInvite).values({
			organizationId: "inviting-org",
			email,
			role: "admin",
			expiresAt: new Date(Date.now() + MONTH_MS),
		});
		await expectRefused(await createProject());

		const resend = await request("POST", "/auth/send-verification-email", {
			email,
		});
		expect(resend.status).toBe(200);
		const text = vi.mocked(sendTransactionalEmail).mock.calls.at(-1)![0].text!;
		const link = new URL(/https?:\/\/\S+verify-email\S+/.exec(text)![0]);
		await app.request(`${link.pathname}${link.search}`);

		const project = await request("POST", "/projects", {
			name: "New project",
			organizationId: (await db.query.userOrganization.findFirst({
				where: {
					userId: { eq: "unverified" },
					organizationId: { ne: "inviting-org" },
				},
			}))!.organizationId,
		});
		expect(project.status).toBe(201);
		expect(
			await db.query.userOrganization.findFirst({
				where: {
					userId: { eq: "unverified" },
					organizationId: { eq: "inviting-org" },
				},
			}),
		).toBeDefined();
	});

	test("stay allowed where no verification mail can be sent", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		vi.stubEnv("HOSTED", "false");
		expect((await createProject()).status).toBe(201);
		vi.stubEnv("HOSTED", "true");
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("RESEND_API_KEY", "");
		expect((await createProject()).status).toBe(201);
	});
});

describe("route coverage", () => {
	test("every mutating session route is refused unless it is exempt", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		const passed: string[] = [];
		const gated = mutatingRoutes(routes).filter((route) => {
			const [method, path] = route.split(" ");
			return !isExemptForUnverified(method, path);
		});
		expect(gated.length).toBeGreaterThan(300);
		for (const route of gated) {
			const [method, path] = route.split(" ");
			const response = await request(
				method,
				path.replace(/:[^/]+/g, "some-id"),
				{},
			);
			if (
				response.status !== 403 ||
				(await codeOf(response)) !== EMAIL_NOT_VERIFIED_CODE
			) {
				passed.push(route);
			}
		}
		expect(passed).toEqual([]);
	}, 120_000);

	test("every exemption names a route that exists", () => {
		const existing = mutatingRoutes(routes);
		for (const { method, path } of UNVERIFIED_EXEMPT_ROUTES) {
			expect(existing).toContain(`${method} ${path}`);
		}
	});

	test("every mutating route outside the session group is accounted for", () => {
		const session = new Set(mutatingRoutes(routes));
		const unlisted = mutatingRoutes(app).filter((route) => {
			const path = route.split(" ")[1];
			return (
				!session.has(route) &&
				path !== "/auth/*" &&
				!Object.keys(OUTSIDE_SESSION_GROUP).some(
					(prefix) => path === prefix || path.startsWith(`${prefix}/`),
				)
			);
		});
		expect(unlisted).toEqual([]);
	});
});

describe("what an unverified account keeps", () => {
	beforeEach(async () => {
		await setSignInProtection({ unverifiedActions: "all" });
	});

	test("reads its profile and changes only the email address", async () => {
		expect((await request("GET", "/user/me")).status).toBe(200);
		const change = await request("PATCH", "/user/me", {
			name: "Test User",
			email: "corrected@example.com",
			currentPassword: password,
		});
		expect(change.status).toBe(200);
		expect(vi.mocked(sendTransactionalEmail)).toHaveBeenCalledWith(
			expect.objectContaining({ to: "corrected@example.com" }),
		);
		await expectRefused(await request("PATCH", "/user/me", { name: "Other" }));
		await expectRefused(
			await request("PATCH", "/user/me", { username: "somebody" }),
		);
	});

	test("changes its password, finishes onboarding and signs out", async () => {
		const changed = await request("PUT", "/user/password", {
			currentPassword: password,
			newPassword: "Password456!",
		});
		expect(changed.status).toBe(200);
		cookie = changed.headers.get("set-cookie") ?? cookie;
		expect(
			(await request("POST", "/user/me/complete-onboarding", {})).status,
		).toBe(200);
		expect((await request("POST", "/auth/sign-out", {})).status).toBe(200);
	});

	test("deletes its own account", async () => {
		expect((await request("DELETE", "/user/me")).status).toBe(200);
		expect(
			await db.query.user.findFirst({ where: { id: { eq: "unverified" } } }),
		).toBeUndefined();
	});

	test.each([...VERIFIED_ONLY_AUTH_PATHS])("not %s", async (path) => {
		await expectRefused(
			await request(
				path.includes("generate") ? "GET" : "POST",
				`/auth${path}`,
				path.includes("generate") ? undefined : { name: "Other" },
			),
		);
	});
});

describe("Google sign-up", () => {
	async function signUpWithGoogle(emailVerified: boolean) {
		const context = await apiAuth.$context;
		const google = context.socialProviders.find(({ id }) => id === "google")!;
		// Google's signing key is ours here; the rest of the check is real.
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
		});
		Object.assign(google.idToken!, { jwks: async () => publicKey });
		const now = Math.floor(Date.now() / 1000);
		const unsigned = [
			{ alg: "RS256", kid: "test" },
			{
				iss: "https://accounts.google.com",
				aud: "test-google-client",
				sub: "google-account",
				name: "Google User",
				email: "google@example.com",
				email_verified: emailVerified,
				iat: now,
				exp: now + 600,
			},
		]
			.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
			.join(".");
		const signature = createSign("RSA-SHA256")
			.update(unsigned)
			.sign(privateKey, "base64url");
		const response = await app.request("/auth/sign-in/social", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				provider: "google",
				requestSignUp: true,
				idToken: { token: `${unsigned}.${signature}` },
			}),
		});
		expect(response.status).toBe(200);
		const user = await db.query.user.findFirst({
			where: { email: { eq: "google@example.com" } },
		});
		return await createProject(user!.id, {
			Cookie: response.headers.get("set-cookie")!,
		});
	}

	beforeEach(async () => {
		await setSignInProtection({ unverifiedActions: "all" });
	});

	test("counts as verified when Google vouches for the address", async () => {
		expect((await signUpWithGoogle(true)).status).toBe(201);
	});

	test("must verify when it does not", async () => {
		await expectRefused(await signUpWithGoogle(false));
	});
});

describe("management keys of an unverified account", () => {
	const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

	beforeEach(async () => {
		await db.insert(tables.organization).values({
			id: "key-org",
			name: "Key org",
			billingEmail: email,
			plan: "enterprise",
			enterpriseFeatures: [...ENTERPRISE_FEATURES],
		});
		await db.insert(tables.userOrganization).values({
			userId: "unverified",
			organizationId: "key-org",
			role: "owner",
		});
		await db.insert(tables.project).values({
			id: "key-project",
			name: "Key project",
			organizationId: "key-org",
			endUserEnabled: true,
		});
		await db.insert(tables.masterKey).values({
			tokenHash: getApiKeyFingerprint("mk-unverified"),
			maskedToken: "mk-****",
			description: "Master",
			organizationId: "key-org",
			createdBy: "unverified",
		});
		await db.insert(tables.apiKey).values({
			...hashApiKeyForStorage("sk_unverified"),
			projectId: "key-project",
			description: "Platform",
			keyType: "platform_secret",
			createdBy: "unverified",
		});
	});

	test("cannot write for it, but can still read", async () => {
		const create = async () =>
			await request(
				"POST",
				"/v1/master/projects",
				{ name: "Through a key" },
				bearer("mk-unverified"),
			);
		expect((await create()).status).toBe(201);
		await setSignInProtection({ unverifiedActions: "all" });
		expect(await codeOf(await create())).toBe(EMAIL_NOT_VERIFIED_CODE);
		expect(
			(
				await request(
					"GET",
					"/v1/master/projects",
					undefined,
					bearer("mk-unverified"),
				)
			).status,
		).toBe(200);
		for (const path of ["/v1/webhooks", "/v1/connect/onboard"]) {
			expect(
				await codeOf(await request("POST", path, {}, bearer("sk_unverified"))),
			).toBe(EMAIL_NOT_VERIFIED_CODE);
		}
	});

	test("mint end-user sessions until keys themselves are refused", async () => {
		const mint = async () =>
			await request(
				"POST",
				"/v1/sessions",
				{ customer: "customer-a" },
				bearer("sk_unverified"),
			);
		await setSignInProtection({ unverifiedActions: "all" });
		expect((await mint()).status).toBe(201);
		await setSignInProtection({ unverifiedKeys: "monitor" });
		expect((await mint()).status).toBe(201);
		await setSignInProtection({ unverifiedKeys: "enforce" });
		expect(await codeOf(await mint())).toBe(EMAIL_NOT_VERIFIED_CODE);
		const wallet = await db.query.wallet.findFirst();
		expect(
			(
				await request(
					"GET",
					`/v1/wallets/${wallet!.id}`,
					undefined,
					bearer("sk_unverified"),
				)
			).status,
		).toBe(200);
	});
});

describe("the admin setting", () => {
	const put = async (body: Record<string, unknown>) =>
		await request("PUT", "/admin/settings/sign-in-protection", body);

	beforeEach(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", email);
		await db
			.update(tables.user)
			.set({ emailVerified: true })
			.where(eq(tables.user.id, "unverified"));
	});

	test("records when `new` was switched on and forgets it when off", async () => {
		const on = (await (await put({ unverifiedActions: "new" })).json()) as {
			stored: { unverifiedActionsSince: string | null };
		};
		expect(Date.parse(on.stored.unverifiedActionsSince!)).not.toBeNaN();
		const off = await (await put({ unverifiedActions: "off" })).json();
		expect(off).toMatchObject({ stored: { unverifiedActionsSince: null } });
	});

	test("cannot be switched on without email delivery", async () => {
		vi.stubEnv("HOSTED", "false");
		expect((await put({ unverifiedActions: "all" })).status).toBe(400);
		expect((await put({ unverifiedKeys: "enforce" })).status).toBe(400);
		expect((await put({ unverifiedActions: "off" })).status).toBe(200);
	});
});
