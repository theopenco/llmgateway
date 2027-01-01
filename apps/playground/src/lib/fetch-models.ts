import { cache } from "react";

import { expandVirtualModels, getVirtualAliasName } from "@llmgateway/models";
import {
	fetchModelsResponseFromApi,
	pickKeys,
} from "@llmgateway/shared/components";

export interface ApiProvider {
	id: string;
	createdAt: string;
	name: string | null;
	description: string | null;
	cancellation: boolean | null;
	color: string | null;
	website: string | null;
	announcement: string | null;
	status: "active" | "inactive";
}

export type ReasoningEffortOption =
	"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ApiModelProviderMapping {
	id: string;
	createdAt: string;
	modelId: string;
	providerId: string;
	externalId: string;
	region?: string | null;
	inputPrice: string | null;
	inputCharacterPrice?: string | null;
	outputPrice: string | null;
	cachedInputPrice: string | null;
	cacheWriteInputPrice: string | null;
	cacheWriteInputPrice1h: string | null;
	imageInputPrice: string | null;
	imageOutputPrice: string | null;
	imageInputTokensByResolution: Record<string, number> | null;
	imageOutputTokensByResolution: Record<string, number> | null;
	// Audio token prices. These, not the text prices, are what a voice session
	// actually spends most of its tokens on.
	inputAudioPrice: string | null;
	cachedInputAudioPrice: string | null;
	outputAudioPrice: string | null;
	requestPrice: string | null;
	inputAudioHourPrice: string | null;
	contextSize: number | null;
	maxOutput: number | null;
	streaming: boolean;
	vision: boolean | null;
	audio: boolean | null;
	document: boolean | null;
	reasoning: boolean | null;
	reasoningEfforts: ReasoningEffortOption[] | null;
	reasoningOutput: string | null;
	tools: boolean | null;
	jsonOutput: boolean | null;
	jsonOutputSchema: boolean | null;
	webSearch: boolean | null;
	realtime: boolean | null;
	realtimeProtocol: "live" | null;
	realtimeTranscription: boolean | null;
	realtimeTranscriptionTurnDetection: boolean | null;
	speechGenerations: boolean | null;
	supportedVoices: string[] | null;
	discount: string | null;
	stability: "stable" | "beta" | "unstable" | "experimental" | null;
	supportedParameters: string[] | null;
	supportedVideoSizes: string[] | null;
	supportedVideoDurationsSeconds: number[] | null;
	supportedVideoDurationsSecondsImageToVideo: number[] | null;
	supportsVideoAudio: boolean | null;
	supportsVideoWithoutAudio: boolean | null;
	perSecondPrice: Record<string, string> | null;
	perImagePrice: Record<string, string> | null;
	perImagePriceByPixels: { upToPixels: number; price: string }[] | null;
	serviceTiers?: string[] | null;
	deprecatedAt: string | null;
	deactivatedAt: string | null;
	status: "active" | "inactive";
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
	imageInputRequired: boolean | null;
	stability: "stable" | "beta" | "unstable" | "experimental" | null;
	status: "active" | "inactive";
	mappings: ApiModelProviderMapping[];
}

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
} satisfies Record<keyof ApiModel, true>;

const API_PROVIDER_KEYS = {
	id: true,
	createdAt: true,
	name: true,
	description: true,
	cancellation: true,
	color: true,
	website: true,
	announcement: true,
	status: true,
} satisfies Record<keyof ApiProvider, true>;

const API_MAPPING_KEYS = {
	id: true,
	createdAt: true,
	modelId: true,
	providerId: true,
	externalId: true,
	region: true,
	inputPrice: true,
	inputCharacterPrice: true,
	outputPrice: true,
	cachedInputPrice: true,
	cacheWriteInputPrice: true,
	cacheWriteInputPrice1h: true,
	imageInputPrice: true,
	imageOutputPrice: true,
	imageInputTokensByResolution: true,
	imageOutputTokensByResolution: true,
	inputAudioPrice: true,
	cachedInputAudioPrice: true,
	outputAudioPrice: true,
	requestPrice: true,
	inputAudioHourPrice: true,
	contextSize: true,
	maxOutput: true,
	streaming: true,
	vision: true,
	audio: true,
	document: true,
	reasoning: true,
	reasoningEfforts: true,
	reasoningOutput: true,
	tools: true,
	jsonOutput: true,
	jsonOutputSchema: true,
	webSearch: true,
	realtime: true,
	realtimeProtocol: true,
	realtimeTranscription: true,
	realtimeTranscriptionTurnDetection: true,
	speechGenerations: true,
	supportedVoices: true,
	discount: true,
	stability: true,
	supportedParameters: true,
	supportedVideoSizes: true,
	supportedVideoDurationsSeconds: true,
	supportedVideoDurationsSecondsImageToVideo: true,
	supportsVideoAudio: true,
	supportsVideoWithoutAudio: true,
	perSecondPrice: true,
	perImagePrice: true,
	perImagePriceByPixels: true,
	serviceTiers: true,
	deprecatedAt: true,
	deactivatedAt: true,
	status: true,
} satisfies Record<keyof ApiModelProviderMapping, true>;

const API_URL =
	process.env.API_BACKEND_URL ?? process.env.API_URL ?? "http://localhost:4002";

// Deliberate module-level cache, same rationale as fetchModelsFromApi in
// @llmgateway/shared: the models payload exceeds Next's 2MB fetch-cache entry
// limit, so `next: { revalidate }` can never refresh it. This memo gives the
// catalogue 60s cross-request reuse and keeps serving the last good data
// through an API blip. React's cache() stays as the per-request dedup layer.
const MODELS_MEMO_TTL_MS = 60_000;
// Concurrent callers share one in-flight refresh, so a stalled response must
// not hold them all: the deadline covers the body read too, and on timeout
// the catch below serves the last good memo while the slot frees.
const MODELS_FETCH_TIMEOUT_MS = 30_000;
let modelsMemo: { data: ApiModel[]; fetchedAt: number } | null = null;
let modelsInFlight: Promise<ApiModel[]> | null = null;

async function loadModels(): Promise<ApiModel[]> {
	try {
		const response = await fetchModelsResponseFromApi(
			API_URL,
			AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
		);
		if (!response.ok) {
			console.error("Failed to fetch models:", response.statusText);
			return modelsMemo?.data ?? [];
		}
		const data = await response.json();
		const models: ApiModel[] = expandVirtualModels(
			((data.models ?? []) as ApiModel[]).map((model) => ({
				...pickKeys(model, API_MODEL_KEYS),
				mappings: model.mappings.map((mapping) =>
					pickKeys(mapping, API_MAPPING_KEYS),
				),
			})),
			getVirtualAliasName,
		);
		modelsMemo = { data: models, fetchedAt: Date.now() };
		return models;
	} catch (error) {
		console.error("Error fetching models:", error);
		return modelsMemo?.data ?? [];
	}
}

export const fetchModels = cache(async (): Promise<ApiModel[]> => {
	if (modelsMemo && Date.now() - modelsMemo.fetchedAt < MODELS_MEMO_TTL_MS) {
		return modelsMemo.data;
	}
	// Share one refresh across concurrent requests: the payload is large and
	// every page calls this, so a memo expiry must not fan out one fetch,
	// JSON parse and pickKeys pass per in-flight render.
	modelsInFlight ??= loadModels().finally(() => {
		modelsInFlight = null;
	});
	return await modelsInFlight;
});

export const fetchProviders = cache(async (): Promise<ApiProvider[]> => {
	try {
		// Small payload, so Next's data cache can hold it; 60s matches the
		// shared fetchProvidersFromApi helper.
		const response = await fetch(`${API_URL}/internal/providers`, {
			next: { revalidate: 60 },
		});
		if (!response.ok) {
			console.error("Failed to fetch providers:", response.statusText);
			return [];
		}
		const data = await response.json();
		return ((data.providers ?? []) as ApiProvider[]).map((provider) =>
			pickKeys(provider, API_PROVIDER_KEYS),
		);
	} catch (error) {
		console.error("Error fetching providers:", error);
		return [];
	}
});
