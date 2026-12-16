import {
	isEuGatewayMode,
	isRegionalGatewayMode,
	isUsOnlyGatewayMode,
	isUsInferenceDeployment,
	isEuGcpRegion,
	getLogGatewayRegion,
	isEuBedrockModelPrefix,
	isEuResidentUpstreamUrl,
} from "@llmgateway/actions";
import {
	getCredentialInferenceLocation,
	getProviderDefinition,
	isEuEligibleMapping,
	isEuInferenceLocation,
	type InferenceLocation,
} from "@llmgateway/models";

import { CodedHTTPException } from "./error-response.js";

import type { ProviderKeyOptions } from "@llmgateway/db";

export {
	isEuGatewayMode,
	isRegionalGatewayMode,
	isUsOnlyGatewayMode,
	getLogGatewayRegion,
};

export const DATA_REGION_HEADER = "x-llmgateway-data-region";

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

export interface RegionalProviderKey {
	provider: string;
	region?: string | null;
	managed?: boolean | null;
	baseUrl?: string | null;
	/** A managed credential's settings; `baseUrl` overrides the upstream host. */
	config?: Record<string, string> | null;
	options?: ProviderKeyOptions | null;
}

const VERTEX_REGION_OPTION: Record<string, keyof ProviderKeyOptions> = {
	"google-vertex": "google_vertex_region",
	"vertex-anthropic": "vertex_anthropic_region",
	"vertex-openai": "vertex_openai_region",
};

/**
 * Whether an organization's own (BYOK) key keeps inference in the EU. Its
 * region option must name an EU region; Bedrock's prefix override must be
 * `eu.` or empty. A region-less provider passes only when its provider-level
 * location is EU (`PROVIDER_INFERENCE_LOCATIONS`, e.g. Hetzner, Mistral):
 * without a base URL override it calls the default, EU host. Custom
 * providers, base URL overrides, Azure (no EU attestation yet), keys whose
 * location depends on an unrecorded workspace scope (Alibaba, see
 * `getCredentialInferenceLocation`) and unclassified providers are denied.
 */
export function isEuCompliantProviderKey(key: RegionalProviderKey): boolean {
	if (key.provider === "custom" || key.baseUrl) {
		return false;
	}
	if (key.provider === "azure" || key.provider === "azure-anthropic") {
		return false;
	}
	const byok = { source: "byok" } as const;
	const options = key.options ?? {};
	const vertexOption = VERTEX_REGION_OPTION[key.provider];
	if (vertexOption) {
		const region = options[vertexOption];
		return typeof region === "string" && isEuGcpRegion(region);
	}
	const regionConfig = getProviderDefinition(key.provider)?.regionConfig;
	if (!regionConfig) {
		return isEuInferenceLocation(
			getCredentialInferenceLocation(key.provider, null, byok),
		);
	}
	const region = (options as Record<string, unknown>)[regionConfig.optionsKey];
	if (
		typeof region !== "string" ||
		!isEuInferenceLocation(
			getCredentialInferenceLocation(key.provider, region, byok),
		)
	) {
		return false;
	}
	if (key.provider === "aws-bedrock") {
		// "" calls in-region on the key's EU host.
		return isEuBedrockModelPrefix(options.aws_bedrock_region_prefix);
	}
	return true;
}

export function isResidentProviderKey(key: RegionalProviderKey): boolean {
	if (key.managed) {
		return isResidentManagedKey(key);
	}
	if (isUsOnlyGatewayMode()) {
		const options = key.options;
		const region =
			key.provider === "aws-bedrock"
				? options?.aws_bedrock_region
				: options?.aws_mantle_region;
		const prefix = options?.aws_bedrock_region_prefix;
		return (
			!key.baseUrl &&
			!key.config?.baseUrl &&
			!options?.env_config &&
			isUsInferenceDeployment(key.provider, region) &&
			(prefix === undefined || prefix === (region === "us" ? "us." : ""))
		);
	}
	return !isEuGatewayMode() || isEuCompliantProviderKey(key);
}

/** Unscoped platform credentials follow the elected deployment. */
export function isResidentManagedKey(key: RegionalProviderKey): boolean {
	if (isUsOnlyGatewayMode()) {
		const configured = key.config?.region;
		return (
			!key.config?.baseUrl &&
			!key.baseUrl &&
			(key.provider === "aws-bedrock" || key.provider === "aws-mantle") &&
			(key.region === null ||
				key.region === undefined ||
				isUsInferenceDeployment(key.provider, key.region)) &&
			(!configured ||
				(key.provider === "aws-bedrock"
					? configured === "us."
					: isUsInferenceDeployment(key.provider, configured)))
		);
	}
	if (!isEuGatewayMode()) {
		return true;
	}
	const baseUrl = key.config?.baseUrl || key.baseUrl;
	return !baseUrl || isEuResidentUpstreamUrl(baseUrl);
}

export interface RegionalCandidateMapping {
	providerId: string;
	region?: string | null;
	customProviderName?: string;
}

export function isResidentCandidate(
	mapping: RegionalCandidateMapping,
	providerKey?: RegionalProviderKey,
): boolean {
	if (!isRegionalGatewayMode()) {
		return true;
	}
	if (mapping.providerId === "custom" || mapping.customProviderName) {
		return false;
	}
	const eligible = isUsOnlyGatewayMode()
		? isUsInferenceDeployment(mapping.providerId, mapping.region)
		: isEuEligibleMapping(mapping);
	return (
		eligible &&
		(!providerKey ||
			(providerKey.provider === mapping.providerId &&
				isResidentProviderKey(providerKey)))
	);
}

export function filterResidentCandidates<T extends RegionalCandidateMapping>(
	mappings: T[],
): T[] {
	if (!isRegionalGatewayMode()) {
		return mappings;
	}
	return mappings.filter((mapping) => isResidentCandidate(mapping));
}

export function modelNotAvailableInRegionError(
	model: string,
): CodedHTTPException {
	return new CodedHTTPException(400, {
		message: isUsOnlyGatewayMode()
			? `Model "${model}" has no eligible US deployment on this gateway`
			: `Model "${model}" has no EU-hosted deployment available on eu.llmgateway.io`,
		code: "model_not_available_in_region",
	});
}

export function assertResidentCandidate(
	model: string,
	mapping: RegionalCandidateMapping,
	providerKey?: RegionalProviderKey,
): void {
	if (!isResidentCandidate(mapping, providerKey)) {
		throw modelNotAvailableInRegionError(model);
	}
}

export function endpointNotAvailableInRegionError(): CodedHTTPException {
	return new CodedHTTPException(404, {
		message: isUsOnlyGatewayMode()
			? "This endpoint is not available in US-only mode"
			: "This endpoint is not available on eu.llmgateway.io",
		code: "endpoint_not_available_in_region",
	});
}

export function webSearchNotAvailableInRegionError(): CodedHTTPException {
	return new CodedHTTPException(400, {
		message: isUsOnlyGatewayMode()
			? "Web search is unavailable in US-only mode."
			: "Gateway-run web search is not available on eu.llmgateway.io. Remove the web_search tool or choose a model with native web search.",
		code: "endpoint_not_available_in_region",
	});
}

/**
 * `log.inference_location` of the deployment that served a request. A
 * customer's own key may not share the catalogue location (Alibaba).
 */
export function getLogInferenceLocation(
	providerId: string | null | undefined,
	region: string | null | undefined,
	credentialSource: "byok" | "platform",
): InferenceLocation | null {
	if (!providerId || providerId === "custom" || providerId === "llmgateway") {
		return null;
	}
	return getCredentialInferenceLocation(providerId, region, {
		source: credentialSource,
	});
}

const LOCAL_REDIS_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const CONTENT_FILTER_OFF_VALUES = new Set(["", "off", "disabled"]);
const CONTENT_FILTER_ON_VALUES = new Set(["monitor", "enabled"]);

/**
 * Whether a host names an in-cluster Kubernetes service: a bare service name
 * or a `*.svc` / `*.svc.cluster.local` name. Public hosts and IPs are not.
 * An absolute name (trailing dot) skips the pod's DNS search domains, so it
 * must be fully cluster-qualified: `ws.` would resolve on the public internet.
 */
export function isClusterLocalHost(host: string): boolean {
	const lower = host.toLowerCase();
	const absolute = lower.endsWith(".");
	const name = absolute ? lower.slice(0, -1) : lower;
	if (!/^[a-z0-9.-]+$/.test(name) || name === "localhost") {
		return false;
	}
	if (absolute) {
		return name.endsWith(".svc.cluster.local");
	}
	if (!name.includes(".")) {
		return true;
	}
	return name.endsWith(".svc") || name.endsWith(".svc.cluster.local");
}

/** Require explicit regional Redis instances and a cluster-local classifier. */
export function assertRegionalGatewayInfraConfig(
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (env.GATEWAY_REGION !== "eu" && env.GATEWAY_REGION !== "us-only") {
		return;
	}
	const region = env.GATEWAY_REGION === "eu" ? "EU" : "US-only";
	const allowLocal = env.NODE_ENV === "test" || env.NODE_ENV === "development";
	for (const name of ["REDIS_HOST", "STORAGE_REDIS_HOST"] as const) {
		const host = env[name]?.trim();
		if (!host) {
			throw new Error(`${name} must be set in ${region} mode`);
		}
		if (!allowLocal && LOCAL_REDIS_HOSTS.has(host.toLowerCase())) {
			throw new Error(`${name} must not point at localhost in ${region} mode`);
		}
	}
	// Compared verbatim, as `getContentFilterMode`/`getContentFilterMethod` read
	// them: "ENABLED" with " internal " would pass here but run keywords.
	const mode = env.LLM_CONTENT_FILTER_MODE ?? "";
	const method = env.LLM_CONTENT_FILTER_METHOD ?? "";
	if (method !== "" && method !== "internal") {
		throw new Error(
			`LLM_CONTENT_FILTER_METHOD must be unset or "internal" in ${region} mode (got "${method}")`,
		);
	}
	if (
		!CONTENT_FILTER_OFF_VALUES.has(mode) &&
		!(CONTENT_FILTER_ON_VALUES.has(mode) && method === "internal")
	) {
		throw new Error(
			`LLM_CONTENT_FILTER_MODE must be unset or "off" in ${region} mode, or "monitor"/"enabled" with LLM_CONTENT_FILTER_METHOD=internal (got "${mode}")`,
		);
	}
	if (allowLocal) {
		return;
	}
	const internalUrl = env.LLM_CONTENT_FILTER_INTERNAL_URL?.trim();
	if (!internalUrl) {
		throw new Error(
			`LLM_CONTENT_FILTER_INTERNAL_URL must be set in ${region} mode`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(internalUrl);
	} catch {
		throw new Error("LLM_CONTENT_FILTER_INTERNAL_URL must be a valid URL");
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		!isClusterLocalHost(parsed.hostname)
	) {
		throw new Error(
			`LLM_CONTENT_FILTER_INTERNAL_URL must point at an in-cluster service in ${region} mode (got host "${parsed.hostname}")`,
		);
	}
}
