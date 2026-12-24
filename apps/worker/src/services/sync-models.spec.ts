import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

import {
	db,
	provider,
	model,
	modelProviderMapping,
	modelProviderMappingHistory,
	organization,
	providerClaim,
	providerCompany,
	providerDraftModel,
	providerKey,
	eq,
	inArray,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	models as catalogueModels,
	providers as catalogueProviders,
	type ModelDefinition,
	type ProviderDefinition,
} from "@llmgateway/models";

import { syncProvidersAndModels } from "./sync-models.js";

import type * as ModelsModule from "@llmgateway/models";

// Mutable copies, so the catalogue can change between the two sync passes.
vi.mock("@llmgateway/models", async (importOriginal) => {
	const actual = await importOriginal<typeof ModelsModule>();
	return {
		...actual,
		models: [...actual.models],
		providers: [...actual.providers],
	};
});

const DRIFT_MODEL_ID = "claude-3-5-sonnet";
const DRIFT_PROVIDER_ID = "anthropic";
const AIRSIDE_MODEL_ID = "gpt-4o";
const AIRSIDE_PROVIDER_ID = "openai";
// A static mapping with catalogue-only fields a listing does not manage.
const LISTED_MODEL_ID = "glm-5.3";
const LISTED_PROVIDER_ID = "together-ai";
const LISTED_COMPANY_ID = "sync-models-listed-company";
// In the catalogue for the first pass only.
const LEAVING_PROVIDER_ID = "sync-leaving-provider";
const LEAVING_ORG_ID = "sync-leaving-org";
// Missing from the catalogue in the first pass, back for the second.
const RETURNING_PROVIDER_ID = "sakana";
const RETURNING_MODEL_ID = "fugu-ultra";
const RETURNING_MAPPING_ID = "sync-returning-mapping";

/**
 * A catalogue pass writes every provider, model and mapping row by row, which
 * takes well past the default hook timeout on a loaded machine.
 */
const SYNC_TIMEOUT_MS = 180_000;

async function resetCatalogue() {
	await db.delete(organization).where(eq(organization.id, LEAVING_ORG_ID));
	await db
		.delete(modelProviderMappingHistory)
		.where(eq(modelProviderMappingHistory.providerId, LEAVING_PROVIDER_ID));
	await db
		.delete(providerCompany)
		.where(eq(providerCompany.id, LISTED_COMPANY_ID));
	await db.delete(modelProviderMapping);
	await db.delete(model);
	await db.delete(provider);
}

/**
 * Swap in a catalogue that has LEAVING_PROVIDER_ID and lacks
 * RETURNING_PROVIDER_ID. Returns a function that restores the real one.
 */
function useFirstPassCatalogue() {
	const providers = catalogueProviders as unknown as ProviderDefinition[];
	const models = catalogueModels as unknown as ModelDefinition[];
	const realProviders = [...providers];
	const realModels = [...models];
	providers.splice(
		0,
		providers.length,
		...realProviders.filter((entry) => entry.id !== RETURNING_PROVIDER_ID),
		{
			...realProviders.find((entry) => entry.id === "openai")!,
			id: LEAVING_PROVIDER_ID,
			name: "Leaving Provider",
		},
	);
	models.splice(
		0,
		models.length,
		...realModels.map((entry) => ({
			...entry,
			providers: [
				...entry.providers.filter(
					(mapping) => mapping.providerId !== RETURNING_PROVIDER_ID,
				),
				...(entry.id === AIRSIDE_MODEL_ID
					? entry.providers
							.filter((mapping) => mapping.providerId === AIRSIDE_PROVIDER_ID)
							.map((mapping) => ({
								...mapping,
								providerId: LEAVING_PROVIDER_ID as typeof mapping.providerId,
							}))
					: []),
			],
		})),
	);
	return () => {
		providers.splice(0, providers.length, ...realProviders);
		models.splice(0, models.length, ...realModels);
	};
}

async function readProvider(id: string) {
	return await db.query.provider.findFirst({ where: { id: { eq: id } } });
}

/** Everything that hangs off the leaving provider, as stored. */
async function readLeavingProviderData() {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: LEAVING_ORG_ID } },
	});
	return {
		restriction: org?.providerAccessRestriction,
		keys: await db
			.select()
			.from(providerKey)
			.where(eq(providerKey.provider, LEAVING_PROVIDER_ID)),
		usage: await db
			.select()
			.from(modelProviderMappingHistory)
			.where(eq(modelProviderMappingHistory.providerId, LEAVING_PROVIDER_ID)),
	};
}

/**
 * A sync pass writes every provider, model and mapping in the catalogue one row
 * at a time, which makes it the single slowest operation in the unit suite.
 * These tests therefore share two passes — one to populate, one to re-sync —
 * rather than taking a pass each.
 */
describe("sync-models", () => {
	let restoreCatalogue: () => void;

	beforeAll(async () => {
		await resetCatalogue();
		// The returning provider was synced before it left the catalogue.
		await db.insert(provider).values({
			id: RETURNING_PROVIDER_ID,
			name: "Returning Provider",
			description: "Test",
		});
		await db.insert(model).values({ id: RETURNING_MODEL_ID, family: "test" });
		await db.insert(modelProviderMapping).values({
			id: RETURNING_MAPPING_ID,
			providerId: RETURNING_PROVIDER_ID,
			modelId: RETURNING_MODEL_ID,
			externalId: RETURNING_MODEL_ID,
			deactivatedAt: new Date("2026-01-01"),
		});
		restoreCatalogue = useFirstPassCatalogue();
		await syncProvidersAndModels();
	}, SYNC_TIMEOUT_MS);

	afterAll(async () => {
		restoreCatalogue();
		await resetCatalogue();
	}, SYNC_TIMEOUT_MS);

	it("deactivates a provider that is missing from the catalogue", async () => {
		expect(await readProvider(RETURNING_PROVIDER_ID)).toMatchObject({
			name: "Returning Provider",
			status: "inactive",
		});
		expect(
			await db.query.modelProviderMapping.findFirst({
				where: { id: { eq: RETURNING_MAPPING_ID } },
			}),
		).toMatchObject({ status: "inactive" });
		expect(await readProvider(LEAVING_PROVIDER_ID)).toMatchObject({
			status: "active",
		});
	});

	it("should sync providers from @llmgateway/models package", async () => {
		const providers = await db.select().from(provider);

		expect(providers.length).toBeGreaterThan(0);

		const providerIds = providers.map((p) => p.id);
		expect(providerIds).toContain("openai");
		expect(providerIds).toContain("anthropic");
		expect(providerIds).toContain("google-ai-studio");

		const openaiProvider = providers.find((p) => p.id === "openai");
		expect(openaiProvider).toBeTruthy();
		expect(openaiProvider?.name).toBe("OpenAI");
		expect(openaiProvider?.status).toBe("active");
	});

	it("should sync models from @llmgateway/models package", async () => {
		const models = await db.select().from(model);

		expect(models.length).toBeGreaterThan(0);

		const modelIds = models.map((m) => m.id);
		expect(modelIds).toContain("gpt-4o");
		expect(modelIds).toContain("claude-3-5-sonnet");

		const gptModel = models.find((m) => m.id === "gpt-4o");
		expect(gptModel).toBeTruthy();
		expect(gptModel?.family).toBe("openai");
		expect(gptModel?.status).toBe("active");
	});

	it("should sync model-provider mappings", async () => {
		const mappings = await db.select().from(modelProviderMapping);

		expect(mappings.length).toBeGreaterThan(0);

		const gptOpenaiMapping = mappings.find(
			(m) => m.modelId === "gpt-4o" && m.providerId === "openai",
		);
		expect(gptOpenaiMapping).toBeTruthy();
		expect(gptOpenaiMapping?.externalId).toBe("gpt-4o");
		expect(gptOpenaiMapping?.status).toBe("active");
	});

	it("should handle models with pricing information", async () => {
		const [mappingWithPricing] = await db
			.select()
			.from(modelProviderMapping)
			.where(eq(modelProviderMapping.modelId, "gpt-4o"))
			.limit(1);

		expect(mappingWithPricing).toBeTruthy();
		expect(mappingWithPricing!.inputPrice).not.toBeNull();
		expect(mappingWithPricing!.outputPrice).not.toBeNull();
	});

	describe("a second pass", () => {
		let driftedMappingId: string;
		let catalogueExternalId: string | null;
		let airsideMappingId: string;
		let mappingCountBeforeResync: number;
		let listedMappingId: string;
		let listingId: string;
		let leavingMapping: typeof modelProviderMapping.$inferSelect;
		let leavingData: Awaited<ReturnType<typeof readLeavingProviderData>>;
		const longInactiveUpdatedAt = new Date("2026-01-01T00:00:00Z");
		const logInfo = vi.spyOn(logger, "info");

		beforeAll(async () => {
			await db
				.update(provider)
				.set({ name: "Old OpenAI Name", status: "inactive" })
				.where(eq(provider.id, "openai"));

			await db
				.update(model)
				.set({ name: "Old GPT-4o Name", family: "old-family" })
				.where(eq(model.id, "gpt-4o"));

			const drifted = await db.query.modelProviderMapping.findFirst({
				where: {
					modelId: { eq: DRIFT_MODEL_ID },
					providerId: { eq: DRIFT_PROVIDER_ID },
					region: { isNull: true },
				},
			});
			expect(drifted).toBeTruthy();
			driftedMappingId = drifted!.id;
			catalogueExternalId = drifted!.externalId;
			await db
				.update(modelProviderMapping)
				.set({ externalId: "old-model-name", streaming: false })
				.where(eq(modelProviderMapping.id, driftedMappingId));

			const airside = await db.query.modelProviderMapping.findFirst({
				where: {
					modelId: { eq: AIRSIDE_MODEL_ID },
					providerId: { eq: AIRSIDE_PROVIDER_ID },
					region: { isNull: true },
				},
			});
			expect(airside).toBeTruthy();
			airsideMappingId = airside!.id;
			await db
				.update(modelProviderMapping)
				.set({
					source: "airside",
					externalId: "carrier-gpt-4o",
					inputPrice: "9e-6",
					audio: true,
				})
				.where(eq(modelProviderMapping.id, airsideMappingId));

			const listedMapping = await db.query.modelProviderMapping.findFirst({
				where: {
					modelId: { eq: LISTED_MODEL_ID },
					providerId: { eq: LISTED_PROVIDER_ID },
					region: { isNull: true },
				},
			});
			expect(listedMapping).toBeTruthy();
			listedMappingId = listedMapping!.id;
			// An imported listing materialized before it carried catalogue
			// metadata.
			await db
				.update(modelProviderMapping)
				.set({
					source: "airside",
					inputPrice: "7e-6",
					maxTemperature: null,
					supportsDeveloperRole: null,
					maxChatInputImages: 8,
				})
				.where(eq(modelProviderMapping.id, listedMappingId));
			await db
				.insert(providerCompany)
				.values({ id: LISTED_COMPANY_ID, name: "Listed Carrier" });
			const [listing] = await db
				.insert(providerDraftModel)
				.values({
					providerCompanyId: LISTED_COMPANY_ID,
					providerId: LISTED_PROVIDER_ID,
					modelName: LISTED_MODEL_ID,
					externalId: "carrier-glm-5.3",
					family: "glm",
					status: "active",
					// Set by an admin; the catalogue declares no limit here.
					catalogueMetadata: { maxChatInputImages: 8, maxTemperature: 2 },
					// The carrier's own tested limit, which the admin's overrides.
					carrierMaxChatInputImages: 12,
					imageLimitVerificationId: "sync-image-limit-run",
				})
				.returning();
			listingId = listing.id;

			await db.insert(provider).values({
				id: "retired-sync-provider",
				name: "Test Carrier",
				description: "Test",
			});
			await db.insert(modelProviderMapping).values([
				{
					id: "retired-catalogue-mapping",
					providerId: "retired-sync-provider",
					modelId: AIRSIDE_MODEL_ID,
					source: "catalogue",
					externalId: AIRSIDE_MODEL_ID,
				},
				{
					id: "retired-airside-mapping",
					providerId: "retired-sync-provider",
					modelId: DRIFT_MODEL_ID,
					source: "airside",
					externalId: DRIFT_MODEL_ID,
				},
			]);

			// Retired providers in every Airside state.
			await db
				.insert(provider)
				.values(
					[
						"retired-active-claim",
						"retired-pending-claim",
						"retired-revoked-claim",
						"retired-rejected-claim",
						"retired-paused-listing",
					].map((id) => ({ id, name: id, description: "Test" })),
				);
			await db.insert(providerClaim).values(
				(["active", "pending", "revoked", "rejected"] as const).map(
					(status) => ({
						providerCompanyId: LISTED_COMPANY_ID,
						providerId: `retired-${status}-claim`,
						matchedDomain: "example.com",
						status,
					}),
				),
			);
			await db.insert(modelProviderMapping).values({
				providerId: "retired-paused-listing",
				modelId: AIRSIDE_MODEL_ID,
				source: "airside",
				status: "inactive",
				externalId: AIRSIDE_MODEL_ID,
			});
			await db.insert(provider).values({
				id: "retired-long-ago",
				name: "Retired Long Ago",
				description: "Test",
				status: "inactive",
				updatedAt: longInactiveUpdatedAt,
			});

			// What an organization and its history keep of the leaving provider.
			await db.insert(organization).values({
				id: LEAVING_ORG_ID,
				name: "Test Organization",
				billingEmail: "admin@example.com",
				providerAccessRestriction: {
					mode: "deny",
					providers: [LEAVING_PROVIDER_ID],
					models: [],
					mappings: [`${LEAVING_PROVIDER_ID}/${AIRSIDE_MODEL_ID}`],
				},
			});
			await db.insert(providerKey).values({
				organizationId: LEAVING_ORG_ID,
				provider: LEAVING_PROVIDER_ID,
				tokenCiphertext: "test-ciphertext",
				tokenMasked: "test-masked",
				tokenHash: "test-hash",
			});
			leavingMapping = (await db.query.modelProviderMapping.findFirst({
				where: { providerId: { eq: LEAVING_PROVIDER_ID } },
			}))!;
			expect(leavingMapping).toMatchObject({ status: "active" });
			await db.insert(modelProviderMappingHistory).values({
				modelId: AIRSIDE_MODEL_ID,
				providerId: LEAVING_PROVIDER_ID,
				modelProviderMappingId: leavingMapping.id,
				usedMode: "credits",
				minuteTimestamp: new Date("2026-01-01T00:00:00Z"),
				logsCount: 3,
			});
			leavingData = await readLeavingProviderData();
			restoreCatalogue();
			logInfo.mockClear();

			mappingCountBeforeResync = (await db.select().from(modelProviderMapping))
				.length;

			await syncProvidersAndModels();
		}, SYNC_TIMEOUT_MS);

		it("retires removed catalogue mappings while retaining Airside and history", async () => {
			const catalogue = await db.query.modelProviderMapping.findFirst({
				where: { id: "retired-catalogue-mapping" },
			});
			const airside = await db.query.modelProviderMapping.findFirst({
				where: { id: "retired-airside-mapping" },
			});
			expect(catalogue).toMatchObject({
				id: "retired-catalogue-mapping",
				status: "inactive",
				source: "catalogue",
			});
			expect(airside).toMatchObject({
				id: "retired-airside-mapping",
				status: "active",
				source: "airside",
			});
			expect(
				await db.query.model.findFirst({ where: { id: AIRSIDE_MODEL_ID } }),
			).toBeDefined();
		});

		it("deactivates a provider that left and deletes nothing of it", async () => {
			expect(await readProvider(LEAVING_PROVIDER_ID)).toMatchObject({
				name: "Leaving Provider",
				status: "inactive",
			});
			expect(
				await db.query.modelProviderMapping.findFirst({
					where: { id: { eq: leavingMapping.id } },
				}),
			).toEqual({
				...leavingMapping,
				status: "inactive",
				updatedAt: expect.any(Date),
			});
			expect(leavingData).toMatchObject({
				restriction: { providers: [LEAVING_PROVIDER_ID] },
				keys: [{ provider: LEAVING_PROVIDER_ID }],
				usage: [{ logsCount: 3 }],
			});
			expect(await readLeavingProviderData()).toEqual(leavingData);
		});

		it("reactivates a provider that returned, with its mappings", async () => {
			expect(await readProvider(RETURNING_PROVIDER_ID)).toMatchObject({
				name: "Sakana AI",
				status: "active",
			});
			expect(
				await db.query.modelProviderMapping.findMany({
					where: {
						providerId: { eq: RETURNING_PROVIDER_ID },
						modelId: { eq: RETURNING_MODEL_ID },
					},
				}),
			).toMatchObject([
				{ id: RETURNING_MAPPING_ID, status: "active", deactivatedAt: null },
			]);
		});

		it("keeps a retired provider active only while Airside uses it", async () => {
			const rows = await db
				.select({ id: provider.id, status: provider.status })
				.from(provider)
				.where(
					inArray(provider.id, [
						"retired-active-claim",
						"retired-pending-claim",
						"retired-revoked-claim",
						"retired-rejected-claim",
						"retired-paused-listing",
						// Has an active Airside mapping and no claim.
						"retired-sync-provider",
					]),
				);
			expect(
				Object.fromEntries(rows.map((row) => [row.id, row.status])),
			).toEqual({
				"retired-active-claim": "active",
				"retired-pending-claim": "active",
				"retired-revoked-claim": "inactive",
				"retired-rejected-claim": "inactive",
				"retired-paused-listing": "inactive",
				"retired-sync-provider": "active",
			});
		});

		it("writes and logs only the providers it deactivates", async () => {
			expect((await readProvider("retired-long-ago"))!.updatedAt).toEqual(
				longInactiveUpdatedAt,
			);
			expect(logInfo).toHaveBeenCalledWith(
				"Deactivated providers that left the catalogue",
				{
					providerIds: [
						"retired-paused-listing",
						"retired-rejected-claim",
						"retired-revoked-claim",
						LEAVING_PROVIDER_ID,
					],
				},
			);
		});

		it("restores a drifted provider", async () => {
			const [openaiProvider] = await db
				.select()
				.from(provider)
				.where(eq(provider.id, "openai"));

			expect(openaiProvider!.name).toBe("OpenAI");
			expect(openaiProvider!.status).toBe("active");
			expect(openaiProvider!.updatedAt).not.toBeNull();
		});

		it("restores a drifted model", async () => {
			const [gptModel] = await db
				.select()
				.from(model)
				.where(eq(model.id, "gpt-4o"));

			expect(gptModel!.family).toBe("openai");
			expect(gptModel!.updatedAt).not.toBeNull();
		});

		it("restores a drifted model-provider mapping", async () => {
			const [restored] = await db
				.select()
				.from(modelProviderMapping)
				.where(eq(modelProviderMapping.id, driftedMappingId));

			expect(restored!.externalId).toBe(catalogueExternalId);
			expect(restored!.streaming).toBe(true);
			expect(restored!.updatedAt).not.toBeNull();
		});

		it("preserves Airside-owned model-provider mappings", async () => {
			const [preserved] = await db
				.select()
				.from(modelProviderMapping)
				.where(eq(modelProviderMapping.id, airsideMappingId));

			expect(preserved).toMatchObject({
				source: "airside",
				externalId: "carrier-gpt-4o",
				audio: true,
			});
			expect(Number(preserved!.inputPrice)).toBeCloseTo(9e-6);
		});

		it("copies catalogue-only fields onto listings of a static pair", async () => {
			const listing = await db.query.providerDraftModel.findFirst({
				where: { id: { eq: listingId } },
			});
			expect(listing!.catalogueMetadata).toMatchObject({
				maxTemperature: 1,
				supportsDeveloperRole: false,
				maxChatInputImages: 8,
			});
			expect(listing).toMatchObject({
				carrierMaxChatInputImages: 12,
				imageLimitVerificationId: "sync-image-limit-run",
			});

			const [listedMapping] = await db
				.select()
				.from(modelProviderMapping)
				.where(eq(modelProviderMapping.id, listedMappingId));
			expect(listedMapping).toMatchObject({
				source: "airside",
				maxTemperature: 1,
				supportsDeveloperRole: false,
				maxChatInputImages: 8,
			});
			// The filed price stays the listing's own.
			expect(Number(listedMapping!.inputPrice)).toBeCloseTo(7e-6);
		});

		it("never drops existing mappings", async () => {
			const mappings = await db.select().from(modelProviderMapping);

			expect(mappings.length).toBeGreaterThanOrEqual(mappingCountBeforeResync);
		});
	});
});
