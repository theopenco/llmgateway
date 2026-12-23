import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db, eq, tables } from "@llmgateway/db";

import {
	CONSUMER_EMAIL_DOMAINS,
	autoJoinByEmailDomain,
	autoJoinSsoProviderOrganization,
	extractEmailDomain,
	isConfigurableDomain,
	normalizeDomain,
} from "./sso-domain.js";

describe("normalizeDomain", () => {
	it("lowercases, trims, and strips a leading @", () => {
		expect(normalizeDomain("  @Acme.COM ")).toBe("acme.com");
		expect(normalizeDomain("Example.io")).toBe("example.io");
		expect(normalizeDomain("acme.com")).toBe("acme.com");
	});
});

describe("extractEmailDomain", () => {
	it("returns the lowercased domain after the last @", () => {
		expect(extractEmailDomain("Jane.Doe@Acme.com")).toBe("acme.com");
		expect(extractEmailDomain("weird@sub@corp.example.com")).toBe(
			"corp.example.com",
		);
	});

	it("returns null for malformed addresses", () => {
		expect(extractEmailDomain("no-at-sign")).toBeNull();
		expect(extractEmailDomain("@leading.com")).toBeNull();
		expect(extractEmailDomain("trailing@")).toBeNull();
		expect(extractEmailDomain("")).toBeNull();
	});
});

describe("autoJoinSsoProviderOrganization", () => {
	const USER_ID = "sso-jit-join-user";
	const ORG_ID = "sso-jit-join-org";
	const EMAIL = "jane@sso-jit-join.example.com";

	async function cleanup() {
		// Sequential child-first deletes to avoid cascade deadlocks.
		const memberships = await db.query.userOrganization.findMany({
			where: { userId: { eq: USER_ID } },
		});
		for (const membership of memberships) {
			await db
				.delete(tables.userProject)
				.where(eq(tables.userProject.userOrganizationId, membership.id));
		}
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, USER_ID));
		await db
			.delete(tables.project)
			.where(eq(tables.project.organizationId, ORG_ID));
		await db
			.delete(tables.auditLog)
			.where(eq(tables.auditLog.organizationId, ORG_ID));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
		await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
	}

	beforeEach(async () => {
		await cleanup();
		await db.insert(tables.user).values({
			id: USER_ID,
			email: EMAIL,
			name: "Jane Doe",
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "SSO Org",
			billingEmail: "owner@sso-jit-join.example.com",
			plan: "enterprise",
		});
		await db.insert(tables.project).values({
			id: `${ORG_ID}-project`,
			name: "Default Project",
			organizationId: ORG_ID,
		});
	});

	afterEach(async () => {
		await cleanup();
	});

	it("joins the provider's organization as developer with default projects", async () => {
		const joined = await autoJoinSsoProviderOrganization({
			userId: USER_ID,
			email: EMAIL,
			name: "Jane Doe",
			organizationId: ORG_ID,
			ssoProviderId: "saml-sso-jit-join",
		});

		expect(joined).toBe(ORG_ID);

		const membership = await db.query.userOrganization.findFirst({
			where: { userId: { eq: USER_ID }, organizationId: { eq: ORG_ID } },
		});
		expect(membership?.role).toBe("developer");

		const projectGrants = await db.query.userProject.findMany({
			where: { userOrganizationId: { eq: membership!.id } },
		});
		expect(projectGrants.map((grant) => grant.projectId)).toEqual([
			`${ORG_ID}-project`,
		]);
	});

	it("is a no-op for existing members", async () => {
		const first = await autoJoinSsoProviderOrganization({
			userId: USER_ID,
			email: EMAIL,
			organizationId: ORG_ID,
			ssoProviderId: "saml-sso-jit-join",
		});
		expect(first).toBe(ORG_ID);

		const second = await autoJoinSsoProviderOrganization({
			userId: USER_ID,
			email: EMAIL,
			organizationId: ORG_ID,
			ssoProviderId: "saml-sso-jit-join",
		});
		expect(second).toBeNull();

		const memberships = await db.query.userOrganization.findMany({
			where: { userId: { eq: USER_ID }, organizationId: { eq: ORG_ID } },
		});
		expect(memberships).toHaveLength(1);
	});

	it("does not join deleted organizations", async () => {
		await db
			.update(tables.organization)
			.set({ status: "deleted" })
			.where(eq(tables.organization.id, ORG_ID));

		const joined = await autoJoinSsoProviderOrganization({
			userId: USER_ID,
			email: EMAIL,
			organizationId: ORG_ID,
			ssoProviderId: "saml-sso-jit-join",
		});

		expect(joined).toBeNull();

		const membership = await db.query.userOrganization.findFirst({
			where: { userId: { eq: USER_ID }, organizationId: { eq: ORG_ID } },
		});
		expect(membership).toBeUndefined();
	});
});

describe("autoJoinByEmailDomain", () => {
	const USER_ID = "sso-domain-join-user";
	const ORG_ID = "sso-domain-join-org";
	const DOMAIN = "sso-domain-join.example.com";
	const EMAIL = `jane@${DOMAIN}`;
	const PROVIDER_ID = "sso-domain-join-saml";

	async function cleanup() {
		const memberships = await db.query.userOrganization.findMany({
			where: { userId: { eq: USER_ID } },
		});
		for (const membership of memberships) {
			await db
				.delete(tables.userProject)
				.where(eq(tables.userProject.userOrganizationId, membership.id));
		}
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, USER_ID));
		await db
			.delete(tables.ssoProvider)
			.where(eq(tables.ssoProvider.providerId, PROVIDER_ID));
		await db
			.delete(tables.auditLog)
			.where(eq(tables.auditLog.organizationId, ORG_ID));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
		await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
	}

	async function seed(verified: boolean) {
		await db.insert(tables.user).values({ id: USER_ID, email: EMAIL });
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Domain Join Org",
			billingEmail: `owner@${DOMAIN}`,
			plan: "enterprise",
			// The hosted service grants only the org's listed features.
			enterpriseFeatures: ["sso"],
			ssoAutoJoinDomain: DOMAIN,
			ssoAutoJoinVerifiedDomain: verified ? DOMAIN : null,
		});
	}

	async function addConnection(domainVerified: boolean) {
		await db.insert(tables.ssoProvider).values({
			issuer: "https://idp.example.com",
			domain: "example.com",
			providerId: PROVIDER_ID,
			organizationId: ORG_ID,
			domainVerified,
		});
	}

	const join = async () =>
		await autoJoinByEmailDomain({
			userId: USER_ID,
			email: EMAIL,
			googleEmail: EMAIL,
		});

	beforeEach(async () => {
		vi.stubEnv("HOSTED", "true");
		await cleanup();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await cleanup();
	});

	it("skips an unproven domain when verification is required", async () => {
		await seed(false);
		expect(await join()).toBeNull();
		const membership = await db.query.userOrganization.findFirst({
			where: { userId: { eq: USER_ID }, organizationId: { eq: ORG_ID } },
		});
		expect(membership).toBeUndefined();
	});

	it("skips a domain only on an unverified SSO connection", async () => {
		await seed(false);
		await addConnection(false);
		expect(await join()).toBeNull();
	});

	it("joins a DNS-proven domain", async () => {
		await seed(true);
		expect(await join()).toBe(ORG_ID);
	});

	it("ignores stored proof for a different domain", async () => {
		await seed(false);
		// e.g. the domain was changed by a release that did not track proof.
		await db
			.update(tables.organization)
			.set({ ssoAutoJoinVerifiedDomain: `old-${DOMAIN}` })
			.where(eq(tables.organization.id, ORG_ID));
		expect(await join()).toBeNull();
	});

	it("joins via a verified SSO connection and stops once it is removed", async () => {
		await seed(false);
		await addConnection(true);
		expect(await join()).toBe(ORG_ID);

		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, USER_ID));
		await db
			.delete(tables.ssoProvider)
			.where(eq(tables.ssoProvider.providerId, PROVIDER_ID));
		expect(await join()).toBeNull();
	});

	it("keeps trusting admins when verification is not required", async () => {
		vi.stubEnv("HOSTED", "false");
		vi.stubEnv("SSO_REQUIRE_DOMAIN_VERIFICATION", "");
		await seed(false);
		expect(await join()).toBe(ORG_ID);
	});
});

describe("isConfigurableDomain", () => {
	it("accepts well-formed corporate domains", () => {
		expect(isConfigurableDomain("acme.com")).toBe(true);
		expect(isConfigurableDomain("mail.corp.example.io")).toBe(true);
	});

	it("rejects consumer email providers", () => {
		for (const consumer of CONSUMER_EMAIL_DOMAINS) {
			expect(isConfigurableDomain(consumer)).toBe(false);
		}
	});

	it("rejects public suffixes", () => {
		expect(isConfigurableDomain("co.uk")).toBe(false);
		expect(isConfigurableDomain("github.io")).toBe(false);
		expect(isConfigurableDomain("acme.co.uk")).toBe(true);
	});

	it("rejects malformed domains", () => {
		expect(isConfigurableDomain("acme")).toBe(false);
		expect(isConfigurableDomain("acme.")).toBe(false);
		expect(isConfigurableDomain("@acme.com")).toBe(false);
		expect(isConfigurableDomain("")).toBe(false);
	});
});
