import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser } from "@/testing.js";

import {
	computeAirsideAdjustment,
	db,
	eq,
	inArray,
	tables,
} from "@llmgateway/db";

const originalAdminEmails = process.env.ADMIN_FULL_ACCESS_EMAILS;
const CARRIER_ID = "airside-detail-carrier";
const COMPANY_ID = "airside-detail-company";
const CLAIM_ID = "airside-detail-claim";
const SETTINGS_ID = "airside-detail-settings";
const OVERRIDE_ID = "airside-detail-override";
const FILING_ID = "airside-detail-filing";
const DRAFT_MODEL_ID = "airside-detail-draft";
const MODEL_ID = "airside-detail-model";
const MAPPING_ID = "airside-detail-mapping";
const OWNER_USER_ID = "airside-detail-owner";
const NEXT_OWNER_USER_ID = "airside-detail-next-owner";

interface ProviderDetail {
	provider: { id: string; name: string };
	airside: {
		company: { id: string; name: string };
		claimKind: string;
		discountPercent: number;
		marginPercent: number;
		routingAdjustment: number;
		settingsUpdatedAt: string;
		settings: {
			customName: string | null;
			customBaseUrl: string | null;
			customDescription: string | null;
			companyWebsite: string | null;
			members: { id: string; email: string; role: string }[];
			listedModels: string[];
			billingMode: string;
			modelOverrides: { modelId: string; discountPercent: number }[];
			pendingFilings: { id: string; modelId: string | null }[];
		};
	} | null;
	models: { modelId: string; mappingId: string }[];
}

async function clearFixtures() {
	await db
		.delete(tables.providerDraftModel)
		.where(eq(tables.providerDraftModel.id, DRAFT_MODEL_ID));
	await db
		.delete(tables.modelProviderMapping)
		.where(eq(tables.modelProviderMapping.id, MAPPING_ID));
	await db.delete(tables.model).where(eq(tables.model.id, MODEL_ID));
	await db
		.delete(tables.providerRoutingFiling)
		.where(eq(tables.providerRoutingFiling.providerId, CARRIER_ID));
	await db
		.delete(tables.providerRoutingSettings)
		.where(eq(tables.providerRoutingSettings.providerId, CARRIER_ID));
	await db
		.delete(tables.providerClaim)
		.where(eq(tables.providerClaim.id, CLAIM_ID));
	await db
		.delete(tables.providerCompany)
		.where(eq(tables.providerCompany.id, COMPANY_ID));
	await db.delete(tables.provider).where(eq(tables.provider.id, CARRIER_ID));
	await db
		.delete(tables.user)
		.where(inArray(tables.user.id, [OWNER_USER_ID, NEXT_OWNER_USER_ID]));
}

describe("admin provider detail for airside carriers", () => {
	let cookie: string;

	beforeEach(async () => {
		process.env.ADMIN_FULL_ACCESS_EMAILS = "admin@example.com";
		cookie = await createTestUser();
		await clearFixtures();

		await db.insert(tables.provider).values({
			id: CARRIER_ID,
			name: "Airside Detail Carrier",
			description: "test",
		});
		await db.insert(tables.providerCompany).values({
			id: COMPANY_ID,
			name: "Airside Detail Co",
		});
		await db.insert(tables.providerClaim).values({
			id: CLAIM_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			kind: "custom",
			matchedDomain: "airside-detail.example",
			customName: "Airside Detail Carrier",
			customBaseUrl: "https://airside-detail.example/v1",
			status: "active",
		});
		await db.insert(tables.model).values({
			id: MODEL_ID,
			name: "Airside Detail Model",
			family: "test",
		});
		await db.insert(tables.modelProviderMapping).values({
			id: MAPPING_ID,
			modelId: MODEL_ID,
			providerId: CARRIER_ID,
			externalId: MODEL_ID,
			source: "airside",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await clearFixtures();
		process.env.ADMIN_FULL_ACCESS_EMAILS = originalAdminEmails;
	});

	test("lists the carrier's audit reports without their content", async () => {
		await db.insert(tables.providerAuditReport).values({
			id: "airside-detail-report",
			providerClaimId: CLAIM_ID,
			kind: "iso27001",
			fileName: "iso.pdf",
			size: 4,
			content: Buffer.from("%PDF"),
			uploadedBy: "test-user-id",
		});
		const response = await app.request(`/admin/providers/${CARRIER_ID}`, {
			headers: { Cookie: cookie },
		});
		const { airside } = (await response.json()) as {
			airside: { settings: { auditReports: unknown[] } };
		};
		expect(airside.settings.auditReports).toEqual([
			{
				id: "airside-detail-report",
				kind: "iso27001",
				fileName: "iso.pdf",
				size: 4,
				uploadedAt: expect.any(String),
				uploadedByEmail: "admin@example.com",
			},
		]);
	});

	test("exposes the carrier's routing settings alongside its mappings", async () => {
		await db.insert(tables.providerRoutingSettings).values({
			id: SETTINGS_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			discountPercent: "0.1",
			marginPercent: "0.3",
		});

		const response = await app.request(`/admin/providers/${CARRIER_ID}`, {
			headers: { Cookie: cookie },
		});
		expect(response.status).toBe(200);
		const detail = (await response.json()) as ProviderDetail;

		expect(detail.airside).toMatchObject({
			company: { id: COMPANY_ID, name: "Airside Detail Co" },
			claimKind: "custom",
			discountPercent: 0.1,
			marginPercent: 0.3,
			routingAdjustment: computeAirsideAdjustment(0.1, 0.3),
		});
		// The mappings the carrier can be verified against come back with it.
		expect(detail.models).toContainEqual(
			expect.objectContaining({ modelId: MODEL_ID, mappingId: MAPPING_ID }),
		);
	});

	test("exposes the carrier's portal settings", async () => {
		await db
			.update(tables.providerClaim)
			.set({ verificationKeyMasked: "sk-...abcd" })
			.where(eq(tables.providerClaim.id, CLAIM_ID));
		await db.insert(tables.providerRoutingSettings).values({
			id: OVERRIDE_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			modelId: MODEL_ID,
			discountPercent: "0.05",
		});
		await db.insert(tables.providerRoutingFiling).values({
			id: FILING_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			discountPercent: "0.2",
			marginPercent: "0.2",
		});

		const response = await app.request(`/admin/providers/${CARRIER_ID}`, {
			headers: { Cookie: cookie },
		});
		const detail = (await response.json()) as ProviderDetail;
		expect(detail.airside?.settings).not.toHaveProperty(
			"verificationKeyMasked",
		);
		expect(JSON.stringify(detail)).not.toContain("sk-...abcd");
		expect(detail.airside?.settings).toMatchObject({
			customBaseUrl: "https://airside-detail.example/v1",
			modelOverrides: [{ modelId: MODEL_ID, discountPercent: 0.05 }],
			pendingFilings: [{ id: FILING_ID, modelId: null }],
		});
	});

	test("admins set a carrier's billing mode", async () => {
		await db.insert(tables.providerRoutingSettings).values({
			id: SETTINGS_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
		});
		const detail = async () =>
			(
				(await (
					await app.request(`/admin/providers/${CARRIER_ID}`, {
						headers: { Cookie: cookie },
					})
				).json()) as ProviderDetail
			).airside?.settings.billingMode;
		const setMode = (billingMode: string) =>
			app.request(`/admin/airside/claims/${CLAIM_ID}/settings`, {
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ billingMode }),
			});

		expect(await detail()).toBe("payg");
		expect((await setMode("invoice")).status).toBe(400);

		const updated = await setMode("payout");
		expect(updated.status).toBe(200);
		expect((await updated.json()).claim.billingMode).toBe("payout");
		expect(await detail()).toBe("payout");

		const carriers = await (
			await app.request("/admin/airside/routing-settings", {
				headers: { Cookie: cookie },
			})
		).json();
		expect(
			carriers.providers.find(
				(p: { providerId: string }) => p.providerId === CARRIER_ID,
			),
		).toMatchObject({ billingMode: "payout" });
	});

	test("admins see who last changed the automatic approval", async () => {
		await db.insert(tables.providerRoutingSettings).values({
			id: SETTINGS_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
		});
		const settings = async () =>
			(
				await (
					await app.request(`/admin/providers/${CARRIER_ID}`, {
						headers: { Cookie: cookie },
					})
				).json()
			).airside.settings;
		expect(await settings()).toMatchObject({
			autoApproveFares: false,
			autoApproveApiFares: false,
			approvalChange: null,
		});
		const res = await app.request(
			`/admin/airside/claims/${CLAIM_ID}/settings`,
			{
				method: "PATCH",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({
					autoApproveFares: true,
					autoApproveApiFares: true,
				}),
			},
		);
		expect(res.status).toBe(200);
		expect(await settings()).toMatchObject({
			autoApproveFares: true,
			autoApproveApiFares: true,
			approvalChange: {
				email: "admin@example.com",
				changedAt: expect.any(String),
			},
		});
	});

	test("admins edit carrier settings directly", async () => {
		const send = (method: string, path: string, body?: unknown) =>
			app.request(path, {
				method,
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				...(body ? { body: JSON.stringify(body) } : {}),
			});
		await db.insert(tables.providerDraftModel).values({
			id: DRAFT_MODEL_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			modelName: MODEL_ID,
			externalId: MODEL_ID,
			status: "active",
		});

		const publicProvider = async () =>
			(
				(await (await app.request("/internal/providers")).json()) as {
					providers: Array<{ id: string; name: string; description: string }>;
				}
			).providers.find((provider) => provider.id === CARRIER_ID);
		expect(
			(
				await send("PATCH", `/admin/airside/claims/${CLAIM_ID}/settings`, {
					description: "Runs open-weight models on its own GPUs.",
				})
			).status,
		).toBe(200);
		// The public catalogue reads the live claim, not the approval snapshot.
		expect(await publicProvider()).toMatchObject({
			description: "Runs open-weight models on its own GPUs.",
		});
		expect(
			(
				await send("PATCH", `/admin/airside/claims/${CLAIM_ID}/settings`, {
					name: "Renamed Carrier",
					baseUrl: "https://api.airside-detail.example/v2",
					description: null,
				})
			).status,
		).toBe(200);
		expect(await publicProvider()).toMatchObject({
			name: "Renamed Carrier",
			description: "test",
		});
		expect(
			(
				await send(
					"PUT",
					`/admin/airside/claims/${CLAIM_ID}/verification-key`,
					{
						apiKey: "sk-test-1234567890abcd",
					},
				)
			).status,
		).toBe(404);
		expect(
			(
				await send("PATCH", `/admin/airside/companies/${COMPANY_ID}`, {
					website: "https://airside-detail.example",
				})
			).status,
		).toBe(200);
		expect(
			(
				await send("PUT", `/admin/airside/routing-settings/${CARRIER_ID}`, {
					discountPercent: 0.1,
					marginPercent: 0.25,
				})
			).status,
		).toBe(200);
		expect(
			(
				await send("PUT", `/admin/airside/routing-settings/${CARRIER_ID}`, {
					modelId: MODEL_ID,
					discountPercent: 0.3,
					marginPercent: 0.2,
				})
			).status,
		).toBe(200);
		// Overrides only target the carrier's active listings.
		expect(
			(
				await send("PUT", `/admin/airside/routing-settings/${CARRIER_ID}`, {
					modelId: "not-listed",
					discountPercent: 0.3,
					marginPercent: 0.2,
				})
			).status,
		).toBe(404);

		let detail = (await (
			await app.request(`/admin/providers/${CARRIER_ID}`, {
				headers: { Cookie: cookie },
			})
		).json()) as ProviderDetail;
		expect(detail.airside).toMatchObject({
			discountPercent: 0.1,
			marginPercent: 0.25,
			settings: {
				customName: "Renamed Carrier",
				customBaseUrl: "https://api.airside-detail.example/v2",
				customDescription: null,
				companyWebsite: "https://airside-detail.example",
				listedModels: [MODEL_ID],
				modelOverrides: [{ modelId: MODEL_ID, discountPercent: 0.3 }],
			},
		});
		expect(detail.airside?.settings).not.toHaveProperty(
			"verificationKeyMasked",
		);

		expect(
			(
				await send(
					"DELETE",
					`/admin/airside/routing-settings/${CARRIER_ID}/override?modelId=${MODEL_ID}`,
				)
			).status,
		).toBe(200);
		expect(
			(
				await send(
					"DELETE",
					`/admin/airside/claims/${CLAIM_ID}/verification-key`,
				)
			).status,
		).toBe(404);
		detail = (await (
			await app.request(`/admin/providers/${CARRIER_ID}`, {
				headers: { Cookie: cookie },
			})
		).json()) as ProviderDetail;
		expect(detail.airside?.settings).toMatchObject({
			modelOverrides: [],
		});

		// Every admin fare change lands in the filing history, born approved.
		const filings = await db.query.providerRoutingFiling.findMany({
			where: { providerId: { eq: CARRIER_ID } },
			orderBy: { createdAt: "asc" },
		});
		expect(filings).toMatchObject([
			{
				modelId: null,
				discountPercent: "0.1",
				status: "approved",
				initiatedBy: "admin",
				clearsOverride: false,
			},
			{
				modelId: MODEL_ID,
				discountPercent: "0.3",
				status: "approved",
				initiatedBy: "admin",
				clearsOverride: false,
			},
			{
				modelId: MODEL_ID,
				discountPercent: "0.1",
				marginPercent: "0.25",
				status: "approved",
				initiatedBy: "admin",
				clearsOverride: true,
			},
		]);
	});

	test("an admin fare change rejects the carrier's pending filing", async () => {
		await db.insert(tables.providerRoutingFiling).values({
			id: FILING_ID,
			providerCompanyId: COMPANY_ID,
			providerId: CARRIER_ID,
			discountPercent: "0.2",
			marginPercent: "0.2",
		});

		const response = await app.request(
			`/admin/airside/routing-settings/${CARRIER_ID}`,
			{
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ discountPercent: 0.1, marginPercent: 0.2 }),
			},
		);
		expect(response.status).toBe(200);

		const pending = await db.query.providerRoutingFiling.findFirst({
			where: { id: { eq: FILING_ID } },
		});
		expect(pending).toMatchObject({
			status: "rejected",
			reviewNote: "Superseded by an admin fare change.",
		});
	});

	test("admins transfer company ownership to another account", async () => {
		await db.insert(tables.user).values([
			{
				id: OWNER_USER_ID,
				name: "Current Owner",
				email: "owner@airside-detail.example",
				emailVerified: true,
			},
			{
				id: NEXT_OWNER_USER_ID,
				name: "Next Owner",
				email: "next@airside-detail.example",
				emailVerified: true,
			},
		]);
		await db.insert(tables.providerCompanyMember).values({
			id: "airside-detail-owner-member",
			providerCompanyId: COMPANY_ID,
			userId: OWNER_USER_ID,
			role: "owner",
		});
		const transfer = (email: string) =>
			app.request(`/admin/airside/companies/${COMPANY_ID}/owner`, {
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ email }),
			});
		const members = async () =>
			(
				(await (
					await app.request(`/admin/providers/${CARRIER_ID}`, {
						headers: { Cookie: cookie },
					})
				).json()) as ProviderDetail
			).airside?.settings.members;

		expect(await members()).toEqual([
			expect.objectContaining({
				email: "owner@airside-detail.example",
				role: "owner",
			}),
		]);
		expect((await transfer("nobody@airside-detail.example")).status).toBe(404);

		// A non-member becomes the sole owner; the previous owner stays as crew.
		const response = await transfer("Next@Airside-Detail.example");
		expect(response.status).toBe(200);
		expect((await response.json()).members).toEqual([
			expect.objectContaining({
				email: "owner@airside-detail.example",
				role: "member",
			}),
			expect.objectContaining({
				email: "next@airside-detail.example",
				role: "owner",
			}),
		]);
		expect(await members()).toMatchObject([
			{ email: "owner@airside-detail.example", role: "member" },
			{ email: "next@airside-detail.example", role: "owner" },
		]);

		// Transferring back promotes the existing member in place.
		expect((await transfer("owner@airside-detail.example")).status).toBe(200);
		expect(await members()).toMatchObject([
			{ email: "owner@airside-detail.example", role: "owner" },
			{ email: "next@airside-detail.example", role: "member" },
		]);
		expect(
			(
				await app.request(`/admin/airside/companies/missing/owner`, {
					method: "PUT",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify({ email: "owner@airside-detail.example" }),
				})
			).status,
		).toBe(404);
	});

	test.each([
		["true", "next@airside-detail.example", 409],
		[undefined, "next@airside-detail.example", 200],
		[undefined, "viewer@airside-detail.example", 409],
	])(
		"transfers ownership to a confirmed address (hosted=%s, %s): %i",
		async (hosted, email, status) => {
			vi.stubEnv("HOSTED", hosted);
			vi.stubEnv("ADMIN_VIEWER_EMAILS", "viewer@airside-detail.example");
			await db.insert(tables.user).values({
				id: NEXT_OWNER_USER_ID,
				name: "Next Owner",
				email,
				emailVerified: false,
			});

			const response = await app.request(
				`/admin/airside/companies/${COMPANY_ID}/owner`,
				{
					method: "PUT",
					headers: { Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify({ email }),
				},
			);

			expect(response.status).toBe(status);
			if (status === 409) {
				expect((await response.json()).message).toContain(
					hosted
						? "The person must verify it first; resetting the password does that too."
						: "The operator must verify it first.",
				);
			}
			expect(
				await db.query.providerCompanyMember.findMany({
					where: { providerCompanyId: { eq: COMPANY_ID } },
				}),
			).toHaveLength(status === 200 ? 1 : 0);
		},
	);

	test("does not offer a password reset for a blocked next owner", async () => {
		vi.stubEnv("HOSTED", "true");
		await db.insert(tables.user).values({
			id: NEXT_OWNER_USER_ID,
			name: "Next Owner",
			email: "next@airside-detail.example",
			status: "deactivated",
		});

		const response = await app.request(
			`/admin/airside/companies/${COMPANY_ID}/owner`,
			{
				method: "PUT",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ email: "next@airside-detail.example" }),
			},
		);

		expect(response.status).toBe(409);
		expect((await response.json()).message).toBe(
			"The email address of that account is not verified. The person must verify it first.",
		);
	});

	test("falls back to the default margin when no routing row exists", async () => {
		const response = await app.request(`/admin/providers/${CARRIER_ID}`, {
			headers: { Cookie: cookie },
		});
		const detail = (await response.json()) as ProviderDetail;
		expect(detail.airside).toMatchObject({
			discountPercent: 0,
			marginPercent: 0.2,
			routingAdjustment: 0,
		});
	});

	test("a revoked claim leaves the provider without carrier data", async () => {
		await db
			.update(tables.providerClaim)
			.set({ status: "revoked" })
			.where(eq(tables.providerClaim.id, CLAIM_ID));

		const response = await app.request(`/admin/providers/${CARRIER_ID}`, {
			headers: { Cookie: cookie },
		});
		const detail = (await response.json()) as ProviderDetail;
		expect(detail.airside).toBeNull();
	});
});
