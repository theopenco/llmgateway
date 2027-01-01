import { getChatPlanMinimumTier } from "@/chat-plans.js";
import { MEDIA_MAPPING_FIELDS } from "@/media-pricing.js";
import {
	isPremiumModel,
	discountLookupFromMappings,
} from "@/model-categories.js";

import { expandVirtualModels } from "@llmgateway/models";

import type { MediaMappingFields } from "@/media-pricing.js";
import type { BatchEndpoint, InferenceLocation } from "@llmgateway/models";

export interface TimeBasedTokenPrices {
	inputPrice: string;
	outputPrice: string;
	cachedInputPrice: string | null;
}

export interface ApiProvider {
	id: string;
	createdAt: string;
	name: string | null;
	description: string | null;
	cancellation: boolean | null;
	color: string | null;
	website: string | null;
	announcement: string | null;
	modelCardBadge?: string | null;
	serviceTiers?: Array<{
		id: string;
		name: string;
		multiplier: number;
		description?: string;
	}> | null;
	/** Branding uploaded by the Airside carrier that claimed this provider. */
	airsideLogoUrl?: string | null;
	airsideIconUrl?: string | null;
	/** Self-declared public profile of a custom Airside carrier. */
	airsideProfile?: ApiAirsideProfile | null;
	/** Airworthy certificate, only while valid and matching the live profile. */
	airsideCertification?: ApiAirsideCertification | null;
	status: "active" | "inactive";
}

export interface ApiAirsideCertification {
	certificateNumber: string;
	issuedAt: string;
	expiresAt: string;
	/** The claims the certificate attests, frozen at issue time. */
	attested: {
		legalEntity: string | null;
		headquarters: string | null;
		apiTraining: boolean | null;
		promptLogging: boolean | null;
		retentionPeriod: string | null;
		gdpr: boolean | null;
		soc2: 0 | 1 | 2 | null;
		iso27001: boolean | null;
		hipaa: boolean | null;
	};
}

export interface ApiAirsideProfile {
	website: string | null;
	statusPageUrl: string | null;
	termsUrl: string | null;
	privacyPolicyUrl: string | null;
	legalEntity: string | null;
	headquarters: string | null;
	/** Null for catalogue providers, which keep the reviewed policy. */
	dataPolicy: {
		apiTraining: boolean | null;
		promptLogging: boolean | null;
		retentionPeriod: string | null;
		gdpr: boolean | null;
		/** 0 = none, 1 = Type I, 2 = Type II, null = not stated. */
		soc2: 0 | 1 | 2 | null;
		iso27001: boolean | null;
		hipaa: boolean | null;
	} | null;
	/** Certifications a catalogue provider declared over its reviewed policy;
	 *  null fields keep the reviewed value. Null for custom carriers. */
	compliance?: {
		gdpr: boolean | null;
		/** 0 = none, 1 = Type I, 2 = Type II, null = keep the reviewed value. */
		soc2: 0 | 1 | 2 | null;
		iso27001: boolean | null;
		hipaa: boolean | null;
	} | null;
}

export interface ApiModelProviderMapping extends MediaMappingFields {
	id: string;
	createdAt: string;
	modelId: string;
	providerId: string;
	externalId: string;
	source?: "catalogue" | "airside";
	region?: string | null;
	/**
	 * Where the catalogue deployment runs inference; absent on surfaces built
	 * locally. Not a per-request guarantee: a request on the customer's own key
	 * can run elsewhere (e.g. an Alibaba `eu-frankfurt` key on a Global-scope
	 * workspace).
	 */
	inferenceLocation?: InferenceLocation;
	regionLabel?: string | null;
	inputPrice: string | null;
	outputPrice: string | null;
	cachedInputPrice: string | null;
	cacheWriteInputPrice: string | null;
	cacheWriteInputPrice1h: string | null;
	imageInputPrice: string | null;
	imageOutputPrice: string | null;
	imageInputTokensByResolution: Record<string, number> | null;
	imageOutputTokensByResolution: Record<string, number> | null;
	inputCharacterPrice: string | null;
	inputAudioPrice?: string | null;
	cachedInputAudioPrice?: string | null;
	outputAudioPrice: string | null;
	requestPrice: string | null;
	ocrPagePrice?: string | null;
	inputAudioHourPrice?: string | null;
	contextSize: number | null;
	maxOutput: number | null;
	quantization?: string | null;
	streaming: boolean;
	vision: boolean | null;
	audio?: boolean | null;
	document?: boolean | null;
	reasoning: boolean | null;
	reasoningEfforts?:
		("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")[] | null;
	reasoningOutput: string | null;
	reasoningMaxTokens: boolean | null;
	rerank: boolean | null;
	tools: boolean | null;
	jsonOutput: boolean | null;
	jsonOutputSchema: boolean | null;
	webSearch: boolean | null;
	webSearchPrice: string | null;
	realtime?: boolean | null;
	realtimeTranscription?: boolean | null;
	realtimeTranscriptionTurnDetection?: boolean | null;
	supportedVoices?: string[] | null;
	batchEndpoints?: BatchEndpoint[] | null;
	supportedVideoSizes: string[] | null;
	supportedVideoDurationsSeconds: number[] | null;
	supportedVideoDurationsSecondsImageToVideo?: number[] | null;
	supportsVideoAudio: boolean | null;
	supportsVideoWithoutAudio: boolean | null;
	perSecondPrice: Record<string, string> | null;
	perImagePrice: Record<string, string> | null;
	pricingTiers: Array<{
		name: string;
		upToTokens: number | null;
		inputPrice: string;
		outputPrice: string;
		cachedInputPrice: string | null;
		cacheReadInputPrice: string | null;
		cacheWriteInputPrice: string | null;
		cacheWriteInputPrice1h: string | null;
		peakPricing?: {
			peak: TimeBasedTokenPrices;
			offPeak: TimeBasedTokenPrices;
		} | null;
	}> | null;
	peakPricing?: {
		peak: TimeBasedTokenPrices;
		offPeak: TimeBasedTokenPrices;
		hoursUtc: Array<[number, number]>;
		offPeakDaysUtc: number[] | null;
	} | null;
	serviceTiers?: string[] | null;
	discount: string | null;
	/** Cost types the discount leaves at full price, e.g. "web_search". */
	discountExcludedCostTypes?: string[];
	stability: "stable" | "beta" | "unstable" | "experimental" | null;
	supportedParameters: string[] | null;
	deprecatedAt: string | null;
	deactivatedAt: string | null;
	status: "active" | "inactive";
	/**
	 * Org directory only: human-readable reasons this mapping is not routable
	 * under the viewing organization's provider compliance policy. Absent or
	 * empty on public surfaces and for eligible mappings.
	 */
	blockedReasons?: string[];
}

export interface ApiModel {
	id: string;
	createdAt: string;
	releasedAt: string | null;
	name: string | null;
	aliases: string[] | null;
	description: string | null;
	family: string;
	free: boolean | null;
	output: string[] | null;
	imageInputRequired?: boolean | null;
	stability: "stable" | "beta" | "unstable" | "experimental" | null;
	status: "active" | "inactive";
	mappings: ApiModelProviderMapping[];
	/**
	 * Providers whose Airside listing of this model is paused or delisted. A
	 * static catalogue mapping of the same pair must not be shown either.
	 */
	unlistedProviderIds?: string[];
	/**
	 * Whether the model falls under the premium fair-use category
	 * ($5+/M input or $15+/M output). Computed server-side with the same
	 * function the gateway uses to enforce the DevPass weekly cap.
	 */
	premium: boolean;
	/**
	 * Cheapest Lounge membership that includes the model, computed with the
	 * same function the gateway uses to gate the Starter tier. Set by
	 * fetchModelsFromApi; absent on surfaces that build models locally.
	 */
	loungePlan?: "starter" | "plus";
	/**
	 * Org directory only: distinguishes catalogue models from models defined in
	 * the organization's own custom-model catalog. Absent on public surfaces
	 * (treated as "catalog").
	 */
	source?: "catalog" | "custom";
	/** Current canonical cut of a moving alias. */
	virtualModelTarget?: string;
}

type NextFetchInit = RequestInit & { next?: { revalidate?: number } };

const API_MODEL_KEYS = {
	id: true,
	createdAt: true,
	releasedAt: true,
	name: true,
	aliases: true,
	description: true,
	family: true,
	free: true,
	output: true,
	imageInputRequired: true,
	stability: true,
	status: true,
	mappings: true,
	unlistedProviderIds: true,
	premium: true,
	loungePlan: true,
	source: true,
	virtualModelTarget: true,
} satisfies Record<keyof ApiModel, true>;

const API_MAPPING_KEYS = {
	...MEDIA_MAPPING_FIELDS,
	id: true,
	createdAt: true,
	modelId: true,
	providerId: true,
	externalId: true,
	source: true,
	region: true,
	inferenceLocation: true,
	regionLabel: true,
	inputPrice: true,
	outputPrice: true,
	cachedInputPrice: true,
	cacheWriteInputPrice: true,
	cacheWriteInputPrice1h: true,
	imageInputPrice: true,
	imageOutputPrice: true,
	imageInputTokensByResolution: true,
	imageOutputTokensByResolution: true,
	inputCharacterPrice: true,
	inputAudioPrice: true,
	cachedInputAudioPrice: true,
	outputAudioPrice: true,
	requestPrice: true,
	ocrPagePrice: true,
	inputAudioHourPrice: true,
	contextSize: true,
	maxOutput: true,
	quantization: true,
	streaming: true,
	vision: true,
	audio: true,
	document: true,
	reasoning: true,
	reasoningEfforts: true,
	reasoningOutput: true,
	reasoningMaxTokens: true,
	rerank: true,
	tools: true,
	jsonOutput: true,
	jsonOutputSchema: true,
	webSearch: true,
	webSearchPrice: true,
	realtime: true,
	realtimeTranscription: true,
	realtimeTranscriptionTurnDetection: true,
	supportedVoices: true,
	batchEndpoints: true,
	supportedVideoSizes: true,
	supportedVideoDurationsSeconds: true,
	supportedVideoDurationsSecondsImageToVideo: true,
	supportsVideoAudio: true,
	supportsVideoWithoutAudio: true,
	perSecondPrice: true,
	perImagePrice: true,
	pricingTiers: true,
	peakPricing: true,
	serviceTiers: true,
	discount: true,
	discountExcludedCostTypes: true,
	stability: true,
	supportedParameters: true,
	deprecatedAt: true,
	deactivatedAt: true,
	status: true,
	blockedReasons: true,
} satisfies Record<keyof ApiModelProviderMapping, true>;

export function pickKeys<T extends object>(
	row: T,
	keys: Record<keyof T, true>,
): T {
	const picked: Partial<T> = {};
	for (const key of Object.keys(keys) as (keyof T)[]) {
		if (key in row) {
			picked[key] = row[key];
		}
	}
	return picked as T;
}

// Deliberate module-level cache (per server process, keyed by backend URL):
// the models payload exceeds Next's 2MB fetch-cache entry limit, so `next:
// { revalidate }` can never refresh it — a stale disk entry would be served
// forever. This memo restores the 60s reuse and keeps serving the last good
// catalogue through an API blip instead of rendering an empty directory.
const MODELS_MEMO_TTL_MS = 60_000;
const modelsMemo = new Map<string, { data: ApiModel[]; fetchedAt: number }>();

export function fetchModelsResponseFromApi(
	apiBackendUrl: string,
	signal?: AbortSignal,
): Promise<Response> {
	return fetch(`${apiBackendUrl}/internal/models`, {
		cache: "no-store",
		signal,
	});
}

export async function fetchModelsFromApi(
	apiBackendUrl: string,
): Promise<ApiModel[]> {
	const memo = modelsMemo.get(apiBackendUrl);
	if (memo && Date.now() - memo.fetchedAt < MODELS_MEMO_TTL_MS) {
		return memo.data;
	}
	try {
		const response = await fetchModelsResponseFromApi(apiBackendUrl);
		if (!response.ok) {
			console.error("Failed to fetch models:", response.statusText);
			return memo?.data ?? [];
		}
		const data = await response.json();
		const models: Omit<ApiModel, "premium" | "loungePlan">[] =
			data.models ?? [];
		const withPremium = expandVirtualModels(
			models.map((model) => ({
				...pickKeys(model, API_MODEL_KEYS),
				mappings: model.mappings.map((mapping) =>
					pickKeys(mapping, API_MAPPING_KEYS),
				),
				premium: isPremiumModel(
					model.id,
					discountLookupFromMappings(model.mappings),
				),
				loungePlan: getChatPlanMinimumTier(model.id),
			})),
		);
		modelsMemo.set(apiBackendUrl, {
			data: withPremium,
			fetchedAt: Date.now(),
		});
		return withPremium;
	} catch (error) {
		console.error("Error fetching models:", error);
		return memo?.data ?? [];
	}
}

export type ProvidersFetchResult =
	{ ok: true; providers: ApiProvider[] } | { ok: false };

/** Like {@link fetchProvidersFromApi}, but tells a failed fetch apart from an empty list. */
export async function fetchProvidersResultFromApi(
	apiBackendUrl: string,
): Promise<ProvidersFetchResult> {
	try {
		const init: NextFetchInit = { next: { revalidate: 60 } };
		const response = await fetch(`${apiBackendUrl}/internal/providers`, init);
		if (!response.ok) {
			console.error("Failed to fetch providers:", response.statusText);
			return { ok: false };
		}
		const data = await response.json();
		return { ok: true, providers: data.providers ?? [] };
	} catch (error) {
		console.error("Error fetching providers:", error);
		return { ok: false };
	}
}

export async function fetchProvidersFromApi(
	apiBackendUrl: string,
): Promise<ApiProvider[]> {
	const result = await fetchProvidersResultFromApi(apiBackendUrl);
	return result.ok ? result.providers : [];
}

const API_PROVIDER_KEYS = {
	id: true,
	createdAt: true,
	name: true,
	description: true,
	cancellation: true,
	color: true,
	website: true,
	announcement: true,
	modelCardBadge: true,
	serviceTiers: true,
	airsideLogoUrl: true,
	airsideIconUrl: true,
	airsideProfile: true,
	airsideCertification: true,
	status: true,
} satisfies Record<keyof ApiProvider, true>;

export function toDirectoryProviders(providers: ApiProvider[]): ApiProvider[] {
	return providers.map((provider) => ({
		...pickKeys(provider, API_PROVIDER_KEYS),
		airsideLogoUrl: provider.airsideIconUrl
			? null
			: (provider.airsideLogoUrl ?? null),
	}));
}
