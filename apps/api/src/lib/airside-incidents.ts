import { HTTPException } from "hono/http-exception";

import { getActiveClaimedProviderIds } from "@/lib/airside-access.js";
import {
	byokClauseFor,
	incidentErrorsClause,
	notRetriedClause,
	queryIncidentErrorTypes,
	queryIncidentMappings,
	resolveMappingErrorWindow,
} from "@/lib/mapping-error-shapes.js";

import { sql } from "@llmgateway/db";

import type { incidentsWindowSchema } from "@/lib/mapping-error-shapes.js";
import type { z } from "zod";

interface IncidentQuery {
	providerId?: string;
	/** Exact `used_model` (`provider/model[:region]`). */
	mapping?: string;
	/** The public model ID, for all of the company's providers. */
	modelId?: string;
	region?: string;
	window?: z.infer<typeof incidentsWindowSchema>;
	includeByok?: "true" | "false";
}

export async function resolveIncidentProviderIds(
	providerCompanyId: string,
	providerId: string | undefined,
): Promise<string[]> {
	const providerIds = await getActiveClaimedProviderIds(providerCompanyId);
	if (providerId === undefined) {
		return providerIds;
	}
	if (!providerIds.includes(providerId)) {
		throw new HTTPException(404, { message: "Provider not found" });
	}
	return [providerId];
}

async function companyMappings(
	providerIds: string[],
	windowHours: number,
	query: IncidentQuery & { model?: string },
) {
	const { modelId, region } = query;
	const mappings = await queryIncidentMappings({
		providerIds,
		windowHours,
		mapping: query.mapping ?? null,
		model: query.model,
		...(modelId ? { models: providerIds.map((id) => `${id}/${modelId}`) } : {}),
		includeByok: query.includeByok === "true",
	});
	return region
		? mappings.filter((mapping) => mapping.region === region)
		: mappings;
}

/** Error counts per mapping of the company's active providers. */
export async function queryCompanyIncidents(
	providerCompanyId: string,
	query: IncidentQuery & { model?: string },
) {
	const providerIds = await resolveIncidentProviderIds(
		providerCompanyId,
		query.providerId,
	);
	const { hours: windowHours } = resolveMappingErrorWindow(query.window, "24h");
	return {
		windowHours,
		providerIds,
		mapping: query.mapping ?? null,
		mappings: await companyMappings(providerIds, windowHours, query),
	};
}

/** The top error shapes across the company's mappings. */
export async function queryCompanyIncidentErrors(
	providerCompanyId: string,
	query: IncidentQuery & {
		includeRetried?: "true" | "false";
		groupSimilar?: "true" | "false";
	},
	{ withTexts = true }: { withTexts?: boolean } = {},
) {
	const providerIds = await resolveIncidentProviderIds(
		providerCompanyId,
		query.providerId,
	);
	const {
		hours: windowHours,
		interval: windowInterval,
		bucketSeconds,
	} = resolveMappingErrorWindow(query.window, "24h");
	return await queryIncidentErrorTypes({
		mappings: await companyMappings(providerIds, windowHours, query),
		windowInterval,
		extraClauses: [
			incidentErrorsClause,
			byokClauseFor(query.includeByok),
			query.includeRetried === "false" ? notRetriedClause : sql``,
		],
		groupSimilar: withTexts && query.groupSimilar !== "false",
		// The public API tells when errors happened instead of what they said.
		...(withTexts ? {} : { withTexts, bucketSeconds }),
	});
}
