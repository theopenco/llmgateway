import { Decimal } from "decimal.js";

import { sql } from "@llmgateway/db";
import {
	modelFamilyLabel,
	models,
	resolveUsedModelFamily,
} from "@llmgateway/models";
import { modelViewKey } from "@llmgateway/shared/model-view";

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
	if (view === "family") {
		const family = resolveUsedModelFamily(usedModel);
		return family ? modelFamilyLabel(family) : "Unknown family";
	}
	return modelViewKey(usedModel, usedProvider, view);
}

/** The mapping with the highest cost, or null when nothing was spent. */
export function topMappingByCost(
	rows: { usedModel: string; usedProvider: string; totalCost: number }[],
): { model: string; provider: string; cost: number } | null {
	const costs = new Map<string, { provider: string; cost: Decimal }>();
	for (const { usedModel, usedProvider, totalCost } of rows) {
		const model = modelBreakdownKey(usedModel, usedProvider, "mapping");
		const entry = costs.get(model);
		costs.set(model, {
			provider: entry?.provider ?? usedProvider,
			cost: new Decimal(totalCost).plus(entry?.cost ?? 0),
		});
	}
	const [top] = [...costs].sort(([, a], [, b]) => b.cost.cmp(a.cost));
	if (!top?.[1].cost.gt(0)) {
		return null;
	}
	const [model, { provider, cost }] = top;
	return { model, provider, cost: cost.toNumber() };
}

/**
 * SQL twin of modelBreakdownKey: the same row must get the same key on both
 * sides, or charts disagree and a filter built from one misses the other.
 */
export function modelBreakdownSql(
	{
		usedModel,
		usedProvider,
	}: { usedModel: SQLWrapper; usedProvider: SQLWrapper },
	view: AdminModelView,
) {
	if (view === "provider") {
		return sql<string>`coalesce(nullif(${usedProvider}, ''), 'unknown')`;
	}
	const withoutProvider = sql<string>`regexp_replace(${usedModel}, '^[^/]*/', '')`;
	const withoutRegion = sql<string>`split_part(${withoutProvider}, ':', 1)`;
	if (view === "family") {
		return sql<string>`coalesce(${familyLabels}::jsonb ->> ${withoutRegion}, 'Unknown family')`;
	}
	const known =
		view === "canonical"
			? // A custom provider's model id may contain a colon.
				sql`when ${usedProvider} = 'custom' then ${withoutProvider} else ${withoutRegion}`
			: sql`when ${usedModel} like '%/%' or ${usedProvider} = '' then ${usedModel} else ${usedProvider} || '/' || ${usedModel}`;
	return sql<string>`case when ${usedModel} in ('', 'unknown') then 'unknown' ${known} end`;
}
