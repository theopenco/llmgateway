import { z } from "@hono/zod-openapi";

import { models, expandProviderRegions } from "@llmgateway/models";

export const escapeModelSchema = z.string().trim().min(1).max(200);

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
