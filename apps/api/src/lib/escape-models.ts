import { models } from "@llmgateway/models";

// Keep historical runs for retired models, but never rank arbitrary client labels.
export const escapeModels = new Set<string>(
	models.flatMap((model) => [
		model.id,
		...model.providers.map((mapping) => mapping.providerId + "/" + model.id),
	]),
);
