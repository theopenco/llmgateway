import { z } from "@hono/zod-openapi";

import { models, expandProviderRegions } from "@llmgateway/models";

// Keep historical runs for retired models, but never rank arbitrary client labels.

export const escapeModelSchema = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.refine(
		(value) => escapeModels.has(value),
		"Choose a model from the Lounge catalogue.",
	);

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
