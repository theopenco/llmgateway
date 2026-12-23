import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import {
	publicCertification,
	publicCertificationSchema,
} from "@/lib/airside-certification.js";
import {
	effectiveCarrierProfile,
	publicAirsideProfile,
	publicAirsideProfileSchema,
} from "@/lib/airside-profile.js";
import { findArenaMatch, getArenaBenchmarks } from "@/lib/arena-benchmarks.js";
import { getDynamicRouteProviderOptions } from "@/lib/dynamic-route-providers.js";
import {
	loadModelPerformance,
	MODEL_WINDOW_HOURS,
} from "@/lib/model-performance.js";
import { loadPublicDiscounts } from "@/lib/public-discounts.js";
import { createRoute } from "@/utils/create-route.js";

import {
	db,
	DISCOUNT_EXCLUDABLE_COST_TYPES,
	getEffectiveProviders,
} from "@llmgateway/db";
import {
	BATCH_ENDPOINTS,
	expandVirtualModels,
	getBatchEndpoints,
	getInferenceLocation,
	getRegionLabel,
	getVirtualAliasName,
	INFERENCE_LOCATIONS,
	models as modelDefinitions,
	providers as providerDefinitions,
	type ModelDefinition,
	type PeakPricing,
	type ProviderModelMapping,
} from "@llmgateway/models";
import {
	formatMonthLabel,
	MODEL_SEARCH_MAX_PAGE_SIZE,
	MODEL_SEARCH_MAX_QUERY_LENGTH,
	searchModelEntries,
	searchModelProviders,
	type ModelSearchEntry,
	type ModelSearchProvider,
} from "@llmgateway/shared";
import {
	pickMediaMappingFields,
	takesDiscounts,
} from "@llmgateway/shared/media-pricing";

import type { ServerTypes } from "@/vars.js";

export const internalModels = new OpenAPIHono<ServerTypes>();

const modelDefinitionsById = new Map(
	(modelDefinitions as readonly ModelDefinition[]).map((modelDefinition) => [
		modelDefinition.id,
		modelDefinition,
	]),
);

// Provider schema
const providerSchema = z.object({
	id: z.string(),
	createdAt: z.coerce.date(),
	name: z.string().nullable(),
	description: z.string().nullable(),
	cancellation: z.boolean().nullable(),
	color: z.string().nullable(),
	website: z.string().nullable(),
	announcement: z.string().nullable(),
	modelCardBadge: z.string().nullable(),
	// Branding uploaded by the Airside carrier that claimed this provider.
	airsideLogoUrl: z.string().nullable(),
	airsideIconUrl: z.string().nullable(),
	// Self-declared public profile of a custom Airside carrier (display only).
	airsideProfile: publicAirsideProfileSchema.nullable(),
	// Airworthy certificate, present only while it is active, unexpired and
	// the carrier's live profile still matches what it attests.
	airsideCertification: publicCertificationSchema.nullable(),
	status: z.enum(["active", "inactive"]),
});

const timeBasedTokenPricesSchema = z.object({
	inputPrice: z.string(),
	outputPrice: z.string(),
	cachedInputPrice: z.string().nullable(),
});

// Pricing tier schema
const pricingTierSchema = z.object({
	name: z.string(),
	upToTokens: z.number().nullable(),
	inputPrice: z.string(),
	outputPrice: z.string(),
	cachedInputPrice: z.string().nullable(),
	cacheReadInputPrice: z.string().nullable(),
	cacheWriteInputPrice: z.string().nullable(),
	cacheWriteInputPrice1h: z.string().nullable(),
	// Per-tier peak/off-peak rates; the schedule is the mapping's peakPricing.
	peakPricing: z
		.object({
			peak: timeBasedTokenPricesSchema,
			offPeak: timeBasedTokenPricesSchema,
		})
		.nullable(),
});

function serializeTimeBasedPrices(
	rates: PeakPricing["peak"],
): z.infer<typeof timeBasedTokenPricesSchema> {
	return {
		inputPrice: String(rates.inputPrice),
		outputPrice: String(rates.outputPrice),
		cachedInputPrice:
			rates.cachedInputPrice !== undefined
				? String(rates.cachedInputPrice)
				: null,
	};
}

const peakPricingSchema = z.object({
	peak: timeBasedTokenPricesSchema,
	offPeak: timeBasedTokenPricesSchema,
	hoursUtc: z.array(z.tuple([z.number(), z.number()])),
	offPeakDaysUtc: z.array(z.number()).nullable(),
});

// Model provider mapping schema
const modelProviderMappingSchema = z.object({
	id: z.string(),
	createdAt: z.coerce.date(),
	modelId: z.string(),
	providerId: z.string(),
	externalId: z.string(),
	region: z.string().nullable(),
	// Derived from the region via packages/models; "global" when region-less.
	inferenceLocation: z.enum(INFERENCE_LOCATIONS),
	regionLabel: z.string().nullable(),
	inputPrice: z.string().nullable(),
	outputPrice: z.string().nullable(),
	cachedInputPrice: z.string().nullable(),
	cacheWriteInputPrice: z.string().nullable(),
	cacheWriteInputPrice1h: z.string().nullable(),
	imageInputPrice: z.string().nullable(),
	imageOutputPrice: z.string().nullable(),
	imageInputTokensByResolution: z.record(z.string(), z.number()).nullable(),
	imageOutputTokensByResolution: z.record(z.string(), z.number()).nullable(),
	inputCharacterPrice: z.string().nullable(),
	inputAudioPrice: z.string().nullable(),
	cachedInputAudioPrice: z.string().nullable(),
	outputAudioPrice: z.string().nullable(),
	requestPrice: z.string().nullable(),
	inputAudioHourPrice: z.string().nullable(),
	contextSize: z.number().nullable(),
	maxOutput: z.number().nullable(),
	quantization: z
		.enum(["int4", "int8", "fp4", "fp6", "fp8", "fp16", "bf16", "fp32"])
		.nullable(),
	streaming: z.boolean(),
	vision: z.boolean().nullable(),
	audio: z.boolean().nullable(),
	document: z.boolean().nullable(),
	reasoning: z.boolean().nullable(),
	reasoningEfforts: z
		.array(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))
		.nullable(),
	reasoningOutput: z.string().nullable(),
	reasoningMaxTokens: z.boolean().nullable(),
	rerank: z.boolean().nullable(),
	tools: z.boolean().nullable(),
	jsonOutput: z.boolean().nullable(),
	jsonOutputSchema: z.boolean().nullable(),
	webSearch: z.boolean().nullable(),
	webSearchPrice: z.string().nullable(),
	realtime: z.boolean().nullable(),
	realtimeProtocol: z.literal("live").nullable(),
	speechGenerations: z.boolean().nullable(),
	realtimeTranscription: z.boolean().nullable(),
	realtimeTranscriptionTurnDetection: z.boolean().nullable(),
	supportedVoices: z.array(z.string()).nullable(),
	batchEndpoints: z.array(z.enum(BATCH_ENDPOINTS)).nullable(),
	discount: z.string().nullable(),
	/** Cost types the discount leaves at full price (e.g. "web_search"). */
	discountExcludedCostTypes: z.array(z.enum(DISCOUNT_EXCLUDABLE_COST_TYPES)),
	stability: z.enum(["stable", "beta", "unstable", "experimental"]).nullable(),
	supportedParameters: z.array(z.string()).nullable(),
	supportedVideoSizes: z.array(z.string()).nullable(),
	supportedVideoDurationsSeconds: z.array(z.number()).nullable(),
	supportedVideoDurationsSecondsImageToVideo: z.array(z.number()).nullable(),
	supportsVideoAudio: z.boolean().nullable(),
	supportsVideoWithoutAudio: z.boolean().nullable(),
	perSecondPrice: z.record(z.string(), z.string()).nullable(),
	perImagePrice: z.record(z.string(), z.string()).nullable(),
	// Image and video mappings only; absent where the mapping declares none.
	videoOutputPrice: z
		.union([z.string(), z.record(z.string(), z.string())])
		.optional(),
	cachedImageInputPrice: z.string().optional(),
	imageOutputTokenEstimates: z.record(z.string(), z.number()).optional(),
	perImagePriceByPixels: z
		.array(z.object({ upToPixels: z.number(), price: z.string() }))
		.optional(),
	perInputImagePrice: z.string().optional(),
	freeInputImages: z.number().optional(),
	maxInputImages: z.number().optional(),
	maxImagesPerRequest: z.number().optional(),
	supportedImageResolutions: z.array(z.string()).optional(),
	supportsTransparentBackground: z.boolean().optional(),
	svgOutput: z.boolean().optional(),
	svgOnly: z.boolean().optional(),
	supportsVideoStartFrame: z.boolean().optional(),
	supportsVideoEndFrame: z.boolean().optional(),
	supportsVideoDraft: z.boolean().optional(),
	supportsVideoAutoDuration: z.boolean().optional(),
	videoDurationFollowsAudio: z.boolean().optional(),
	pricingTiers: z.array(pricingTierSchema).nullable(),
	peakPricing: peakPricingSchema.nullable(),
	serviceTiers: z.array(z.string()).nullable(),
	deprecatedAt: z.coerce.date().nullable(),
	deactivatedAt: z.coerce.date().nullable(),
	status: z.enum(["active", "inactive"]),
});

// Model schema with mappings
const modelSchema = z.object({
	id: z.string(),
	createdAt: z.coerce.date(),
	releasedAt: z.coerce.date().nullable(),
	name: z.string().nullable(),
	aliases: z.array(z.string()).nullable(),
	description: z.string().nullable(),
	family: z.string(),
	free: z.boolean().nullable(),
	output: z.array(z.string()).nullable(),
	imageInputRequired: z.boolean().nullable(),
	stability: z.enum(["stable", "beta", "unstable", "experimental"]).nullable(),
	status: z.enum(["active", "inactive"]),
	mappings: z.array(modelProviderMappingSchema),
	// Providers whose Airside listing of this model is paused or delisted. A
	// static catalogue mapping of the same pair must not be shown either.
	unlistedProviderIds: z.array(z.string()),
});

// GET /internal/models - Returns models with mappings sorted by createdAt desc
const getModelsRoute = createRoute({
	operationId: "internal_get_models",
	summary: "Get all models",
	description:
		"Returns all models with their provider mappings, sorted by createdAt descending",
	method: "get",
	path: "/models",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						models: z.array(modelSchema),
					}),
				},
			},
			description: "List of all models with their provider mappings",
		},
	},
});

internalModels.openapi(getModelsRoute, async (c) => {
	const now = new Date();

	const [models, activeMappings, unlistedMappings, getPublicDiscount] =
		await Promise.all([
			db.query.model.findMany({
				where: {
					status: { eq: "active" },
				},
				orderBy: {
					createdAt: "desc",
				},
			}),
			db.query.modelProviderMapping.findMany({
				where: {
					status: { eq: "active" },
				},
				orderBy: {
					createdAt: "desc",
				},
			}),
			db.query.modelProviderMapping.findMany({
				where: {
					status: { eq: "inactive" },
					source: { eq: "airside" },
					region: { isNull: true },
				},
				columns: { modelId: true, providerId: true },
			}),
			loadPublicDiscounts(),
		]);
	const unlistedProviderIdsByModelId = new Map<string, string[]>();
	for (const mapping of unlistedMappings) {
		const providerIds = unlistedProviderIdsByModelId.get(mapping.modelId) ?? [];
		providerIds.push(mapping.providerId);
		unlistedProviderIdsByModelId.set(mapping.modelId, providerIds);
	}

	const mappingsByModelId = new Map<string, typeof activeMappings>();
	for (const mapping of activeMappings) {
		const existing = mappingsByModelId.get(mapping.modelId);
		if (existing) {
			existing.push(mapping);
		} else {
			mappingsByModelId.set(mapping.modelId, [mapping]);
		}
	}

	// Transform and apply effective discount
	const transformedModels = models.map((model) => ({
		...model,
		unlistedProviderIds: unlistedProviderIdsByModelId.get(model.id) ?? [],
		mappings: (mappingsByModelId.get(model.id) ?? []).map((mapping) => {
			const sharedMapping: ProviderModelMapping | null =
				modelDefinitionsById
					.get(model.id)
					?.providers.find(
						(provider) => provider.providerId === mapping.providerId,
					) ?? null;
			const publicDiscount =
				!takesDiscounts(model.output) ||
				(mapping.deactivatedAt && mapping.deactivatedAt <= now)
					? null
					: getPublicDiscount(mapping.providerId, model.id);
			return {
				...mapping,
				inferenceLocation: getInferenceLocation(
					mapping.providerId,
					mapping.region,
				),
				regionLabel: getRegionLabel(mapping.providerId, mapping.region) ?? null,
				discount: publicDiscount?.discountPercent ?? null,
				discountExcludedCostTypes: publicDiscount?.excludedCostTypes ?? [],
				quantization:
					mapping.source === "airside"
						? mapping.quantization
						: (sharedMapping?.quantization ?? null),
				// Airside-materialized mappings carry their own efforts in the DB
				// row; static rows are served from the shared definition.
				reasoningEfforts:
					mapping.source === "airside"
						? ((mapping.reasoningEfforts as
								NonNullable<typeof sharedMapping>["reasoningEfforts"] | null) ??
							null)
						: (sharedMapping?.reasoningEfforts ?? null),
				reasoningMaxTokens:
					mapping.source === "airside"
						? mapping.reasoningMaxTokens
						: (sharedMapping?.reasoningMaxTokens ?? null),
				rerank: sharedMapping?.rerank ?? null,
				audio: mapping.audio ?? sharedMapping?.audio ?? null,
				document: sharedMapping?.document ?? null,
				realtime: sharedMapping?.realtime ?? null,
				realtimeProtocol: sharedMapping?.realtimeProtocol ?? null,
				speechGenerations: sharedMapping?.speechGenerations ?? null,
				realtimeTranscription: sharedMapping?.realtimeTranscription ?? null,
				realtimeTranscriptionTurnDetection:
					sharedMapping?.realtimeTranscriptionTurnDetection ?? null,
				supportedVoices: sharedMapping?.supportedVoices ?? null,
				batchEndpoints: getBatchEndpoints(
					{
						providerId: mapping.providerId,
						deprecatedAt: mapping.deprecatedAt,
						deactivatedAt: mapping.deactivatedAt,
						streaming: sharedMapping?.streaming ?? mapping.streaming,
						realtime: sharedMapping?.realtime,
						realtimeTranscription: sharedMapping?.realtimeTranscription,
						embeddings: sharedMapping?.embeddings,
					},
					{ output: model.output },
					now,
				),
				imageOutputPrice:
					sharedMapping?.imageOutputPrice !== undefined
						? String(sharedMapping.imageOutputPrice)
						: null,
				imageInputTokensByResolution:
					sharedMapping?.imageInputTokensByResolution ?? null,
				imageOutputTokensByResolution:
					sharedMapping?.imageOutputTokensByResolution ?? null,
				inputCharacterPrice:
					sharedMapping?.inputCharacterPrice !== undefined
						? String(sharedMapping.inputCharacterPrice)
						: null,
				inputAudioPrice:
					sharedMapping?.inputAudioPrice !== undefined
						? String(sharedMapping.inputAudioPrice)
						: null,
				cachedInputAudioPrice:
					sharedMapping?.cachedInputAudioPrice !== undefined
						? String(sharedMapping.cachedInputAudioPrice)
						: null,
				outputAudioPrice:
					sharedMapping?.outputAudioPrice !== undefined
						? String(sharedMapping.outputAudioPrice)
						: null,
				inputAudioHourPrice:
					sharedMapping?.inputAudioHourPrice !== undefined
						? String(sharedMapping.inputAudioHourPrice)
						: null,
				supportedVideoSizes: sharedMapping?.supportedVideoSizes ?? null,
				supportedVideoDurationsSeconds:
					sharedMapping?.supportedVideoDurationsSeconds ?? null,
				supportedVideoDurationsSecondsImageToVideo:
					sharedMapping?.supportedVideoDurationsSecondsImageToVideo ?? null,
				supportsVideoAudio: sharedMapping?.supportsVideoAudio ?? null,
				supportsVideoWithoutAudio:
					sharedMapping?.supportsVideoWithoutAudio ?? null,
				perSecondPrice: sharedMapping?.perSecondPrice
					? Object.fromEntries(
							Object.entries(sharedMapping.perSecondPrice).map(
								([key, price]) => [key, price.toString()],
							),
						)
					: null,
				perImagePrice: sharedMapping?.perImagePrice
					? Object.fromEntries(
							Object.entries(sharedMapping.perImagePrice).map(
								([key, price]) => [key, price.toString()],
							),
						)
					: null,
				...pickMediaMappingFields(sharedMapping),
				// Airside-owned rows bill one flat filed price pair; the gateway drops
				// inherited tiers and peak windows, so the directory must too.
				pricingTiers: (() => {
					if (mapping.source === "airside") {
						return null;
					}
					const regionDef = mapping.region
						? sharedMapping?.regions?.find((r) => r.id === mapping.region)
						: null;
					const rawTiers =
						regionDef?.pricingTiers ?? sharedMapping?.pricingTiers ?? null;
					if (!rawTiers) {
						return null;
					}
					return rawTiers.map((t) => ({
						name: t.name,
						upToTokens: isFinite(t.upToTokens) ? t.upToTokens : null,
						inputPrice: String(t.inputPrice),
						outputPrice: String(t.outputPrice),
						cachedInputPrice:
							t.cachedInputPrice !== undefined
								? String(t.cachedInputPrice)
								: null,
						cacheReadInputPrice:
							t.cacheReadInputPrice !== undefined
								? String(t.cacheReadInputPrice)
								: null,
						cacheWriteInputPrice:
							t.cacheWriteInputPrice !== undefined
								? String(t.cacheWriteInputPrice)
								: null,
						cacheWriteInputPrice1h:
							t.cacheWriteInputPrice1h !== undefined
								? String(t.cacheWriteInputPrice1h)
								: null,
						peakPricing: t.peakPricing
							? {
									peak: serializeTimeBasedPrices(t.peakPricing.peak),
									offPeak: serializeTimeBasedPrices(t.peakPricing.offPeak),
								}
							: null,
					}));
				})(),
				peakPricing:
					mapping.source !== "airside" && sharedMapping?.peakPricing
						? {
								peak: serializeTimeBasedPrices(sharedMapping.peakPricing.peak),
								offPeak: serializeTimeBasedPrices(
									sharedMapping.peakPricing.offPeak,
								),
								hoursUtc: sharedMapping.peakPricing.hoursUtc.map(
									([start, end]) => [start, end] as [number, number],
								),
								offPeakDaysUtc: sharedMapping.peakPricing.offPeakDaysUtc
									? [...sharedMapping.peakPricing.offPeakDaysUtc]
									: null,
							}
						: null,
				serviceTiers: (() => {
					const tiers = sharedMapping?.serviceTiers ?? null;
					if (!tiers || tiers.length === 0) {
						return null;
					}
					const tierRegions = sharedMapping?.serviceTierRegions;
					if (tierRegions && tierRegions.length > 0) {
						const effectiveRegion =
							mapping.region ??
							(tierRegions.includes("global") ? "global" : undefined);
						if (!effectiveRegion || !tierRegions.includes(effectiveRegion)) {
							return null;
						}
					}
					return tiers;
				})(),
			};
		}),
	}));

	return c.json({ models: transformedModels });
});

// GET /internal/models/search - Lightweight ranked search for the ⌘K palette
const modelSearchResultSchema = z.object({
	id: z.string(),
	name: z.string(),
	family: z.string(),
	addedAt: z.string().nullable(),
	free: z.boolean(),
	providerIds: z.array(z.string()),
	monthKey: z.string(),
	monthLabel: z.string(),
});

const modelSearchProviderSchema = z.object({
	id: z.string(),
	name: z.string(),
});

const searchModelsRoute = createRoute({
	operationId: "internal_search_models",
	summary: "Search models",
	description:
		"Ranked model search for the command palette. Without a query the catalogue is paged newest month first; with one, hits are ranked by relevance. Follow `nextCursor` to load the next page.",
	method: "get",
	path: "/models/search",
	request: {
		query: z.object({
			q: z.string().max(MODEL_SEARCH_MAX_QUERY_LENGTH).optional(),
			cursor: z.string().max(64).optional(),
			limit: z.coerce
				.number()
				.int()
				.min(1)
				.max(MODEL_SEARCH_MAX_PAGE_SIZE)
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						models: z.array(modelSearchResultSchema),
						// Matching providers, only on the first page of a query.
						providers: z.array(modelSearchProviderSchema),
						nextCursor: z.string().nullable(),
						total: z.number(),
						groupedByMonth: z.boolean(),
					}),
				},
			},
			description: "One page of search results",
		},
	},
});

interface ModelSearchRows {
	models: Array<{
		id: string;
		name: string;
		family: string;
		aliases: string[] | null;
		createdAt: Date;
		releasedAt: Date | null;
		free: boolean | null;
	}>;
	mappings: Array<{
		modelId: string;
		providerId: string;
		deactivatedAt: Date | null;
		requestPrice: string | null;
	}>;
	providers: ModelSearchProvider[];
}

// The palette queries on every keystroke, so the narrow rows it needs are
// memoised per process for a short window instead of re-read per request.
const MODEL_SEARCH_ROWS_TTL_MS = 30_000;
let modelSearchRowsMemo: {
	loadedAt: number;
	rows: Promise<ModelSearchRows>;
} | null = null;

export function resetModelSearchRowsMemo() {
	modelSearchRowsMemo = null;
}

async function fetchModelSearchRows(): Promise<ModelSearchRows> {
	const [models, mappings, providers, claims] = await Promise.all([
		db.query.model.findMany({
			where: { status: { eq: "active" } },
			columns: {
				id: true,
				name: true,
				family: true,
				aliases: true,
				createdAt: true,
				releasedAt: true,
				free: true,
			},
		}),
		db.query.modelProviderMapping.findMany({
			where: { status: { eq: "active" } },
			columns: {
				modelId: true,
				providerId: true,
				deactivatedAt: true,
				requestPrice: true,
			},
		}),
		db.query.provider.findMany({
			where: { status: { eq: "active" } },
			columns: { id: true, name: true },
		}),
		db.query.providerClaim.findMany({
			where: { status: { eq: "active" } },
			columns: { providerId: true, customName: true },
		}),
	]);
	const publicProviderIds = getPublicProviderIds(claims);
	const customNameByProvider = new Map(
		claims.map((claim) => [claim.providerId, claim.customName]),
	);
	return {
		models,
		mappings: mappings.filter((mapping) =>
			publicProviderIds.has(mapping.providerId),
		),
		providers: providers
			.filter((provider) => publicProviderIds.has(provider.id))
			.map((provider) => ({
				id: provider.id,
				name:
					customNameByProvider.get(provider.id) ?? provider.name ?? provider.id,
			})),
	};
}

function loadModelSearchRows(): Promise<ModelSearchRows> {
	const now = Date.now();
	if (
		modelSearchRowsMemo &&
		now - modelSearchRowsMemo.loadedAt < MODEL_SEARCH_ROWS_TTL_MS
	) {
		return modelSearchRowsMemo.rows;
	}
	const rows = fetchModelSearchRows();
	const memo = { loadedAt: now, rows };
	modelSearchRowsMemo = memo;
	rows.catch(() => {
		if (modelSearchRowsMemo === memo) {
			modelSearchRowsMemo = null;
		}
	});
	return rows;
}

export function buildModelSearchEntries(
	rows: ModelSearchRows,
	now: Date = new Date(),
): ModelSearchEntry[] {
	const providerNameById = new Map(
		rows.providers.map((provider) => [provider.id, provider.name]),
	);
	const activeMappingsByModel = new Map<string, ModelSearchRows["mappings"]>();
	for (const mapping of rows.mappings) {
		if (mapping.deactivatedAt && mapping.deactivatedAt <= now) {
			continue;
		}
		const existing = activeMappingsByModel.get(mapping.modelId);
		if (existing) {
			existing.push(mapping);
		} else {
			activeMappingsByModel.set(mapping.modelId, [mapping]);
		}
	}
	const entries = rows.models.flatMap((model) => {
		const active = activeMappingsByModel.get(model.id);
		if (model.id === "custom" || !active) {
			return [];
		}
		const providerIds = Array.from(
			new Set(active.map((mapping) => mapping.providerId)),
		);
		return [
			{
				id: model.id,
				name: model.name,
				family: model.family,
				aliases: model.aliases ?? [],
				addedAt: (model.createdAt ?? model.releasedAt)?.toISOString() ?? null,
				free:
					model.free === true &&
					active.some(
						(mapping) =>
							!mapping.requestPrice || parseFloat(mapping.requestPrice) === 0,
					),
				providerIds,
				providerNames: providerIds.map(
					(providerId) => providerNameById.get(providerId) ?? providerId,
				),
			},
		];
	});
	const expanded = expandVirtualModels(entries, getVirtualAliasName);
	// An alias with its own row must not also match its target, or the two tie.
	const ids = new Set(expanded.map((entry) => entry.id));
	return expanded.map((entry) => ({
		...entry,
		aliases: entry.aliases.filter((alias) => !ids.has(alias)),
	}));
}

internalModels.openapi(searchModelsRoute, async (c) => {
	const { q, cursor, limit } = c.req.valid("query");
	const rows = await loadModelSearchRows();
	const page = searchModelEntries(buildModelSearchEntries(rows), {
		query: q,
		cursor,
		limit,
	});
	const providers = cursor
		? []
		: searchModelProviders(
				rows.providers.filter((provider) => provider.name !== "LLM Gateway"),
				q,
			);
	return c.json({
		models: page.items.map(({ entry, monthKey }) => ({
			id: entry.id,
			name: entry.name,
			family: entry.family,
			addedAt: entry.addedAt,
			free: entry.free,
			providerIds: entry.providerIds,
			monthKey,
			monthLabel: formatMonthLabel(monthKey),
		})),
		providers,
		nextCursor: page.nextCursor,
		total: page.total,
		groupedByMonth: page.groupedByMonth,
	});
});

// GET /internal/providers - Returns providers sorted by createdAt desc
const getProvidersRoute = createRoute({
	operationId: "internal_get_providers",
	summary: "Get all providers",
	description: "Returns all providers, sorted by createdAt descending",
	method: "get",
	path: "/providers",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providers: z.array(providerSchema),
					}),
				},
			},
			description: "List of all providers",
		},
	},
});

internalModels.openapi(getProvidersRoute, async (c) => {
	const [providers, activeClaims] = await Promise.all([
		db.query.provider.findMany({
			where: {
				status: { eq: "active" },
			},
			orderBy: {
				createdAt: "desc",
			},
		}),
		db.query.providerClaim.findMany({
			where: { status: { eq: "active" } },
			columns: {
				id: true,
				providerId: true,
				kind: true,
				customName: true,
				customDescription: true,
				logoUrl: true,
				iconUrl: true,
				website: true,
				privacyPolicyUrl: true,
				termsUrl: true,
				statusPageUrl: true,
				legalEntity: true,
				headquarters: true,
				apiTraining: true,
				promptLogging: true,
				retentionPeriod: true,
				gdpr: true,
				soc2: true,
				iso27001: true,
				hipaa: true,
				profileUpdatedAt: true,
			},
		}),
	]);
	const publicProviderIds = getPublicProviderIds(activeClaims);
	const brandingByProvider = new Map(
		activeClaims.map((claim) => [claim.providerId, claim]),
	);
	const airsideProfileFor = (
		claim: (typeof activeClaims)[number] | undefined,
	) => (claim ? publicAirsideProfile(claim) : null);
	const activeCertifications =
		activeClaims.length > 0
			? await db.query.providerCertification.findMany({
					where: {
						status: { eq: "active" },
						providerClaimId: { in: activeClaims.map((claim) => claim.id) },
					},
				})
			: [];
	const certificationByClaim = new Map(
		activeCertifications.map((row) => [row.providerClaimId, row]),
	);
	const airsideCertificationFor = (
		claim: (typeof activeClaims)[number] | undefined,
	) =>
		claim
			? publicCertification(
					certificationByClaim.get(claim.id),
					effectiveCarrierProfile(claim),
				)
			: null;

	// modelCardBadge only exists in the catalogue, not the provider table
	return c.json({
		providers: providers
			.filter((provider) => publicProviderIds.has(provider.id))
			.map((provider) => ({
				...provider,
				name: brandingByProvider.get(provider.id)?.customName ?? provider.name,
				// Custom carriers keep their description on the claim; the provider
				// row only holds the snapshot taken at approval.
				description:
					brandingByProvider.get(provider.id)?.customDescription ??
					provider.description,
				modelCardBadge:
					providerDefinitions.find((p) => p.id === provider.id)
						?.modelCardBadge ?? null,
				airsideLogoUrl: brandingByProvider.get(provider.id)?.logoUrl ?? null,
				airsideIconUrl: brandingByProvider.get(provider.id)?.iconUrl ?? null,
				airsideProfile: airsideProfileFor(brandingByProvider.get(provider.id)),
				airsideCertification: airsideCertificationFor(
					brandingByProvider.get(provider.id),
				),
			})),
	});
});

const getProviderMarksRoute = createRoute({
	operationId: "internal_get_provider_marks",
	summary: "Get uploaded provider marks",
	description:
		"Returns the mark (icon, else logo) each active Airside carrier uploaded, keyed by provider id",
	method: "get",
	path: "/provider-marks",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ marks: z.record(z.string(), z.string()) }),
				},
			},
			description: "Uploaded provider marks",
		},
	},
});

internalModels.openapi(getProviderMarksRoute, async (c) => {
	const claims = await db.query.providerClaim.findMany({
		where: { status: { eq: "active" } },
		columns: { providerId: true, logoUrl: true, iconUrl: true },
	});
	const marks: Record<string, string> = {};
	for (const claim of claims) {
		const mark = claim.iconUrl ?? claim.logoUrl;
		if (mark) {
			marks[claim.providerId] = mark;
		}
	}
	c.header("Cache-Control", "public, max-age=300");
	return c.json({ marks });
});

// GET /internal/models/{modelId}/benchmarks - Per-provider performance stats
const providerBenchmarkSchema = z.object({
	providerId: z.string(),
	providerName: z.string(),
	logsCount: z
		.number()
		.describe(
			"Measured attempts used for performance, also the display threshold for older clients",
		),
	totalRequests: z
		.number()
		.describe(
			"All requests in the window, including cache hits, cancellations and unmeasured traffic",
		),
	errorsCount: z.number(),
	cachedCount: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	tokensPerSecond: z.number().nullable(),
	requestCount: z.number(),
	ttftCount: z.number(),
	errorRate: z.number(),
	uptime: z.number().nullable(),
	windowHours: z.number(),
});

const arenaScoreSchema = z.object({
	rank: z.number(),
	score: z.number(),
	matchedName: z.string(),
});

const arenaBenchmarkSchema = z.object({
	text: arenaScoreSchema.nullable(),
	code: arenaScoreSchema.nullable(),
	source: z.string(),
	// Null while Arena is unreachable and no earlier snapshot exists.
	fetchedAt: z.string().nullable(),
});

const modelBenchmarksRoute = createRoute({
	operationId: "internal_get_model_benchmarks",
	summary: "Get model benchmarks",
	description:
		"Returns per-provider performance benchmarks and Arena scores for a specific model",
	method: "get",
	path: "/models/{modelId}/benchmarks",
	request: {
		params: z.object({
			modelId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						modelId: z.string(),
						providers: z.array(providerBenchmarkSchema),
						arena: arenaBenchmarkSchema,
					}),
				},
			},
			description: "Per-provider benchmarks and Arena scores for the model",
		},
	},
});

internalModels.openapi(modelBenchmarksRoute, async (c) => {
	const { modelId } = c.req.valid("param");

	const [windowed, arenaBenchmarks] = await Promise.all([
		loadModelPerformance(modelId),
		getArenaBenchmarks(),
	]);
	const providers = windowed.map(
		({ providerId, providerName, totals, metrics }) => ({
			providerId,
			providerName,
			logsCount: metrics.requestCount,
			totalRequests: totals.logsCount,
			requestCount: metrics.requestCount,
			errorsCount: metrics.errorsCount,
			cachedCount: totals.cachedCount,
			avgTimeToFirstToken: metrics.avgTtft,
			ttftCount: metrics.ttftCount,
			tokensPerSecond: metrics.tokensPerSecond,
			errorRate: metrics.errorRate ?? 0,
			uptime: metrics.uptime,
			windowHours: MODEL_WINDOW_HOURS,
		}),
	);

	const textMatch = arenaBenchmarks
		? findArenaMatch(modelId, arenaBenchmarks.text)
		: null;
	const codeMatch = arenaBenchmarks
		? findArenaMatch(modelId, arenaBenchmarks.code)
		: null;

	const arena = {
		text: textMatch
			? {
					rank: textMatch.rank,
					score: textMatch.score,
					matchedName: textMatch.model,
				}
			: null,
		code: codeMatch
			? {
					rank: codeMatch.rank,
					score: codeMatch.score,
					matchedName: codeMatch.model,
				}
			: null,
		source: "https://arena.ai/leaderboard",
		fetchedAt: arenaBenchmarks?.fetchedAt ?? null,
	};

	return c.json({ modelId, providers, arena });
});

// --- Public per-provider uptime/history (last 24h, hourly) ---

const uptimePointSchema = z.object({
	timestamp: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	avgTtft: z.number().nullable(),
	avgDuration: z.number().nullable(),
	totalTokens: z.number(),
});

const uptimeProviderSchema = z.object({
	providerId: z.string(),
	providerName: z.string(),
	logsCount: z
		.number()
		.describe(
			"Measured attempts used for performance, also the display threshold for older clients",
		),
	totalRequests: z
		.number()
		.describe(
			"All requests in the window, including cache hits, cancellations and unmeasured traffic",
		),
	errorsCount: z.number(),
	clientErrorsCount: z
		.number()
		.describe(
			"Always zero in the measured sample; older clients subtract this field",
		),
	totalClientErrors: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	requestCount: z.number(),
	errorRate: z.number().nullable(),
	uptime: z.number().nullable(),
	avgTtft: z.number().nullable(),
	// Streamed-request count behind avgTtft, so callers can gate its display on
	// its own sample size instead of logsCount.
	ttftCount: z.number(),
	avgDuration: z.number().nullable(),
	tokensPerSecond: z.number().nullable(),
	totalTokens: z.number(),
	points: z.array(uptimePointSchema),
});

const modelUptimeSchema = z.object({
	modelId: z.string(),
	windowMinutes: z.number(),
	bucketMinutes: z.number(),
	providers: z.array(uptimeProviderSchema),
});

const modelUptimeRoute = createRoute({
	operationId: "internal_get_model_uptime",
	summary: "Get model uptime",
	description:
		"Returns per-provider token volume, requests, errors, latency, and throughput for a specific model over the last 24 hours, bucketed by hour.",
	method: "get",
	path: "/models/{modelId}/uptime",
	request: {
		params: z.object({
			modelId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: modelUptimeSchema,
				},
			},
			description:
				"Per-provider hourly uptime time series for the last 24 hours.",
		},
	},
});

internalModels.openapi(modelUptimeRoute, async (c) => {
	const { modelId } = c.req.valid("param");

	const windowed = await loadModelPerformance(modelId);
	const providers = windowed.map(
		({ providerId, providerName, totals, metrics, points }) => ({
			providerId,
			providerName,
			...metrics,
			logsCount: metrics.requestCount,
			totalRequests: totals.logsCount,
			clientErrorsCount: 0,
			totalClientErrors: totals.clientErrorsCount,
			gatewayErrorsCount: totals.gatewayErrorsCount,
			upstreamErrorsCount: totals.upstreamErrorsCount,
			totalTokens: totals.totalTokens,
			points: points(),
		}),
	);
	providers.sort((a, b) => b.totalTokens - a.totalTokens);
	return c.json({
		modelId,
		windowMinutes: MODEL_WINDOW_HOURS * 60,
		bucketMinutes: 60,
		providers,
	});
});

const getProviderFacts = createRoute({
	method: "get",
	path: "/provider-facts",
	responses: {
		200: {
			description: "Effective catalogue or carrier-declared provider facts.",
			content: {
				"application/json": {
					schema: z.object({
						providers: z.array(
							z.object({
								id: z.string(),
								modelIds: z.array(z.string()),
								name: z.string(),
								description: z.string(),
								forwardsSafetyIdentifier: z.boolean(),
								env: z.object({
									required: z.record(z.string(), z.string().optional()),
								}),
								color: z.string().optional(),
								website: z.string().nullish(),
								legalEntity: z.string().nullable(),
								headquarters: z.string().nullish(),
								dataPolicy: z
									.object({
										apiTraining: z.boolean().nullable(),
										promptLogging: z.boolean().nullable(),
										retentionPeriod: z.string().nullish(),
										soc2: z
											.union([z.literal(1), z.literal(2)])
											.nullish()
											.openapi({ type: "integer", enum: [1, 2, null] }),
										iso27001: z.boolean().nullish(),
										hipaa: z.boolean().nullish(),
										gdpr: z.boolean().nullish(),
									})
									.nullish(),
							}),
						),
					}),
				},
			},
		},
	},
});
internalModels.openapi(getProviderFacts, async (c) => {
	const [providers, models] = await Promise.all([
		getEffectiveProviders(),
		getDynamicRouteProviderOptions(),
	]);
	return c.json({
		providers: providers.map((provider) => ({
			id: provider.id,
			name: provider.name,
			description: provider.description,
			forwardsSafetyIdentifier: provider.forwardsSafetyIdentifier,
			env: { required: provider.env.required },
			color: provider.color,
			website: provider.website,
			legalEntity: provider.legalEntity,
			headquarters: provider.headquarters,
			dataPolicy: provider.dataPolicy,
			modelIds: models
				.filter((model) =>
					model.providers.some((entry) => entry.id === provider.id),
				)
				.map((model) => model.modelId),
		})),
	});
});
function getPublicProviderIds(
	claims: readonly { providerId: string }[],
): Set<string> {
	return new Set([
		...providerDefinitions.map((provider) => provider.id),
		...claims.map((claim) => claim.providerId),
	]);
}
