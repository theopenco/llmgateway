import { models, expandProviderRegions } from "@llmgateway/models";

// Keep historical runs for retired models, but never rank arbitrary client labels.
export const escapeModels = new Set<string>(
	models.flatMap((model) => [
		model.id,
		...model.providers
			.flatMap(expandProviderRegions)
			.map(
				({ providerId, region }) =>
					`${providerId}/${model.id}${region ? `:${region}` : ""}`,
			),
	]),
);
