import {
	models,
	providers,
	expandAllProviderRegions,
	type EnvVarVariant,
	type ProviderDefinition,
	type ProviderModelMapping,
	type ProviderId,
	type RequestApiFormat,
	type VertexTokenType,
	getProviderEnvValue,
	getProviderDefinition,
	getProviderEnvConfig,
	getRegionEnvVarSuffix,
	getRegionScopedProviderEnvValue,
	getVariantEnvVarNameFor,
	resolveVertexTokenType,
	REGION_WORKSPACE_ID_PLACEHOLDER,
} from "@llmgateway/models";
import {
	isProviderHostnameLabel,
	CLOUDFLARE_ACCOUNT_ID_REGEX,
} from "@llmgateway/shared";

import {
	assertEuResidentUpstreamUrl,
	EuResidencyError,
	isEuBedrockModelPrefix,
	isEuGatewayMode,
} from "./eu-residency.js";
import {
	getAwsBedrockModelPrefix,
	getBedrockProfilePrefix,
} from "./provider-api-format.js";
import { getProviderDefaultBaseUrl } from "./provider-default-base-urls.js";

import type { ProviderKeyOptions } from "@llmgateway/db";

/**
 * A provider key's settings (account id, resource, workspace id) are missing or
 * malformed — tenant input, not a gateway fault.
 */
export class ProviderConfigError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "ProviderConfigError";
	}
}

function appendPath(url: string, path: string): string {
	let urlEnd = url.length;
	while (urlEnd > 0 && url[urlEnd - 1] === "/") {
		urlEnd--;
	}

	let pathStart = 0;
	while (pathStart < path.length && path[pathStart] === "/") {
		pathStart++;
	}

	return `${url.slice(0, urlEnd)}/${path.slice(pathStart)}`;
}

export function trimTrailingSlashes(
	url: string | undefined,
): string | undefined {
	if (!url) {
		return undefined;
	}
	let end = url.length;
	while (end > 0 && url[end - 1] === "/") {
		end--;
	}
	return url.slice(0, end) || undefined;
}

function isChatCompletionsUrl(url: string): boolean {
	const { pathname } = new URL(url);
	return (
		pathname.endsWith("/chat/completions") ||
		pathname.endsWith("/chat/completions/")
	);
}

function getBedrockMantleBaseUrl(url: string, region?: string): string {
	if (url.includes("/openai/v1")) {
		return url;
	}
	if (url.includes("bedrock-mantle.")) {
		return appendPath(url, "/openai/v1");
	}
	if (url.includes("bedrock-runtime.")) {
		const mantleRegion =
			region === "global" || region === "us"
				? "us-west-2"
				: (region ?? "us-west-2");
		return `https://bedrock-mantle.${mantleRegion}.api.aws/openai/v1`;
	}
	return appendPath(url, "/openai/v1");
}

/**
 * Fill the workspace placeholder of a workspace-scoped region endpoint
 * (Alibaba Frankfurt, Hong Kong, Tokyo), falling back to the region's shared entry point when no
 * workspace id is configured. The workspace id becomes part of the hostname,
 * so it is validated against the character set Model Studio issues (`ws-…`)
 * rather than interpolated blindly.
 */
function resolveWorkspaceScopedEndpoint(
	provider: ProviderId,
	baseUrl: string,
	region: string | undefined,
	workspaceId: string | undefined,
): string {
	if (!baseUrl.includes(REGION_WORKSPACE_ID_PLACEHOLDER)) {
		return baseUrl;
	}

	const envConfig = getProviderEnvConfig(provider);
	const workspaceEnvVar = envConfig?.optional?.workspaceId;
	const regionalEnvVar =
		workspaceEnvVar && region
			? `${workspaceEnvVar}__${getRegionEnvVarSuffix(region)}`
			: workspaceEnvVar;

	if (!workspaceId) {
		// No workspace id: fall back to the region's shared entry point, which
		// resolves the workspace from the API key. Only a region without such a
		// host is unroutable.
		const providerDef = providers.find((p) => p.id === provider) as
			ProviderDefinition | undefined;
		// EU mode never uses the shared trial host (no SLA): the region needs
		// its workspace-dedicated endpoint.
		if (isEuGatewayMode()) {
			throw new EuResidencyError(
				`Provider ${provider} region ${region} requires a workspace id in EU mode`,
			);
		}
		const fallback = region
			? providerDef?.regionConfig?.endpointFallbackMap?.[region]
			: undefined;
		if (fallback) {
			return fallback;
		}
		throw new ProviderConfigError(
			`Provider ${provider} region ${region} is only reachable through a workspace-dedicated endpoint - set the workspace id on the provider key or via the ${regionalEnvVar} env var`,
		);
	}
	if (!isProviderHostnameLabel(workspaceId)) {
		throw new ProviderConfigError(
			`Provider ${provider} workspace id is invalid - must be 1-64 chars of letters, digits, or hyphens (set via provider options or the ${regionalEnvVar} env var)`,
		);
	}

	return baseUrl.replace(REGION_WORKSPACE_ID_PLACEHOLDER, workspaceId);
}

const VERTEX_GLOBAL_BASE_URL = "https://aiplatform.googleapis.com";

// Multi-region locations are served only by their REP host.
const VERTEX_MULTI_REGIONS = new Set(["eu", "us"]);

/**
 * Vertex AI host of a location: the global host, a multi-region REP host
 * (`https://aiplatform.eu.rep.googleapis.com`) or a regional host
 * (`https://europe-west4-aiplatform.googleapis.com`).
 */
export function getVertexLocationBaseUrl(location: string): string {
	if (location === "global") {
		return VERTEX_GLOBAL_BASE_URL;
	}
	if (!isProviderHostnameLabel(location)) {
		throw new ProviderConfigError(
			`Vertex AI location "${location}" is invalid - must be 1-64 chars of letters, digits, or hyphens`,
		);
	}
	return VERTEX_MULTI_REGIONS.has(location)
		? `https://aiplatform.${location}.rep.googleapis.com`
		: `https://${location}-aiplatform.googleapis.com`;
}

/**
 * The location a Vertex mapping region pins. The default (`global`) pins
 * nothing, so default traffic keeps the credential's or environment's own
 * location.
 */
function getVertexMappingRegion(
	provider: ProviderId,
	region: string | undefined,
): string | undefined {
	if (provider !== "google-vertex" && provider !== "vertex-anthropic") {
		return undefined;
	}
	const defaultRegion =
		getProviderDefinition(provider)?.regionConfig?.defaultRegion;
	return region && region !== defaultRegion ? region : undefined;
}

function buildVertexCompatibleEndpoint(
	provider: "google-vertex" | "quartz",
	url: string,
	externalId: string | undefined,
	token: string | undefined,
	stream: boolean | undefined,
	configIndex: number | undefined,
	providerKeyOptions?: ProviderKeyOptions,
	skipEnvVars?: boolean,
	vertexTokenType?: VertexTokenType,
	variant?: EnvVarVariant,
	mappingRegion?: string,
): string {
	const endpoint = stream ? "streamGenerateContent" : "generateContent";
	const model = externalId ?? "gemini-3.1-flash-lite";

	const credentialConfig = providerKeyOptions?.env_config;
	const projectId =
		credentialConfig?.project ??
		providerKeyOptions?.google_vertex_project_id ??
		(skipEnvVars
			? undefined
			: getProviderEnvValue(
					provider,
					"project",
					configIndex,
					undefined,
					variant,
				));
	const region =
		mappingRegion ??
		credentialConfig?.region ??
		(provider === "google-vertex"
			? providerKeyOptions?.google_vertex_region
			: undefined) ??
		(skipEnvVars
			? undefined
			: getProviderEnvValue(
					provider,
					"region",
					configIndex,
					"global",
					variant,
				)) ??
		"global";

	// Only Google Vertex supports OAuth bearer auth; Quartz always uses the
	// `?key=` API-key query param.
	const tokenType =
		provider === "google-vertex"
			? (vertexTokenType ??
				resolveVertexTokenType(
					provider,
					providerKeyOptions,
					configIndex,
					skipEnvVars,
					variant,
				))
			: "api-key";
	if (!projectId && (provider === "quartz" || tokenType === "oauth")) {
		const providerEnv = getProviderEnvConfig(provider);
		const projectEnv =
			providerEnv?.required.project ??
			providerEnv?.optional?.project ??
			"LLM_GOOGLE_CLOUD_PROJECT";
		throw new Error(
			`${projectEnv} environment variable is required for Vertex-compatible model "${model}"`,
		);
	}

	const baseEndpoint = `${url}${getGoogleVertexPublisherModelPath(model, projectId, region)}:${endpoint}`;
	const queryParams = [];
	if (token && tokenType === "api-key") {
		queryParams.push(`key=${token}`);
	}
	if (stream) {
		queryParams.push("alt=sse");
	}
	return queryParams.length > 0
		? `${baseEndpoint}?${queryParams.join("&")}`
		: baseEndpoint;
}

export function getGoogleVertexPublisherModelPath(
	model: string,
	projectId?: string,
	region = "global",
): string {
	const modelPath = `publishers/google/models/${model}`;
	return projectId
		? `/v1/projects/${projectId}/locations/${region}/${modelPath}`
		: `/v1/${modelPath}`;
}

export type DecisionWireFormat = "openai" | "system-one" | "gemini";

export function getDecisionWireFormat(
	provider: string,
	family?: string,
): DecisionWireFormat {
	if (provider === "google-ai-studio") {
		return "gemini";
	}
	return provider === "openai" || (provider === "azure" && family === "openai")
		? "openai"
		: "system-one";
}

/**
 * Path of a provider's typed-decision API, relative to its base URL. The
 * OpenAI-compatible Decisions API is `/v1/decisions`, which Azure serves for
 * its OpenAI models under `/openai`. System One: Azure serves
 * Microsoft-Decision-1 on the Foundry resource behind a TypeSafe-compatible
 * route; TypeSafe serves it at the root; Perplexity takes the System One body
 * on `/v1/decisions`; Cloudflare runs `upstreamModel` by its full id in the path.
 */
export function getDecisionsUpstreamPath(
	provider: string,
	wireFormat: DecisionWireFormat = getDecisionWireFormat(provider),
	upstreamModel?: string,
): string {
	if (wireFormat === "gemini") {
		return "/v1beta/decisions";
	}
	if (wireFormat === "openai") {
		return provider === "azure" ? "/openai/v1/decisions" : "/v1/decisions";
	}
	if (provider === "perplexity") {
		return "/v1/decisions";
	}
	if (provider === "cloudflare" && upstreamModel) {
		return `/run/${upstreamModel}`;
	}
	return provider === "azure"
		? "/providers/microsoft/v1/systemone"
		: "/v1/systemone";
}

/**
 * `model` of a System One body. Cloudflare takes only the last segment of its
 * model id there (`clef-2` for `@cf/cloudflare/clef-2`).
 */
export function getSystemOneModel(
	provider: string,
	upstreamModel: string,
): string {
	return provider === "cloudflare"
		? upstreamModel.slice(upstreamModel.lastIndexOf("/") + 1)
		: upstreamModel;
}

/**
 * Microsoft Foundry host for an Azure resource. Partner-model routes such as
 * Microsoft-Decision-1 live here rather than on <resource>.openai.azure.com.
 */
export function getAzureFoundryBaseUrl(resource: string): string {
	if (!isProviderHostnameLabel(resource)) {
		throw new ProviderConfigError(
			"Azure resource is invalid - must be 1-64 chars of letters, digits, or hyphens",
		);
	}
	return `https://${resource}.services.ai.azure.com`;
}

/** OpenAI-compatible host of an Azure resource; see getOpenAiV1Prefix. */
export function getAzureOpenAiBaseUrl(resource: string): string {
	if (!isProviderHostnameLabel(resource)) {
		throw new ProviderConfigError(
			"Azure resource is invalid - must be 1-64 chars of letters, digits, or hyphens",
		);
	}
	return `https://${resource}.openai.azure.com`;
}

/**
 * Path prefix of the OpenAI v1 API on a provider's base URL, for endpoints
 * that build their own URL. Azure serves it under /openai/v1, Cohere under
 * /compatibility/v1 (its native /v1 is a different API).
 */
export function getOpenAiV1Prefix(provider: ProviderId): string {
	if (provider === "azure") {
		return "/openai/v1";
	}
	return provider === "cohere" ? "/compatibility/v1" : "/v1";
}

/**
 * Host of the Azure credential serving a request, shared by every Azure route
 * (chat, images, embeddings, speech, realtime, key validation) so they agree.
 * An explicit base URL wins over the resource: it is the only way to reach a
 * deployment serving the Azure surface from a host other than
 * <resource>.openai.azure.com. Exactly one of the two belongs on a credential,
 * but they can arrive from different layers — a managed credential's base URL
 * must override a deployment-wide LLM_AZURE_RESOURCE. A caller holding a BYOK
 * key's own base URL applies it before this. Returns undefined when neither is
 * set.
 */
export function resolveAzureBaseUrl(options: {
	providerKeyOptions?: ProviderKeyOptions;
	skipEnvVars?: boolean;
	configIndex?: number;
	variant?: EnvVarVariant;
}): string | undefined {
	const { providerKeyOptions, skipEnvVars, configIndex, variant } = options;
	const credentialConfig = providerKeyOptions?.env_config;
	const envValue = (key: string) =>
		skipEnvVars
			? undefined
			: getProviderEnvValue("azure", key, configIndex, undefined, variant);

	const baseUrl = credentialConfig?.baseUrl ?? envValue("baseUrl");
	if (baseUrl) {
		let end = baseUrl.length;
		while (end > 0 && baseUrl[end - 1] === "/") {
			end--;
		}
		return baseUrl.slice(0, end);
	}

	const resource =
		credentialConfig?.resource ??
		providerKeyOptions?.azure_resource ??
		envValue("resource");
	if (!resource) {
		return undefined;
	}
	if (!isProviderHostnameLabel(resource)) {
		const azureEnv = getProviderEnvConfig("azure");
		throw new ProviderConfigError(
			`Azure resource is invalid - must be 1-64 chars of letters, digits, or hyphens (set via provider options or the ${azureEnv?.optional?.resource ?? "LLM_AZURE_RESOURCE"} env var)`,
		);
	}
	return getAzureOpenAiBaseUrl(resource);
}

/** Workers AI's OpenAI-compatible base URL is scoped to the account. */
export function getCloudflareWorkersAiBaseUrl(
	accountId: string | undefined,
): string {
	if (!accountId) {
		throw new ProviderConfigError(
			"Cloudflare requires an account ID - set via provider options or the LLM_CLOUDFLARE_ACCOUNT_ID env var",
		);
	}
	if (!CLOUDFLARE_ACCOUNT_ID_REGEX.test(accountId)) {
		throw new ProviderConfigError(
			"Cloudflare account ID is invalid - must be 32 lowercase hex characters",
		);
	}
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai`;
}

export { getProviderDefaultBaseUrl };

function assertEuBedrockBodyPrefix(prefix: string | undefined): void {
	if (!isEuBedrockModelPrefix(prefix)) {
		throw new EuResidencyError(
			`AWS Bedrock inference profile "${prefix}" is not EU; refusing to call it in EU mode`,
		);
	}
}

/**
 * Get the endpoint URL for a provider API call. In EU mode the resolved URL
 * must be an EU deployment, or this throws `EuResidencyError` before any
 * request is made. See resolveProviderEndpoint for the parameters.
 */
export function getProviderEndpoint(
	provider: ProviderId,
	baseUrl?: string,
	model?: string,
	token?: string,
	stream?: boolean,
	supportsReasoning?: boolean,
	hasExistingToolCalls?: boolean,
	providerKeyOptions?: ProviderKeyOptions,
	configIndex?: number,
	imageGenerations?: boolean,
	region?: string,
	skipEnvVars?: boolean,
	modelId?: string,
	vertexTokenType?: VertexTokenType,
	variant?: EnvVarVariant,
	apiFormat?: RequestApiFormat,
): string {
	const url = resolveProviderEndpoint(
		provider,
		baseUrl,
		model,
		token,
		stream,
		supportsReasoning,
		hasExistingToolCalls,
		providerKeyOptions,
		configIndex,
		imageGenerations,
		region,
		skipEnvVars,
		modelId,
		vertexTokenType,
		variant,
		apiFormat,
	);
	assertEuResidentUpstreamUrl(url);
	return url;
}

/**
 * Get the endpoint URL for a provider API call.
 *
 * @param model - The upstream model id sent in the URL path (e.g. for Google
 *   Vertex `/models/${model}:generateContent`). Pass the canonical gateway
 *   model id and the function will resolve the upstream id via the registry;
 *   if you already have the upstream id (Azure deployment override, etc.),
 *   pass it directly.
 * @param modelId - Canonical gateway model id, used to look up
 *   capability info (e.g. supportsResponsesApi). When omitted, falls back to
 *   `model` — but pass the canonical model id explicitly whenever you have it.
 */
function resolveProviderEndpoint(
	provider: ProviderId,
	baseUrl?: string,
	model?: string,
	token?: string,
	stream?: boolean,
	supportsReasoning?: boolean,
	hasExistingToolCalls?: boolean,
	providerKeyOptions?: ProviderKeyOptions,
	configIndex?: number,
	imageGenerations?: boolean,
	region?: string,
	skipEnvVars?: boolean,
	modelId?: string,
	vertexTokenType?: VertexTokenType,
	variant?: EnvVarVariant,
	apiFormat?: RequestApiFormat,
): string {
	let externalId = model;
	let providerMapping: ProviderModelMapping | undefined;
	let modelFamily: string | undefined;
	if (model && model !== "custom") {
		const modelInfo = models.find((m) => m.id === (modelId ?? model));
		if (modelInfo) {
			modelFamily = modelInfo.family;
			const expandedProviderMappings = expandAllProviderRegions(
				modelInfo.providers,
			);
			providerMapping =
				expandedProviderMappings.find(
					(p) =>
						p.providerId === provider &&
						(region ? p.region === region : !p.region),
				) ??
				expandedProviderMappings.find(
					(p) => p.providerId === provider && !p.region,
				) ??
				expandedProviderMappings.find((p) => p.providerId === provider);
			if (providerMapping) {
				externalId = providerMapping.externalId;
			}
		}
	}
	let url: string | undefined;

	// Settings carried by a managed (platform-owned) credential, keyed by the
	// provider's logical env keys. Always wins over the environment: a managed
	// credential is meant to describe itself completely so the deployment does
	// not need the matching LLM_* vars set at all.
	const credentialConfig = providerKeyOptions?.env_config;

	// Helper: read env value only when not in BYOK mode (skipEnvVars).
	// In BYOK mode, only the hardcoded default is used.
	const envValueOrDefault = (
		p: Parameters<typeof getProviderEnvValue>[0],
		key: string,
		defaultValue?: string,
	): string | undefined =>
		credentialConfig?.[key] ??
		(skipEnvVars
			? defaultValue
			: (getProviderEnvValue(p, key, configIndex, defaultValue, variant) ??
				defaultValue));

	// Generic region-based base URL resolution.
	// Any provider with a regionConfig + endpointMap can use this.
	let regionBaseUrl: string | undefined;
	if (region) {
		const providerDef = providers.find((p) => p.id === provider) as
			ProviderDefinition | undefined;
		const endpointMap = providerDef?.regionConfig?.endpointMap as
			Record<string, string> | undefined;
		regionBaseUrl = endpointMap?.[region];
	}

	// Vertex location: a non-default mapping region first, then the
	// credential's or key's region, then the environment.
	const vertexMappingRegion = getVertexMappingRegion(provider, region);
	const vertexAnthropicRegion =
		provider === "vertex-anthropic"
			? (vertexMappingRegion ??
				credentialConfig?.region ??
				providerKeyOptions?.vertex_anthropic_region ??
				getProviderEnvValue(
					"vertex-anthropic",
					"region",
					configIndex,
					"global",
					variant,
				) ??
				"global")
			: undefined;

	// A credential's base URL (e.g. a proxy) replaces any provider's default
	// endpoint, exactly like an explicit one.
	const explicitBaseUrl =
		baseUrl ?? trimTrailingSlashes(credentialConfig?.baseUrl);

	if (explicitBaseUrl) {
		url = explicitBaseUrl;
	} else {
		switch (provider) {
			case "llmgateway":
				if (model === "custom" || model === "auto") {
					// For custom model, use a default URL for testing
					url = "https://api.openai.com";
				} else {
					throw new Error(`Provider ${provider} requires a baseUrl`);
				}
				break;
			case "anthropic":
			case "openai":
			case "google-ai-studio":
			case "xiaomi":
			case "fal-ai":
			case "atlascloud":
				url =
					envValueOrDefault(
						provider,
						"baseUrl",
						getProviderDefaultBaseUrl(provider),
					) ?? getProviderDefaultBaseUrl(provider);
				break;
			case "google-vertex": {
				// A mapping or key region needs that location's own host, as does a
				// credential or env multi-region (served only by its REP host).
				// Other credential and env regions keep the global host as before.
				const configuredRegion =
					credentialConfig?.region ??
					(skipEnvVars
						? undefined
						: getProviderEnvValue(
								"google-vertex",
								"region",
								configIndex,
								undefined,
								variant,
							));
				const hostRegion =
					vertexMappingRegion ??
					providerKeyOptions?.google_vertex_region ??
					(configuredRegion && VERTEX_MULTI_REGIONS.has(configuredRegion)
						? configuredRegion
						: undefined);
				const vertexDefaultHost = hostRegion
					? getVertexLocationBaseUrl(hostRegion)
					: getProviderDefaultBaseUrl("google-vertex");
				url =
					envValueOrDefault("google-vertex", "baseUrl", vertexDefaultHost) ??
					vertexDefaultHost;
				break;
			}
			case "vertex-openai": {
				const vertexOpenaiDefaultHost =
					regionBaseUrl ?? "https://aiplatform.googleapis.com";
				url =
					envValueOrDefault(
						"vertex-openai",
						"baseUrl",
						vertexOpenaiDefaultHost,
					) ?? vertexOpenaiDefaultHost;
				break;
			}
			case "vertex-anthropic": {
				const vaDefaultHost = getVertexLocationBaseUrl(
					vertexAnthropicRegion ?? "global",
				);
				url =
					envValueOrDefault("vertex-anthropic", "baseUrl", vaDefaultHost) ??
					vaDefaultHost;
				break;
			}
			case "quartz":
				url =
					credentialConfig?.baseUrl ??
					(skipEnvVars
						? undefined
						: getProviderEnvValue(
								"quartz",
								"baseUrl",
								configIndex,
								undefined,
								variant,
							));
				if (!url) {
					throw new Error(
						"Quartz provider requires LLM_QUARTZ_BASE_URL environment variable",
					);
				}
				break;
			case "alibaba": {
				const alibabaBaseUrl = resolveWorkspaceScopedEndpoint(
					"alibaba",
					regionBaseUrl ?? "https://dashscope-intl.aliyuncs.com",
					region,
					credentialConfig?.workspaceId ??
						providerKeyOptions?.alibaba_workspace_id ??
						(skipEnvVars
							? undefined
							: getRegionScopedProviderEnvValue(
									"alibaba",
									"workspaceId",
									region,
									configIndex,
									variant,
								)),
				);
				// Use different base URL for image generation vs chat completions
				if (imageGenerations) {
					url = alibabaBaseUrl;
				} else {
					url = `${alibabaBaseUrl}/compatible-mode`;
				}
				break;
			}
			case "aws-bedrock": {
				// Precedence: explicit baseUrl arg (handled above) > env baseUrl >
				// region-derived endpoint > hardcoded default. An explicitly
				// configured base URL (e.g. a proxy / private endpoint) must win
				// over the region endpoint so regional requests don't bypass it.
				const envBaseUrl =
					credentialConfig?.baseUrl ??
					(skipEnvVars
						? undefined
						: getProviderEnvValue(
								"aws-bedrock",
								"baseUrl",
								configIndex,
								undefined,
								variant,
							));
				url =
					envBaseUrl ??
					regionBaseUrl ??
					"https://bedrock-runtime.us-east-1.amazonaws.com";
				break;
			}
			case "aws-mantle": {
				// Cross-region profiles use Runtime; concrete regions use Mantle.
				const envBaseUrl = skipEnvVars
					? undefined
					: getProviderEnvValue(
							"aws-mantle",
							"baseUrl",
							configIndex,
							undefined,
							variant,
						);
				const mantleRegion =
					envValueOrDefault("aws-mantle", "region", "us-east-1") ?? "us-east-1";
				url =
					envBaseUrl ??
					regionBaseUrl ??
					getProviderDefinition("aws-mantle")?.regionConfig?.endpointMap[
						mantleRegion
					] ??
					`https://bedrock-mantle.${mantleRegion}.api.aws`;
				break;
			}
			case "azure": {
				url = resolveAzureBaseUrl({
					providerKeyOptions,
					skipEnvVars,
					configIndex,
					variant,
				});
				if (!url) {
					const azureEnv = getProviderEnvConfig("azure");
					throw new ProviderConfigError(
						`Azure requires a resource or a base URL - set either via provider options or the ${azureEnv?.optional?.resource ?? "LLM_AZURE_RESOURCE"} / ${azureEnv?.optional?.baseUrl ?? "LLM_AZURE_BASE_URL"} env vars`,
					);
				}
				break;
			}
			case "azure-anthropic": {
				const resource =
					credentialConfig?.resource ??
					providerKeyOptions?.azure_anthropic_resource ??
					(skipEnvVars
						? undefined
						: getProviderEnvValue(
								"azure-anthropic",
								"resource",
								configIndex,
								undefined,
								variant,
							));

				if (!resource) {
					const azureAnthropicEnv = getProviderEnvConfig("azure-anthropic");
					throw new ProviderConfigError(
						`Azure Anthropic resource is required - set via provider options or ${azureAnthropicEnv?.required.resource ?? "LLM_AZURE_ANTHROPIC_RESOURCE"} env var`,
					);
				}
				if (!isProviderHostnameLabel(resource)) {
					const azureAnthropicEnv = getProviderEnvConfig("azure-anthropic");
					throw new ProviderConfigError(
						`Azure Anthropic resource is invalid - must be 1-64 chars of letters, digits, or hyphens (set via provider options or ${azureAnthropicEnv?.required.resource ?? "LLM_AZURE_ANTHROPIC_RESOURCE"} env var)`,
					);
				}
				url = `https://${resource}.services.ai.azure.com`;
				break;
			}
			case "cloudflare": {
				const accountId =
					credentialConfig?.accountId ??
					providerKeyOptions?.cloudflare_account_id ??
					(skipEnvVars
						? undefined
						: getProviderEnvValue(
								"cloudflare",
								"accountId",
								configIndex,
								undefined,
								variant,
							));
				url = getCloudflareWorkersAiBaseUrl(accountId);
				break;
			}
			case "custom":
				if (!baseUrl) {
					throw new Error(`Custom provider requires a baseUrl`);
				}
				url = baseUrl;
				break;
			default: {
				const staticDefault = getProviderDefaultBaseUrl(provider);
				if (!staticDefault) {
					throw new Error(`Provider ${provider} requires a baseUrl`);
				}
				url = staticDefault;
				break;
			}
		}
	}

	if (!url) {
		throw new Error(`Failed to determine base URL for provider ${provider}`);
	}

	if (
		provider === "aws-bedrock" &&
		(apiFormat === "openai-chat-completions" ||
			((!apiFormat || apiFormat === "provider-native") &&
				providerMapping?.apiFormat === "openai-chat-completions"))
	) {
		const profilePrefix = getBedrockProfilePrefix(providerMapping, region);
		if (isEuGatewayMode()) {
			assertEuBedrockBodyPrefix(profilePrefix);
		}
		if (profilePrefix) {
			return appendPath(
				url.includes("/openai/v1") ? url : appendPath(url, "/openai/v1"),
				"/chat/completions",
			);
		}
		return appendPath(
			getBedrockMantleBaseUrl(url, region),
			"/chat/completions",
		);
	}

	if (
		provider === "custom" &&
		apiFormat !== "openai-responses" &&
		apiFormat !== "google-vertex" &&
		isChatCompletionsUrl(url)
	) {
		return url;
	}

	// Every endpoint below appends a path, so a base URL saved with a trailing
	// slash would otherwise produce `//v1/...`.
	url = trimTrailingSlashes(url) ?? url;

	if (apiFormat === "openai-chat-completions") {
		return appendPath(url, "/v1/chat/completions");
	}
	// Vertex serves partner Responses APIs under the publisher path; its
	// project and region are resolved in the provider switch below.
	if (apiFormat === "openai-responses" && provider !== "vertex-openai") {
		return appendPath(url, "/v1/responses");
	}
	if (apiFormat === "anthropic-messages") {
		if (provider === "aws-bedrock" && isEuGatewayMode()) {
			assertEuBedrockBodyPrefix(
				getAwsBedrockModelPrefix(region, {
					providerKeyOptions,
					skipEnvVars,
					configIndex,
					variant,
				}),
			);
		}
		// DeepSeek and AWS Bedrock serve it under `/anthropic`.
		return appendPath(
			url,
			provider === "deepseek" || provider === "aws-bedrock"
				? "/anthropic/v1/messages"
				: "/v1/messages",
		);
	}
	if (apiFormat === "google-vertex") {
		return buildVertexCompatibleEndpoint(
			"google-vertex",
			url,
			externalId,
			token,
			stream,
			configIndex,
			providerKeyOptions,
			skipEnvVars,
			vertexTokenType ?? (provider === "google-vertex" ? undefined : "api-key"),
			variant,
			vertexMappingRegion,
		);
	}

	switch (provider) {
		case "fal-ai":
			// Images use fal's synchronous host; video keeps the queue root.
			if (imageGenerations && externalId) {
				const trimSlash = (value: string | undefined) => {
					let end = value?.length ?? 0;
					while (end > 0 && value?.[end - 1] === "/") {
						end--;
					}
					return value?.slice(0, end);
				};
				const syncUrl =
					trimSlash(url) === trimSlash(getProviderDefaultBaseUrl("fal-ai"))
						? "https://fal.run"
						: url;
				return appendPath(syncUrl, `/${externalId}`);
			}
			return url;
		case "anthropic":
			return `${url}/v1/messages`;
		case "google-ai-studio": {
			const endpoint = stream ? "streamGenerateContent" : "generateContent";
			const baseEndpoint = externalId
				? `${url}/v1beta/models/${externalId}:${endpoint}`
				: `${url}/v1beta/models/gemini-2.0-flash:${endpoint}`;
			const queryParams = [];
			if (token) {
				queryParams.push(`key=${token}`);
			}
			if (stream) {
				queryParams.push("alt=sse");
			}
			return queryParams.length > 0
				? `${baseEndpoint}?${queryParams.join("&")}`
				: baseEndpoint;
		}
		case "google-vertex":
		case "quartz":
			return buildVertexCompatibleEndpoint(
				provider,
				url,
				externalId,
				token,
				stream,
				configIndex,
				providerKeyOptions,
				skipEnvVars,
				vertexTokenType,
				variant,
				vertexMappingRegion,
			);
		case "vertex-openai": {
			let projectId =
				credentialConfig?.project ??
				providerKeyOptions?.vertex_openai_project_id;
			// Like vertex-anthropic: the credential is service-account JSON that
			// names its project, so a BYOK key (or the env SA) needs no separate
			// project setting.
			if (!projectId && token) {
				try {
					projectId = (JSON.parse(token) as { project_id?: string }).project_id;
				} catch {
					// not service-account JSON; fall through to env resolution
				}
			}
			if (!projectId && !skipEnvVars) {
				projectId = getProviderEnvValue(
					"vertex-openai",
					"project",
					configIndex,
					undefined,
					variant,
				);
			}
			if (!projectId) {
				const providerEnv = getProviderEnvConfig("vertex-openai");
				throw new Error(
					`${providerEnv?.required.project ?? "LLM_VERTEX_OPENAI_PROJECT"} environment variable is required for vertex-openai model "${externalId}"`,
				);
			}
			const vertexRegion =
				region ??
				credentialConfig?.region ??
				providerKeyOptions?.vertex_openai_region ??
				getProviderEnvValue(
					"vertex-openai",
					"region",
					configIndex,
					"global",
					variant,
				) ??
				"global";
			// Partner models served only on the Responses API (Meta Muse) live
			// under their publisher, with the bare model id in the body.
			if (apiFormat === "openai-responses") {
				if (!modelFamily) {
					throw new Error(
						`vertex-openai Responses API model "${externalId}" needs a model family to name its publisher`,
					);
				}
				return `${url}/v1/projects/${projectId}/locations/${vertexRegion}/publishers/${modelFamily}/v1/responses`;
			}
			return `${url}/v1/projects/${projectId}/locations/${vertexRegion}/endpoints/openapi/chat/completions`;
		}
		case "vertex-anthropic": {
			// A managed credential states its project outright; env credentials
			// keep LLM_VERTEX_ANTHROPIC_PROJECT first.
			let vaProjectId =
				credentialConfig?.project ??
				(skipEnvVars
					? undefined
					: getProviderEnvValue(
							"vertex-anthropic",
							"project",
							configIndex,
							undefined,
							variant,
						));
			// Otherwise derive it from the selected service-account JSON, so a
			// BYOK key hits the customer's project, not the server's.
			if (!vaProjectId && token) {
				try {
					const sa = JSON.parse(token) as { project_id?: string };
					vaProjectId = sa.project_id;
				} catch {
					// not service-account JSON; fall back to the env JSON below
				}
			}
			if (!vaProjectId) {
				const saJson =
					process.env[
						getVariantEnvVarNameFor(
							"LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON",
							variant,
						) ?? "LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON"
					];
				if (saJson) {
					try {
						const sa = JSON.parse(saJson) as { project_id?: string };
						vaProjectId = sa.project_id;
					} catch {
						// ignore parse errors; error thrown below
					}
				}
			}
			// The host was picked from the same region: the two must agree or the
			// request goes to one region's host with another region in its path.
			const vaRegion = vertexAnthropicRegion ?? "global";

			if (!vaProjectId) {
				throw new Error(
					"vertex-anthropic provider requires a project setting on the credential, LLM_VERTEX_ANTHROPIC_PROJECT, or a valid LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON with project_id",
				);
			}

			const vaModel = externalId ?? "claude-sonnet-4-6";
			const vaEndpoint = stream ? "streamRawPredict" : "rawPredict";
			return `${url}/v1/projects/${vaProjectId}/locations/${vaRegion}/publishers/anthropic/models/${vaModel}:${vaEndpoint}`;
		}
		case "perplexity":
			return providerMapping?.usesPerplexityAgentApi
				? `${url}/v1/agent`
				: `${url}/chat/completions`;
		case "novita":
			return `${url}/chat/completions`;
		case "zai":
			if (imageGenerations) {
				return `${url}/api/paas/v4/images/generations`;
			}
			return `${url}/api/paas/v4/chat/completions`;
		case "aws-bedrock": {
			// Callers that pass no format (key validation) still reach Claude's
			// Messages API; the model id goes in its body.
			if (providerMapping?.apiFormat === "anthropic-messages") {
				if (isEuGatewayMode()) {
					assertEuBedrockBodyPrefix(
						getAwsBedrockModelPrefix(region, {
							providerKeyOptions,
							skipEnvVars,
							configIndex,
							variant,
						}),
					);
				}
				return appendPath(url, "/anthropic/v1/messages");
			}
			// skipEnvVars (BYOK) keeps the server's LLM_AWS_BEDROCK_REGION from
			// silently affecting provider-key routing.
			const prefix = getAwsBedrockModelPrefix(region, {
				providerKeyOptions,
				skipEnvVars,
				configIndex,
				variant,
			});
			const endpoint = stream ? "converse-stream" : "converse";
			return `${url}/model/${prefix}${externalId}/${endpoint}`;
		}
		case "aws-mantle":
			return appendPath(url, "/openai/v1/responses");
		case "azure": {
			const deploymentType =
				providerKeyOptions?.azure_deployment_type ??
				credentialConfig?.deploymentType ??
				getProviderEnvValue(
					"azure",
					"deploymentType",
					configIndex,
					"ai-foundry",
					variant,
				) ??
				"ai-foundry";

			if (deploymentType === "openai") {
				// Traditional Azure (deployment-based)
				const apiVersion =
					providerKeyOptions?.azure_api_version ??
					credentialConfig?.apiVersion ??
					getProviderEnvValue(
						"azure",
						"apiVersion",
						configIndex,
						"2024-10-21",
						variant,
					) ??
					"2024-10-21";

				if (imageGenerations) {
					// gpt-image models require a preview api-version
					const imageApiVersion =
						providerKeyOptions?.azure_api_version ??
						credentialConfig?.apiVersion ??
						getProviderEnvValue(
							"azure",
							"apiVersion",
							configIndex,
							undefined,
							variant,
						) ??
						"2025-04-01-preview";
					return `${url}/openai/deployments/${externalId}/images/generations?api-version=${encodeURIComponent(imageApiVersion)}`;
				}
				return `${url}/openai/deployments/${externalId}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`;
			} else {
				// Azure AI Foundry (unified endpoint)
				if (imageGenerations) {
					// v1 unified API requires the literal "preview" api-version for image endpoints
					return `${url}/openai/v1/images/generations?api-version=preview`;
				}

				const useResponsesApiEnv =
					credentialConfig?.useResponsesApi ??
					getProviderEnvValue(
						"azure",
						"useResponsesApi",
						configIndex,
						"true",
						variant,
					);

				if (
					model &&
					useResponsesApiEnv !== "false" &&
					providerMapping?.supportsResponsesApi === true
				) {
					return `${url}/openai/v1/responses?api-version=preview`;
				}
				return `${url}/openai/v1/chat/completions`;
			}
		}
		case "azure-anthropic":
			// Claude models on Microsoft Foundry are only served through the
			// Anthropic Messages API; there is no OpenAI-compatible surface.
			return `${url}/anthropic/v1/messages`;
		case "openai": {
			if (imageGenerations) {
				return `${url}/v1/images/generations`;
			}
			// Use responses endpoint for models that support responses API
			if (model && providerMapping?.supportsResponsesApi === true) {
				return `${url}/v1/responses`;
			}
			return `${url}/v1/chat/completions`;
		}
		case "alibaba":
			if (imageGenerations) {
				return `${url}/api/v1/services/aigc/multimodal-generation/generation`;
			}
			return `${url}/v1/chat/completions`;
		case "bytedance":
			if (imageGenerations) {
				return `${url}/images/generations`;
			}
			return `${url}/chat/completions`;
		case "xai":
			if (imageGenerations) {
				return `${url}/v1/images/generations`;
			}
			return `${url}/v1/chat/completions`;
		case "tencent":
			if (imageGenerations) {
				return `${url}/v1/wand/hunyuan-image/v35-generation`;
			}
			return `${url}/v1/chat/completions`;
		case "deepinfra":
			return `${url}/chat/completions`;
		case "sakana": {
			// Fugu exposes reasoning summaries only through the Responses API, but
			// its Responses API streams the whole answer as a single delta on
			// completion. So use the Responses API only for non-streaming requests
			// (where reasoning matters and chunking doesn't); stream over the Chat
			// Completions endpoint, which emits incremental content deltas.
			if (!stream && model && providerMapping?.supportsResponsesApi === true) {
				return `${url}/v1/responses`;
			}
			return `${url}/v1/chat/completions`;
		}
		case "inference.net":
		case "llmgateway":
		case "groq":
		case "cerebras":
		case "meta-contributor":
		case "meta": {
			// Muse Spark only exposes reasoning (as summaries) through the
			// Responses API — Chat Completions redacts reasoning_content entirely.
			if (model && providerMapping?.supportsResponsesApi === true) {
				return `${url}/v1/responses`;
			}
			// Muse Image 2 is served only by the Images API.
			if (imageGenerations) {
				return `${url}/v1/images/generations`;
			}
			return `${url}/v1/chat/completions`;
		}
		case "quiver":
			return `${url}/v1/responses`;
		case "minimax":
			if (imageGenerations) {
				return `${url}/v1/images/generations`;
			}
			return `${url}/v1/chat/completions`;
		case "baidu":
		case "deepseek":
		case "moonshot":
		case "nebius":
		case "canopywave":
		case "xiaomi":
		case "atria":
		case "cloudflare":
		case "hetzner":
		case "prime-intellect":
		case "custom":
		default:
			return `${url}/v1/chat/completions`;
	}
}
