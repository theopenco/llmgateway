import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import * as creditChanges from "@/lib/credit-changes.js";
import {
	aggregateLogsForTesting,
	createTestUser,
	deleteAll,
} from "@/testing.js";
import { serializeOrganization } from "@/utils/serialize-organization.js";

import {
	redisClient,
	swrWrap,
	waitForSwrMirrorWrites,
	publishCreditChanges,
} from "@llmgateway/cache";
import {
	cdb,
	db,
	eq,
	getTableName,
	organizationCacheTag,
	tables,
} from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { randomInt } from "@llmgateway/shared/random";

const { resolveTxt } = vi.hoisted(() => ({
	resolveTxt: vi.fn<(name: string) => Promise<string[][]>>(),
}));

vi.mock("node:dns/promises", () => ({
	Resolver: class {
		public resolveTxt = resolveTxt;
	},
}));

const internalOrganizationFields = [
	// Served by GET /sso/auto-join-domain as the effective `trusted` state.
	"ssoAutoJoinVerifiedDomain",
	"stripeCustomerId",
	"stripeSubscriptionId",
	"subscriptionCancelled",
	"paymentFailureCount",
	"lastPaymentFailureAt",
	"paymentFailureStartedAt",
	"subscriptionPaymentStatus",
	"trustTierOverride",
	"contentFilterTierOverride",
	"contentFilterLogOnly",
	"contentFilterExempt",
	"providerAccessRestriction",
	"devPlanStripeSubscriptionId",
	"devPlanCancelled",
	"devPlanPendingTier",
	"devPlanCardFingerprint",
	"devPlanTierChangeClaimedAt",
	"chatPlanStripeSubscriptionId",
	"chatPlanCancelled",
	"chatPlanCardFingerprint",
	"lastTopUpAmount",
	"endUserMarginBalance",
	"stripeConnectAccountId",
	"stripeConnectOnboarded",
	"safetyIdentifier",
	"riskFlagged",
	"referralUnlocked",
	"bloodGatewayEnabled",
	"legalHoldUntil",
	// Served by GET /orgs/{id}/compliance-alerts.
	"complianceAlertSettings",
	// Served by GET /orgs/{id}/credit-alerts.
	"creditAlertRecipients",
	// GET /orgs returns the effective list instead.
	"enterpriseFeatures",
];

async function expectPublicOrganization(
	organization: { id: string },
	listed = false,
) {
	const stored = await db.query.organization.findFirst({
		where: { id: { eq: organization.id } },
	});
	expect(stored).toBeDefined();
	const publicFields = Object.fromEntries(
		Object.entries(stored!).filter(
			([field]) => !internalOrganizationFields.includes(field),
		),
	);
	const expected = JSON.parse(JSON.stringify(publicFields)) as Record<
		string,
		unknown
	>;
	if (listed) {
		expected.role = "owner";
		expected.enterpriseAccess = false;
		expected.enterpriseFeatures = [];
	}
	expect(organization).toEqual(expected);
}

describe("organization route", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();

		await db.insert(tables.organization).values({
			id: "test-org-id",
			name: "Test Organization",
			billingEmail: "test@example.com",
			autoTopUpEnabled: false,
			autoTopUpThreshold: "10",
			autoTopUpAmount: "10",
		});

		await db.insert(tables.userOrganization).values({
			userId: "test-user-id",
			organizationId: "test-org-id",
			role: "owner",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("credit changes still check access and the balance version when Redis cannot subscribe", async () => {
		const request = (since: string) =>
			app.request(
				`/orgs/test-org-id/credit-changes?since=${encodeURIComponent(since)}`,
				{ headers: { Cookie: token } },
			);
		const org = await db.query.organization.findFirst({
			where: { id: "test-org-id" },
		});
		const since = org!.updatedAt.toISOString();
		const failed = vi
			.spyOn(creditChanges, "watchCreditChanges")
			.mockRejectedValue(new Error("subscription unavailable"));
		try {
			const current = await request(since);
			expect(current.status).toBe(200);
			expect(await current.json()).toEqual({ changed: false, polling: true });
			await db
				.update(tables.organization)
				.set({ credits: "1.25" })
				.where(eq(tables.organization.id, "test-org-id"));
			const changed = await request(since);
			expect(changed.status).toBe(200);
			expect(await changed.json()).toMatchObject({ changed: true });
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"));
			expect((await request(since)).status).toBe(403);
		} finally {
			failed.mockRestore();
		}
	});

	test("credit watchers only wake for their own organization and stop on abort", async () => {
		const { watchCreditChanges } = creditChanges;
		const request = new AbortController();
		const first = await watchCreditChanges("test-org-id", request.signal);
		const second = await watchCreditChanges("test-org-id", request.signal);
		const other = await watchCreditChanges("another-org-id", request.signal);
		try {
			await publishCreditChanges(["test-org-id"]);
			expect(await first.changed).toBe(true);
			expect(await second.changed).toBe(true);
			request.abort();
			expect(await other.changed).toBe(false);
		} finally {
			first.close();
			second.close();
			other.close();
		}
	});

	test("credit changes require an admin of the current organization", async () => {
		const path =
			"/orgs/test-org-id/credit-changes?since=2020-01-01T00:00:00.000Z";
		const headers = { Cookie: token };
		expect((await app.request(path)).status).toBe(401);
		expect(
			(await app.request(path.replace("test-org-id", "other-org"), { headers }))
				.status,
		).toBe(403);
		const missed = await app.request(path, { headers });
		expect(missed.status).toBe(200);
		expect(await missed.json()).toEqual({ changed: true });
		expect(missed.headers.get("Cache-Control")).toContain("no-store");
		await db
			.update(tables.userOrganization)
			.set({ role: "developer" })
			.where(eq(tables.userOrganization.organizationId, "test-org-id"));
		expect((await app.request(path, { headers })).status).toBe(403);
	});

	test.each([
		{ method: "GET", path: "/orgs", body: undefined },
		{ method: "POST", path: "/orgs", body: { name: "New Organization" } },
		{
			method: "PATCH",
			path: "/orgs/test-org-id",
			body: { name: "Updated Organization" },
		},
		{ method: "PATCH", path: "/orgs/test-org-id", body: {} },
	])(
		"$method $path returns only public organization fields ($body)",
		async ({ method, path, body }) => {
			const date = new Date("2026-01-01T00:00:00Z");
			await db
				.update(tables.organization)
				.set({
					riskFlagged: true,
					trustTierOverride: 2,
					stripeConnectAccountId: "test-connect-account",
					stripeConnectOnboarded: true,
					devPlanCardFingerprint: "test-card-fingerprint",
					planStartedAt: date,
					planExpiresAt: date,
					trialStartDate: date,
					trialEndDate: date,
					devPlanPremiumWeekStart: date,
					devPlanDayStart: date,
					devPlanBillingCycleStart: date,
					devPlanExpiresAt: date,
					chatPlanBillingCycleStart: date,
					chatPlanExpiresAt: date,
				})
				.where(eq(tables.organization.id, "test-org-id"));

			const response = await app.request(path, {
				method,
				headers: { "Content-Type": "application/json", Cookie: token },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			expect(response.status).toBe(200);
			const result = (await response.json()) as {
				organizations: Array<{ id: string }>;
				organization: { id: string };
			};
			if (method === "GET") {
				expect(result.organizations.map((org) => org.id)).toContain(
					"test-org-id",
				);
				for (const org of result.organizations) {
					await expectPublicOrganization(org, true);
				}
			} else {
				await expectPublicOrganization(result.organization);
			}
		},
	);

	test("organization serialization ignores unknown row fields", async () => {
		const stored = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		const extended = { ...stored!, futureInternalField: "internal" };
		expect(serializeOrganization(extended, "owner")).not.toHaveProperty(
			"futureInternalField",
		);
	});

	test.each(["developer", "project_admin"] as const)(
		"GET /orgs omits billing fields for %s memberships",
		async (role) => {
			await db
				.update(tables.userOrganization)
				.set({ role })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"));
			await db.insert(tables.organization).values({
				id: "owned-org-id",
				name: "Owned Organization",
				billingEmail: "admin@example.com",
			});
			await db.insert(tables.userOrganization).values({
				userId: "test-user-id",
				organizationId: "owned-org-id",
				role: "owner",
			});
			const response = await app.request(
				"/orgs?includeChat=true&includePersonal=true",
				{ headers: { Cookie: token } },
			);
			expect(response.status).toBe(200);
			const { organizations } = (await response.json()) as {
				organizations: Record<string, unknown>[];
			};
			const memberOrg = organizations.find((org) => org.id === "test-org-id");
			expect(memberOrg).toMatchObject({
				id: "test-org-id",
				name: "Test Organization",
				role,
				plan: "free",
			});
			for (const field of [
				"credits",
				"billingEmail",
				"billingCompany",
				"billingAddress",
				"billingTaxId",
				"billingNotes",
				"autoTopUpEnabled",
				"autoTopUpThreshold",
				"autoTopUpAmount",
				"referralEarnings",
				"referralBonusEnabled",
				"referralBonusPercent",
				"devPlanCycle",
				"devPlanCreditsUsed",
				"devPlanCreditsLimit",
				"devPlanPremiumCreditsUsed",
				"devPlanPremiumWeekStart",
				"devPlanDailyCreditsUsed",
				"devPlanDayStart",
				"devPlanResetPassesLite",
				"devPlanResetPassesPro",
				"devPlanResetPassesMax",
				"devPlanIncludedResetPassesUsed",
				"devPlanBillingCycleStart",
				"devPlanPaygEnabled",
				"devPlanBillingOverride",
				"chatPlanCycle",
				"chatPlanCreditsUsed",
				"chatPlanCreditsLimit",
				"chatPlanBillingCycleStart",
			]) {
				expect(memberOrg).not.toHaveProperty(field);
			}
			expect(
				organizations.find((org) => org.id === "owned-org-id"),
			).toHaveProperty("credits");
			expect(
				organizations.find((org) => org.id === "owned-org-id"),
			).toMatchObject({ role: "owner", billingEmail: "admin@example.com" });
		},
	);

	test("PATCH /orgs/{id} logs enabling auto top-up in audit log", async () => {
		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				autoTopUpEnabled: true,
			}),
		});

		expect(response.status).toBe(200);

		const auditLogs = await db.query.auditLog.findMany({
			where: {
				organizationId: {
					eq: "test-org-id",
				},
				action: {
					eq: "payment.auto_topup.update",
				},
			},
		});

		expect(auditLogs).toHaveLength(1);
		expect(auditLogs[0]?.userId).toBe("test-user-id");
		expect(auditLogs[0]?.resourceId).toBe("test-org-id");
		expect(auditLogs[0]?.metadata).toMatchObject({
			changes: {
				autoTopUpEnabled: {
					old: false,
					new: true,
				},
			},
		});
	});

	test("GET /orgs returns effective Enterprise access", async () => {
		const response = await app.request("/orgs", {
			headers: { Cookie: token },
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.organizations[0].enterpriseAccess).toBe(false);

		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "test-org-id"));
		const enterpriseResponse = await app.request("/orgs", {
			headers: { Cookie: token },
		});
		const enterpriseBody = await enterpriseResponse.json();
		const enterpriseOrganization = enterpriseBody.organizations.find(
			(organization: { id: string }) => organization.id === "test-org-id",
		);
		expect(enterpriseOrganization?.enterpriseAccess).toBe(true);
	});

	test("enterprise features follow the stored list on the hosted service", async () => {
		vi.stubEnv("HOSTED", "true");
		await db
			.update(tables.organization)
			.set({ plan: "enterprise", enterpriseFeatures: ["sso"] })
			.where(eq(tables.organization.id, "test-org-id"));

		const listResponse = await app.request("/orgs", {
			headers: { Cookie: token },
		});
		const listBody = await listResponse.json();
		const listed = listBody.organizations.find(
			(organization: { id: string }) => organization.id === "test-org-id",
		);
		expect(listed?.enterpriseAccess).toBe(true);
		expect(listed?.enterpriseFeatures).toEqual(["sso"]);

		const denied = await app.request("/audit-logs/test-org-id", {
			headers: { Cookie: token },
		});
		expect(denied.status).toBe(403);

		await db
			.update(tables.organization)
			.set({ enterpriseFeatures: ["sso", "audit_logs"] })
			.where(eq(tables.organization.id, "test-org-id"));
		const allowed = await app.request("/audit-logs/test-org-id", {
			headers: { Cookie: token },
		});
		expect(allowed.status).toBe(200);

		vi.stubEnv("HOSTED", "false");
		await db
			.update(tables.organization)
			.set({ enterpriseFeatures: null })
			.where(eq(tables.organization.id, "test-org-id"));
		const selfHosted = await app.request("/audit-logs/test-org-id", {
			headers: { Cookie: token },
		});
		expect(selfHosted.status).toBe(200);
	});

	test("GET /orgs creates a dashboard org for DevPass-only users", async () => {
		await deleteAll();

		const codeUrl = process.env.CODE_URL ?? "http://localhost:3004";
		const email = `test-devpass-orgs-${Date.now()}@example.com`;
		const password = "Password123!";

		const signUpResponse = await app.request("/auth/sign-up/email", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: codeUrl,
				"X-Forwarded-For": `192.168.32.${randomInt(0, 255)}`,
			},
			body: JSON.stringify({ email, password, name: "Dev User" }),
		});

		expect(signUpResponse.status).toBe(200);

		const cookie = signUpResponse.headers.get("set-cookie");
		expect(cookie).not.toBeNull();

		const beforeOrganizations = await db.query.userOrganization.findMany({
			with: {
				organization: true,
			},
		});

		expect(beforeOrganizations).toHaveLength(1);
		expect(beforeOrganizations[0]?.organization?.kind).toBe("devpass");

		const response = await app.request("/orgs", {
			headers: {
				Cookie: cookie!,
			},
		});

		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			organizations: Array<{
				id: string;
				name: string;
				kind: "default" | "chat" | "devpass";
			}>;
		};

		expect(body.organizations).toHaveLength(1);
		expect(body.organizations[0]?.name).toBe("Default Organization");
		expect(body.organizations[0]?.kind).toBe("default");
		await expectPublicOrganization(body.organizations[0]!, true);

		const afterOrganizations = await db.query.userOrganization.findMany({
			with: {
				organization: true,
			},
		});

		expect(afterOrganizations).toHaveLength(2);
		expect(
			afterOrganizations.some((uo) => uo.organization?.kind === "devpass"),
		).toBe(true);
		expect(
			afterOrganizations.some(
				(uo) => uo.organization?.name === "Default Organization",
			),
		).toBe(true);
	});

	test("PATCH /orgs/{id} with an empty body is a no-op", async () => {
		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			organization: { id: string; name: string };
		};
		expect(body.organization.id).toBe("test-org-id");
		expect(body.organization.name).toBe("Test Organization");
	});

	test("DevPass organizations can require no API training", async () => {
		await db
			.update(tables.organization)
			.set({ kind: "devpass" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					blockApiTraining: true,
				},
			}),
		});

		expect(response.status).toBe(200);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.providerCompliancePolicy,
		).toEqual({ enabled: true, blockApiTraining: true });
	});

	test("compliance updates invalidate the gateway organization cache", async () => {
		await redisClient.flushdb();
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "test-org-id"));
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.organizationId, "test-org-id"));

		const organizationTableName = getTableName(tables.organization);
		const readGatewayPolicy = async () =>
			await swrWrap("org:test-org-id", [organizationTableName], async () => {
				const organizations = await cdb
					.select()
					.from(tables.organization)
					.where(eq(tables.organization.id, "test-org-id"))
					.limit(1)
					.$withCache({
						tag: organizationCacheTag("test-org-id"),
						autoInvalidate: true,
					});
				return organizations[0]?.providerCompliancePolicy;
			});

		expect(await readGatewayPolicy()).toBeNull();
		await waitForSwrMirrorWrites();

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					allowedProviders: ["openai"],
				},
			}),
		});

		expect(response.status).toBe(200);
		expect(await readGatewayPolicy()).toEqual({
			enabled: true,
			allowedProviders: ["openai"],
		});
	});

	test("compliance policies keep model refs that left the catalogue", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "test-org-id"));
		const policy = {
			enabled: true,
			blockApiTraining: true,
			blockedModels: ["gpt-4o-mini", "airside-only-model"],
		};

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: { "Content-Type": "application/json", Cookie: token },
			body: JSON.stringify({ providerCompliancePolicy: policy }),
		});

		expect(response.status).toBe(200);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.providerCompliancePolicy,
		).toEqual(policy);
	});

	test("compliance countries include active Airside carrier headquarters", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise" })
			.where(eq(tables.organization.id, "test-org-id"));
		const patchCountries = async () =>
			await app.request("/orgs/test-org-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({
					providerCompliancePolicy: { enabled: true, allowedCountries: ["LU"] },
				}),
			});

		expect((await patchCountries()).status).toBe(400);

		await db
			.insert(tables.providerCompany)
			.values({ id: "country-carrier-company", name: "Country Carrier" });
		await cdb.insert(tables.providerClaim).values({
			providerCompanyId: "country-carrier-company",
			providerId: "country-carrier",
			kind: "custom",
			matchedDomain: "example.com",
			status: "active",
			customBaseUrl: "https://api.example.com",
			headquarters: "LU",
		});

		expect((await patchCountries()).status).toBe(200);
	});

	test("non-enterprise orgs can clear a leftover compliance policy but not enable one", async () => {
		// The gateway enforces enabled policies fail-closed regardless of plan,
		// so a downgraded org must still be able to turn its policy off.
		await db
			.update(tables.organization)
			.set({
				plan: "free",
				providerCompliancePolicy: { enabled: true, requireSoc2: true },
			})
			.where(eq(tables.organization.id, "test-org-id"));

		const enableResponse = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: { enabled: true, requireGdpr: true },
			}),
		});
		expect(enableResponse.status).toBe(403);

		const clearResponse = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ providerCompliancePolicy: null }),
		});
		expect(clearResponse.status).toBe(200);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.providerCompliancePolicy,
		).toBeNull();
	});

	test("DevPass organizations reject other compliance settings even on an enterprise plan", async () => {
		// devpass orgs are limited to blockApiTraining at write time regardless
		// of plan; fuller policies never enter through this route.
		await db
			.update(tables.organization)
			.set({ kind: "devpass", plan: "enterprise" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					blockApiTraining: true,
					allowedProviders: ["openai"],
				},
			}),
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: true,
			message: expect.stringContaining("allowedProviders"),
		});
	});

	test("DevPass organizations reject other compliance settings", async () => {
		await db
			.update(tables.organization)
			.set({ kind: "devpass" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					requireGdpr: true,
				},
			}),
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: true,
			message: expect.stringContaining("requireGdpr"),
		});
	});

	test("ZDR cannot be enabled while payload retention is active", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise", retentionLevel: "retain" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("requires Metadata Only"),
		});
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(organization?.retentionLevel).toBe("retain");
		expect(organization?.providerCompliancePolicy?.enabled).not.toBe(true);
	});

	test("ZDR can be enabled when payload retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise", retentionLevel: "none" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			}),
		});

		expect(response.status).toBe(200);
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(organization?.retentionLevel).toBe("none");
		expect(organization?.providerCompliancePolicy).toEqual({
			enabled: true,
			zeroDataRetention: true,
		});
	});

	test("legacy no prompt logging remains compatible with payload retention", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise", retentionLevel: "retain" })
			.where(eq(tables.organization.id, "test-org-id"));
		await db.insert(tables.project).values({
			id: "test-project-id",
			name: "Cached Project",
			organizationId: "test-org-id",
			cachingEnabled: true,
		});

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					blockPromptLogging: true,
				},
			}),
		});

		expect(response.status).toBe(200);
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(organization?.retentionLevel).toBe("retain");
		expect(organization?.providerCompliancePolicy).toEqual({
			enabled: true,
			blockPromptLogging: true,
		});
		expect(
			(
				await db.query.project.findFirst({
					where: { id: { eq: "test-project-id" } },
				})
			)?.cachingEnabled,
		).toBe(true);
	});

	test("ZDR cannot be enabled while a project cache is active", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "enterprise", retentionLevel: "none" })
			.where(eq(tables.organization.id, "test-org-id"));
		await db.insert(tables.project).values({
			id: "cached-project-id",
			name: "Cached Project",
			organizationId: "test-org-id",
			cachingEnabled: true,
		});

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("response caching"),
		});
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.providerCompliancePolicy?.enabled,
		).not.toBe(true);
	});

	test("downgraded organizations cannot re-enable payload retention", async () => {
		await db
			.update(tables.organization)
			.set({
				plan: "pro",
				retentionLevel: "none",
				providerCompliancePolicy: {
					enabled: true,
					zeroDataRetention: true,
				},
			})
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "retain" }),
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("Enterprise"),
		});
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.retentionLevel,
		).toBe("none");
	});

	test("free organizations cannot enable payload retention", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "free", retentionLevel: "none" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "retain" }),
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("requires an Enterprise plan"),
		});
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.retentionLevel,
		).toBe("none");
	});

	test("a kept retention setting cannot be re-saved once it was switched off", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "free", retentionLevel: "retain" })
			.where(eq(tables.organization.id, "test-org-id"));

		// Simulate the transition worker (or another owner) switching the
		// organization to Metadata Only between the gate read and the write.
		const originalUpdate = cdb.update.bind(cdb);
		const updateSpy = vi.spyOn(cdb, "update").mockImplementationOnce(((
			...args: Parameters<typeof cdb.update>
		) => {
			updateSpy.mockRestore();
			const builder = originalUpdate(...args);
			const originalSet = builder.set.bind(builder);
			builder.set = ((...setArgs: Parameters<typeof builder.set>) => {
				const query = originalSet(...setArgs);
				const originalWhere = query.where.bind(query);
				query.where = ((...whereArgs: Parameters<typeof query.where>) => {
					const filtered = originalWhere(...whereArgs);
					const originalReturning = filtered.returning.bind(filtered);
					filtered.returning = (async () => {
						await db
							.update(tables.organization)
							.set({ retentionLevel: "none" })
							.where(eq(tables.organization.id, "test-org-id"));
						return await originalReturning();
					}) as typeof filtered.returning;
					return filtered;
				}) as typeof query.where;
				return query;
			}) as typeof builder.set;
			return builder;
		}) as typeof cdb.update);

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "retain" }),
		});

		expect(response.status).toBe(409);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.retentionLevel,
		).toBe("none");
	});

	test("free organizations can turn off retention kept from a paid plan", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "free", retentionLevel: "retain" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "none" }),
		});

		expect(response.status).toBe(200);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.retentionLevel,
		).toBe("none");
	});

	test("legacy pro organizations cannot enable payload retention", async () => {
		await db
			.update(tables.organization)
			.set({ plan: "pro", retentionLevel: "none" })
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "retain" }),
		});

		expect(response.status).toBe(403);
		expect(
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.retentionLevel,
		).toBe("none");
	});

	test("payload retention can be enabled alongside a stored non-ZDR policy", async () => {
		await db
			.update(tables.organization)
			.set({
				plan: "enterprise",
				retentionLevel: "none",
				providerCompliancePolicy: { enabled: true, requireSoc2: true },
			})
			.where(eq(tables.organization.id, "test-org-id"));

		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({ retentionLevel: "retain" }),
		});

		expect(response.status).toBe(200);
		const organization = await db.query.organization.findFirst({
			where: { id: { eq: "test-org-id" } },
		});
		expect(organization?.retentionLevel).toBe("retain");
		expect(organization?.providerCompliancePolicy).toEqual({
			enabled: true,
			requireSoc2: true,
		});
	});

	test("PATCH /orgs/{id} logs top-up setting changes separately from organization updates", async () => {
		const response = await app.request("/orgs/test-org-id", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Cookie: token,
			},
			body: JSON.stringify({
				name: "Renamed Organization",
				autoTopUpThreshold: 25,
				autoTopUpAmount: 50,
			}),
		});

		expect(response.status).toBe(200);

		const orgAuditLogs = await db.query.auditLog.findMany({
			where: {
				organizationId: {
					eq: "test-org-id",
				},
				action: {
					eq: "organization.update",
				},
			},
		});
		expect(orgAuditLogs).toHaveLength(1);
		expect(orgAuditLogs[0]?.metadata).toMatchObject({
			changes: {
				name: {
					old: "Test Organization",
					new: "Renamed Organization",
				},
			},
		});

		const autoTopUpAuditLogs = await db.query.auditLog.findMany({
			where: {
				organizationId: {
					eq: "test-org-id",
				},
				action: {
					eq: "payment.auto_topup.update",
				},
			},
		});
		expect(autoTopUpAuditLogs).toHaveLength(1);
		expect(autoTopUpAuditLogs[0]?.metadata).toMatchObject({
			changes: {
				autoTopUpThreshold: {
					old: "10",
					new: "25",
				},
				autoTopUpAmount: {
					old: "10",
					new: "50",
				},
			},
		});
	});

	test("GET /orgs/{id}/credits-runway only counts spend that drains credits", async () => {
		await db
			.update(tables.organization)
			.set({ credits: "77" })
			.where(eq(tables.organization.id, "test-org-id"));

		await db.insert(tables.project).values({
			id: "runway-project-id",
			name: "Runway Project",
			organizationId: "test-org-id",
		});
		await db.insert(tables.apiKey).values({
			id: "runway-api-key-id",
			...hashApiKeyForStorage("runway-token"),
			projectId: "runway-project-id",
			description: "Runway Key",
			createdBy: "test-user-id",
		});

		const now = new Date();
		const baseLog = {
			createdAt: now,
			updatedAt: now,
			organizationId: "test-org-id",
			projectId: "runway-project-id",
			apiKeyId: "runway-api-key-id",
			duration: 100,
			requestedModel: "gpt-4",
			requestedProvider: "openai",
			usedModel: "gpt-4",
			usedProvider: "openai",
			responseSize: 100,
			promptTokens: "10",
			completionTokens: "10",
			totalTokens: "20",
			messages: JSON.stringify([{ role: "user", content: "hi" }]),
			mode: "hybrid",
		} as const;
		await db.insert(tables.log).values([
			{
				...baseLog,
				id: "runway-log-credits",
				requestId: "runway-log-credits",
				usedMode: "credits",
				cost: 7,
			},
			{
				// BYOK request: its provider cost never drains credits, only its
				// data-storage cost does.
				...baseLog,
				id: "runway-log-byok",
				requestId: "runway-log-byok",
				usedMode: "api-keys",
				cost: 700,
				dataStorageCost: "0.7",
			},
		]);
		await aggregateLogsForTesting();

		const response = await app.request("/orgs/test-org-id/credits-runway", {
			headers: { Cookie: token },
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			avgDailySpend7d: number;
			runwayDays: number | null;
			balance: number;
		};

		// (7 credits + 0.7 BYOK storage) / 7 days = 1.1 — NOT (7 + 700 + 0.7) / 7.
		expect(body.avgDailySpend7d).toBeCloseTo(1.1, 2);
		expect(body.balance).toBe(77);
		// 77 / 1.1 = 70 days, capped to 31 ("30+").
		expect(body.runwayDays).toBe(31);
	});
	describe("auto routing configuration", () => {
		async function patchSmartRouting(body: unknown) {
			return await app.request("/orgs/test-org-id", {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Cookie: token,
				},
				body: JSON.stringify({ smartRoutingConfig: body }),
			});
		}

		async function storedConfig() {
			return (
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
				})
			)?.smartRoutingConfig;
		}

		beforeEach(async () => {
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));
		});

		test("stores a valid configuration", async () => {
			const response = await patchSmartRouting({
				classifier: "jev",
				models: ["gpt-4o-mini", "gpt-4o"],
			});

			expect(response.status).toBe(200);
			expect(await storedConfig()).toEqual({
				classifier: "jev",
				models: ["gpt-4o-mini", "gpt-4o"],
			});
		});

		test("collapses duplicate references to the same model", async () => {
			const response = await patchSmartRouting({
				classifier: "none",
				models: ["gpt-4o-mini", "gpt-4o-mini"],
			});

			expect(response.status).toBe(200);
			expect(await storedConfig()).toEqual({
				classifier: "none",
				models: ["gpt-4o-mini"],
			});
		});

		test("rejects unknown models, empty and oversized lists", async () => {
			expect(
				(await patchSmartRouting({ classifier: "none", models: ["nope-9000"] }))
					.status,
			).toBe(400);
			expect(
				(await patchSmartRouting({ classifier: "none", models: [] })).status,
			).toBe(400);
			expect(
				(
					await patchSmartRouting({
						classifier: "none",
						models: Array.from({ length: 31 }, () => "gpt-4o-mini"),
					})
				).status,
			).toBe(400);
			expect(
				(
					await patchSmartRouting({
						classifier: "nope",
						models: ["gpt-4o-mini"],
					})
				).status,
			).toBe(400);
		});

		test("rejects a model that cannot emit text", async () => {
			// Audio/image-only models fail upstream on /v1/chat/completions, so they
			// are never valid smart-routing candidates.
			const response = await patchSmartRouting({
				classifier: "none",
				models: ["tts-1"],
			});
			expect(response.status).toBe(400);
		});

		test("a pay-as-you-go organization can configure it", async () => {
			await db
				.update(tables.organization)
				.set({ plan: "free" })
				.where(eq(tables.organization.id, "test-org-id"));

			expect(
				(await patchSmartRouting({ classifier: "none", models: ["gpt-4o"] }))
					.status,
			).toBe(200);
		});

		test("rejects DevPass organizations, but still lets them clear", async () => {
			// Through the cached client: a plain write leaves the cached
			// organization row saying "devpass" for every later test in this file.
			await cdb
				.update(tables.organization)
				.set({
					kind: "devpass",
					smartRoutingConfig: { classifier: "none", models: ["gpt-4o-mini"] },
				})
				.where(eq(tables.organization.id, "test-org-id"));

			expect(
				(await patchSmartRouting({ classifier: "none", models: ["gpt-4o"] }))
					.status,
			).toBe(403);
			expect((await patchSmartRouting(null)).status).toBe(200);
			expect(await storedConfig()).toBeNull();

			await cdb
				.update(tables.organization)
				.set({ kind: "default" })
				.where(eq(tables.organization.id, "test-org-id"));
		});

		test("rejects a member who is not an organization admin", async () => {
			await db
				.update(tables.userOrganization)
				.set({ role: "developer" })
				.where(eq(tables.userOrganization.organizationId, "test-org-id"));

			const response = await patchSmartRouting({
				classifier: "none",
				models: ["gpt-4o-mini"],
			});
			expect(response.status).toBe(403);
		});
	});

	describe("SSO auto-join domain", () => {
		const OTHER_ORG_ID = "auto-join-claim-other-org";

		beforeEach(async () => {
			await db
				.update(tables.organization)
				.set({ plan: "enterprise" })
				.where(eq(tables.organization.id, "test-org-id"));
			await db.insert(tables.organization).values({
				id: OTHER_ORG_ID,
				name: "Other Auto-Join Org",
				billingEmail: "other-auto-join@example.com",
				plan: "enterprise",
			});
			await db.insert(tables.ssoProvider).values({
				issuer: "https://idp.example.org",
				domain: "victim.example.org",
				providerId: "auto-join-claim-other",
				organizationId: OTHER_ORG_ID,
				enforced: true,
				domainVerified: true,
			});
		});

		const patchAutoJoin = async (ssoAutoJoinDomain: string) =>
			await app.request("/orgs/test-org-id", {
				method: "PATCH",
				headers: { "Content-Type": "application/json", Cookie: token },
				body: JSON.stringify({ ssoAutoJoinDomain }),
			});

		const storedAutoJoinDomain = async () =>
			(
				await db.query.organization.findFirst({
					where: { id: { eq: "test-org-id" } },
					columns: { ssoAutoJoinDomain: true },
				})
			)?.ssoAutoJoinDomain;

		test.each(["victim.example.org", "example.org", "eu.victim.example.org"])(
			"rejects a domain overlapping another organization's SSO domain (%s)",
			async (domain) => {
				expect((await patchAutoJoin(domain)).status).toBe(409);
				expect(await storedAutoJoinDomain()).toBeNull();
			},
		);

		test.each(["co.uk", "github.io"])(
			"rejects a public suffix (%s)",
			async (domain) => {
				expect((await patchAutoJoin(domain)).status).toBe(400);
			},
		);

		test("accepts a claim held only by a deleted organization", async () => {
			await db
				.update(tables.organization)
				.set({ status: "deleted" })
				.where(eq(tables.organization.id, OTHER_ORG_ID));

			expect((await patchAutoJoin("victim.example.org")).status).toBe(200);
			expect(await storedAutoJoinDomain()).toBe("victim.example.org");
		});

		test("accepts an unrelated corporate domain", async () => {
			expect((await patchAutoJoin("acme.example.com")).status).toBe(200);
			expect(await storedAutoJoinDomain()).toBe("acme.example.com");
		});

		describe("when domain verification is required", () => {
			const storedVerified = async () =>
				(
					await db.query.organization.findFirst({
						where: { id: { eq: "test-org-id" } },
						columns: { ssoAutoJoinVerifiedDomain: true },
					})
				)?.ssoAutoJoinVerifiedDomain;

			beforeEach(async () => {
				vi.stubEnv("HOSTED", "true");
				// The hosted service grants only the org's listed features.
				await db
					.update(tables.organization)
					.set({ enterpriseFeatures: ["sso"] })
					.where(eq(tables.organization.id, "test-org-id"));
				resolveTxt.mockReset();
				resolveTxt.mockRejectedValue(
					Object.assign(new Error("not found"), { code: "ENOTFOUND" }),
				);
			});

			afterEach(() => {
				vi.unstubAllEnvs();
			});

			test("rejects a domain the organization has not proven", async () => {
				const response = await patchAutoJoin("acme.example.com");
				expect(response.status).toBe(400);
				expect(await response.text()).toContain(
					"_llmgateway-sso.acme.example.com",
				);
				expect(await storedAutoJoinDomain()).toBeNull();
			});

			test("rejects a domain only on an unverified own connection", async () => {
				await db.insert(tables.ssoProvider).values({
					issuer: "https://idp.acme.example.com",
					domain: "acme.example.com",
					providerId: "auto-join-own-unverified",
					organizationId: "test-org-id",
					domainVerified: false,
				});
				expect((await patchAutoJoin("acme.example.com")).status).toBe(400);
				expect(await storedAutoJoinDomain()).toBeNull();
			});

			test("accepts a domain proven by the organization's TXT record", async () => {
				const status = await app.request(
					"/sso/auto-join-domain?organizationId=test-org-id",
					{ headers: { Cookie: token } },
				);
				expect(status.status).toBe(200);
				const { recordNamePrefix, recordValue, trusted } =
					(await status.json()) as {
						recordNamePrefix: string;
						recordValue: string;
						trusted: boolean;
					};
				expect(trusted).toBe(false);
				resolveTxt.mockImplementation(async (name) =>
					name === `${recordNamePrefix}.acme.example.com`
						? [[recordValue]]
						: [],
				);

				expect((await patchAutoJoin("acme.example.com")).status).toBe(200);
				expect(await storedAutoJoinDomain()).toBe("acme.example.com");
				expect(await storedVerified()).toBe("acme.example.com");
			});

			test("does not carry stored proof over to a different domain", async () => {
				await db
					.update(tables.organization)
					.set({
						ssoAutoJoinDomain: "acme.example.com",
						ssoAutoJoinVerifiedDomain: "acme.example.com",
					})
					.where(eq(tables.organization.id, "test-org-id"));

				expect((await patchAutoJoin("acme.example.com")).status).toBe(200);
				expect((await patchAutoJoin("other.example.com")).status).toBe(400);
				expect(await storedAutoJoinDomain()).toBe("acme.example.com");
			});

			test("rejects another organization's TXT token", async () => {
				resolveTxt.mockResolvedValue([
					["llmgateway-sso-verification=someone-elses-token"],
				]);
				expect((await patchAutoJoin("acme.example.com")).status).toBe(400);
			});

			test("accepts a subdomain of a verified own connection without a record", async () => {
				await db.insert(tables.ssoProvider).values({
					issuer: "https://idp.acme.example.com",
					domain: "acme.example.com",
					providerId: "auto-join-own-verified",
					organizationId: "test-org-id",
					domainVerified: true,
				});
				expect((await patchAutoJoin("eu.acme.example.com")).status).toBe(200);
				expect(await storedAutoJoinDomain()).toBe("eu.acme.example.com");
				// Proven live by the connection, not stored as DNS-verified.
				expect(await storedVerified()).toBeNull();
				expect(resolveTxt).not.toHaveBeenCalled();
			});
		});
	});
});
