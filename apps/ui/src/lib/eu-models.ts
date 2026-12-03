import { isMappingDeactivated } from "@llmgateway/shared/deactivation";
import { isEuMapping } from "@llmgateway/shared/inference-location";

import type { ApiModel, ApiModelProviderMapping } from "@/lib/fetch-models";

/** A mapping the directory lists as routable today. */
export function isLiveApiMapping(mapping: ApiModelProviderMapping): boolean {
	return mapping.status === "active" && !isMappingDeactivated(mapping);
}

/** Models with at least one live mapping that runs inference in the EU. */
export function getEuModels(models: ApiModel[]): ApiModel[] {
	return models.filter((model) =>
		model.mappings.some(
			(mapping) => isLiveApiMapping(mapping) && isEuMapping(mapping),
		),
	);
}
