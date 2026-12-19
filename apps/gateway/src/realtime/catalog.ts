import { models as modelDefinitions } from "@llmgateway/models";

import type { ModelDefinition, ProviderModelMapping } from "@llmgateway/models";

export interface RealtimeMappingMatch {
	modelDef: ModelDefinition;
	mapping: ProviderModelMapping;
	/**
	 * Canonical LLM Gateway model id (never the upstream provider id).
	 */
	modelId: string;
}

function isActiveMapping(mapping: ProviderModelMapping, now: Date): boolean {
	return !(mapping.deactivatedAt && now > mapping.deactivatedAt);
}

function splitPinnedModel(requestedModel: string): {
	provider?: string;
	modelKey: string;
} {
	const slashIdx = requestedModel.indexOf("/");
	if (slashIdx > 0) {
		return {
			provider: requestedModel.slice(0, slashIdx),
			modelKey: requestedModel.slice(slashIdx + 1),
		};
	}
	return { modelKey: requestedModel };
}

/**
 * Resolve a requested realtime model ("gpt-realtime", an alias, or a
 * "provider/model" pinned form) to its catalogue definition and provider
 * mapping. Only active `realtime: true` mappings speaking the requested wire
 * protocol are eligible (`/v1/realtime` by default, OpenAI Live for
 * `/v1/live/sessions`); the first eligible mapping in definition order wins.
 */
export function findRealtimeMapping(
	requestedModel: string,
	now: Date = new Date(),
	protocol?: ProviderModelMapping["realtimeProtocol"],
): RealtimeMappingMatch | null {
	const { provider: requestedProvider, modelKey } =
		splitPinnedModel(requestedModel);

	for (const rawModel of modelDefinitions) {
		const model = rawModel as ModelDefinition;
		if (model.id !== modelKey && !model.aliases?.includes(modelKey)) {
			continue;
		}
		for (const mapping of model.providers) {
			const candidate = mapping as ProviderModelMapping;
			if (
				candidate.realtime !== true ||
				candidate.realtimeProtocol !== protocol
			) {
				continue;
			}
			if (requestedProvider && candidate.providerId !== requestedProvider) {
				continue;
			}
			if (!isActiveMapping(candidate, now)) {
				continue;
			}
			return {
				modelDef: model,
				mapping: candidate,
				modelId: model.id,
			};
		}
	}
	return null;
}

/**
 * Resolve a requested input-audio transcription model to a catalogue mapping
 * with `realtimeTranscription: true` on the given provider. The provider must
 * match the realtime connection's upstream provider: transcription runs
 * inside that provider's realtime session, so a mapping on another provider
 * cannot serve it (and could not be billed correctly).
 */
export function findRealtimeTranscriptionMapping(
	requestedModel: string,
	providerId: string,
	now: Date = new Date(),
): RealtimeMappingMatch | null {
	const { provider: requestedProvider, modelKey } =
		splitPinnedModel(requestedModel);
	if (requestedProvider && requestedProvider !== providerId) {
		return null;
	}

	for (const rawModel of modelDefinitions) {
		const model = rawModel as ModelDefinition;
		const matchesKey =
			model.id === modelKey || model.aliases?.includes(modelKey);
		for (const mapping of model.providers) {
			const candidate = mapping as ProviderModelMapping;
			if (candidate.realtimeTranscription !== true) {
				continue;
			}
			if (candidate.providerId !== providerId) {
				continue;
			}
			// Accept either the canonical gateway id/alias or the provider's own
			// upstream id, since clients typically send the upstream model name in
			// session.update.
			if (!matchesKey && candidate.externalId !== modelKey) {
				continue;
			}
			if (!isActiveMapping(candidate, now)) {
				continue;
			}
			return {
				modelDef: model,
				mapping: candidate,
				modelId: model.id,
			};
		}
	}
	return null;
}

/**
 * Resolve the model of a transcription-only session
 * (`/v1/realtime?intent=transcription`): any active `realtimeTranscription`
 * mapping, honoring a "provider/model" pinned form, with the first eligible
 * mapping in definition order winning. Unlike findRealtimeTranscriptionMapping
 * there is no enclosing speech-to-speech session to fix the provider, so the
 * mapping itself decides which upstream the session connects to.
 */
export function findTranscriptionSessionMapping(
	requestedModel: string,
	now: Date = new Date(),
): RealtimeMappingMatch | null {
	const { provider: requestedProvider, modelKey } =
		splitPinnedModel(requestedModel);

	for (const rawModel of modelDefinitions) {
		const model = rawModel as ModelDefinition;
		if (model.id !== modelKey && !model.aliases?.includes(modelKey)) {
			continue;
		}
		for (const mapping of model.providers) {
			const candidate = mapping as ProviderModelMapping;
			if (candidate.realtimeTranscription !== true) {
				continue;
			}
			if (requestedProvider && candidate.providerId !== requestedProvider) {
				continue;
			}
			if (!isActiveMapping(candidate, now)) {
				continue;
			}
			return {
				modelDef: model,
				mapping: candidate,
				modelId: model.id,
			};
		}
	}
	return null;
}

/**
 * Every active `realtimeTranscription` mapping for a provider. Used to resolve
 * which ASR models an API key's IAM rules actually permit, once per session,
 * instead of per session.update.
 */
export function listRealtimeTranscriptionMappings(
	providerId: string,
	now: Date = new Date(),
): RealtimeMappingMatch[] {
	const matches: RealtimeMappingMatch[] = [];
	for (const rawModel of modelDefinitions) {
		const model = rawModel as ModelDefinition;
		for (const mapping of model.providers) {
			const candidate = mapping as ProviderModelMapping;
			if (candidate.realtimeTranscription !== true) {
				continue;
			}
			if (candidate.providerId !== providerId) {
				continue;
			}
			if (!isActiveMapping(candidate, now)) {
				continue;
			}
			matches.push({
				modelDef: model,
				mapping: candidate,
				modelId: model.id,
			});
		}
	}
	return matches;
}

/**
 * Default transcription mapping for a provider: the first active
 * `realtimeTranscription` mapping in catalogue definition order.
 */
export function findDefaultRealtimeTranscriptionMapping(
	providerId: string,
	now: Date = new Date(),
): RealtimeMappingMatch | null {
	return listRealtimeTranscriptionMappings(providerId, now)[0] ?? null;
}
