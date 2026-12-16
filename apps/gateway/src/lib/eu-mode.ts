import {
	isEuGatewayMode,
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

export { isEuGatewayMode, getLogGatewayRegion };

export const EU_DATA_REGION_HEADER = "x-llmgateway-data-region";

/** Routes that store content or job state in the US and are off in EU mode. */
const EU_UNAVAILABLE_ROUTE_PREFIXES = [
	"/v1/realtime",
	"/v1/videos",
	"/v1/video-assets",
	"/v1/batches",
	"/v1/files",
	// Neither external search engines nor private indexes guarantee EU residency.
	"/v1/search",
	"/v1/vector-search",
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
export function isEuCompliantProviderKey(key: EuProviderKeyLike): boolean {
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

/**
 * Key filter for every provider-key lookup: in EU mode, organization keys
 * that could run inference outside the EU are dropped, and so are managed
 * credentials whose base URL is not an EU host.
 */
export function isEuResidentProviderKey(key: EuProviderKeyLike): boolean {
	if (!isEuGatewayMode()) {
		return true;
	}
	if (key.managed) {
		return isEuResidentManagedKey(key);
	}
	return isEuCompliantProviderKey(key);
}

/**
 * Whether a platform-managed credential may serve EU mode. A base URL override
 * (`config.baseUrl` or the key's own) replaces the region's host, so it must
 * be an EU host; otherwise the endpoint follows the mapping region and the
 * endpoint gate checks it. Selecting a non-EU one would fail the request at
 * that gate instead of falling through to a sibling credential.
 */
export function isEuResidentManagedKey(
	key: Pick<EuProviderKeyLike, "baseUrl" | "config">,
): boolean {
	if (!isEuGatewayMode()) {
		return true;
	}
	const baseUrl = key.config?.baseUrl || key.baseUrl;
	return !baseUrl || isEuResidentUpstreamUrl(baseUrl);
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
 */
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

/**
 * EU startup check: both Redis instances must be configured explicitly (and
 * not on localhost outside test and development, where a default would hide a
 * missing EU instance). The content filter may only use the self-hosted
 * classifier: the env filter is off or `internal`, and the classifier the
 * admin `content_filter_eu` setting relies on must be an in-cluster service.
 * Throws so startup logs the error and exits.
 */
export function assertEuGatewayInfraConfig(
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (env.GATEWAY_REGION !== "eu") {
		return;
	}
	const allowLocal = env.NODE_ENV === "test" || env.NODE_ENV === "development";
	for (const name of ["REDIS_HOST", "STORAGE_REDIS_HOST"] as const) {
		const host = env[name]?.trim();
		if (!host) {
			throw new Error(`${name} must be set in EU mode`);
		}
		if (!allowLocal && LOCAL_REDIS_HOSTS.has(host.toLowerCase())) {
			throw new Error(`${name} must not point at localhost in EU mode`);
		}
	}
	// Compared verbatim, as `getContentFilterMode`/`getContentFilterMethod` read
	// them: "ENABLED" with " internal " would pass here but run keywords.
	const mode = env.LLM_CONTENT_FILTER_MODE ?? "";
	const method = env.LLM_CONTENT_FILTER_METHOD ?? "";
	if (method !== "" && method !== "internal") {
		throw new Error(
			`LLM_CONTENT_FILTER_METHOD must be unset or "internal" in EU mode (got "${method}")`,
		);
	}
	if (
		!CONTENT_FILTER_OFF_VALUES.has(mode) &&
		!(CONTENT_FILTER_ON_VALUES.has(mode) && method === "internal")
	) {
		throw new Error(
			`LLM_CONTENT_FILTER_MODE must be unset or "off" in EU mode, or "monitor"/"enabled" with LLM_CONTENT_FILTER_METHOD=internal (got "${mode}")`,
		);
	}
	if (allowLocal) {
		return;
	}
	const internalUrl = env.LLM_CONTENT_FILTER_INTERNAL_URL?.trim();
	if (!internalUrl) {
		throw new Error("LLM_CONTENT_FILTER_INTERNAL_URL must be set in EU mode");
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
			`LLM_CONTENT_FILTER_INTERNAL_URL must point at an in-cluster service in EU mode (got host "${parsed.hostname}")`,
		);
	}
}
