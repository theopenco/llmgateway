import { modelViewKey } from "@llmgateway/shared/model-view";

import type {
	ActivityApiKeyUsage,
	ActivityModelUsage,
	ActivityUserUsage,
} from "@/types/activity";
import type { ModelView } from "@llmgateway/shared/model-view";

export type GroupBy = "model" | "apiKey" | "user";

/**
 * Dimensions a Model Usage chart renders: `mapping` is `model` with the shared
 * model view set to mappings.
 */
export type ModelUsageGroupBy = GroupBy | "mapping";

export function parseGroupBy(value: string | null): GroupBy {
	return value === "apiKey" || value === "user" ? value : "model";
}

/** The chart dimension for a page grouping under the shared model view. */
export function withModelView(
	groupBy: GroupBy,
	view: ModelView,
): ModelUsageGroupBy {
	return groupBy === "model" && view === "mapping" ? "mapping" : groupBy;
}

/** Whether the dimension is one of the model views (canonical or mapping). */
export function isModelGroupBy(groupBy: ModelUsageGroupBy): boolean {
	return groupBy === "model" || groupBy === "mapping";
}

/** The breakdown dimension the API is asked for. */
export function toApiGroupBy(groupBy: ModelUsageGroupBy): GroupBy {
	return groupBy === "mapping" ? "model" : groupBy;
}

/**
 * The dimension actually rendered. A viewer without the enterprise + owner/admin
 * entitlement asking for `user` falls back to `model`.
 */
export function resolveGroupBy<T extends ModelUsageGroupBy>(
	requested: T,
	canGroupByUser: boolean,
): T | "model" {
	return requested === "user" && !canGroupByUser ? "model" : requested;
}

/**
 * Whether the stale `apiKeyId` filter should be dropped from the URL.
 *
 * Takes the *resolved* dimension, never the requested one. Rewriting the URL for
 * an unentitled viewer would fire a `router.replace` from this page's effect,
 * which runs after `DeveloperRouteGuard`'s and would cancel its redirect to the
 * developer's own dashboard — leaving a developer parked on a project-wide page.
 */
export function shouldStripApiKeyId(
	resolved: ModelUsageGroupBy,
	hasApiKeyId: boolean,
): boolean {
	return !isModelGroupBy(resolved) && hasApiKeyId;
}

/**
 * Merges breakdown rows (any number of buckets) into one row per model of the
 * view, keeping the first appearance order. A canonical row served by several
 * providers lists them all.
 */
export function mergeModelBreakdown(
	rows: ActivityModelUsage[],
	view: ModelView,
): ActivityModelUsage[] {
	const byId = new Map<string, ActivityModelUsage>();
	const providers = new Map<string, Set<string>>();
	for (const row of rows) {
		const id = modelViewKey(row.id, row.provider, view);
		providers.set(id, (providers.get(id) ?? new Set()).add(row.provider));
		const existing = byId.get(id);
		if (!existing) {
			byId.set(id, { ...row, id });
			continue;
		}
		existing.requestCount += row.requestCount;
		existing.inputTokens += row.inputTokens;
		existing.outputTokens += row.outputTokens;
		existing.cachedTokens += row.cachedTokens;
		existing.cacheWriteTokens += row.cacheWriteTokens;
		existing.totalTokens += row.totalTokens;
		existing.cost += row.cost;
		existing.inputCost += row.inputCost;
		existing.outputCost += row.outputCost;
		existing.cachedInputCost += row.cachedInputCost;
		existing.cacheWriteInputCost += row.cacheWriteInputCost;
		existing.creditsRequestCount += row.creditsRequestCount;
		existing.apiKeysRequestCount += row.apiKeysRequestCount;
		existing.creditsCost += row.creditsCost;
		existing.apiKeysCost += row.apiKeysCost;
	}
	return Array.from(byId.values(), (row) => ({
		...row,
		provider: [...providers.get(row.id)!].sort().join(", "),
	}));
}

export interface BreakdownSource {
	modelBreakdown: ActivityModelUsage[];
	apiKeyBreakdown: ActivityApiKeyUsage[];
	userBreakdown: ActivityUserUsage[];
}

export interface BreakdownItem {
	id: string;
	label?: string;
	requestCount: number;
	totalTokens: number;
	cost: number;
}

/**
 * One entry per series of the bucket, with each dimension's display field
 * (key description / member name) as `label`. Ids are unique within a bucket.
 */
export function pickBreakdown(
	day: BreakdownSource,
	groupBy: ModelUsageGroupBy,
): BreakdownItem[] {
	switch (groupBy) {
		case "apiKey":
			return day.apiKeyBreakdown.map((item) => ({
				...item,
				label: item.description,
			}));
		case "user":
			return day.userBreakdown.map((item) => ({ ...item, label: item.name }));
		default:
			return mergeModelBreakdown(
				day.modelBreakdown,
				groupBy === "mapping" ? "mapping" : "canonical",
			);
	}
}
