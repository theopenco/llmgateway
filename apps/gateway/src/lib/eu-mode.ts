import {
	isEuGatewayMode,
	isEuGcpRegion,
	getLogGatewayRegion,
	isEuBedrockModelPrefix,
} from "@llmgateway/actions";
import {
	getInferenceLocation,
	getProviderDefinition,
	isEuEligibleMapping,
	isEuInferenceLocation,
	type InferenceLocation,
} from "@llmgateway/models";

import { CodedHTTPException } from "./error-response.js";

import type { ProviderKeyOptions } from "@llmgateway/db";

export { isEuGatewayMode, getLogGatewayRegion };

export const EU_DATA_REGION_HEADER = "x-llmgateway-data-region";

/** Routes that store content or job state in the US and are off in EU mode. */
const EU_UNAVAILABLE_ROUTE_PREFIXES = [
	"/v1/realtime",
	"/v1/videos",
	"/v1/video-assets",
	"/v1/batches",
	"/v1/files",
	// Gateway-run web search calls search engines outside the EU.
	"/v1/search",
];

export function isEuUnavailableRoute(path: string): boolean {
	return EU_UNAVAILABLE_ROUTE_PREFIXES.some(
		(prefix) => path === prefix || path.startsWith(`${prefix}/`),
	);
}

export interface EuProviderKeyLike {
	provider: string;
	managed?: boolean | null;
	baseUrl?: string | null;
	options?: ProviderKeyOptions | null;
}

const VERTEX_REGION_OPTION: Record<string, keyof ProviderKeyOptions> = {
	"vertex-anthropic": "vertex_anthropic_region",
	"vertex-openai": "vertex_openai_region",
};

/**
 * Whether an organization's own (BYOK) key keeps inference in the EU. Its
 * region option must name an EU region; Bedrock's prefix override must be
 * `eu.` or empty. Custom providers, base URL overrides, Azure (no EU
 * attestation yet) and providers without a region classification are denied.
 */
export function isEuCompliantProviderKey(key: EuProviderKeyLike): boolean {
	if (key.provider === "custom" || key.baseUrl) {
		return false;
	}
	if (key.provider === "azure" || key.provider === "azure-anthropic") {
		return false;
	}
	const options = key.options ?? {};
	const vertexOption = VERTEX_REGION_OPTION[key.provider];
	if (vertexOption || key.provider === "google-vertex") {
		const region = vertexOption ? options[vertexOption] : undefined;
		return typeof region === "string" && isEuGcpRegion(region);
	}
	const regionConfig = getProviderDefinition(key.provider)?.regionConfig;
	if (!regionConfig) {
		return isEuInferenceLocation(getInferenceLocation(key.provider, null));
	}
	const region = (options as Record<string, unknown>)[regionConfig.optionsKey];
	if (
		typeof region !== "string" ||
		!isEuInferenceLocation(getInferenceLocation(key.provider, region))
	) {
		return false;
	}
	if (key.provider === "aws-bedrock") {
		// "" calls in-region on the key's EU host.
		return isEuBedrockModelPrefix(options.aws_bedrock_region_prefix);
	}
	// The Frankfurt shared (trial) host is never used in EU mode, so the key
	// must name its workspace-dedicated endpoint.
	if (key.provider === "alibaba") {
		return !!options.alibaba_workspace_id;
	}
	return true;
}

/**
 * Key filter for every provider-key lookup: in EU mode, organization keys
 * that could run inference outside the EU are dropped. Platform-managed
 * credentials pass; the endpoint gate checks where they point.
 */
export function isEuResidentProviderKey(key: EuProviderKeyLike): boolean {
	if (!isEuGatewayMode() || key.managed) {
		return true;
	}
	return isEuCompliantProviderKey(key);
}

export interface EuCandidateMapping {
	providerId: string;
	region?: string | null;
	customProviderName?: string;
}

/**
 * Whether a routing candidate runs in the EU (always true outside EU mode).
 * Custom providers are denied; with a key, the key must be EU-compliant too.
 */
export function isEuResidentCandidate(
	mapping: EuCandidateMapping,
	providerKey?: EuProviderKeyLike,
): boolean {
	if (!isEuGatewayMode()) {
		return true;
	}
	if (mapping.providerId === "custom" || mapping.customProviderName) {
		return false;
	}
	if (!isEuEligibleMapping(mapping)) {
		return false;
	}
	return providerKey ? isEuResidentProviderKey(providerKey) : true;
}

/** Keeps only EU-resident candidates in EU mode; identity otherwise. */
export function filterEuResidentCandidates<T extends EuCandidateMapping>(
	mappings: T[],
): T[] {
	if (!isEuGatewayMode()) {
		return mappings;
	}
	return mappings.filter((mapping) => isEuResidentCandidate(mapping));
}

export function modelNotAvailableInRegionError(
	model: string,
): CodedHTTPException {
	return new CodedHTTPException(400, {
		message: `Model "${model}" has no EU-hosted deployment available on eu.llmgateway.io`,
		code: "model_not_available_in_region",
	});
}

/** Throws `model_not_available_in_region` unless the candidate is EU-resident. */
export function assertEuResidentCandidate(
	model: string,
	mapping: EuCandidateMapping,
	providerKey?: EuProviderKeyLike,
): void {
	if (!isEuResidentCandidate(mapping, providerKey)) {
		throw modelNotAvailableInRegionError(model);
	}
}

export function endpointNotAvailableInRegionError(): CodedHTTPException {
	return new CodedHTTPException(404, {
		message: "This endpoint is not available on eu.llmgateway.io",
		code: "endpoint_not_available_in_region",
	});
}

/** The gateway-run web search tool calls search engines outside the EU. */
export function webSearchNotAvailableInRegionError(): CodedHTTPException {
	return new CodedHTTPException(400, {
		message:
			"Gateway-run web search is not available on eu.llmgateway.io. Remove the web_search tool or choose a model with native web search.",
		code: "endpoint_not_available_in_region",
	});
}

/** `log.inference_location` of the deployment that served a request. */
export function getLogInferenceLocation(
	providerId: string | null | undefined,
	region: string | null | undefined,
): InferenceLocation | null {
	if (!providerId || providerId === "custom" || providerId === "llmgateway") {
		return null;
	}
	return getInferenceLocation(providerId, region);
}
