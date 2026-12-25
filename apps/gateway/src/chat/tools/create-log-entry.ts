import { trace } from "@opentelemetry/api";

import { normalizeLogSource } from "@/lib/normalize-log-source.js";
import { getClientSafetyIdentifierParams } from "@/lib/safety-identifier.js";

import { canonicalImageSize } from "@llmgateway/actions";

import type { GatewayApiKey } from "@/lib/cached-queries.js";
import type { RoutingMetadata } from "@llmgateway/actions";
import type {
	ApiOrigin,
	GatewayContentFilterResponse,
	Project,
} from "@llmgateway/db";
import type { OpenAIToolInput } from "@llmgateway/models";

export interface PluginResults {
	responseHealing?: {
		healed: boolean;
		healingMethod?: string;
	};
}

export interface CreateLogEntryOptions {
	requestId: string;
	project: Project;
	apiKey: GatewayApiKey;
	/**
	 * The ORGANIZATION's own provider key (BYOK) that served this request, and
	 * nothing else. This is the sole discriminator for `usedMode`, which decides
	 * whether the worker charges the organization for the request: `credits`
	 * deducts the full cost, `api-keys` deducts only data storage.
	 *
	 * Never pass a platform-managed credential id here. A managed credential is
	 * LLM Gateway's own key serving credits-mode traffic — the org must still be
	 * billed for it, exactly as it was when the same traffic ran off `LLM_*`
	 * environment variables.
	 */
	organizationProviderKeyId?: string;
	/**
	 * The provider_key row — BYOK *or* platform-managed — whose token was
	 * actually sent upstream, for per-key spend attribution only. The billing
	 * worker accumulates log.cost against this key and auto-deactivates it at
	 * its spend limit. Never feed this into `usedMode`: billing mode is decided
	 * solely by `organizationProviderKeyId` above.
	 */
	usedProviderKeyId?: string;
	usedModel: string;
	usedModelMapping?: string;
	usedProvider: string;
	requestedModel: string;
	requestedProvider?: string;
	messages: any[];
	temperature?: number;
	max_tokens?: number;
	top_p?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	reasoningEffort?:
		"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningMaxTokens?: number;
	effort?: "low" | "medium" | "high";
	responseFormat?: any;
	tools?: OpenAIToolInput[];
	toolChoice?: any;
	source?: string;
	apiOrigin?: ApiOrigin;
	customHeaders: Record<string, string>;
	debugMode: boolean;
	userAgent?: string;
	imageConfig?:
		| {
				aspect_ratio?: string;
				image_size?: string;
				image_quality?: string;
				moderation?: string;
				background?: string;
				output_format?: string;
				output_compression?: number;
				complexity?: string;
				frame_count?: number;
				frame_duration_ms?: number;
				markup?: { image_url: string };
		  }
		| undefined;
	routingMetadata?: RoutingMetadata;
	rawRequest?: unknown;
	rawResponse?: unknown;
	upstreamRequest?: unknown;
	upstreamResponse?: unknown;
	plugins?: string[];
	pluginResults?: PluginResults;
	gatewayContentFilterResponse?: GatewayContentFilterResponse | null;
	/** Per-attempt id sent upstream (`createUpstreamClientRequestId`). */
	upstreamClientRequestId?: string | null;
}

/**
 * Creates a partial log entry with common fields to reduce duplication
 */
function buildLogEntry(options: CreateLogEntryOptions) {
	const clientSafetyParams = getClientSafetyIdentifierParams(
		options.rawRequest,
	);
	const config = options.imageConfig;
	const imageConfig = config
		? Object.fromEntries(
				Object.entries({
					aspect_ratio: config.aspect_ratio,
					image_size:
						config.image_size &&
						canonicalImageSize(
							config.image_size,
							options.usedProvider,
							options.usedModelMapping,
						),
					image_quality: config.image_quality,
					moderation: config.moderation,
					background: config.background,
					output_format: config.output_format,
					output_compression: config.output_compression,
					complexity: config.complexity,
					frame_count: config.frame_count,
					frame_duration_ms: config.frame_duration_ms,
					markup: config.markup ? true : undefined,
				}).filter(([, value]) => value !== undefined),
			)
		: undefined;
	const hasImageConfig = imageConfig && Object.keys(imageConfig).length > 0;
	const activeSpan = trace.getActiveSpan();
	const traceId = activeSpan?.spanContext().traceId ?? null;

	return {
		requestId: options.requestId,
		organizationId: options.project.organizationId,
		projectId: options.apiKey.projectId,
		apiKeyId: options.apiKey.id,
		// LLM SDK: session tokens log against the project's stable
		// aggregate API key while retaining the concrete browser session and
		// wallet billing pointer.
		endUserSessionId: options.apiKey.endUserSession?.id ?? null,
		endCustomerWalletId: options.apiKey.endCustomerWalletId ?? null,
		// Only an organization-owned key means the org is paying the provider
		// directly. Platform credentials — env vars and managed provider-key rows
		// alike — are billed as credits.
		usedMode: options.organizationProviderKeyId ? "api-keys" : "credits",
		providerKeyId: options.usedProviderKeyId ?? null,
		usedModel: options.usedModel,
		usedModelMapping: options.usedModelMapping,
		usedProvider: options.usedProvider,
		requestedModel: options.requestedModel,
		requestedProvider: options.requestedProvider,
		messages: options.messages,
		temperature: options.temperature ?? null,
		maxTokens: options.max_tokens ?? null,
		topP: options.top_p ?? null,
		frequencyPenalty: options.frequency_penalty ?? null,
		presencePenalty: options.presence_penalty ?? null,
		reasoningEffort: options.reasoningEffort ?? null,
		reasoningMaxTokens: options.reasoningMaxTokens ?? null,
		effort: options.effort ?? null,
		responseFormat: options.responseFormat ?? null,
		tools: options.tools ?? null,
		toolChoice: options.toolChoice ?? null,
		mode: options.project.mode,
		apiOrigin: options.apiOrigin ?? null,
		source: normalizeLogSource(options.source),
		customHeaders:
			Object.keys(options.customHeaders).length > 0
				? options.customHeaders
				: null,
		params:
			hasImageConfig || clientSafetyParams.safety_identifier !== undefined
				? {
						...(hasImageConfig && { image_config: imageConfig }),
						...clientSafetyParams,
					}
				: null,
		routingMetadata: options.routingMetadata ?? null,
		traceId,
		// Omitted when unset so chat's insertLogEntry default (the current
		// attempt's id) is not overridden by a null.
		...(options.upstreamClientRequestId && {
			upstreamClientRequestId: options.upstreamClientRequestId,
		}),
		userAgent: options.userAgent ?? null,
		// Only include raw payloads if x-debug header is set to true
		rawRequest: options.debugMode ? (options.rawRequest ?? null) : null,
		rawResponse: options.debugMode ? (options.rawResponse ?? null) : null,
		upstreamRequest: options.debugMode
			? (options.upstreamRequest ?? null)
			: null,
		upstreamResponse: options.debugMode
			? (options.upstreamResponse ?? null)
			: null,
		plugins:
			options.plugins && options.plugins.length > 0 ? options.plugins : null,
		pluginResults: options.pluginResults ?? null,
		gatewayContentFilterResponse: options.gatewayContentFilterResponse ?? null,
	} as const;
}

function requireDefined<T>(value: T | undefined, name: string): T {
	if (value === undefined) {
		throw new Error(`Missing createLogEntry legacy argument: ${name}`);
	}

	return value;
}

export function createLogEntry(
	options: CreateLogEntryOptions,
): ReturnType<typeof buildLogEntry>;
export function createLogEntry(
	requestId: string,
	project: Project,
	apiKey: GatewayApiKey,
	organizationProviderKeyId: string | undefined,
	usedModel: string,
	usedModelMapping: string | undefined,
	usedProvider: string,
	requestedModel: string,
	requestedProvider: string | undefined,
	messages: any[],
	temperature: number | undefined,
	max_tokens: number | undefined,
	top_p: number | undefined,
	frequency_penalty: number | undefined,
	presence_penalty: number | undefined,
	reasoningEffort:
		| "none"
		| "minimal"
		| "low"
		| "medium"
		| "high"
		| "xhigh"
		| "max"
		| undefined,
	reasoningMaxTokens: number | undefined,
	effort: "low" | "medium" | "high" | undefined,
	responseFormat: any | undefined,
	tools: OpenAIToolInput[] | undefined,
	toolChoice: any | undefined,
	source: string | undefined,
	customHeaders: Record<string, string>,
	debugMode: boolean,
	userAgent: string | undefined,
	imageConfig?:
		| {
				aspect_ratio?: string;
				image_size?: string;
				image_quality?: string;
				moderation?: string;
		  }
		| undefined,
	routingMetadata?: RoutingMetadata,
	rawRequest?: unknown,
	rawResponse?: unknown,
	upstreamRequest?: unknown,
	upstreamResponse?: unknown,
	plugins?: string[],
	pluginResults?: PluginResults,
	gatewayContentFilterResponse?: GatewayContentFilterResponse | null,
): ReturnType<typeof buildLogEntry>;
export function createLogEntry(
	requestIdOrOptions: string | CreateLogEntryOptions,
	project?: Project,
	apiKey?: GatewayApiKey,
	organizationProviderKeyId?: string,
	usedModel?: string,
	usedModelMapping?: string,
	usedProvider?: string,
	requestedModel?: string,
	requestedProvider?: string,
	messages?: any[],
	temperature?: number,
	max_tokens?: number,
	top_p?: number,
	frequency_penalty?: number,
	presence_penalty?: number,
	reasoningEffort?:
		"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
	reasoningMaxTokens?: number,
	effort?: "low" | "medium" | "high",
	responseFormat?: any,
	tools?: OpenAIToolInput[],
	toolChoice?: any,
	source?: string,
	customHeaders?: Record<string, string>,
	debugMode?: boolean,
	userAgent?: string,
	imageConfig?:
		| {
				aspect_ratio?: string;
				image_size?: string;
				image_quality?: string;
				moderation?: string;
		  }
		| undefined,
	routingMetadata?: RoutingMetadata,
	rawRequest?: unknown,
	rawResponse?: unknown,
	upstreamRequest?: unknown,
	upstreamResponse?: unknown,
	plugins?: string[],
	pluginResults?: PluginResults,
	gatewayContentFilterResponse?: GatewayContentFilterResponse | null,
): ReturnType<typeof buildLogEntry> {
	if (typeof requestIdOrOptions !== "string") {
		return buildLogEntry(requestIdOrOptions);
	}

	return buildLogEntry({
		requestId: requestIdOrOptions,
		project: requireDefined(project, "project"),
		apiKey: requireDefined(apiKey, "apiKey"),
		organizationProviderKeyId,
		usedModel: requireDefined(usedModel, "usedModel"),
		usedModelMapping,
		usedProvider: requireDefined(usedProvider, "usedProvider"),
		requestedModel: requireDefined(requestedModel, "requestedModel"),
		requestedProvider,
		messages: requireDefined(messages, "messages"),
		temperature,
		max_tokens,
		top_p,
		frequency_penalty,
		presence_penalty,
		reasoningEffort,
		reasoningMaxTokens,
		effort,
		responseFormat,
		tools,
		toolChoice,
		source,
		customHeaders: requireDefined(customHeaders, "customHeaders"),
		debugMode: requireDefined(debugMode, "debugMode"),
		userAgent,
		imageConfig,
		routingMetadata,
		rawRequest,
		rawResponse,
		upstreamRequest,
		upstreamResponse,
		plugins,
		pluginResults,
		gatewayContentFilterResponse,
	});
}
