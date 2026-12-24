import {
	catalogueMetadataColumns,
	catalogueMetadataFromMapping,
	cdb,
	db,
	provider,
	model,
	modelProviderMapping,
	providerClaim,
	providerDraftModel,
	eq,
	and,
	sql,
	inArray,
	isNull,
	notExists,
	notInArray,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	providers,
	models,
	expandAllProviderRegions,
} from "@llmgateway/models";

/** Held while the startup sync writes catalogue prices; see model-price-alerts. */
export const MODEL_SYNC_LOCK_KEY = "model_sync";

export async function syncProvidersAndModels() {
	logger.info("Starting providers and models sync...");

	try {
		const database = db;
		const catalogueProviderIds = providers.map((entry) => entry.id);
		// Keep historical rows, but stop advertising the removed catalogue's models.
		await cdb
			.update(modelProviderMapping)
			.set({ status: "inactive" })
			.where(
				and(
					eq(modelProviderMapping.source, "catalogue"),
					eq(modelProviderMapping.status, "active"),
					notInArray(modelProviderMapping.providerId, catalogueProviderIds),
				),
			);

		// Airside carriers exist only as database rows, so a provider with a live
		// claim or listing stays active. Never delete the row: its mappings
		// cascade.
		const deactivated = await database
			.update(provider)
			.set({ status: "inactive" })
			.where(
				and(
					eq(provider.status, "active"),
					notInArray(provider.id, catalogueProviderIds),
					notExists(
						database
							.select({ id: providerClaim.id })
							.from(providerClaim)
							.where(
								and(
									eq(providerClaim.providerId, provider.id),
									inArray(providerClaim.status, ["pending", "active"]),
								),
							),
					),
					notExists(
						database
							.select({ id: modelProviderMapping.id })
							.from(modelProviderMapping)
							.where(
								and(
									eq(modelProviderMapping.providerId, provider.id),
									eq(modelProviderMapping.source, "airside"),
									eq(modelProviderMapping.status, "active"),
								),
							),
					),
				),
			)
			.returning({ id: provider.id });
		if (deactivated.length > 0) {
			logger.info("Deactivated providers that left the catalogue", {
				providerIds: deactivated.map((row) => row.id).sort(),
			});
		}

		for (const providerDef of providers) {
			await database
				.insert(provider)
				.values({
					id: providerDef.id,
					name: providerDef.name,
					description: providerDef.description,
					cancellation: providerDef.cancellation,
					color: providerDef.color,
					website: providerDef.website,
					announcement: providerDef.announcement,
					status: "active",
				})
				.onConflictDoUpdate({
					target: provider.id,
					set: {
						name: providerDef.name,
						description: providerDef.description,
						cancellation: providerDef.cancellation,
						color: providerDef.color,
						website: providerDef.website,
						announcement: providerDef.announcement,
						status: "active",
						updatedAt: new Date(),
					},
				});
		}

		logger.info(`Synced ${providers.length} providers`);

		const listedPairs = new Set(
			(
				await database
					.select({
						providerId: providerDraftModel.providerId,
						modelName: providerDraftModel.modelName,
					})
					.from(providerDraftModel)
			).map((row) => `${row.providerId}/${row.modelName}`),
		);

		for (const modelDef of models) {
			await database
				.insert(model)
				.values({
					id: modelDef.id,
					name: modelDef.name,
					aliases: "aliases" in modelDef ? modelDef.aliases : undefined,
					description:
						"description" in modelDef ? modelDef.description : undefined,
					family: modelDef.family,
					free: "free" in modelDef ? modelDef.free : undefined,
					output: "output" in modelDef ? modelDef.output : undefined,
					imageInputRequired:
						"imageInputRequired" in modelDef
							? modelDef.imageInputRequired
							: undefined,
					stability: "stability" in modelDef ? modelDef.stability : undefined,
					releasedAt:
						"releasedAt" in modelDef ? modelDef.releasedAt : undefined,
					status: "active",
				})
				.onConflictDoUpdate({
					target: model.id,
					// Use explicit defaults for notNull fields when not defined
					set: {
						name: modelDef.name,
						aliases: "aliases" in modelDef ? modelDef.aliases : [],
						description:
							"description" in modelDef ? modelDef.description : "(empty)",
						family: modelDef.family,
						free: "free" in modelDef ? modelDef.free : false,
						output: "output" in modelDef ? modelDef.output : ["text"],
						imageInputRequired:
							"imageInputRequired" in modelDef
								? modelDef.imageInputRequired
								: false,
						stability: "stability" in modelDef ? modelDef.stability : "stable",
						releasedAt:
							"releasedAt" in modelDef ? modelDef.releasedAt : new Date(),
						updatedAt: new Date(),
					},
				});

			// Keep every listing of a catalogue pair carrying the static entry's
			// catalogue-only fields, so the listing serves the same way once the
			// static entry is removed. cdb: the gateway caches listing lookups.
			for (const mapping of modelDef.providers ?? []) {
				if (!listedPairs.has(`${mapping.providerId}/${modelDef.id}`)) {
					continue;
				}
				const catalogueMetadata = catalogueMetadataFromMapping(mapping);
				// Admins can set an image limit on the listing; it stays unless the
				// catalogue declares one.
				await cdb
					.update(providerDraftModel)
					.set({
						catalogueMetadata: sql`jsonb_strip_nulls(jsonb_build_object('maxChatInputImages', ${providerDraftModel.catalogueMetadata} -> 'maxChatInputImages')) || ${JSON.stringify(catalogueMetadata)}::jsonb`,
					})
					.where(
						and(
							eq(providerDraftModel.providerId, mapping.providerId),
							eq(providerDraftModel.modelName, modelDef.id),
						),
					);
				await cdb
					.update(modelProviderMapping)
					.set({
						...catalogueMetadataColumns(catalogueMetadata),
						maxChatInputImages: catalogueMetadata.maxChatInputImages,
					})
					.where(
						and(
							eq(modelProviderMapping.modelId, modelDef.id),
							eq(modelProviderMapping.providerId, mapping.providerId),
							eq(modelProviderMapping.source, "airside"),
						),
					);
			}

			if (modelDef.providers && modelDef.providers.length > 0) {
				const expandedProviders = expandAllProviderRegions(modelDef.providers);
				// An Airside listing owns every row of its (model, provider) pair —
				// regional variants included — so sync must not re-create catalogue
				// rows next to it.
				const airsideOwnedProviderIds = new Set(
					(
						await database
							.select({ providerId: modelProviderMapping.providerId })
							.from(modelProviderMapping)
							.where(
								and(
									eq(modelProviderMapping.modelId, modelDef.id),
									eq(modelProviderMapping.source, "airside"),
								),
							)
					).map((row) => row.providerId),
				);
				for (const mapping of expandedProviders) {
					if (airsideOwnedProviderIds.has(mapping.providerId)) {
						continue;
					}
					const mappingRegion = mapping.region;
					const existingMapping = (
						await database
							.select()
							.from(modelProviderMapping)
							.where(
								and(
									eq(modelProviderMapping.modelId, modelDef.id),
									eq(modelProviderMapping.providerId, mapping.providerId),
									mappingRegion
										? eq(modelProviderMapping.region, mappingRegion)
										: isNull(modelProviderMapping.region),
								),
							)
							.limit(1)
					)[0];

					if (existingMapping) {
						// An approved Airside filing owns this canonical row until the
						// listing is delisted. Catalogue sync must not overwrite it.
						if (existingMapping.source === "airside") {
							continue;
						}
						// Use null (not undefined) for missing fields to ensure DB is updated
						// undefined in Drizzle means "don't update", null means "set to NULL"
						await database
							.update(modelProviderMapping)
							.set({
								externalId: mapping.externalId,
								apiFormat:
									"apiFormat" in mapping ? (mapping.apiFormat ?? null) : null,
								region: mappingRegion ?? null,
								inputPrice:
									"inputPrice" in mapping && mapping.inputPrice !== undefined
										? mapping.inputPrice.toString()
										: null,
								outputPrice:
									"outputPrice" in mapping && mapping.outputPrice !== undefined
										? mapping.outputPrice.toString()
										: null,
								cachedInputPrice:
									"cachedInputPrice" in mapping &&
									mapping.cachedInputPrice !== undefined
										? mapping.cachedInputPrice.toString()
										: null,
								imageInputPrice:
									"imageInputPrice" in mapping &&
									mapping.imageInputPrice !== undefined
										? mapping.imageInputPrice.toString()
										: null,
								requestPrice:
									"requestPrice" in mapping &&
									mapping.requestPrice !== undefined
										? mapping.requestPrice.toString()
										: null,
								contextSize:
									"contextSize" in mapping ? mapping.contextSize : null,
								maxOutput: "maxOutput" in mapping ? mapping.maxOutput : null,
								streaming: mapping.streaming === false ? false : true,
								vision: "vision" in mapping ? mapping.vision : null,
								audio: "audio" in mapping ? mapping.audio : null,
								reasoning: "reasoning" in mapping ? mapping.reasoning : null,
								reasoningMaxTokens:
									"reasoningMaxTokens" in mapping
										? (mapping.reasoningMaxTokens ?? false)
										: false,
								tools: "tools" in mapping ? mapping.tools : null,
								// NotNull boolean fields - use explicit defaults when not defined
								jsonOutput:
									"jsonOutput" in mapping ? mapping.jsonOutput : false,
								jsonOutputSchema:
									"jsonOutputSchema" in mapping
										? mapping.jsonOutputSchema
										: false,
								webSearch: "webSearch" in mapping ? mapping.webSearch : false,
								...catalogueMetadataColumns(
									catalogueMetadataFromMapping(mapping),
								),
								test:
									"test" in mapping
										? (mapping.test as "skip" | "only" | null)
										: null,
								status: "active",
								deprecatedAt:
									"deprecatedAt" in mapping
										? (mapping.deprecatedAt ?? null)
										: null,
								deactivatedAt:
									"deactivatedAt" in mapping
										? (mapping.deactivatedAt ?? null)
										: null,
								updatedAt: new Date(),
							})
							.where(eq(modelProviderMapping.id, existingMapping.id));
					} else {
						await database.insert(modelProviderMapping).values({
							modelId: modelDef.id,
							providerId: mapping.providerId,
							externalId: mapping.externalId,
							apiFormat: "apiFormat" in mapping ? mapping.apiFormat : undefined,
							region: mappingRegion ?? undefined,
							inputPrice:
								"inputPrice" in mapping && mapping.inputPrice !== undefined
									? mapping.inputPrice.toString()
									: undefined,
							outputPrice:
								"outputPrice" in mapping && mapping.outputPrice !== undefined
									? mapping.outputPrice.toString()
									: undefined,
							cachedInputPrice:
								"cachedInputPrice" in mapping &&
								mapping.cachedInputPrice !== undefined
									? mapping.cachedInputPrice.toString()
									: undefined,
							imageInputPrice:
								"imageInputPrice" in mapping &&
								mapping.imageInputPrice !== undefined
									? mapping.imageInputPrice.toString()
									: undefined,
							requestPrice:
								"requestPrice" in mapping && mapping.requestPrice !== undefined
									? mapping.requestPrice.toString()
									: undefined,
							contextSize:
								"contextSize" in mapping ? mapping.contextSize : undefined,
							maxOutput: "maxOutput" in mapping ? mapping.maxOutput : undefined,
							streaming: mapping.streaming === false ? false : true,
							vision: "vision" in mapping ? mapping.vision : undefined,
							audio: "audio" in mapping ? mapping.audio : undefined,
							reasoning: "reasoning" in mapping ? mapping.reasoning : undefined,
							reasoningMaxTokens:
								"reasoningMaxTokens" in mapping
									? (mapping.reasoningMaxTokens ?? false)
									: false,
							tools: "tools" in mapping ? mapping.tools : undefined,
							jsonOutput:
								"jsonOutput" in mapping ? mapping.jsonOutput : undefined,
							jsonOutputSchema:
								"jsonOutputSchema" in mapping
									? mapping.jsonOutputSchema
									: undefined,
							webSearch: "webSearch" in mapping ? mapping.webSearch : undefined,
							deprecatedAt:
								"deprecatedAt" in mapping ? mapping.deprecatedAt : undefined,
							deactivatedAt:
								"deactivatedAt" in mapping ? mapping.deactivatedAt : undefined,
							test:
								"test" in mapping
									? (mapping.test as "skip" | "only" | undefined)
									: undefined,
							...catalogueMetadataColumns(
								catalogueMetadataFromMapping(mapping),
							),
							status: "active",
						});
					}
				}
			}
		}

		logger.info(`Synced ${models.length} models`);

		const [{ count }] = await database
			.select({ count: sql<number>`count(*)::int` })
			.from(modelProviderMapping);
		logger.info(`Total model-provider mappings: ${count}`);

		logger.info("Providers and models sync completed successfully");
	} catch (error) {
		logger.error("Error syncing providers and models:", error as Error);
		throw error;
	}
}
