import { createHash } from "node:crypto";

import { getEndpoints } from "better-auth/api";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { apiAuth } from "@/auth/config.js";
import { setSignInProtection } from "@/auth/sign-in-protection-settings.js";
import { app } from "@/index.js";
import { issueCliAuthCode } from "@/lib/cli-auth-code.js";
import {
	UNVERIFIED_EXEMPT_AUTH_ENDPOINTS,
	UNVERIFIED_EXEMPT_KEY_ROUTES,
	UNVERIFIED_EXEMPT_ROUTES,
} from "@/lib/unverified-account-gate.js";
import { MAX_BODY_BYTES } from "@/middleware/request-body.js";
import { routes } from "@/routes/index.js";
import { heldBackBody } from "@/testing-slow-body.js";
import {
	codeOf,
	createUnverifiedUser as createUser,
	expectRefused,
	MONTH_MS,
	openSession,
	send,
	signInThroughCompany,
	signInWithGoogle,
	TEST_PASSWORD as password,
} from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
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

const email = "unverified@example.com";

/**
 * Mutating routes outside the session group, by path prefix. A new one fails
 * the coverage test below until it is listed here with the reason.
 */
const OUTSIDE_SESSION_GROUP: Record<string, string> = {
	"/v1/master": "gated: writes act for the master key's issuer",
	"/v1/airside": "gated: a key works only while its creator is verified",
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

/**
 * Better Auth endpoints refused before verification. One that is neither here
 * nor in the exempt list fails the coverage test until somebody decides.
 */
const REFUSED_AUTH_ENDPOINTS = [
	"/account-info",
	"/change-email",
	"/device/approve",
	"/get-access-token",
	"/link-social",
	"/passkey/generate-register-options",
	"/passkey/update-passkey",
	"/passkey/verify-registration",
	"/refresh-token",
	"/update-session",
	"/update-user",
];

/** Answered 404 to everybody; `/sso` routes of the API replace them. */
const REPLACED_AUTH_ENDPOINTS = [
	"/sso/delete-provider",
	"/sso/get-provider",
	"/sso/providers",
	"/sso/register",
	"/sso/request-domain-verification",
	"/sso/update-provider",
	"/sso/verify-domain",
];

let cookie: string;
let session: Awaited<ReturnType<typeof openSession>>;

function request(
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = { Cookie: cookie },
) {
	return send(method, path, body, headers);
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
	session = await openSession(email);
	cookie = session.cookie.Cookie;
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

	test("are refused before their body is read, and no exemption is earned past the size limit", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		/** Sends JSON, padded with spaces to a size, and counts what is read. */
		const sendPadded = async (
			method: string,
			path: string,
			json: object,
			bytes = 0,
		) => {
			const text = Buffer.from(JSON.stringify(json));
			const padding = Buffer.alloc(1024 * 1024, " ");
			let read = 0;
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (read > 0 && read >= bytes) {
							controller.close();
							return;
						}
						const chunk = read === 0 ? text : padding;
						read += chunk.byteLength;
						controller.enqueue(chunk);
					},
				},
				{ highWaterMark: 0 },
			);
			const response = await app.request(path, {
				method,
				headers: { "Content-Type": "application/json", Cookie: cookie },
				body,
				duplex: "half",
			} as RequestInit);
			return { response, read };
		};
		const tooLarge = MAX_BODY_BYTES + 1;

		for (const bytes of [0, tooLarge]) {
			const refused = await sendPadded("POST", "/orgs", { name: "Two" }, bytes);
			await expectRefused(refused.response);
			expect(refused.read).toBe(0);
		}

		// Switching charges off is exempt, which only the body can say.
		const stop = { autoTopUpEnabled: false };
		const small = await sendPadded("PATCH", "/orgs/none", stop);
		expect(small.response.status).toBe(404);
		const large = await sendPadded("PATCH", "/orgs/none", stop, tooLarge);
		expect(large.response.status).toBe(413);
		await expectRefused(
			(await sendPadded("PATCH", "/orgs/none", { name: "Two" })).response,
		);
	});

	test("a slow body is checked again at its end, also when it decides the exemption", async () => {
		const sendSlowly = async (
			method: string,
			path: string,
			json: object,
			meanwhile?: () => Promise<unknown>,
		) =>
			await app.request(path, {
				method,
				headers: { "Content-Type": "application/json", Cookie: cookie },
				body: heldBackBody(JSON.stringify(json), { meanwhile }),
				duplex: "half",
			} as RequestInit);
		const enforce = () => setSignInProtection({ unverifiedActions: "all" });

		// Monitored from the end of the first body on, then from the start.
		const monitor = () => setSignInProtection({ unverifiedActions: "monitor" });
		const warn = vi.spyOn(logger, "warn");
		for (const meanwhile of [monitor, undefined]) {
			warn.mockClear();
			await sendSlowly("POST", "/projects", { name: "Two" }, meanwhile);
			const logged = warn.mock.calls.filter(
				([message]) => message === "Action of an unverified account",
			);
			expect(logged).toHaveLength(1);
		}
		warn.mockRestore();

		await expectRefused(
			await sendSlowly("POST", "/projects", { name: "New project" }, enforce),
		);
		const stop = { autoTopUpEnabled: false };
		expect((await sendSlowly("PATCH", "/orgs/none", stop)).status).toBe(404);
		await expectRefused(
			await sendSlowly("PATCH", "/orgs/none", { name: "Two" }),
		);
		const ended = await sendSlowly("PATCH", "/orgs/none", stop, () =>
			db.delete(tables.session),
		);
		expect(ended.status).toBe(401);
	});

	test("`new` covers only accounts created after it was switched on", async () => {
		await setSignInProtection({ unverifiedActions: "new" });
		expect((await createProject()).status).toBe(201);

		await createUser("newcomer", "newcomer@example.com", {
			createdAt: new Date(Date.now() + 1000),
		});
		const { cookie: newcomer } = await openSession("newcomer@example.com");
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
		const opened = await app.request(`${link.pathname}${link.search}`);
		cookie = opened.headers.get("set-cookie")!;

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
		// Routes exempt for some bodies only are refused with an empty one.
		const exempt = new Set(
			UNVERIFIED_EXEMPT_ROUTES.filter(({ when }) => !when).map(
				({ method, path }) => `${method} ${path}`,
			),
		);
		const gated = mutatingRoutes(routes).filter((route) => !exempt.has(route));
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
		const all = mutatingRoutes(app);
		for (const { method, path } of UNVERIFIED_EXEMPT_KEY_ROUTES) {
			expect(all).toContain(`${method} ${path}`);
		}
	});

	test("every Better Auth endpoint is refused, however the session is sent, unless it is exempt", async () => {
		const { api } = getEndpoints(apiAuth.$context, apiAuth.options);
		const endpoints = Object.values(api).flatMap((endpoint) => {
			const { path, options } = endpoint as {
				path?: string;
				options?: { method?: string | string[] };
			};
			return path
				? [{ path, methods: [options?.method ?? "POST"].flat() }]
				: [];
		});
		const live = [...new Set(endpoints.map(({ path }) => path))].sort();
		expect(live).toEqual(
			[
				...Object.keys(UNVERIFIED_EXEMPT_AUTH_ENDPOINTS),
				...REFUSED_AUTH_ENDPOINTS,
				...REPLACED_AUTH_ENDPOINTS,
			].sort(),
		);

		await setSignInProtection({ unverifiedActions: "all" });
		for (const { path, methods } of endpoints) {
			if (!REFUSED_AUTH_ENDPOINTS.includes(path)) {
				continue;
			}
			for (const method of methods) {
				for (const [way, headers] of Object.entries(session)) {
					const response = await request(
						method,
						`/auth${path}`,
						method === "GET" ? undefined : { name: "Other" },
						headers,
					);
					expect(
						[response.status, await codeOf(response)],
						`${method} ${path} (${way})`,
					).toEqual([403, EMAIL_NOT_VERIFIED_CODE]);
				}
			}
		}
		for (const path of REPLACED_AUTH_ENDPOINTS) {
			expect((await request("POST", `/auth${path}`, {})).status).toBe(404);
		}
		expect(
			(await db.query.user.findFirst({ where: { id: "unverified" } }))!.name,
		).toBe("Test User");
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
});

describe("while only monitored", () => {
	test("nothing is refused and every action is logged without personal data", async () => {
		await setSignInProtection({ unverifiedActions: "monitor" });
		const organizationId = await organizationOf("unverified");
		const warn = vi.spyOn(logger, "warn");
		try {
			expect((await createProject()).status).toBe(201);
			expect(
				(
					await request("POST", "/auth/update-user", {
						name: "Renamed Person",
					})
				).status,
			).toBe(200);
			expect(
				(
					await request("PATCH", `/orgs/${organizationId}`, {
						name: "Renamed organization",
					})
				).status,
			).toBe(200);
			const logged = warn.mock.calls.filter(
				([message]) => message === "Action of an unverified account",
			);
			const entry = { userId: "unverified", refused: false };
			expect(logged.map(([, fields]) => fields)).toEqual([
				expect.objectContaining({
					...entry,
					method: "POST",
					route: "/projects",
				}),
				expect.objectContaining({
					...entry,
					method: "POST",
					route: "/auth/update-user",
				}),
				expect.objectContaining({
					...entry,
					method: "PATCH",
					route: "/orgs/:id",
					organizationId,
				}),
			]);
			expect(JSON.stringify(logged)).not.toMatch(/@|Renamed|New project/);
		} finally {
			warn.mockRestore();
		}
	});

	test("an exempt action is not logged", async () => {
		await setSignInProtection({ unverifiedActions: "monitor" });
		const warn = vi.spyOn(logger, "warn");
		try {
			expect(
				(await request("POST", "/user/me/complete-onboarding", {})).status,
			).toBe(200);
			expect(warn).not.toHaveBeenCalledWith(
				"Action of an unverified account",
				expect.anything(),
			);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("Google sign-up", () => {
	async function signUpWithGoogle(emailVerified: boolean) {
		const response = await signInWithGoogle("google@example.com", {
			emailVerified,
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

describe("a company's own sign-in, outside its verified domain", () => {
	const address = "colleague@directory.internal";
	let colleague: { Cookie: string };
	let userId: string;

	const createCompanyProject = async () =>
		await request(
			"POST",
			"/projects",
			{ name: "Company project", organizationId: "company" },
			colleague,
		);

	beforeEach(async () => {
		await db.insert(tables.organization).values({
			id: "company",
			name: "Company",
			billingEmail: "owner@company.example",
			plan: "enterprise",
			enterpriseFeatures: [...ENTERPRISE_FEATURES],
		});
		colleague = await signInThroughCompany(address, "company");
		const user = await db.query.user.findFirst({
			where: { email: { eq: address } },
			with: { userOrganizations: true },
		});
		expect(user).toMatchObject({ emailVerified: false });
		userId = user!.id;
		// The sign-in made them a developer; creating a project takes an admin.
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, userId));
	});

	test.each(["new", "all"] as const)(
		"is not held back while actions are on `%s`",
		async (unverifiedActions) => {
			await setSignInProtection({ unverifiedActions });
			await db
				.update(tables.user)
				.set({ createdAt: new Date(Date.now() + 1000) });
			await expectRefused(await createProject());
			expect((await createCompanyProject()).status).toBe(201);
			expect(
				(
					await request(
						"POST",
						"/auth/passkey/update-passkey",
						{ id: "none", name: "x" },
						colleague,
					)
				).status,
			).not.toBe(403);
		},
	);

	test("keeps its management and platform keys working", async () => {
		await db.insert(tables.project).values({
			id: "company-project",
			name: "Company project",
			organizationId: "company",
			endUserEnabled: true,
		});
		await db.insert(tables.masterKey).values({
			tokenHash: getApiKeyFingerprint("mk-company"),
			maskedToken: "mk-****",
			description: "Master",
			organizationId: "company",
			createdBy: userId,
		});
		await db.insert(tables.apiKey).values({
			...hashApiKeyForStorage("sk_company"),
			projectId: "company-project",
			description: "Platform",
			keyType: "platform_secret",
			createdBy: userId,
		});
		await setSignInProtection({
			unverifiedActions: "all",
			unverifiedKeys: "enforce",
		});
		expect(
			(
				await request(
					"POST",
					"/v1/master/projects",
					{ name: "Through a key" },
					{ Authorization: "Bearer mk-company" },
				)
			).status,
		).toBe(201);
		expect(
			(
				await request(
					"POST",
					"/v1/sessions",
					{ customer: "customer-a" },
					{ Authorization: "Bearer sk_company" },
				)
			).status,
		).toBe(201);
	});

	test("is not held back by an older session once the company replaced its connection", async () => {
		await db.delete(tables.account).where(eq(tables.account.userId, userId));
		await setSignInProtection({ unverifiedActions: "all" });
		await expectRefused(await createCompanyProject());
		await db.insert(tables.account).values({
			providerId: "company-sso",
			accountId: address,
			userId,
		});
		expect((await createCompanyProject()).status).toBe(201);
	});

	test.each<[string, () => Promise<unknown>]>([
		[
			"another sign-in method",
			async () =>
				await db.insert(tables.account).values({
					providerId: "credential",
					accountId: userId,
					userId,
				}),
		],
		[
			"a passkey",
			async () =>
				await db.insert(tables.passkey).values({
					userId,
					publicKey: "key",
					credentialID: "credential",
					counter: 0,
				}),
		],
		[
			"no membership left",
			async () =>
				await db
					.delete(tables.userOrganization)
					.where(eq(tables.userOrganization.userId, userId)),
		],
		[
			"a company that is deleted",
			async () =>
				await db
					.update(tables.organization)
					.set({ status: "deleted" })
					.where(eq(tables.organization.id, "company")),
		],
	])("is held back with %s", async (_case, change) => {
		await setSignInProtection({ unverifiedActions: "all" });
		await change();
		await expectRefused(await createCompanyProject());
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
			for (const headers of [
				bearer("sk_unverified"),
				{ "x-api-key": "sk_unverified" },
			]) {
				expect(await codeOf(await request("POST", path, {}, headers))).toBe(
					EMAIL_NOT_VERIFIED_CODE,
				);
			}
		}
	});

	test("work once their organization has a verified owner", async () => {
		await setSignInProtection({
			unverifiedActions: "all",
			unverifiedKeys: "enforce",
		});
		const write = async () => [
			await codeOf(
				await request(
					"POST",
					"/v1/master/projects",
					{ name: "Through a key" },
					bearer("mk-unverified"),
				),
			),
			await codeOf(
				await request(
					"POST",
					"/v1/sessions",
					{ customer: "customer-a" },
					bearer("sk_unverified"),
				),
			),
		];
		const refused = [EMAIL_NOT_VERIFIED_CODE, EMAIL_NOT_VERIFIED_CODE];
		await createUser("colleague", "colleague@example.com", { verified: true });
		await db.insert(tables.userOrganization).values({
			id: "colleague-membership",
			userId: "colleague",
			organizationId: "key-org",
			role: "admin",
		});
		expect(await write()).toEqual(refused);
		await db
			.update(tables.userOrganization)
			.set({ role: "owner" })
			.where(eq(tables.userOrganization.id, "colleague-membership"));
		expect(await write()).toEqual([undefined, undefined]);
		// The account itself is still held back.
		await expectRefused(await createProject());
	});

	test("name the organization that owns the key while monitored", async () => {
		await setSignInProtection({
			unverifiedActions: "monitor",
			unverifiedKeys: "monitor",
		});
		const warn = vi.spyOn(logger, "warn");
		try {
			expect(
				(
					await request(
						"POST",
						"/v1/master/projects",
						{ name: "Through a key" },
						bearer("mk-unverified"),
					)
				).status,
			).toBe(201);
			expect(
				(
					await request(
						"POST",
						"/v1/sessions",
						{ customer: "customer-a" },
						bearer("sk_unverified"),
					)
				).status,
			).toBe(201);
			expect(warn).toHaveBeenCalledWith("Action of an unverified account", {
				userId: "unverified",
				organizationId: "key-org",
				method: "POST",
				route: "/v1/master/projects",
				refused: false,
			});
			expect(warn).toHaveBeenCalledWith(
				"API key of an unverified account used",
				expect.objectContaining({ organizationId: "key-org" }),
			);
		} finally {
			warn.mockRestore();
		}
	});

	test("can still revoke what may have leaked", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		await db.insert(tables.apiKey).values({
			id: "leaked-key",
			...hashApiKeyForStorage("leaked-token"),
			projectId: "key-project",
			description: "Leaked",
			createdBy: "unverified",
		});
		await db.insert(tables.providerKey).values({
			id: "leaked-provider",
			...encryptProviderKeyForStorage(
				"leaked-provider-token",
				"leaked-provider",
				"key-org",
			),
			provider: "custom",
			name: "leaked",
			baseUrl: "https://provider.example.com",
			organizationId: "key-org",
		});
		await db.insert(tables.webhookEndpoint).values({
			id: "webhook",
			organizationId: "key-org",
			projectId: "key-project",
			url: "https://receiver.example.com",
			secret: "whsec_test",
		});
		const remove = async (path: string, token: string) =>
			(await request("DELETE", path, undefined, bearer(token))).status;
		expect(await remove("/v1/master/keys/leaked-key", "mk-unverified")).toBe(
			200,
		);
		expect(
			await remove(
				"/v1/master/custom-providers/leaked-provider",
				"mk-unverified",
			),
		).toBe(200);
		expect(await remove("/v1/webhooks/webhook", "sk_unverified")).toBe(200);
		expect(
			(await db.query.apiKey.findFirst({ where: { id: "leaked-key" } }))!
				.status,
		).toBe("deleted");
		expect(
			(await db.query.providerKey.findFirst({
				where: { id: "leaked-provider" },
			}))!.status,
		).toBe("deleted");
		expect(await db.query.webhookEndpoint.findFirst()).toBeUndefined();
	});

	test("do not stop the identity provider or an end user, who are not the account", async () => {
		await setSignInProtection({ unverifiedActions: "all" });
		await db.insert(tables.scimToken).values({
			tokenHash: getApiKeyFingerprint("scim_unverified"),
			maskedToken: "scim_****",
			organizationId: "key-org",
			createdBy: "unverified",
		});
		expect(
			(
				await request(
					"POST",
					"/scim/v2/Groups",
					{ displayName: "Engineering", members: [] },
					bearer("scim_unverified"),
				)
			).status,
		).toBe(201);
		const minted = (await (
			await request(
				"POST",
				"/v1/sessions",
				{ customer: "customer-a" },
				bearer("sk_unverified"),
			)
		).json()) as { sessionToken: string };
		expect(
			await codeOf(
				await request(
					"POST",
					"/v1/sessions/refresh",
					{},
					{
						Authorization: `Bearer ${minted.sessionToken}`,
					},
				),
			),
		).toBeUndefined();
	});

	test("a login code issued before the switch only hands over the key it was issued for", async () => {
		const verifier = "v".repeat(64);
		const code = await issueCliAuthCode({
			token: "issued-before",
			codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
			expiresAt: null,
		});
		await setSignInProtection({ unverifiedActions: "all" });
		const keys = (await db.query.apiKey.findMany()).length;
		const response = await send("POST", "/public/cli-auth/token", {
			code,
			code_verifier: verifier,
		});
		expect(await response.json()).toMatchObject({ api_key: "issued-before" });
		expect(await db.query.apiKey.findMany()).toHaveLength(keys);
	});

	test("chat support stays closed", async () => {
		const response = await request("GET", "/public/chat-support/eligibility");
		expect(response.status).toBe(403);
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

	test("monitoring first does not date `new` back", async () => {
		const monitored = await (
			await put({ unverifiedActions: "monitor" })
		).json();
		expect(monitored).toMatchObject({
			stored: { unverifiedActions: "monitor", unverifiedActionsSince: null },
		});
		const before = Date.now();
		const on = (await (await put({ unverifiedActions: "new" })).json()) as {
			stored: { unverifiedActionsSince: string };
		};
		expect(Date.parse(on.stored.unverifiedActionsSince)).toBeGreaterThanOrEqual(
			before,
		);
	});

	test("cannot be switched on without email delivery", async () => {
		vi.stubEnv("HOSTED", "false");
		expect((await put({ unverifiedActions: "all" })).status).toBe(400);
		expect((await put({ unverifiedKeys: "enforce" })).status).toBe(400);
		expect((await put({ unverifiedActions: "off" })).status).toBe(200);
	});
});
