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
	const mapping = query.mapping ?? null;
	return {
		windowHours,
		providerIds,
		mapping,
		mappings: await queryIncidentMappings({
			providerIds,
			windowHours,
			mapping,
			model: query.model,
			includeByok: query.includeByok === "true",
		}),
	};
}

/** The top error shapes across the company's mappings. */
export async function queryCompanyIncidentErrors(
	providerCompanyId: string,
	query: IncidentQuery & {
		includeRetried?: "true" | "false";
		groupSimilar?: "true" | "false";
	},
) {
	const providerIds = await resolveIncidentProviderIds(
		providerCompanyId,
		query.providerId,
	);
	const { hours: windowHours, interval: windowInterval } =
		resolveMappingErrorWindow(query.window, "24h");
	return await queryIncidentErrorTypes({
		mappings: await queryIncidentMappings({
			providerIds,
			windowHours,
			mapping: query.mapping ?? null,
			includeByok: query.includeByok === "true",
		}),
		windowInterval,
		extraClauses: [
			incidentErrorsClause,
			byokClauseFor(query.includeByok),
			query.includeRetried === "false" ? notRetriedClause : sql``,
		],
		groupSimilar: query.groupSimilar !== "false",
	});
}
