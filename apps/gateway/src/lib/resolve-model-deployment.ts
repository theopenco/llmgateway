import {
	expandProviderRegions,
	type ModelDefinition,
	type ProviderModelMapping,
} from "@llmgateway/models";

/**
 * The deployment of `mapping` that serves `modelKey` (`<model>` or
 * `<model>:<region>`) on endpoints without cross-region routing. A regional
 * mapping's root is an aggregate, not a deployment: serve its first region
 * (e.g. a Bedrock model offered in one region only).
 */
export function resolveModelDeployment(
	model: ModelDefinition,
	mapping: ProviderModelMapping,
	modelKey: string,
): ProviderModelMapping | undefined {
	if (model.id === modelKey) {
		return mapping.regions?.length && !mapping.routableRoot
			? expandProviderRegions(mapping)[1]
			: mapping;
	}
	if (modelKey.startsWith(`${model.id}:`) && mapping.regions) {
		const region = modelKey.slice(model.id.length + 1);
		return expandProviderRegions(mapping).find(
			(regional) => regional.region === region,
		);
	}
	return undefined;
}
