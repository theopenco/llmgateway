import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";

const { resolveTxt } = vi.hoisted(() => ({
	resolveTxt: vi.fn<(name: string) => Promise<string[][]>>(),
}));

vi.mock("node:dns/promises", () => ({
	Resolver: class {
		public resolveTxt = resolveTxt;
	},
}));

const ORGANIZATION_ID = "sso-domain-claim-org";
const OTHER_ORGANIZATION_ID = "sso-domain-claim-other-org";

describe("sso provider domains", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		await db.insert(tables.organization).values([
			{
				id: ORGANIZATION_ID,
				name: "SSO Domain Claim Org",
				billingEmail: "claim@example.com",
				plan: "enterprise",
			},
			{
				id: OTHER_ORGANIZATION_ID,
				name: "Other SSO Domain Claim Org",
				billingEmail: "other-claim@example.com",
				plan: "enterprise",
				ssoAutoJoinDomain: "autojoin.example.org",
			},
		]);
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORGANIZATION_ID,
			role: "owner",
		});
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.org",
			domain: "first.example.org,victim.example.org",
			providerId: "sso-domain-claim-other",
			organizationId: OTHER_ORGANIZATION_ID,
			enforced: true,
			domainVerified: true,
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	async function request(
		path: string,
		method: "POST" | "PATCH",
		body: unknown,
	) {
		return await app.request(path, {
			method,
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	function register(domain: string, providerId = "sso-domain-claim") {
		return request("/sso/providers", "POST", {
			organizationId: ORGANIZATION_ID,
			providerId,
			// okta: the IdP entity id is derived from the app id in the SSO URL,
			// which the plugin requires for a manual SAML configuration.
			providerType: "okta",
			domain,
			entryPoint: "https://acme.okta.com/app/acme/exk1claim/sso/saml",
			cert: "MIIC",
			enforced: true,
		});
	}

	test.each(["gmail.com", "acme.example.com, Outlook.com"])(
		"rejects a public email domain on register (%s)",
		async (domain) => {
			expect((await register(domain)).status).toBe(400);
		},
	);

	test.each(["co.uk", "acme.example.com,github.io", "com.au"])(
		"rejects a public suffix on register (%s)",
		async (domain) => {
			expect((await register(domain)).status).toBe(400);
		},
	);

	test.each([
		"victim.example.org",
		"acme.example.com,VICTIM.example.org",
		"autojoin.example.org",
		"example.org",
		"eu.victim.example.org",
		"sub.autojoin.example.org",
	])(
		"rejects a domain claimed by another organization on register (%s)",
		async (domain) => {
			expect((await register(domain)).status).toBe(409);
			const own = await db.query.ssoProvider.findFirst({
				where: { organizationId: { eq: ORGANIZATION_ID } },
			});
			expect(own).toBeUndefined();
		},
	);

	test("rejects changing the domain to one claimed by another organization", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-domain-claim",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
		const update = (domain: string) =>
			request("/sso/providers/sso-domain-claim", "PATCH", {
				organizationId: ORGANIZATION_ID,
				domain,
			});

		expect((await update("acme.example.com,victim.example.org")).status).toBe(
			409,
		);
		expect((await update("gmail.com")).status).toBe(400);
		const own = await db.query.ssoProvider.findFirst({
			where: { providerId: { eq: "sso-domain-claim" } },
			columns: { domain: true },
		});
		expect(own?.domain).toBe("acme.example.com");

		expect(
			(await update("acme.example.com,docs.acme.example.com")).status,
		).toBe(200);
		expect((await update("sibling.example.org")).status).toBe(200);
	});

	test("ignores claims held by deleted organizations", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-domain-claim",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
		await db
			.update(tables.organization)
			.set({ status: "deleted" })
			.where(eq(tables.organization.id, OTHER_ORGANIZATION_ID));

		const response = await request("/sso/providers/sso-domain-claim", "PATCH", {
			organizationId: ORGANIZATION_ID,
			domain: "victim.example.org,autojoin.example.org",
		});
		expect(response.status).toBe(200);
	});

	test("ignores unverified claims held by other organizations", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-domain-claim",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
		await db.insert(tables.ssoProvider).values({
			issuer: "https://squatter.example.net",
			domain: "squatted.example.net",
			providerId: "sso-domain-claim-squatter",
			organizationId: OTHER_ORGANIZATION_ID,
			domainVerified: false,
		});

		const response = await request("/sso/providers/sso-domain-claim", "PATCH", {
			organizationId: ORGANIZATION_ID,
			domain: "acme.example.com,squatted.example.net",
		});
		expect(response.status).toBe(200);
	});
	async function accountProviderIds() {
		const rows = await db.query.account.findMany({
			columns: { providerId: true, accountId: true },
		});
		return rows.map((row) => `${row.providerId}:${row.accountId}`).sort();
	}

	test("deleting a connection removes the SAML account links for its slug only", async () => {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-domain-claim",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
		await db.insert(tables.account).values([
			{
				providerId: "sso-domain-claim",
				accountId: "admin@example.com",
				userId: "test-user-id",
			},
			{
				providerId: "sso-domain-claim-other",
				accountId: "admin@example.com",
				userId: "test-user-id",
			},
		]);

		const response = await app.request(
			`/sso/providers/sso-domain-claim?organizationId=${ORGANIZATION_ID}`,
			{ method: "DELETE", headers: { Cookie: token } },
		);
		expect(response.status).toBe(200);

		expect(
			await db.query.ssoProvider.findFirst({
				where: { providerId: { eq: "sso-domain-claim" } },
			}),
		).toBeUndefined();
		expect(await accountProviderIds()).toEqual([
			"credential:test-user-id",
			"sso-domain-claim-other:admin@example.com",
		]);
		const audit = await db.query.auditLog.findFirst({
			where: { action: { eq: "sso_provider.delete" } },
		});
		expect(audit?.metadata).toMatchObject({ removedAccountLinks: 1 });
	});

	test("re-registering a freed slug drops account links left by the old connection", async () => {
		await db.insert(tables.account).values({
			providerId: "sso-domain-claim",
			accountId: "former@acme.example.com",
			userId: "test-user-id",
		});

		expect((await register("acme.example.com")).status).toBe(201);

		expect(await accountProviderIds()).toEqual(["credential:test-user-id"]);
	});

	test.each(["credential", "google", "github", "email-otp", "passkey"])(
		"rejects a reserved account provider id as the slug (%s)",
		async (providerId) => {
			await db.insert(tables.account).values({
				providerId: "google",
				accountId: "google-sub",
				userId: "test-user-id",
			});

			expect((await register("acme.example.com", providerId)).status).toBe(400);

			expect(
				await db.query.ssoProvider.findFirst({
					where: { organizationId: { eq: ORGANIZATION_ID } },
				}),
			).toBeUndefined();
			expect(await accountProviderIds()).toEqual([
				"credential:test-user-id",
				"google:google-sub",
			]);
		},
	);
});

describe("sso provider domain verification", () => {
	let token: string;

	beforeEach(async () => {
		vi.stubEnv("HOSTED", "true");
		resolveTxt.mockReset();
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORGANIZATION_ID,
			name: "SSO Domain Verification Org",
			billingEmail: "verify@example.com",
			plan: "enterprise",
			// Hosted orgs only get the enterprise features they were granted.
			enterpriseFeatures: ["sso"],
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORGANIZATION_ID,
			role: "owner",
		});
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-domain-verify",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	async function request(
		path: string,
		method: "POST" | "PATCH",
		body: unknown,
	) {
		return await app.request(path, {
			method,
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function addDomain() {
		const response = await request(
			"/sso/providers/sso-domain-verify",
			"PATCH",
			{
				organizationId: ORGANIZATION_ID,
				domain: "acme.example.com,new.example.com",
			},
		);
		expect(response.status).toBe(200);
		return (await response.json()) as {
			provider: {
				domain: string;
				domainVerified: boolean;
				pendingDomains: string | null;
				verificationRecords: { name: string; value: string }[];
			};
		};
	}

	function verify() {
		return request("/sso/providers/sso-domain-verify/verify-domain", "POST", {
			organizationId: ORGANIZATION_ID,
		});
	}

	test("keeps an added domain pending until its TXT record is published", async () => {
		const { provider } = await addDomain();
		expect(provider.domain).toBe("acme.example.com");
		expect(provider.domainVerified).toBe(true);
		expect(provider.pendingDomains).toBe("new.example.com");
		expect(provider.verificationRecords).toHaveLength(1);
		expect(provider.verificationRecords[0].name).toBe(
			"_llmgateway-sso.new.example.com",
		);

		resolveTxt.mockRejectedValue(
			Object.assign(new Error("not found"), { code: "ENOTFOUND" }),
		);
		expect((await verify()).status).toBe(400);
		const unchanged = await db.query.ssoProvider.findFirst({
			where: { providerId: { eq: "sso-domain-verify" } },
		});
		expect(unchanged?.domain).toBe("acme.example.com");
		expect(unchanged?.pendingDomains).toBe("new.example.com");

		const record = provider.verificationRecords[0];
		resolveTxt.mockImplementation(async (name) =>
			name === record.name ? [[record.value]] : [],
		);
		const response = await verify();
		expect(response.status).toBe(200);
		const verified = await db.query.ssoProvider.findFirst({
			where: { providerId: { eq: "sso-domain-verify" } },
		});
		expect(verified?.domain).toBe("acme.example.com,new.example.com");
		expect(verified?.domainVerified).toBe(true);
		expect(verified?.pendingDomains).toBeNull();
	});

	test("unverifies a connection whose domains were all replaced", async () => {
		const response = await request(
			"/sso/providers/sso-domain-verify",
			"PATCH",
			{ organizationId: ORGANIZATION_ID, domain: "other.example.com" },
		);
		expect(response.status).toBe(200);
		const row = await db.query.ssoProvider.findFirst({
			where: { providerId: { eq: "sso-domain-verify" } },
		});
		expect(row?.domain).toBe("other.example.com");
		expect(row?.domainVerified).toBe(false);
		expect(row?.domainVerificationToken).toBeTruthy();
	});

	test("rejects verifying an already verified connection", async () => {
		expect((await verify()).status).toBe(409);
	});

	test("registers a new connection unverified with its TXT records", async () => {
		await db
			.delete(tables.ssoProvider)
			.where(eq(tables.ssoProvider.providerId, "sso-domain-verify"));

		const response = await request("/sso/providers", "POST", {
			organizationId: ORGANIZATION_ID,
			providerId: "sso-domain-verify-new",
			providerType: "okta",
			domain: "fresh.example.com",
			entryPoint: "https://acme.okta.com/app/acme/exk1fresh/sso/saml",
			cert: "MIIC",
		});
		expect(response.status).toBe(201);
		const { provider } = (await response.json()) as {
			provider: {
				domainVerified: boolean;
				verificationRecords: { name: string }[];
			};
		};
		expect(provider.domainVerified).toBe(false);
		expect(provider.verificationRecords.map((r) => r.name)).toEqual([
			"_llmgateway-sso.fresh.example.com",
		]);
	});
});

describe("sso connection domains verify SCIM-provisioned members", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORGANIZATION_ID,
			name: "SSO SCIM-first Org",
			billingEmail: "scim-first@example.com",
			plan: "enterprise",
		});
		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: ORGANIZATION_ID,
			role: "owner",
		});
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "acme.example.com",
			providerId: "sso-scim-first",
			organizationId: ORGANIZATION_ID,
			domainVerified: true,
		});
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("adding a domain verifies members without a login method only", async () => {
		await db.insert(tables.user).values([
			{
				id: "scim-first-user",
				email: "jane@new.example.org",
				emailVerified: false,
			},
			{
				id: "password-user",
				email: "sam@new.example.org",
				emailVerified: false,
			},
			{
				id: "off-domain-user",
				email: "lee@elsewhere.example.net",
				emailVerified: false,
			},
		]);
		await db.insert(tables.account).values({
			providerId: "credential",
			accountId: "password-user",
			userId: "password-user",
		});
		await db.insert(tables.userOrganization).values(
			["scim-first-user", "password-user", "off-domain-user"].map((userId) => ({
				userId,
				organizationId: ORGANIZATION_ID,
				role: "developer" as const,
			})),
		);

		const response = await app.request("/sso/providers/sso-scim-first", {
			method: "PATCH",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({
				organizationId: ORGANIZATION_ID,
				domain: "acme.example.com,new.example.org",
			}),
		});
		expect(response.status).toBe(200);

		const users = await db.query.user.findMany({
			where: {
				id: { in: ["scim-first-user", "password-user", "off-domain-user"] },
			},
			columns: { id: true, emailVerified: true },
		});
		expect(
			Object.fromEntries(users.map((u) => [u.id, u.emailVerified])),
		).toEqual({
			"scim-first-user": true,
			"password-user": false,
			"off-domain-user": false,
		});
	});
});
