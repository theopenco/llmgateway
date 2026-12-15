import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import { isEuMapping } from "@llmgateway/shared/inference-location";

import type { ApiModel, ApiModelProviderMapping } from "@/lib/fetch-models";

/**
 * A mapping the directory lists by default: active, and neither deprecated nor
 * deactivated (the same rule as `isVisibleMapping` in status-filters.ts), so
 * counts here match the models list.
 */
export function isLiveApiMapping(
	mapping: ApiModelProviderMapping,
	now: Date = new Date(),
): boolean {
	return (
		mapping.status === "active" &&
		!(mapping.deprecatedAt && new Date(mapping.deprecatedAt) <= now) &&
		!isMappingDeactivated(mapping, now)
	);
}

/** Models with at least one live mapping that runs inference in the EU. */
export function getEuModels(models: ApiModel[]): ApiModel[] {
	return models.filter((model) =>
		model.mappings.some(
			(mapping) => isLiveApiMapping(mapping) && isEuMapping(mapping),
		),
	);
}
