import { cache } from "react";

import {
	expandAllProviderRegions,
	models as modelDefinitions,
	type ModelDefinition,
	type ProviderModelMapping,
	getVirtualModelTarget,
} from "@llmgateway/models";
import { pickMediaMappingFields } from "@llmgateway/shared/media-pricing";

import { fetchModels } from "./fetch-models";

import type {
	ApiModel,
	ApiModelProviderMapping,
	TimeBasedTokenPrices,
} from "@llmgateway/shared/components";

function fromTimeBasedPrices(prices: TimeBasedTokenPrices) {
	return {
		...prices,
		cachedInputPrice: optional(prices.cachedInputPrice),
	};
}

function optional<T>(value: T | null | undefined): T | undefined {
	return value ?? undefined;
}

function mappingKey(mapping: {
	providerId: string;
	region?: string | null;
}): string {
	return `${mapping.providerId}:${mapping.region ?? "global"}`;
}

function apiMappingToDefinition(
	mapping: ApiModelProviderMapping,
	staticMapping?: ProviderModelMapping,
): ProviderModelMapping {
	return {
		...staticMapping,
		...pickMediaMappingFields(mapping),
		providerId: mapping.providerId as ProviderModelMapping["providerId"],
		externalId: mapping.externalId,
		region: optional(mapping.region),
		inputPrice: optional(mapping.inputPrice),
		outputPrice: optional(mapping.outputPrice),
		cachedInputPrice: optional(mapping.cachedInputPrice),
		cacheWriteInputPrice: optional(mapping.cacheWriteInputPrice),
		cacheWriteInputPrice1h: optional(mapping.cacheWriteInputPrice1h),
		imageInputPrice: optional(mapping.imageInputPrice),
		imageOutputPrice: optional(mapping.imageOutputPrice),
		imageInputTokensByResolution: optional(
			mapping.imageInputTokensByResolution,
		),
		imageOutputTokensByResolution: optional(
			mapping.imageOutputTokensByResolution,
		),
		inputCharacterPrice: optional(mapping.inputCharacterPrice),
		inputAudioPrice: optional(mapping.inputAudioPrice),
		cachedInputAudioPrice: optional(mapping.cachedInputAudioPrice),
		outputAudioPrice: optional(mapping.outputAudioPrice),
		requestPrice: optional(mapping.requestPrice),
		ocrPagePrice: optional(mapping.ocrPagePrice),
		inputAudioHourPrice: optional(mapping.inputAudioHourPrice),
		contextSize: optional(mapping.contextSize),
		maxOutput: optional(mapping.maxOutput),
		quantization: optional(
			mapping.quantization,
		) as ProviderModelMapping["quantization"],
		streaming: mapping.streaming,
		vision: optional(mapping.vision),
		audio: optional(mapping.audio),
		document: optional(mapping.document),
		reasoning: optional(mapping.reasoning),
		reasoningEfforts: optional(
			mapping.reasoningEfforts,
		) as ProviderModelMapping["reasoningEfforts"],
		reasoningOutput: optional(
			mapping.reasoningOutput,
		) as ProviderModelMapping["reasoningOutput"],
		reasoningMaxTokens: optional(mapping.reasoningMaxTokens),
		rerank: optional(mapping.rerank),
		tools: optional(mapping.tools),
		jsonOutput: optional(mapping.jsonOutput),
		jsonOutputSchema: optional(mapping.jsonOutputSchema),
		webSearch: optional(mapping.webSearch),
		webSearchPrice: optional(mapping.webSearchPrice),
		realtime: optional(mapping.realtime),
		realtimeTranscription: optional(mapping.realtimeTranscription),
		realtimeTranscriptionTurnDetection: optional(
			mapping.realtimeTranscriptionTurnDetection,
		),
		supportedVoices: optional(mapping.supportedVoices),
		supportedParameters: optional(
			mapping.supportedParameters,
		) as ProviderModelMapping["supportedParameters"],
		supportedVideoSizes: optional(mapping.supportedVideoSizes),
		supportedVideoDurationsSeconds: optional(
			mapping.supportedVideoDurationsSeconds,
		),
		supportedVideoDurationsSecondsImageToVideo: optional(
			mapping.supportedVideoDurationsSecondsImageToVideo,
		),
		supportsVideoAudio: optional(mapping.supportsVideoAudio),
		supportsVideoWithoutAudio: optional(mapping.supportsVideoWithoutAudio),
		perSecondPrice: optional(mapping.perSecondPrice),
		perImagePrice: optional(mapping.perImagePrice),
		pricingTiers: optional(mapping.pricingTiers)?.map((tier) => ({
			...tier,
			upToTokens: tier.upToTokens ?? Infinity,
			cachedInputPrice: optional(tier.cachedInputPrice),
			cacheReadInputPrice: optional(tier.cacheReadInputPrice),
			cacheWriteInputPrice: optional(tier.cacheWriteInputPrice),
			cacheWriteInputPrice1h: optional(tier.cacheWriteInputPrice1h),
			peakPricing: tier.peakPricing
				? {
						peak: fromTimeBasedPrices(tier.peakPricing.peak),
						offPeak: fromTimeBasedPrices(tier.peakPricing.offPeak),
					}
				: undefined,
		})),
		peakPricing: mapping.peakPricing
			? {
					peak: fromTimeBasedPrices(mapping.peakPricing.peak),
					offPeak: fromTimeBasedPrices(mapping.peakPricing.offPeak),
					hoursUtc: mapping.peakPricing.hoursUtc,
					offPeakDaysUtc: optional(mapping.peakPricing.offPeakDaysUtc),
				}
			: undefined,
		serviceTiers: optional(
			mapping.serviceTiers,
		) as ProviderModelMapping["serviceTiers"],
		stability: optional(mapping.stability),
		deprecatedAt: mapping.deprecatedAt
			? new Date(mapping.deprecatedAt)
			: undefined,
		deactivatedAt: mapping.deactivatedAt
			? new Date(mapping.deactivatedAt)
			: mapping.source === "catalogue" &&
				  staticMapping?.externalId === mapping.externalId
				? staticMapping.deactivatedAt
				: undefined,
	};
}

/** Merge the API-backed catalogue into a static definition. API mappings are
 * authoritative because they also contain approved Airside listings, while
 * unmatched static mappings remain as a safe fallback during DB sync — except
 * for a provider whose listing the carrier paused or delisted. */
export function mergeApiModelDefinition(
	apiModel: ApiModel,
	staticModel?: ModelDefinition,
): ModelDefinition {
	const staticMappings = staticModel
		? expandAllProviderRegions(staticModel.providers)
		: [];
	const staticByKey = new Map(
		staticMappings.map((mapping) => [mappingKey(mapping), mapping]),
	);
	const apiKeys = new Set(apiModel.mappings.map(mappingKey));
	const globalApiProviderIds = new Set(
		apiModel.mappings
			.filter((mapping) => (mapping.region ?? null) === null)
			.map((mapping) => mapping.providerId),
	);
	const unlistedProviderIds = new Set(apiModel.unlistedProviderIds);
	const providers = [
		...apiModel.mappings
			.filter((mapping) => mapping.status === "active")
			.map((mapping) =>
				apiMappingToDefinition(mapping, staticByKey.get(mappingKey(mapping))),
			),
		...staticMappings.filter(
			(mapping) =>
				!apiKeys.has(mappingKey(mapping)) &&
				!globalApiProviderIds.has(mapping.providerId) &&
				!unlistedProviderIds.has(mapping.providerId),
		),
	];

	if (staticModel) {
		return { ...staticModel, providers } as ModelDefinition;
	}

	return {
		id: apiModel.id as ModelDefinition["id"],
		name: apiModel.name ?? apiModel.id,
		aliases: apiModel.aliases ?? undefined,
		description: apiModel.description ?? undefined,
		family: apiModel.family,
		releasedAt: apiModel.releasedAt ? new Date(apiModel.releasedAt) : undefined,
		free: apiModel.free ?? undefined,
		output: (apiModel.output ?? undefined) as ModelDefinition["output"],
		imageInputRequired: apiModel.imageInputRequired ?? undefined,
		stability: apiModel.stability ?? undefined,
		providers,
	};
}

/** The merged definition, or null when every mapping belongs to a listing
 * that is out of service: the model has no public page until a relist. */
export function publicModelDefinition(
	apiModel: ApiModel,
	staticModel?: ModelDefinition,
): ModelDefinition | null {
	const merged = mergeApiModelDefinition(apiModel, staticModel);
	return merged.providers.length > 0 ? merged : null;
}

/** Models whose /models/{id} page renders. The timeline also lists retired
 * releases, whose page is a 404. */
export function publicModelIds(apiModels: ApiModel[]): ReadonlySet<string> {
	const staticModelById = new Map<string, ModelDefinition>(
		modelDefinitions.map((model) => [model.id, model]),
	);
	return new Set(
		apiModels
			.filter((model) =>
				publicModelDefinition(model, staticModelById.get(model.id)),
			)
			.map((model) => model.id),
	);
}

/** Public model definition from both catalogue sources. */
export const findPublicModelDefinition = cache(async (modelId: string) => {
	return resolvePublicModelDefinition(modelId, await fetchModels());
});
export function resolvePublicModelDefinition(
	modelId: string,
	apiModels: ApiModel[],
): (ModelDefinition & { virtualModelTarget?: string }) | null {
	const virtualTarget = getVirtualModelTarget(modelId);
	const canonicalId = virtualTarget?.id ?? modelId;
	const staticModel = modelDefinitions.find(
		(model) => model.id === canonicalId,
	) as ModelDefinition | undefined;
	const apiModel = apiModels.find((model) => model.id === canonicalId);
	const resolved = apiModel
		? publicModelDefinition(apiModel, staticModel)
		: (staticModel ?? null);
	if (!resolved || !virtualTarget) {
		return resolved;
	}
	return {
		...resolved,
		id: modelId,
		name: modelId,
		aliases: [],
		virtualModelTarget: canonicalId,
	};
}
