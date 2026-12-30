import { sql } from "@llmgateway/db";
import {
	modelFamilyLabel,
	models,
	resolveUsedModelFamily,
} from "@llmgateway/models";
import { usedModelBaseId } from "@llmgateway/shared";

import type { SQLWrapper } from "@llmgateway/db";

export type AdminModelView = "mapping" | "canonical" | "provider" | "family";
const familyLabels = JSON.stringify(
	Object.fromEntries(
		models.map((model) => [model.id, modelFamilyLabel(model.family)]),
	),
);
export function modelBreakdownKey(
	usedModel: string,
	usedProvider: string,
	view: AdminModelView,
): string {
	if (view === "provider") {
		return usedProvider || "unknown";
	}
	if (view === "canonical") {
		return usedModelBaseId(usedModel, usedProvider) || "unknown";
	}
	if (view === "family") {
		const family = resolveUsedModelFamily(usedModel);
		return family ? modelFamilyLabel(family) : "Unknown family";
	}
	return usedModel || "unknown";
}
export function modelBreakdownSql(
	table: { usedModel: SQLWrapper; usedProvider: SQLWrapper },
	view: AdminModelView,
) {
	if (view === "mapping") {
		return sql<string>`${table.usedModel}`;
	}
	if (view === "provider") {
		return sql<string>`coalesce(nullif(${table.usedProvider}, ''), 'unknown')`;
	}
	const withoutProvider = sql<string>`regexp_replace(${table.usedModel}, '^[^/]*/', '')`;
	const withoutRegion = sql<string>`split_part(${withoutProvider}, ':', 1)`;
	if (view === "family") {
		return sql<string>`coalesce(${familyLabels}::jsonb ->> ${withoutRegion}, 'Unknown family')`;
	}
	// Mirrors usedModelBaseId: a custom provider's model id may contain a colon.
	return sql<string>`case when ${table.usedProvider} = 'custom' then ${withoutProvider} else ${withoutRegion} end`;
}
