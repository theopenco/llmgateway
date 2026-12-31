import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { detectCodingAgentFromUserAgent } from "@/chat/tools/detect-coding-agent.js";
import {
	sseFrameData,
	createSseLineNormalizer,
	getStreamError,
} from "@/chat/tools/extract-sse-event-data.js";
import { applyPinnedDefaultRegions } from "@/chat/tools/pin-default-regions.js";
import { validateSource } from "@/chat/tools/validate-source.js";
import { getApiKeyFingerprint } from "@/lib/api-key-fingerprint.js";
import {
	reportKeyError,
	reportKeySuccess,
	reportTrackedKeyError,
	reportTrackedKeySuccess,
} from "@/lib/api-key-health.js";
import {
	assertApiKeyNotExpired,
	assertApiKeyWithinUsageLimits,
	assertMemberProjectAccess,
	assertMemberWithinBudget,
	assertProjectWithinBudget,
} from "@/lib/api-key-usage-limits.js";
import {
	hasInternalClientCacheMarkers,
	isInternalApiOrigin,
	mostDeliveredImages,
	resolveChatApiOrigin,
} from "@/lib/api-origin.js";
import {
	findApiKeyByToken,
	findManagedProviderAvailability,
	findRateLimitedManagedKeyIds,
	withModelRateLimitedManagedKeyIds,
	findProjectById,
	findOrganizationById,
	findCustomProviderKey,
	findCustomModel,
	findActiveCustomModels,
	findEffectiveDiscount,
	findAirsideModel,
	findRoutingScoreAdjustment,
	findProviderKey,
	findActiveProviderKeys,
	findProviderKeysByProviders,
	findPinnableProviderKey,
	getContentFilterSettings,
	listAirsidePairs,
	type AirsideListedModel,
	type CustomModel,
	type ManagedProviderAvailability,
} from "@/lib/cached-queries.js";
import {
	raceClientAbort,
	raceStreamRead,
	readErrorBody,
} from "@/lib/client-abort.js";
import { logGatewayClientError } from "@/lib/client-error-log.js";
import {
	isCodingModel,
	providerSupportsCachedInput,
} from "@/lib/coding-models.js";
import {
	complianceBlockMessage,
	blocksApiTraining,
	getActiveCompliancePolicy,
	getComplianceFailureReasons,
	getEffectiveRetentionLevel,
	getOwnKeyProviders,
	isModelIdCompliant,
	isProviderIdCompliant,
	isWebSearchEngineCompliant,
	isZeroDataRetentionEnabled,
	logComplianceBlock,
	ownKeyBlockReason,
	ownKeyMayTrain,
	type ComplianceCheckContext,
} from "@/lib/compliance.js";
import { customModelToProviderMapping } from "@/lib/custom-model.js";
import { getCustomProviderUptime } from "@/lib/custom-provider-health.js";
import { getPublishedDynamicRoute } from "@/lib/dynamic-route-loader.js";
import {
	assertOriginAllowed,
	assertTestWalletModelAllowed,
	loadEndUserWallet,
	withCreditsMode,
	withWalletCredits,
} from "@/lib/end-user-session.js";
import {
	canUseModel,
	enterpriseOnlyModelMessage,
	getLicensedOrganizationEnvVariant,
	getLicensedOrganizationPlan,
	hasOrganizationEnterpriseFeature,
} from "@/lib/enterprise.js";
import {
	extractAnthropicErrorDetailsFromJson,
	INTERNAL_STREAM_ERROR_STATUS_FIELD,
} from "@/lib/error-response.js";
import { rateLimitHeaders } from "@/lib/error-schemas.js";
import { standardErrorResponses } from "@/lib/error-schemas.js";
import {
	assertEuResidentCandidate,
	filterEuResidentCandidates,
	isEuGatewayMode,
	isEuResidentCandidate,
	modelNotAvailableInRegionError,
	webSearchNotAvailableInRegionError,
} from "@/lib/eu-mode.js";
import { extractApiToken } from "@/lib/extract-api-token.js";
import { createFailedKeyTracker } from "@/lib/failed-key-tracker.js";
import { getMaxBufferedBytes } from "@/lib/fetch-provider.js";
import {
	getVertexAnthropicProjectId,
	usesServiceAccountAccessToken,
} from "@/lib/gcp-token.js";
import { fetchChatProvider } from "@/lib/google-interactions.js";
import { trackHopLogWrite } from "@/lib/hop-log.js";
import {
	evaluateProviderAccessRestriction,
	findRequestIamRules,
	throwIamException,
	validateRequestModelAccess,
} from "@/lib/iam.js";
import { captureInProcessJson } from "@/lib/in-process-json.js";
import {
	acquireCurrentMediaSlot,
	renderConcurrencyLimit,
} from "@/lib/inflight-scope.js";
import {
	calculateDataStorageCost,
	errorFinishReasonDetails,
	getUnifiedFinishReason,
	holdWalletCostEarly,
	isContentFilterFinishReason,
	isLengthLimitFinishReason,
	insertLog as _insertLog,
} from "@/lib/logs.js";
import { isSponsoredOnboardingRequest } from "@/lib/onboarding-sponsorship.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";
import { streamSSE, trackPendingWork } from "@/lib/pending-work.js";
import {
	createConversationProviderStore,
	createSessionProviderStore,
	deriveConversationAffinityKey,
	getPreferredProvider,
	resolveConversationProvider,
	resolvePreferredProvider,
	setPreferredProvider,
} from "@/lib/preferred-provider.js";
import {
	applyPromptReference,
	promptResponseHeaders,
} from "@/lib/prompt-template.js";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	hiddenErrorFields,
	platformEmbeddedErrorMessage,
	platformErrorMessage,
	streamErrorBody,
} from "@/lib/provider-account-errors.js";
import {
	excludeRateLimitedProviderKeys,
	getRateLimitedProviderKeyIds,
	withModelRateLimitedProviderKeyIds,
	type ProviderKeyRateLimitExemption,
} from "@/lib/provider-key-rate-limit.js";
import { getProviderMetricsForRouting } from "@/lib/provider-metrics-for-routing.js";
import {
	checkProviderRateLimit,
	describeProviderRateLimitRejection,
	filterRateLimitedProviders,
	getExceededProviderRateLimitLabels,
	getProviderRateLimitBypassReason,
	mustEnforceProviderRateLimit,
	type ProviderRateLimitResult,
	peekProviderRateLimit,
	pickNonRateLimitedCandidates,
} from "@/lib/provider-rate-limit.js";
import { reportBlockedSafetyIdentifier } from "@/lib/report-blocked-safety-identifier.js";
import { markRequestLogged } from "@/lib/request-log-context.js";
import { getResponsesContext } from "@/lib/responses-context.js";
import { getResolvedRoutingConfig } from "@/lib/routing-config-loader.js";
import {
	directProviderRoutingMetadata,
	getNoFallbackRoutingMetadata,
	withRoutingAttempts,
} from "@/lib/routing-metadata.js";
import {
	blockedSafetyIdentifierErrorBody,
	hasBlockedSafetyIdentifierError,
	SAFETY_IDENTIFIER_BLOCKED_CODE,
	SAFETY_IDENTIFIER_BLOCKED_MESSAGE,
} from "@/lib/safety-identifier-errors.js";
import {
	forwardedSafetyIdentifier,
	getClientSafetyIdentifierParams,
} from "@/lib/safety-identifier.js";
import {
	captureSharedSession,
	prepareSharedSession,
	resolveSharedSessionParticipation,
	type PreparedSharedSession,
} from "@/lib/shared-sessions.js";
import {
	createSmartRoutingSessionStore,
	type SmartRoutingSessionStore,
} from "@/lib/smart-routing-session.js";
import { assertSpendLimit, EMPTY_WALLET_MESSAGE } from "@/lib/spend-limit.js";
import {
	assertSpendHold,
	estimateMaxRequestCostUsd,
	resolveMaxOutputTokens,
	preparedMaxOutputTokens,
} from "@/lib/spend-reservation.js";
import {
	buildUpstreamErrorClientPayload,
	clientFacingUpstreamFailureMessage,
	redactedProviderErrorText,
	shouldRedactProviderError,
} from "@/lib/stealth-provider-errors.js";
import {
	createCombinedSignal,
	createStreamingCombinedSignal,
	isTimeoutError,
} from "@/lib/timeout-config.js";
import {
	failedChoiceReason,
	isUpstreamFailure,
} from "@/lib/upstream-finish-reason.js";
import { validateModelOutput } from "@/lib/validate-model-output.js";
import { summarizeZodIssues } from "@/lib/zod-issue-log.js";

import {
	applyGoogleServiceTier,
	assumeServedServiceTier,
	calculateCosts as _calculateCosts,
	computeRoutingBaseline,
	getAppliedReasoningEffort,
	getDynamicRouteBaselineCandidates,
	isRoutedRequestedModel,
	prefetchRoutingBaselineDiscounts,
	resolveByResolution,
	type RoutingBaselineCandidate,
	isBilledFailureFinishReason,
	isRefusalFinishReason,
	shouldBillCancelledRequests,
	zeroInferenceCosts,
	getCheapestFromAvailableProviders,
	getDiscountedProviderSelectionPrice,
	getGcpServiceAccountAccessToken,
	getProviderApiTransport,
	getRequestApiFormat,
	getUpstreamModelId,
	getProviderEndpoint,
	getProviderHeaders,
	createUpstreamClientRequestId,
	getUpstreamRequestId,
	getProviderFetch,
	routeProjectlessVertexEndpoint,
	usesAwsBedrockConverse as isAwsBedrockConverse,
	isPremiumServiceTier,
	requestLoadsTools,
	resolveServedServiceTier,
	googleProviderSupportsAudioFormat,
	InvalidFileContentError,
	managedCredentialOptions,
	parseGoogleUpstreamDocumentError,
	prepareRequestBody,
	processImageUrl,
	providerKeyLabel,
	providerSupportsCaching,
	readProviderKey,
	RequestError,
	selectProviderMapping,
	UnsupportedAudioFormatError,
	UnsupportedDocumentFormatError,
	type RoutingMetadata,
	type GoogleThoughtSignatureState,
	isGoogleReasoningDetail,
	isToolSearchBlock,
	preserveGoogleResponseText,
	promptTokensShowSearchContext,
	ProviderConfigError,
	reportedWebSearchCount,
	billedServerToolUseCount,
	googleInteractionsCover,
	mappingAddsToolsInPlace,
	mappingSupportsToolChoice,
	EuResidencyError,
} from "@llmgateway/actions";
import {
	generateCacheKey,
	generateStreamingCacheKey,
	getCache,
	getStreamingCache,
	redisClient,
	setCache,
	setStreamingCache,
} from "@llmgateway/cache";
import { getEffectiveProviders } from "@llmgateway/db";
import {
	type InferSelectModel,
	isCachingEnabled,
	metricsKey,
	type LogInsertData,
	providerKeyAllowsModel,
	shortid,
	type tables,
	type ProviderMetrics,
} from "@llmgateway/db";
import {
	applyRedactions,
	checkGuardrails,
	logViolation,
	type RuleViolation,
} from "@llmgateway/guardrails";
import { logger, toError } from "@llmgateway/logger";
import {
	type BaseMessage,
	type ReasoningDetail,
	getModelStreamingSupport,
	hasMaxTokens,
	hasRegionSpecificEnvKey,
	type ModelDefinition,
	type Model,
	models,
	type EnvVarVariant,
	type Provider,
	type ProviderDefinition,
	type ProviderModelMapping,
	type ProviderRequestBody,
	providers,
	resolveVertexTokenType,
	type ToolChoiceType,
	type VertexTokenType,
	type WebSearchTool,
	expandAllProviderRegions as expandAllCatalogueProviderRegions,
	expandProviderRegions,
	getContextTierMinSize,
	getProviderDefinition,
	getRegionScopedDefaultRegion,
	getRegionSpecificEnvVarName,
	getRequestedModelAlias,
	isProviderMappingAllowedByRestriction,
	GATEWAY_WEB_SEARCH_ENGINES,
	resolveGatewayWebSearchEngine,
	supportsWebSearch,
	usesGatewayWebSearch,
	usesEncryptedReasoning,
	type ToolCall,
} from "@llmgateway/models";
import {
	complianceExclusionReason,
	type ContentFilterClassifier,
	detectCodingAgentFromReferer,
	detectCodingAgentFromTitle,
	GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE,
	GATEWAY_CONTENT_FILTER_MESSAGE,
	getSupportedAgentsList,
	isChatPlanModelAllowed,
	isRecognizedCodingAgent,
	normalizeSourceToAgentId,
} from "@llmgateway/shared";
import { getClientIpFromRequest } from "@llmgateway/shared/client-ip";
import { isOwnMessage } from "@llmgateway/shared/customer-log";
import {
	graphUsesClassifier,
	parseCustomDynamicRouteModelRef,
} from "@llmgateway/shared/dynamic-route";
import { parsePromptModelReference } from "@llmgateway/shared/prompt-template";
import { classifyMinimaxError } from "@llmgateway/shared/provider-errors";
import {
	applyRoutingPreference,
	type ResolvedRoutingConfig,
} from "@llmgateway/shared/routing-config";
import { SHARED_SESSIONS_RESPONSE_HEADER } from "@llmgateway/shared/shared-sessions";
import {
	DEFAULT_SMART_ROUTING_MODELS,
	isSmartRoutingAvailable,
	type RequestClassification,
	type SmartRoutingEffort,
} from "@llmgateway/shared/smart-routing";
import { injectSharedSessionContext } from "@llmgateway/shared-sessions";

import {
	chatModelId,
	completionsRequestSchema,
	MAX_CHAT_MODELS,
} from "./schemas/completions.js";
import {
	anthropicRequestNeedsEffortBeta,
	anthropicThinkingBetas,
	anthropicToolBetas,
	appendAnthropicBeta,
} from "./tools/anthropic-effort-beta.js";
import {
	applyAnthropicSafeguards,
	extractAnthropicSafeguards,
	isSafeguardBeta,
	mappingSupportsAnthropicSafeguards,
} from "./tools/anthropic-safeguards.js";
import { buildRoutingAttempt } from "./tools/build-routing-attempt.js";
import {
	estimateCanceledPromptUsage,
	type Prompt,
	type PromptUsage,
	type PromptUsageScope,
	rememberPromptUsage,
} from "./tools/canceled-prompt-usage.js";
import {
	canceledStreamOutputTokens,
	type ImageReport,
	measureStreamedOutput,
	nextImageReport,
	nextStreamedOutputCount,
	type StreamedOutputCount,
} from "./tools/canceled-stream-output-tokens.js";
import {
	checkContentFilter,
	getContentFilterMethod,
	getContentFilterMode,
	shouldApplyContentFilterToModel,
} from "./tools/check-content-filter.js";
import { chunkMayCompleteSseEvent } from "./tools/chunk-may-complete-sse-event.js";
import { clampTemperature } from "./tools/clamp-temperature.js";
import { collapseChatSse } from "./tools/collapse-chat-sse.js";
import { collapseImageGenSse } from "./tools/collapse-image-gen-sse.js";
import {
	isContentFilterClassifierCompliant,
	runContentFilterClassifier,
	type ContentFilterCheckResult,
} from "./tools/content-filter-classifier.js";
import { convertImagesToBase64 } from "./tools/convert-images-to-base64.js";
import { countInputImages } from "./tools/count-input-images.js";
import { createLogEntry } from "./tools/create-log-entry.js";
import { estimateTokensFromContent } from "./tools/estimate-tokens-from-content.js";
import { estimateTokens } from "./tools/estimate-tokens.js";
import {
	DynamicRouteEvaluationError,
	type DynamicRouteEvaluation,
	evaluateDynamicRoute,
} from "./tools/evaluate-dynamic-route.js";
import {
	extractAwsBedrockHttpError,
	extractAwsBedrockStreamError,
} from "./tools/extract-aws-bedrock-error.js";
import {
	extractContent,
	extractRefusal,
	withRefusal,
} from "./tools/extract-content.js";
import { extractCustomHeaders } from "./tools/extract-custom-headers.js";
import { extractErrorCause } from "./tools/extract-error-cause.js";
import { isGoogleOutputImagePart } from "./tools/extract-images.js";
import { extractReasoning } from "./tools/extract-reasoning.js";
import { extractTokenUsage } from "./tools/extract-token-usage.js";
import { extractToolCalls } from "./tools/extract-tool-calls.js";
import { listRequestImages } from "./tools/flagged-payload.js";
import { foldAssistantRefusals } from "./tools/fold-assistant-refusals.js";
import { getFinishReasonFromError } from "./tools/get-finish-reason-from-error.js";
import { getEnvKeyCount } from "./tools/get-provider-env.js";
import { createGuardrailClassifier } from "./tools/guardrail-classifier.js";
import { hasMeaningfulAssistantOutput } from "./tools/has-meaningful-assistant-output.js";
import { healJsonResponse } from "./tools/heal-json-response.js";
import {
	EMPTY_MANAGED_PROVIDER_AVAILABILITY,
	getAvailableProvidersForProjectMode,
	getRoutingCandidatesForProjectMode,
	platformCredentialCoversRegion,
	preferProvidersWithKeys,
} from "./tools/hybrid-provider-routing.js";
import { recordImageHashes } from "./tools/image-hash-store.js";
import {
	isImageSafetyActive,
	redactImages,
	startImageSafetyScan,
	type StartedImageSafetyScan,
} from "./tools/image-safety.js";
import { inferStreamingErrorStatusCode } from "./tools/infer-streaming-error-status-code.js";
import {
	addInternalWebSearchCost,
	buildWebSearchQuery,
	injectWebSearchResults,
	type InternalWebSearch,
	internalWebSearchSkipReason,
	runInternalWebSearch,
	webSearchAnnotations,
	webSearchLogFields,
} from "./tools/internal-web-search.js";
import { isAnthropicMessagesProvider } from "./tools/is-anthropic-messages-provider.js";
import {
	isModelTrulyFree,
	isZeroCostModel,
} from "./tools/is-model-truly-free.js";
import {
	finishReasonForLog,
	mapFinishReasonToOpenai,
} from "./tools/map-finish-reason-to-openai.js";
import { priceWithinCeiling } from "./tools/max-price.js";
import {
	getAudioFormatsFromMessages,
	messagesContainAudio,
} from "./tools/messages-contain-audio.js";
import { messagesContainDocuments } from "./tools/messages-contain-documents.js";
import { messagesContainImages } from "./tools/messages-contain-images.js";
import { messagesEndWithAssistant } from "./tools/messages-end-with-assistant.js";
import {
	canRetryChainAttempt,
	chainAttemptBudgetSpent,
	chainHasAttemptBudget,
	getModelChainHop,
	runModelChain,
	streamModelAttempt,
	type AttemptFailure,
} from "./tools/model-chain.js";
import { nextSseDataEvent } from "./tools/next-sse-data-event.js";
import { normalizeClientErrorBody } from "./tools/normalize-client-error.js";
import {
	isUpstreamTermination,
	normalizeStreamingError,
} from "./tools/normalize-streaming-error.js";
import {
	createToolCallNumbering,
	numberToolCalls,
} from "./tools/number-tool-calls.js";
import { toOpenAiAnnotations } from "./tools/openai-annotations.js";
import {
	buildOpenAIContentFilterImageInputs,
	createOpenAIImageModeration,
	withoutFailedImages,
} from "./tools/openai-content-filter.js";
import { readAwsEventStream } from "./tools/parse-aws-eventstream.js";
import { parseModelInput } from "./tools/parse-model-input.js";
import { parseProviderResponse } from "./tools/parse-provider-response.js";
import { parseTrailingUpstreamError } from "./tools/parse-trailing-upstream-error.js";
import { preferredPerformanceRoutes } from "./tools/performance-targets.js";
import {
	type AutoReasoningEffortPick,
	pickAutoReasoningEffort,
	pickFallbackReasoningEffort,
} from "./tools/pick-auto-reasoning-effort.js";
import {
	PINNED_PROVIDER_UNAVAILABLE,
	pinnedProviderUnavailableMessage,
} from "./tools/pinned-provider-error.js";
import {
	exclusionReason,
	getProviderFilterReasons,
	preferInPlaceToolProviders,
	mergeFilteredProvider,
	preferDeclaredReasoningEffortProviders,
	preferToolChoiceCapableProviders,
	recordFilteredProvider,
} from "./tools/provider-filter-reasons.js";
import { assertProviderKeysNotRateLimited } from "./tools/provider-key-rate-limit-error.js";
import { readTencentImageBody } from "./tools/read-tencent-image-body.js";
import {
	isInvalidEncryptedContentError,
	isInvalidThinkingSignatureError,
	lookupReasoningPin,
	reasoningPinBindsModel,
	rememberRejectedReasoning,
	type ReasoningCredential,
	rememberReasoningCredential,
	resolveReasoningCredentialPin,
	stripAccountBoundReasoning,
	stripAnthropicThinking,
	stripForeignReasoning,
	stripRejectedAnthropicThinking,
	rememberRejectedAnthropicThinking,
	rememberDroppedReasoning,
} from "./tools/reasoning-credential-pin.js";
import {
	flushTaggedStreamingRemainder,
	hasProviderBoundReasoning,
	splitTaggedStreamingContentChunk,
	splitReasoningFromTaggedContent,
} from "./tools/reasoning-details.js";
import {
	airsideListingToModelDefinition,
	mergeAirsideListingsIntoModel,
	resolveAirsideModel,
	resolveAirsideProviderBaseUrl,
} from "./tools/resolve-airside-model.js";
import { resolveDynamicRouteClassification } from "./tools/resolve-dynamic-route-classification.js";
import {
	deactivatedModelError,
	resolveModelInfo,
} from "./tools/resolve-model-info.js";
import {
	hasServiceTierEligiblePlatformCredential,
	resolvePlatformCredential,
} from "./tools/resolve-platform-credential.js";
import {
	assertDevPlanDailyCapNotExceeded,
	assertDevPlanPremiumCapNotExceeded,
	buildByokKeyFilter,
	buildDevPlanCreditLimitError,
	formatUsedModelForDisplay,
	getAvailableCredits,
	MissingProviderKeyError,
	resolveEligibleProviderKeys,
	resolveProviderContext,
} from "./tools/resolve-provider-context.js";
import { resolveReasoningTokens } from "./tools/resolve-reasoning-tokens.js";
import {
	type RoutingAttempt,
	getErrorType,
	getSameKeyMaxRetries,
	isRetryableErrorType,
	providerRetryKey,
	sameKeyRetryDelay,
	selectNextProvider,
	shouldRetryAlternateKey,
	shouldRetrySameKey,
	shouldRetryRequest,
} from "./tools/retry-with-fallback.js";
import {
	getContentFilterLogResponse,
	startTieredContentFilter,
	type TieredContentFilterOutcome,
} from "./tools/run-tiered-content-filter.js";
import {
	assertServiceTierHonored,
	getForwardedServiceTier,
	isFlexUnavailableError,
	mappingSupportsRequestedServiceTier,
	providerKeySupportsServiceTier,
} from "./tools/service-tier.js";
import {
	describeSmartRoutingSwitch,
	selectSmartRoutingModel,
} from "./tools/smart-routing-selection.js";
import { stripRefusalOrderFlag } from "./tools/strip-refusal-order-flag.js";
import {
	getContentFilterEvaluationMessage,
	isContentFilterBlocked,
	resolveTieredContentFilterPlan,
} from "./tools/tiered-content-filter.js";
import {
	encodeChatMessages,
	messageContentToString,
} from "./tools/tokenizer.js";
import {
	applyExtendedUsageFields,
	type ResponseMetadataExtras,
	stripRequestScopedMetadataFromOpenAiResponse,
	toResponseMetadataExtras,
	transformResponseToOpenai,
	withCurrentRequestMetadataOnOpenAiResponse,
	zeroCostsOnCachedResponseUsage,
} from "./tools/transform-response-to-openai.js";
import {
	type AnthropicThinkingTextState,
	type AnthropicToolSearchState,
	transformStreamingToOpenai,
} from "./tools/transform-streaming-to-openai.js";
import { validateFreeModelUsage } from "./tools/validate-free-model-usage.js";
import { validateModelCapabilities } from "./tools/validate-model-capabilities.js";
import { recordVideoHashes } from "./tools/video-hash-store.js";
import {
	listRequestVideos,
	startVideoSafetyScan,
} from "./tools/video-safety.js";
import {
	gatewayRoundDispatcher,
	runWebSearchLoop,
	takeWebSearchLoopRound,
	WEB_SEARCH_FUNCTION_NAME,
	WEB_SEARCH_LOOP_HEADER,
} from "./tools/web-search-loop.js";
import {
	planWebSearch,
	WEB_SEARCH_PLANNER_PROVIDER,
} from "./tools/web-search-planner.js";

import type {
	FilteredProvider,
	ProviderFilterReason,
} from "./tools/provider-filter-reasons.js";
import type { OriginalRequestParams } from "./tools/resolve-provider-context.js";
import type { ServerTypes } from "@/vars.js";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";

const _derivedProjectId = getVertexAnthropicProjectId();
if (_derivedProjectId && !process.env.LLM_VERTEX_ANTHROPIC_PROJECT) {
	process.env.LLM_VERTEX_ANTHROPIC_PROJECT = _derivedProjectId;
}

/**
 * Inject stream=true and partial_images=1 into an OpenAI/Azure gpt-image-*
 * request body so the upstream call uses SSE. The single partial keeps the
 * connection alive past Azure's 122s synchronous wall; the gateway discards
 * the partial event and returns only the final image to the client.
 *
 * Multipart caveat: Azure's /v1/images/edits parses the stream form field with
 * a case-sensitive boolean parser (.NET-style) — "true" (lowercase) is treated
 * as falsy and Azure runs the request synchronously, hitting the 122s wall.
 * "True" (Pascal case, matching httpx's str(True) encoding used by the Python
 * SDK) is parsed correctly. OpenAI accepts both cases, so "True" is safe for
 * both providers. JSON bodies are unaffected — native booleans go on the wire
 * as `true` and parse correctly everywhere.
 */
function injectImageStreamParams(
	body: ProviderRequestBody | FormData,
): ProviderRequestBody | FormData {
	if (body instanceof FormData) {
		body.set("stream", "True");
		body.set("partial_images", "1");
		return body;
	}
	return {
		...(body as unknown as Record<string, unknown>),
		stream: true,
		partial_images: 1,
	} as unknown as ProviderRequestBody;
}

// OpenAI does not stream SVG output, so those requests run synchronously.
function supportsImageStreamUpstream(
	outputFormat: string | undefined,
): boolean {
	return outputFormat !== "svg" && outputFormat !== "gif";
}

function toDataStorageCostNumber(
	promptTokens: number | string | null | undefined,
	cachedTokens: number | string | null | undefined,
	completionTokens: number | string | null | undefined,
	reasoningTokens: number | string | null | undefined,
	retentionLevel: "retain" | "none" | null,
): number | null {
	if (retentionLevel === "none") {
		return null;
	}
	const str = calculateDataStorageCost(
		promptTokens,
		cachedTokens,
		completionTokens,
		reasoningTokens,
		retentionLevel,
	);
	const num = Number(str);
	return Number.isFinite(num) ? num : null;
}

type CustomAutoRoutingMapping = ProviderModelMapping & {
	customProviderKeyId: string;
	customProviderName: string;
};

function customModelHasRoutingPrice(customModel: CustomModel): boolean {
	return (
		(customModel.inputPrice !== null && customModel.outputPrice !== null) ||
		customModel.requestPrice !== null
	);
}

function isCustomAutoRoutingMapping(
	mapping: ProviderModelMapping,
): mapping is CustomAutoRoutingMapping {
	return (
		mapping.providerId === "custom" &&
		"customProviderKeyId" in mapping &&
		"customProviderName" in mapping
	);
}

/**
 * Drops custom mappings whose recent uptime is below the fallback threshold so
 * a failing custom provider stops winning on price or keyed preference. They
 * are kept when nothing else could serve the request.
 */
function dropLowUptimeCustomProviders(
	providers: ProviderModelMapping[],
	modelId: string,
	uptimeThreshold: number,
	filteredOut: FilteredProvider[],
): ProviderModelMapping[] {
	const healthy = providers.filter((provider) => {
		if (!isCustomAutoRoutingMapping(provider)) {
			return true;
		}
		const uptime = getCustomProviderUptime(
			provider.customProviderKeyId,
			modelId,
		);
		return uptime === undefined || uptime >= uptimeThreshold;
	});
	if (healthy.length === 0 || healthy.length === providers.length) {
		return providers;
	}
	// filteredProviders is keyed by provider id, which every custom mapping
	// shares, so only report the exclusion when no custom mapping survived.
	if (!healthy.some(isCustomAutoRoutingMapping)) {
		recordFilteredProvider(filteredOut, "custom", [
			exclusionReason("low_uptime"),
		]);
	}
	return healthy;
}

/** Adds custom providers' in-memory uptime to the routing metrics. */
function applyCustomProviderUptime(
	metricsMap: Map<string, ProviderMetrics>,
	modelId: string,
	providers: ProviderModelMapping[],
): void {
	for (const provider of providers) {
		if (!isCustomAutoRoutingMapping(provider)) {
			continue;
		}
		const uptime = getCustomProviderUptime(
			provider.customProviderKeyId,
			modelId,
		);
		if (uptime === undefined) {
			continue;
		}
		const key = metricsKey(modelId, provider.providerId, provider.region);
		metricsMap.set(key, {
			modelId,
			providerId: provider.providerId,
			totalRequests: 0,
			...metricsMap.get(key),
			uptime,
		});
	}
}

async function keepCheapestCustomRoutingMapping(
	providers: ProviderModelMapping[],
	modelId: string,
	organizationId: string,
	providerDiscountResolver: ReturnType<typeof createProviderDiscountResolver>,
): Promise<ProviderModelMapping[]> {
	let cheapestCustomProvider: ProviderModelMapping | undefined;
	let cheapestCustomPrice = Number.MAX_VALUE;
	for (const provider of providers) {
		if (!isCustomAutoRoutingMapping(provider)) {
			continue;
		}
		const { price } = await getDiscountedProviderSelectionPrice(
			provider,
			modelId,
			{
				organizationId,
				providerDiscountResolver,
			},
		);
		if (price.toNumber() < cheapestCustomPrice) {
			cheapestCustomPrice = price.toNumber();
			cheapestCustomProvider = provider;
		}
	}
	return [
		...providers.filter((provider) => !isCustomAutoRoutingMapping(provider)),
		...(cheapestCustomProvider ? [cheapestCustomProvider] : []),
	];
}

function filterRegionsByAvailableKeys(
	expandedProviders: ProviderModelMapping[],
	managed: ManagedProviderAvailability,
): ProviderModelMapping[] {
	return expandedProviders.filter((mapping) =>
		platformKeyCoversMappingRegion(mapping, managed),
	);
}

/**
 * Whether the platform's own credentials can serve this regional mapping.
 * Providers the catalogue does not scope by region are always kept — there is
 * nothing to select against. A mapping without a region is served from the
 * provider's default region, so for a provider whose credentials are
 * region-scoped it is judged on that region; providers with a credential shared
 * across regions (AWS Bedrock) keep the mapping unconditionally, as before.
 */
function platformKeyCoversMappingRegion(
	mapping: ProviderModelMapping,
	managed: ManagedProviderAvailability,
): boolean {
	const providerDef = providers.find((p) => p.id === mapping.providerId) as
		ProviderDefinition | undefined;
	const regionConfig = providerDef?.regionConfig;
	if (!regionConfig) {
		return true;
	}
	const region =
		mapping.region ?? getRegionScopedDefaultRegion(mapping.providerId);
	if (!region) {
		return true;
	}
	return platformCredentialCoversRegion(
		mapping.providerId,
		region,
		managed,
		() =>
			region === regionConfig.defaultRegion ||
			hasRegionSpecificEnvKey(mapping.providerId as Provider, region),
	);
}

function preferConcreteRegionalMappings(
	providers: ProviderModelMapping[],
): ProviderModelMapping[] {
	const providersWithRegions = new Set(
		providers
			.filter((mapping) => mapping.region)
			.map((mapping) => mapping.providerId),
	);

	return providers.filter(
		(mapping) =>
			!providersWithRegions.has(mapping.providerId) ||
			Boolean(mapping.region) ||
			mapping.routableRoot === true,
	);
}

function createProviderDiscountResolver(organizationId: string) {
	return async (
		provider: Pick<ProviderModelMapping, "providerId">,
		modelId: string,
	) =>
		(await findEffectiveDiscount(organizationId, provider.providerId, modelId))
			.discount;
}

function createProviderRoutingScoreMultiplierResolver() {
	return async (
		provider: Pick<ProviderModelMapping, "providerId">,
		modelId: string,
	) => await findRoutingScoreAdjustment(provider.providerId, modelId);
}

async function collapseProvidersToBestRegionPerProvider(
	candidates: ProviderModelMapping[],
	model: ModelDefinition & {
		id: string;
		output?: string[];
	},
	options: {
		metricsMap: Map<string, ProviderMetrics>;
		preferredRoutes?: ReadonlySet<string>;
		providerOrder?: readonly string[];
		isStreaming: boolean;
		promptTokens?: number;
		session?: boolean;
		routingConfig?: ResolvedRoutingConfig;
		organizationId: string;
	},
): Promise<ProviderModelMapping[]> {
	const providersById = new Map<string, ProviderModelMapping[]>();

	for (const candidate of candidates) {
		const providerCandidates = providersById.get(candidate.providerId) ?? [];
		providerCandidates.push(candidate);
		providersById.set(candidate.providerId, providerCandidates);
	}

	const collapsedProviders = await Promise.all(
		Array.from(providersById.values()).map(async (providerCandidates) => {
			if (providerCandidates.length === 1) {
				return providerCandidates[0];
			}

			const bestCandidate = await getCheapestFromAvailableProviders(
				providerCandidates,
				model,
				{
					...options,
					providerDiscountResolver: createProviderDiscountResolver(
						options.organizationId,
					),
					providerRoutingScoreMultiplierResolver:
						createProviderRoutingScoreMultiplierResolver(),
				},
			);

			return bestCandidate?.provider ?? providerCandidates[0];
		}),
	);

	return collapsedProviders;
}

function resolveRegionFromProviderKey(
	key: InferSelectModel<typeof tables.providerKey>,
): string | undefined {
	const providerDef = providers.find((p) => p.id === key.provider) as
		ProviderDefinition | undefined;
	if (!providerDef?.regionConfig) {
		return undefined;
	}
	const regionKey = providerDef.regionConfig.optionsKey;
	const explicitRegion = key.options
		? (key.options as Record<string, string | undefined>)[regionKey]
		: undefined;
	return explicitRegion ?? providerDef.regionConfig.defaultRegion;
}

function resolveExplicitRegionFromProviderKey(
	key: InferSelectModel<typeof tables.providerKey>,
): string | undefined {
	const providerDef = providers.find((p) => p.id === key.provider) as
		ProviderDefinition | undefined;
	if (!providerDef?.regionConfig) {
		return undefined;
	}
	const regionKey = providerDef.regionConfig.optionsKey;
	return key.options
		? (key.options as Record<string, string | undefined>)[regionKey]
		: undefined;
}

/**
 * Every routing candidate list starts here: expands regional variants and, in
 * EU mode, keeps only EU-resident ones (identity outside EU mode).
 */
function expandAllProviderRegions(
	mappings: ProviderModelMapping[],
): ProviderModelMapping[] {
	return filterEuResidentCandidates(
		expandAllCatalogueProviderRegions(mappings),
	);
}

/**
 * Build a provider → locked-region map from DB provider keys. When a user sets
 * a region on their provider key (e.g. `aws_bedrock_region: "eu"`), only that
 * region should be a routing candidate for the provider.
 */
/**
 * Region each provider is pinned to by the organization's own keys.
 *
 * Exported for its unit test — the first-wins rule has to stay in lockstep
 * with selectProviderKeyWithFailover, which also treats index 0 as primary.
 */
export function buildProviderLockedRegions(
	providerKeys: InferSelectModel<typeof tables.providerKey>[],
): Map<string, string> {
	const locked = new Map<string, string>();
	for (const key of providerKeys) {
		const providerDef = providers.find((p) => p.id === key.provider) as
			ProviderDefinition | undefined;
		const regionKey = providerDef?.regionConfig?.optionsKey;
		if (regionKey && key.options) {
			const lockedRegion = (key.options as Record<string, string | undefined>)[
				regionKey
			];
			// First key wins, matching selectProviderKeyWithFailover, which treats
			// index 0 of this same ordered array as the primary. Overwriting per
			// iteration would take the region from the LAST key while the request
			// runs on the FIRST one — invisible while order was just "oldest
			// first", but wrong as soon as an organization orders its keys.
			if (lockedRegion && !locked.has(key.provider)) {
				locked.set(key.provider, lockedRegion);
			}
		}
	}
	return locked;
}

/**
 * Whether the given model exposes any region-specific mapping for the provider.
 * Used to avoid applying a provider key's default region (e.g. AWS Bedrock's
 * `global`) to models that have no regional variants — doing so would set a
 * `usedRegion` that the (providerId, region) capability lookup can't match,
 * silently dropping capabilities like reasoning support.
 */
function modelHasRegionalMappingsForProvider(
	model: { providers: ProviderModelMapping[] } | undefined,
	provider: string,
): boolean {
	return Boolean(
		model?.providers.some((p) => p.providerId === provider && p.region),
	);
}

function filterEligibleModelProviders(
	availableModelProviders: ProviderModelMapping[],
	options: {
		allProviderVariants: ProviderModelMapping[];
		availableProviders?: string[];
		providerLockedRegions?: Map<string, string>;
		webSearchTool?: WebSearchTool;
		responseFormatType?: string;
		hasImages: boolean;
		inputImageCount?: number;
		hasAudio: boolean;
		audioFormats?: string[];
		hasDocuments: boolean;
		hasAssistantPrefill?: boolean;
		loadsTools?: boolean;
		googleInteractions?: boolean;
		toolChoice?: ToolChoiceType;
		maxTokens?: number;
		reasoningEffort?: string;
		reasoningPinnedProvider?: string;
		n?: number;
		stream?: boolean;
		/** Unpinned routing only: smallest context window still eligible. */
		contextTierMinSize?: number;
	},
	filteredOut?: FilteredProvider[],
	/** Collects mappings the reasoning-effort ranking demoted (retry targets). */
	effortDemoted?: ProviderModelMapping[],
): ProviderModelMapping[] {
	const suitable = availableModelProviders.filter((provider) => {
		if (!isEuResidentCandidate(provider)) {
			if (filteredOut) {
				recordFilteredProvider(filteredOut, provider.providerId, [
					exclusionReason("data_region"),
				]);
			}
			return false;
		}

		if (
			options.availableProviders &&
			!options.availableProviders.includes(provider.providerId)
		) {
			if (filteredOut) {
				recordFilteredProvider(filteredOut, provider.providerId, [
					exclusionReason("no_provider_key"),
				]);
			}
			return false;
		}

		const lockedRegion = options.providerLockedRegions?.get(
			provider.providerId,
		);
		// A routable root has concrete regional siblings that can satisfy the
		// lock, so it must not slip locked traffic onto the default deployment.
		// Region-less mappings without regional variants keep passing — for
		// them the lock is applied at endpoint resolution, not candidate level.
		if (
			lockedRegion &&
			(provider.region
				? provider.region !== lockedRegion
				: provider.routableRoot === true)
		) {
			if (filteredOut) {
				recordFilteredProvider(filteredOut, provider.providerId, [
					exclusionReason("locked_region"),
				]);
			}
			return false;
		}

		// Deployments far below the model's full context window would fail long
		// conversations that the model itself supports, so requests that don't
		// name a provider skip them.
		if (
			options.contextTierMinSize !== undefined &&
			provider.contextSize !== undefined &&
			provider.contextSize < options.contextTierMinSize
		) {
			if (filteredOut) {
				recordFilteredProvider(filteredOut, provider.providerId, [
					exclusionReason("context_size"),
				]);
			}
			return false;
		}

		const reasons = getProviderFilterReasons(provider, options);
		if (reasons.length > 0) {
			if (filteredOut) {
				recordFilteredProvider(filteredOut, provider.providerId, reasons);
			}
			return false;
		}

		// Prefer non-reasoning variants when the request does not ask for
		// reasoning ("none" means "no reasoning").
		if (
			options.reasoningEffort === undefined ||
			options.reasoningEffort === "none"
		) {
			const hasNonReasoningAlternative = options.allProviderVariants.some(
				(p) => p.providerId === provider.providerId && p.reasoning !== true,
			);

			if (hasNonReasoningAlternative && provider.reasoning === true) {
				// The provider itself still routes, via its non-reasoning variant, so
				// this is not recorded as an exclusion — doing so would make the
				// provider look ineligible in the exclusion rollup while it is in fact
				// serving the request.
				return false;
			}
		}

		return true;
	});

	const eligible = preferInPlaceToolProviders(suitable, options, filteredOut);

	// The model is pinned here, so an unsupported tool_choice only narrows the
	// candidates when another mapping of the same model can honour it — dropping
	// the last candidate would fail a request that works today (downgraded to
	// "auto" by prepareRequestBody).
	const effortRanked = preferDeclaredReasoningEffortProviders(
		eligible,
		options,
		filteredOut,
	);
	effortDemoted?.push(
		...eligible.filter(
			(provider) =>
				provider.providerId !== "custom" && !effortRanked.includes(provider),
		),
	);
	return preferToolChoiceCapableProviders(effortRanked, options, filteredOut);
}

interface ContentFilterRoutingDecision {
	candidates: ProviderModelMapping[];
	excludedProviders: ProviderModelMapping[];
	rerouted: boolean;
}

function isContentFilterProvider(providerId: string): boolean {
	return getProviderDefinition(providerId)?.contentFilter === true;
}

function getContentFilterRoutingDecision(
	availableModelProviders: ProviderModelMapping[],
	contentFilterMatched: boolean,
): ContentFilterRoutingDecision {
	if (!contentFilterMatched) {
		return {
			candidates: availableModelProviders,
			excludedProviders: [],
			rerouted: false,
		};
	}

	const preferredProviders = availableModelProviders.filter(
		(provider) => !isContentFilterProvider(provider.providerId),
	);

	if (preferredProviders.length === 0) {
		return {
			candidates: availableModelProviders,
			excludedProviders: [],
			rerouted: false,
		};
	}

	const excludedProviders = availableModelProviders.filter((provider) =>
		isContentFilterProvider(provider.providerId),
	);

	if (excludedProviders.length === 0) {
		return {
			candidates: availableModelProviders,
			excludedProviders: [],
			rerouted: false,
		};
	}

	return {
		candidates: preferredProviders,
		excludedProviders,
		rerouted: true,
	};
}

function addContentFilterRoutingMetadata(
	routingMetadata: RoutingMetadata,
	contentFilterMatched: boolean,
	excludedProviders: ProviderModelMapping[],
): RoutingMetadata {
	if (!contentFilterMatched) {
		return routingMetadata;
	}

	const contentFilterExcludedProviders = [
		...new Set(excludedProviders.map((provider) => provider.providerId)),
	];
	const filteredProviders: FilteredProvider[] = [];
	for (const filtered of routingMetadata.filteredProviders ?? []) {
		mergeFilteredProvider(filteredProviders, filtered);
	}
	for (const providerId of contentFilterExcludedProviders) {
		recordFilteredProvider(filteredProviders, providerId, [
			exclusionReason("content_filter"),
		]);
	}

	return {
		...routingMetadata,
		contentFilterMatched: true,
		contentFilterRerouted: contentFilterExcludedProviders.length > 0,
		contentFilterExcludedProviders:
			contentFilterExcludedProviders.length > 0
				? contentFilterExcludedProviders
				: undefined,
		filteredProviders:
			filteredProviders.length > 0 ? filteredProviders : undefined,
	};
}

function withUsedCredential(
	routingMetadata: RoutingMetadata | undefined,
	usedApiKeyHash: string | undefined,
	usedCredentialSource: RoutingCredentialSource,
	usedProviderKey: { providerKeyId?: string; providerKeyLabel?: string },
): RoutingMetadata | undefined {
	if (!routingMetadata || !usedApiKeyHash) {
		return routingMetadata;
	}

	// A platform credential contributes no identity, and the previous BYOK
	// attempt's must not linger once a fallback switched off it.
	const usedProviderKeyId =
		usedCredentialSource === "byok" ? usedProviderKey.providerKeyId : undefined;
	const usedProviderKeyLabel =
		usedCredentialSource === "byok"
			? usedProviderKey.providerKeyLabel
			: undefined;

	if (
		routingMetadata.usedApiKeyHash === usedApiKeyHash &&
		routingMetadata.usedCredentialSource === usedCredentialSource &&
		routingMetadata.usedProviderKeyId === usedProviderKeyId &&
		routingMetadata.usedProviderKeyLabel === usedProviderKeyLabel
	) {
		return routingMetadata;
	}

	return {
		...routingMetadata,
		usedApiKeyHash,
		usedCredentialSource,
		usedProviderKeyId,
		usedProviderKeyLabel,
	};
}

function isGoogleCompatibleProvider(provider: string): boolean {
	return (
		provider === "google-ai-studio" ||
		provider === "google-vertex" ||
		provider === "quartz"
	);
}

function resolveImageEditUrl(
	url: string | undefined,
	provider: string | undefined,
	requestBody: object,
	isImageGeneration: boolean,
): string | undefined {
	if (!isImageGeneration || !url) {
		return url;
	}
	if (requestBody instanceof FormData) {
		if (provider === "openai") {
			return url.replace("/v1/images/generations", "/v1/images/edits");
		}
		// Azure ai-foundry and deployment-based URLs both contain
		// "/images/generations" before the query string.
		if (provider === "azure") {
			return url.replace("/images/generations", "/images/edits");
		}
		return url;
	}
	if (
		(provider === "xai" &&
			("image" in requestBody || "images" in requestBody)) ||
		((provider === "minimax" || provider === "meta") && "images" in requestBody)
	) {
		return url.replace("/v1/images/generations", "/v1/images/edits");
	}
	return url;
}

function isVertexCompatibleProvider(provider: string): boolean {
	return provider === "google-vertex" || provider === "quartz";
}

/**
 * Dev-only verification log confirming a requested processing tier reached the
 * provider. AI Studio reports the served tier in the `x-gemini-service-tier`
 * response header; Vertex reports it in `usageMetadata.trafficType` (logged
 * separately once the response body is parsed); Fireworks reports nothing, so
 * an accepted request is attributed to the tier it was sent at.
 */
function logServiceTierRequest(
	provider: string,
	serviceTier: string | undefined,
	res: Response | undefined,
): void {
	if (
		process.env.NODE_ENV === "production" ||
		(serviceTier !== "flex" && serviceTier !== "priority") ||
		!(isGoogleCompatibleProvider(provider) || provider === "fireworks")
	) {
		return;
	}
	logger.debug("service_tier request sent", {
		provider,
		requestedServiceTier: serviceTier,
		transport: isVertexCompatibleProvider(provider)
			? "X-Vertex-AI-LLM-Shared-Request-Type header"
			: "service_tier body field",
		servedServiceTier:
			res?.headers.get("x-gemini-service-tier") ??
			assumeServedServiceTier(
				provider as Provider,
				serviceTier,
				res?.ok ?? false,
			),
		status: res?.status,
	});
}

/**
 * Dev-only verification log for the served Vertex tier. Vertex echoes the
 * applied tier in `usageMetadata.trafficType` (ON_DEMAND_PRIORITY /
 * ON_DEMAND_FLEX, or plain ON_DEMAND when downgraded under load).
 */
function logVertexTrafficType(
	provider: string,
	serviceTier: string | undefined,
	data: { usageMetadata?: { trafficType?: string } } | undefined,
): void {
	const trafficType = data?.usageMetadata?.trafficType;
	if (
		process.env.NODE_ENV === "production" ||
		(serviceTier !== "flex" && serviceTier !== "priority") ||
		!isVertexCompatibleProvider(provider) ||
		!trafficType
	) {
		return;
	}
	logger.debug("service_tier served (vertex trafficType)", {
		provider,
		requestedServiceTier: serviceTier,
		trafficType,
		downgraded: trafficType === "ON_DEMAND",
	});
}

function readServiceTierValue(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}

	const record = value as Record<string, unknown>;
	if (typeof record.service_tier === "string") {
		return record.service_tier;
	}

	if (typeof record.response === "object" && record.response !== null) {
		return readServiceTierValue(record.response);
	}

	return undefined;
}

function resolveOpenAIServiceTier(
	data: unknown,
): "flex" | "priority" | null | undefined {
	const serviceTier = readServiceTierValue(data);
	if (serviceTier === undefined) {
		return undefined;
	}
	const normalized = serviceTier.toLowerCase();
	if (normalized === "fast") {
		return "priority";
	}
	if (normalized === "flex" || normalized === "priority") {
		return normalized;
	}
	return null;
}

/**
 * Providers with a credential that can carry a Flex/Priority request: one of
 * the org's own keys, or — outside api-keys mode — a platform credential.
 */
async function findServiceTierEligibleProviderIds(
	providerIds: string[],
	orgKeys: InferSelectModel<typeof tables.providerKey>[],
	mode: string,
	envVariant: EnvVarVariant | undefined,
	organizationId: string,
): Promise<Set<string>> {
	const eligible = new Set<string>();
	for (const providerId of new Set(providerIds)) {
		const hasCompliantDbKey = orgKeys.some(
			(key) =>
				key.provider === providerId && providerKeySupportsServiceTier(key),
		);
		if (
			hasCompliantDbKey ||
			(mode !== "api-keys" &&
				(await hasServiceTierEligiblePlatformCredential(
					providerId as Provider,
					envVariant,
					organizationId,
				)))
		) {
			eligible.add(providerId);
		}
	}
	return eligible;
}

function isRequestedServiceTier(
	serviceTier: "auto" | "default" | "flex" | "priority" | undefined,
): serviceTier is "flex" | "priority" {
	return isPremiumServiceTier(serviceTier);
}

function providerMatchesRequestedProvider(
	mapping: ProviderModelMapping,
	requestedProvider: Provider | undefined,
): boolean {
	return (
		!requestedProvider ||
		requestedProvider === "llmgateway" ||
		mapping.providerId === requestedProvider
	);
}

// An operator-supplied image cap has to be a positive finite number of
// megabytes. `Number(...) || fallback` alone lets "-5" through (rejecting every
// image) and "Infinity" through (removing the cap), since both are truthy.
function imageSizeLimitMB(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Distinct providers the catalog still offers for a model, ignoring every
// request-scoped filter. Used to tell "this model only has one provider" apart
// from "this request was narrowed down to one provider".
function countActiveCatalogueProviders(modelId: string): number {
	const definition = models.find((m) => m.id === modelId);
	if (!definition) {
		return 0;
	}
	const now = new Date();
	return new Set(
		(definition.providers as ProviderModelMapping[])
			.filter(
				(mapping) => !(mapping.deactivatedAt && now > mapping.deactivatedAt),
			)
			.map((mapping) => mapping.providerId),
	).size;
}

// Coding plans only route to mappings that price cached input, so a provider
// without prompt caching is dropped before selection. Shared by the direct and
// auto-routing paths so both log the exclusion identically.
const CODING_PLAN_CACHED_INPUT_FILTER_REASON =
	"no cached input pricing (coding plan)";

/**
 * Minimum `max_tokens` for auto routing to raise a request's default reasoning
 * effort to "medium" / "high". Below it the thinking budget can consume the
 * whole response allowance and return empty content, so a lower tier stands.
 */
const SMART_ROUTING_MEDIUM_EFFORT_MIN_MAX_TOKENS = 8192;
const SMART_ROUTING_HIGH_EFFORT_MIN_MAX_TOKENS = 16384;

// Most bytes held per stream while waiting for output, plus one network chunk.
// An unfinished event also exists as decoded text, so memory peaks at a few
// times this. Responses lifecycle events echo the request's tools and
// instructions, so several large events must fit.
const IMMEDIATE_STREAM_ERROR_PEEK_LIMIT = 4 * 1024 * 1024;

// An unfinished frame past this size that starts another `data:` line is a
// stream without blank-line separators, which only the stream parser can split.
const UNSEPARATED_FRAME_LIMIT = 256 * 1024;

// Past this size a held response counts as started when the client leaves.
const OPENING_EVENTS_LIMIT = 256 * 1024;

// Lifecycle events providers send before any output. An error right after them
// (e.g. an Azure 429 at sequence_number 1) is still retryable.
const STREAM_PREAMBLE_EVENT_TYPES = new Set([
	"response.queued",
	"response.created",
	"response.in_progress",
	"message_start",
	"ping",
	"keepalive",
]);

function findLastStreamingToolCall<T>(
	calls: readonly T[],
	predicate: (call: T) => boolean,
): T | null {
	for (let i = calls.length - 1; i >= 0; i--) {
		const call = calls[i];
		if (predicate(call)) {
			return call;
		}
	}
	return null;
}

function streamEventType(parsedEvent: unknown): string | undefined {
	return !!parsedEvent &&
		typeof parsedEvent === "object" &&
		"type" in parsedEvent &&
		typeof parsedEvent.type === "string"
		? parsedEvent.type
		: undefined;
}

function isStreamPreambleEvent(parsedEvent: unknown): boolean {
	return STREAM_PREAMBLE_EVENT_TYPES.has(streamEventType(parsedEvent) ?? "");
}

const hiddenStreamEventSchema = z.object({
	type: z.string(),
	item: z
		.object({ type: z.string(), encrypted_content: z.unknown().optional() })
		.optional(),
	part: z.object({ text: z.string().optional() }).optional(),
	content_block: z.object({ type: z.string() }).optional(),
});

/**
 * Events that open a block or close an empty one. transformStreamingToOpenai
 * gives the client nothing readable for them, so an error after them is still
 * retryable. A finished reasoning item with encrypted content is output: the
 * client gets that payload.
 */
function isHiddenStreamEvent(parsedEvent: unknown): boolean {
	const event = hiddenStreamEventSchema.safeParse(parsedEvent).data;
	switch (event?.type) {
		case "response.output_item.added":
			return event.item?.type === "reasoning";
		case "response.output_item.done":
			return event.item?.type === "reasoning" && !event.item.encrypted_content;
		case "response.reasoning_summary_part.added":
			return !event.part?.text;
		// Text these close was sent by its own delta, which released the stream.
		case "response.reasoning_summary_text.done":
		case "response.reasoning_summary_part.done":
		case "response.reasoning_text.done":
		case "content_block_stop":
			return true;
		case "content_block_start":
			return (
				event.content_block?.type === "thinking" ||
				event.content_block?.type === "text"
			);
		default:
			return false;
	}
}

const minimaxErrorSchema = z.object({ status_code: z.number() });

/**
 * Some providers report a failure in a field of an HTTP 200 answer or of a
 * stream chunk, which then passes through. On a platform key its text becomes
 * the neutral one. Returns a copy: the log row keeps the provider's answer.
 */
function hideProviderErrorFields<T extends object>(
	answer: T,
	context: {
		provider: string;
		credentialSource: RoutingCredentialSource;
		request: unknown;
	},
): T {
	const { credentialSource } = context;
	if (credentialSource === "byok") {
		return answer;
	}
	const hide = <U>(part: U): U => {
		if (!part || typeof part !== "object" || !("error" in part)) {
			return part;
		}
		const { error } = part;
		if (!error) {
			return part;
		}
		const isObject = typeof error === "object";
		const details: Record<string, unknown> = isObject
			? { ...error }
			: { message: String(error) };
		const responseText = JSON.stringify({ error });
		const message = platformEmbeddedErrorMessage({
			error: details,
			responseText,
			...context,
		});
		if (!message) {
			return part;
		}
		const {
			code,
			param,
			details: kept,
		} = hiddenErrorFields({
			message,
			error: details,
			...context,
		});
		return {
			...part,
			error: isObject
				? {
						message,
						type: "upstream_error",
						code: code ?? "upstream_error",
						...(param && { param }),
						...(kept && { details: kept }),
					}
				: message,
		};
	};
	let result = hide(answer);
	if (
		"choices" in result &&
		Array.isArray(result.choices) &&
		result.choices.some((choice) => choice?.error)
	) {
		result = { ...result, choices: result.choices.map(hide) };
	}
	if ("base_resp" in result) {
		const code = minimaxErrorSchema.safeParse(result.base_resp).data
			?.status_code;
		if (code && !classifyMinimaxError(code).aboutRequest) {
			result = {
				...result,
				// 1000 is MiniMax's code for an unknown error.
				base_resp: {
					status_code: 1000,
					status_msg: PLATFORM_PROVIDER_ERROR_MESSAGE,
				},
			};
		}
	}
	return result;
}

function isEmptyCompletion(
	provider: Provider,
	reason: string | null,
	output: Parameters<typeof hasMeaningfulAssistantOutput>[0] & {
		reasoningContent?: string | null;
	},
) {
	return (
		reason !== "incomplete" &&
		!isContentFilterFinishReason(reason, provider) &&
		!isLengthLimitFinishReason(reason, provider) &&
		!output.reasoningContent?.trim() &&
		!hasMeaningfulAssistantOutput(
			reason
				? output
				: { ...output, completionTokens: null, reasoningTokens: null },
		)
	);
}

interface ProviderStreamTiming {
	arrivals: WeakMap<Uint8Array, number>;
	finishedAt?: number;
	backpressured?: boolean;
}

/** What one attempt holds back, for a client that leaves in the meantime. */
interface HeldStream {
	chunks: Uint8Array[];
	/** Usage or a started response is held: a cancel bills from these events. */
	started: boolean;
	reader?: ReadableStreamDefaultReader<Uint8Array>;
}

export async function inspectImmediateStreamingProviderError(
	response: Response,
	provider: Provider,
	timing?: ProviderStreamTiming,
	rejectEmptyStream = false,
	onBlockStart?: () => void,
	held: HeldStream = { chunks: [], started: false },
): Promise<
	| {
			response: Response;
			immediateError: null;
	  }
	| {
			response: Response;
			immediateError: {
				errorCode: string;
				errorMessage: string;
				errorResponseText: string;
				errorType: string;
				inferredStatusCode: number;
				statusText: string;
			};
	  }
> {
	const missingBody = () => ({
		response,
		immediateError: {
			errorCode: "missing_response_body",
			errorMessage: "No response body from provider",
			errorResponseText: "",
			errorType: "upstream_error",
			inferredStatusCode: 502,
			statusText: "missing_response_body",
		},
	});
	if (!response.body) {
		return missingBody();
	}
	if (provider === "aws-bedrock") {
		return {
			response,
			immediateError: null,
		};
	}

	const reader = response.body.getReader();
	held.reader = reader;
	const decoder = new TextDecoder();
	const normalizeChunk = createSseLineNormalizer();
	const replayChunks = held.chunks;
	let heldBytes = 0;
	// Text of the frame still being received, kept in parts so a large event is
	// joined once instead of on every chunk.
	let frameParts: string[] = [];
	let frameLength = 0;
	let frameTail = "";
	let blockStarted = false;
	// Model chains only: a stream that ends with nothing but lifecycle events,
	// keepalives or [DONE] produced no output, so the next model can serve it.
	let onlyLifecycle = true;
	const isLifecycleFrame = (frame: string) => {
		if (
			frame
				.split("\n")
				.some(
					(line) => line.trim() && !/^(?:data:|event:|id:|retry:|:)/.test(line),
				)
		) {
			return false;
		}
		const data = sseFrameData(frame);
		if (!data || data === "[DONE]") {
			return true;
		}
		try {
			const event: unknown = JSON.parse(data);
			return !getStreamError(event) && isStreamPreambleEvent(event);
		} catch {
			return false;
		}
	};

	try {
		peek: while (heldBytes < IMMEDIATE_STREAM_ERROR_PEEK_LIMIT) {
			const { done, value } = await reader.read();
			if (done) {
				if (rejectEmptyStream) {
					const rest = frameParts.join("") + normalizeChunk(decoder.decode());
					if (onlyLifecycle && rest.split("\n\n").every(isLifecycleFrame)) {
						return missingBody();
					}
				}
				break;
			}

			timing?.arrivals.set(value, Date.now());
			replayChunks.push(value);
			heldBytes += value.byteLength;
			held.started ||= heldBytes >= OPENING_EVENTS_LIMIT;
			const text = normalizeChunk(decoder.decode(value, { stream: true }));
			frameParts.push(text);
			frameLength += text.length;
			const recent = frameTail + text;
			if (!recent.includes("\n\n")) {
				if (
					frameLength > UNSEPARATED_FRAME_LIMIT &&
					recent.includes("\ndata:")
				) {
					break;
				}
				frameTail = recent.slice(-5);
				continue;
			}
			const frames = frameParts.join("").split("\n\n");
			const rest = frames.pop() ?? "";
			frameParts = [rest];
			frameLength = rest.length;
			frameTail = rest.slice(-5);

			let parsedEvent: unknown = null;
			let openAiCompatibleStreamError: Record<string, unknown> | null = null;
			for (const frame of frames) {
				if (rejectEmptyStream) {
					onlyLifecycle &&= isLifecycleFrame(frame);
				}
				const eventData = sseFrameData(frame);
				if (!eventData) {
					continue;
				}
				if (rejectEmptyStream && eventData === "[DONE]" && onlyLifecycle) {
					await reader.cancel();
					return missingBody();
				}
				try {
					parsedEvent = JSON.parse(eventData);
				} catch {
					break peek;
				}

				openAiCompatibleStreamError = getStreamError(parsedEvent);
				if (openAiCompatibleStreamError) {
					break;
				}
				if (isStreamPreambleEvent(parsedEvent)) {
					held.started ||=
						streamEventType(parsedEvent) === "response.queued" ||
						extractTokenUsage(parsedEvent, provider).promptTokens !== null;
					continue;
				}
				// Output has started; anything later is a mid-stream error.
				if (!isHiddenStreamEvent(parsedEvent)) {
					break peek;
				}
				if (!blockStarted) {
					blockStarted = true;
					held.started = true;
					onBlockStart?.();
				}
			}

			if (!openAiCompatibleStreamError) {
				continue;
			}

			const errorResponseText = JSON.stringify(parsedEvent);
			const inferredStatusCode = inferStreamingErrorStatusCode(
				openAiCompatibleStreamError,
				errorResponseText,
			);
			const errorType = getFinishReasonFromError(
				inferredStatusCode,
				errorResponseText,
			);
			// No retry helps these, and the mid-stream path owns their response
			// and billing once the provider has started working.
			if (
				blockStarted &&
				(errorType === "content_filter" || errorType === "client_error")
			) {
				break;
			}
			const blockedSafetyIdentifier =
				hasBlockedSafetyIdentifierError(errorResponseText);
			const errorMessage = blockedSafetyIdentifier
				? SAFETY_IDENTIFIER_BLOCKED_MESSAGE
				: typeof openAiCompatibleStreamError.message === "string"
					? openAiCompatibleStreamError.message
					: "Upstream provider returned a streaming error";
			const errorCode = blockedSafetyIdentifier
				? SAFETY_IDENTIFIER_BLOCKED_CODE
				: typeof openAiCompatibleStreamError.code === "string"
					? openAiCompatibleStreamError.code
					: typeof openAiCompatibleStreamError.type === "string"
						? openAiCompatibleStreamError.type
						: errorType;
			const statusText =
				typeof openAiCompatibleStreamError.type === "string"
					? openAiCompatibleStreamError.type
					: "stream_error";

			try {
				await reader.cancel();
			} catch {
				// Ignore cancellation errors - the response body is no longer needed.
			}

			return {
				response,
				immediateError: {
					errorCode,
					errorMessage,
					errorResponseText,
					errorType,
					inferredStatusCode,
					statusText,
				},
			};
		}
	} catch (error) {
		try {
			await reader.cancel();
		} catch {
			// Ignore cancellation errors - the response body is no longer needed.
		}

		const timedOut = isTimeoutError(error);
		return {
			response,
			immediateError: {
				errorCode: timedOut ? "timeout" : "stream_read_error",
				errorMessage:
					error instanceof Error ? error.message : String(error ?? ""),
				errorResponseText: "",
				errorType: timedOut ? "upstream_timeout" : "upstream_error",
				inferredStatusCode: 502,
				statusText: "stream_read_error",
			},
		};
	}

	return {
		response: replayProviderResponse(response, reader, replayChunks, timing),
		immediateError: null,
	};
}

/** The held part of a stream whose client left, ending in the abort. */
function replayCanceledResponse(response: Response, chunks: Uint8Array[]) {
	const remaining = chunks.values();
	return new Response(
		new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const next = remaining.next();
					if (next.done) {
						controller.error(
							new DOMException("This operation was aborted", "AbortError"),
						);
					} else {
						controller.enqueue(next.value);
					}
				},
			},
			{ highWaterMark: 0 },
		),
		{
			status: response.status,
			statusText: response.statusText,
			headers: new Headers(response.headers),
		},
	);
}

function replayProviderResponse(
	response: Response,
	reader: ReadableStreamDefaultReader<Uint8Array>,
	replayChunks: Uint8Array[],
	timing?: ProviderStreamTiming,
) {
	let failure: { error: unknown } | null = null;
	const replayStream = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				for (const chunk of replayChunks) {
					controller.enqueue(chunk);
				}

				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						if (timing) {
							timing.finishedAt = Date.now();
						}
						break;
					}
					timing?.arrivals.set(value, Date.now());
					controller.enqueue(value);
				}

				controller.close();
			} catch (error) {
				failure = { error };
			}
		},
		// Runs once the queue is empty: erroring earlier would drop events already
		// received, such as the final usage.
		pull(controller) {
			if (failure) {
				controller.error(failure.error);
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason);
			} catch {
				// Ignore cancellation errors when the replay stream is closed early.
			}
		},
	});

	return new Response(replayStream, {
		status: response.status,
		statusText: response.statusText,
		headers: new Headers(response.headers),
	});
}

export const chat = new OpenAPIHono<ServerTypes>({
	defaultHook: async (result, c) => {
		if (result.success) {
			return;
		}

		let rawBody: unknown = null;
		let invalidJson = false;
		try {
			rawBody = await c.req.json();
		} catch {
			invalidJson = true;
		}

		const message = invalidJson
			? "Invalid JSON in request body"
			: "Invalid request parameters";
		const cause = invalidJson ? "invalid_json" : "invalid_parameters";
		logger.warn("Invalid chat completions request", {
			issues: summarizeZodIssues(result.error.issues),
			path: c.req.path,
			method: c.req.method,
		});
		await logGatewayClientError(c, {
			apiOrigin: "chat-completions",
			rawBody,
			message,
			cause,
		});

		return c.json(
			{
				error: {
					message,
					type: "invalid_request_error",
					param: null,
					code: cause,
				},
			},
			400,
		);
	},
});

// A `prompt` reference supplies model and messages, so the route only
// requires them without one. The handler re-validates the expanded body
// against the full schema. A model chain supplies the model per hop.
const completionsRouteBodySchema = completionsRequestSchema
	.partial({ model: true, messages: true })
	.refine(
		(body) =>
			body.models !== undefined ||
			body.prompt !== undefined ||
			parsePromptModelReference(body.model) !== undefined ||
			(body.model !== undefined && body.messages !== undefined),
		{
			message:
				"model and messages are required unless prompt is set or model references a prompt",
		},
	)
	.refine(
		(body) => {
			if (body.models === undefined) {
				return true;
			}
			const ids =
				body.model === undefined
					? body.models
					: [body.model.trim(), ...body.models];
			return (
				body.messages !== undefined &&
				!body.prompt &&
				!body.web_search &&
				!body.web_search_options &&
				!body.tools?.some((tool) => tool.type === "web_search") &&
				ids.length <= MAX_CHAT_MODELS &&
				new Set(ids).size === ids.length &&
				ids.every(
					(id) =>
						chatModelId.safeParse(id).success && !parsePromptModelReference(id),
				)
			);
		},
		{
			message: `models needs messages and up to ${MAX_CHAT_MODELS} distinct chat model IDs including model; it cannot be combined with prompt or web search`,
		},
	);

const completions = createRoute({
	operationId: "v1_chat_completions",
	summary: "Chat Completions",
	description: "Create a completion for the chat conversation",
	method: "post",
	path: "/completions",
	security: [
		{
			bearerAuth: [],
		},
	],
	request: {
		body: {
			content: {
				"application/json": {
					schema: completionsRouteBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			headers: rateLimitHeaders,
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						object: z.string(),
						created: z.number(),
						model: z.string(),
						choices: z.array(
							z.object({
								index: z.number(),
								message: z.object({
									role: z.string(),
									content: z.string().nullable(),
									refusal: z.string().nullable().optional(),
									reasoning: z.string().nullable().optional(),
									tool_calls: z
										.array(
											z.object({
												id: z.string(),
												type: z.literal("function"),
												function: z.object({
													name: z.string(),
													arguments: z.string(),
												}),
											}),
										)
										.optional(),
									images: z
										.array(
											z.object({
												type: z.literal("image_url"),
												image_url: z.object({
													url: z.string(),
												}),
											}),
										)
										.optional(),
								}),
								finish_reason: z.string(),
							}),
						),
						usage: z.object({
							prompt_tokens: z.number(),
							completion_tokens: z.number(),
							total_tokens: z.number(),
							reasoning_tokens: z.number().optional(),
							prompt_tokens_details: z
								.object({
									cached_tokens: z.number(),
									cache_write_tokens: z.number().optional(),
									cache_creation_tokens: z.number().optional(),
									cache_creation: z
										.object({
											ephemeral_5m_input_tokens: z.number(),
											ephemeral_1h_input_tokens: z.number(),
										})
										.optional(),
									audio_tokens: z.number().optional(),
									video_tokens: z.number().optional(),
								})
								.optional(),
							completion_tokens_details: z
								.object({
									reasoning_tokens: z.number().optional(),
									image_tokens: z.number().optional(),
									audio_tokens: z.number().optional(),
								})
								.optional(),
							cost: z.number().nullable().optional(),
							cost_details: z
								.object({
									upstream_inference_cost: z.number(),
									upstream_inference_prompt_cost: z.number(),
									upstream_inference_completions_cost: z.number(),
									total_cost: z.number().nullable().optional(),
									input_cost: z.number().nullable().optional(),
									output_cost: z.number().nullable().optional(),
									cached_input_cost: z.number().nullable().optional(),
									cache_write_input_cost: z.number().nullable().optional(),
									request_cost: z.number().nullable().optional(),
									web_search_cost: z.number().nullable().optional(),
									image_input_cost: z.number().nullable().optional(),
									image_output_cost: z.number().nullable().optional(),
									audio_input_cost: z.number().nullable().optional(),
									data_storage_cost: z.number().nullable().optional(),
								})
								.optional(),
							info: z.string().optional(),
						}),
						metadata: z.object({
							request_id: z.string(),
							requested_model: z.string(),
							requested_provider: z.string().nullable(),
							used_model: z.string(),
							used_provider: z.string(),
							used_region: z.string().nullable().optional(),
							underlying_used_model: z.string(),
							log_id: z.string().optional(),
							organization_id: z.string().optional(),
							project_id: z.string().optional(),
							discount: z.number().nullable().optional(),
							cached: z.boolean().optional().openapi({
								description:
									"True when the response was replayed from the gateway response cache instead of being generated upstream. Omitted otherwise.",
							}),
							routing: z
								.array(
									z.object({
										provider: z.string(),
										model: z.string(),
										region: z.string().optional(),
										status_code: z.number(),
										error_type: z.string(),
										succeeded: z.boolean(),
										apiKeyHash: z.string().optional().openapi({
											description:
												"Stable fingerprint of the provider credential this attempt was sent with. Use it together with credentialSource to tell attempts apart when a request rotated keys.",
										}),
										credentialSource: z
											.enum(["byok", "platform"])
											.optional()
											.openapi({
												description:
													"Whose provider credential served this attempt. `byok` is your organization's own provider key — the provider bills you directly and no credits are deducted. `platform` is an LLM Gateway credential, billed as credits. A hybrid-mode request whose own key fails falls back to `platform`, so both values can appear in one response.",
											}),
										providerKeyId: z.string().optional().openapi({
											description:
												"Id of your provider key that served this attempt. Set only when credentialSource is `byok`.",
										}),
										providerKeyLabel: z.string().optional().openapi({
											description:
												"Your provider key as it is named on the provider-keys page (its name, or its masked token when unnamed), so an attempt can be tied to a key without decoding the fingerprint. Set only when credentialSource is `byok`; LLM Gateway's own credentials are never described.",
										}),
										logId: z.string().optional(),
									}),
								)
								.optional(),
						}),
					}),
				},
				"text/event-stream": {
					schema: z.any(),
				},
			},
			description: "User response object or streaming response.",
		},
		...standardErrorResponses(),
	},
});

chat.openapi(completions, async (c) => {
	// Extract or generate request ID
	const requestId = c.req.header("x-request-id")?.trim() || shortid(40);

	// The onboarding wizard's first call is served without charging for it (see
	// lib/onboarding-sponsorship.ts). Resolved up front because it has to be in
	// scope for both the credit gate below and every cost calculation.
	const sponsoredOnboarding = isSponsoredOnboardingRequest(c);

	// Set once the gateway ran a web search itself for an upstream without
	// native search (`usesGatewayWebSearch`). Billed by the calculateCosts wrapper
	// and recorded on the log by insertLogEntry.
	let internalWebSearch:
		{ search: InternalWebSearch; price: string; count?: number } | undefined;
	// A round of gateway-run search (`runWebSearchLoop`) bills the searches
	// that ran since the previous round.
	const webSearchLoopRound = isInternalApiOrigin(c)
		? takeWebSearchLoopRound(c.req.header(WEB_SEARCH_LOOP_HEADER))
		: undefined;
	const webSearchLoopBilling = webSearchLoopRound?.billing;
	if (webSearchLoopBilling) {
		internalWebSearch = {
			search: {
				engine: webSearchLoopBilling.engine,
				queries: webSearchLoopBilling.queries,
				results: [],
				engineCostUsd: null,
			},
			price: webSearchLoopBilling.price,
			count: webSearchLoopBilling.count,
		};
	}
	// Native searches the latest cost calculation billed, for the log row.
	let nativeWebSearchCount = 0;

	// Wraps the imported calculateCosts so a sponsored call is zeroed once, here,
	// instead of at each of the ~11 places costs are computed (streaming,
	// non-streaming, cached, cancelled, error paths). Mirrors the insertLog
	// wrapper further down: miss one call site and the user gets billed for the
	// first thing they ever did.
	const calculateCosts: typeof _calculateCosts = async (...args) => {
		const costs = await _calculateCosts(...args);
		nativeWebSearchCount = costs.webSearchCount;
		if (internalWebSearch) {
			addInternalWebSearchCost(
				costs,
				internalWebSearch.price,
				internalWebSearch.count,
			);
		}
		if (sponsoredOnboarding) {
			zeroInferenceCosts(costs);
		}
		return costs;
	};

	// Parse JSON manually even if it's malformed
	let rawBody: unknown;
	try {
		rawBody = await c.req.json();
	} catch {
		const message = "Invalid JSON in request body";
		logger.warn("Invalid chat completions JSON", {
			path: c.req.path,
			method: c.req.method,
		});
		await logGatewayClientError(c, {
			apiOrigin: "chat-completions",
			rawBody: null,
			message,
			cause: "invalid_json",
		});
		return c.json(
			{
				error: {
					message,
					type: "invalid_request_error",
					param: null,
					code: "invalid_json",
				},
			},
			400,
		);
	}

	const routeBody = c.req.valid("json");
	if (routeBody?.models) {
		if (isInternalApiOrigin(c) || sponsoredOnboarding) {
			const message = "Model chains require a direct chat completions request";
			await logGatewayClientError(c, {
				apiOrigin: "chat-completions",
				rawBody,
				message,
				cause: "invalid_parameters",
			});
			throw new HTTPException(400, { message });
		}
		return await runModelChain(
			c,
			requestId,
			rawBody as Record<string, unknown>,
			routeBody.model === undefined
				? routeBody.models
				: [routeBody.model.trim(), ...routeBody.models],
		);
	}
	const modelChain = getModelChainHop(c.req.raw);
	const promptExpansion = await applyPromptReference(
		rawBody,
		c.req.raw.headers,
	);
	rawBody = promptExpansion.body;
	if (promptExpansion.applied) {
		for (const [name, value] of Object.entries(
			promptResponseHeaders(promptExpansion.applied),
		)) {
			c.header(name, value);
		}
	}

	// Validate against schema
	const validationResult = completionsRequestSchema.safeParse(rawBody);
	if (!validationResult.success) {
		const message = "Invalid request parameters";
		logger.warn("Invalid chat completions request", {
			issues: summarizeZodIssues(validationResult.error.issues),
			path: c.req.path,
			method: c.req.method,
		});
		await logGatewayClientError(c, {
			apiOrigin: "chat-completions",
			rawBody,
			message,
			cause: "invalid_parameters",
		});
		return c.json(
			{
				error: {
					message,
					type: "invalid_request_error",
					param: null,
					code: "invalid_parameters",
				},
			},
			400,
		);
	}

	const {
		model: modelInput,
		response_format,
		stream,
		prompt_cache_key,
		prompt_cache_retention,
		prompt_cache_options,
		routing,
		max_price,
		preferred_max_latency,
		preferred_min_throughput,
		free_models_only,
		no_reasoning,
		sensitive_word_check,
		image_config,
		effort,
		verbosity,
		web_search,
		web_search_options,
		plugins,
		n,
		user,
		parallel_tool_calls,
		stop,
		seed,
	} = validationResult.data;

	// Mutable: dev-plan (DevPass) orgs can configure a default service tier in
	// their dashboard settings, which is applied below when the request itself
	// doesn't specify one.
	let service_tier = validationResult.data.service_tier;

	// The processing tier the gateway ends up requesting upstream (flex /
	// priority). Null when no premium tier is in play. Stored on every log
	// alongside the tier the provider actually served (usedServiceTier).
	// Mutable for the same reason `service_tier` is: a dev-plan (DevPass) org's
	// default tier is resolved further below, and it narrows provider routing
	// exactly like an explicit tier does — recording only the client-supplied
	// value would leave those logs with no trace of why routing was narrowed.
	// `serviceTierSource` keeps the two apart.
	let requestedServiceTier = isRequestedServiceTier(service_tier)
		? service_tier
		: null;
	let serviceTierSource: "request" | "coding-plan-default" | null =
		requestedServiceTier ? "request" : null;
	// Strict enforcement applies only to a tier the client asked for itself: a
	// resolved attempt that cannot carry it fails instead of quietly running at
	// standard. The coding-plan default is a cost preference rather than a
	// requirement, so it stays soft — see assertServiceTierHonored. Read as a
	// function because `serviceTierSource` is resolved further below, after the
	// dev-plan default block.
	const clientRequestedServiceTier = () =>
		serviceTierSource === "request" ? requestedServiceTier : null;
	// The processing tier the provider actually served (Flex / Priority),
	// resolved from the upstream response — Vertex's usageMetadata.trafficType or
	// AI Studio's x-gemini-service-tier header. Billing scales token costs by
	// this served tier (not the requested one) since Google downgrades
	// unsupported tiers to standard. Null = standard / no tier. Declared here
	// (ahead of the insertLogEntry wrapper) so every log path can record it.
	let servedServiceTier: "flex" | "priority" | null = null;
	// The id this attempt sent upstream and the provider's own request id from
	// its response, so a provider report quoting either maps to the log row.
	// Reset at the start of every attempt.
	let upstreamClientRequestId: string | null = null;
	let upstreamRequestId: string | null = null;

	// Providers dropped *before* provider selection runs — by the service-tier
	// filter, the coding-plan prompt-caching requirement, the service-tier key
	// eligibility check or the compliance policy. Routing metadata otherwise only
	// records what the routing-time eligibility filter dropped, so a request whose
	// candidates were narrowed earlier looks like the model simply has one
	// provider mapping. Merged into routingMetadata.filteredProviders on every
	// path below.
	const preRoutingFilteredProviders: FilteredProvider[] = [];
	const recordPreRoutingDrops = (
		before: readonly ProviderModelMapping[],
		after: readonly ProviderModelMapping[],
		reason: string,
		code: ProviderFilterReason["code"],
		// Finer-grained reasons recorded alongside `code`, e.g. which compliance
		// rule the mapping failed. Per mapping, since they depend on the mapping.
		details?: (mapping: ProviderModelMapping) => ProviderFilterReason[],
	) => {
		// Provider-level, not mapping-level: with regional expansion a provider is
		// only "filtered out" once none of its mappings survived.
		const kept = new Set(after.map((mapping) => mapping.providerId));
		for (const mapping of before) {
			if (!kept.has(mapping.providerId)) {
				recordFilteredProvider(
					preRoutingFilteredProviders,
					mapping.providerId,
					[{ code, message: reason }, ...(details?.(mapping) ?? [])],
				);
			}
		}
	};
	const filteredProvidersMetadata = (
		filtered: FilteredProvider[] = [],
	): { filteredProviders?: FilteredProvider[] } => {
		const merged: FilteredProvider[] = [];
		for (const entry of [...preRoutingFilteredProviders, ...filtered]) {
			mergeFilteredProvider(merged, entry);
		}
		return merged.length > 0 ? { filteredProviders: merged } : {};
	};

	// Sticky-routing session key, in priority order: the explicit x-session-id
	// header, then the session-affinity/session-id headers coding agents attach
	// to identify a conversation (opencode sends x-session-affinity; pi sends
	// x-session-affinity plus session_id/session-id, all carrying the same
	// session id), then the OpenAI-native body fields (prompt_cache_key, then
	// user). When present, provider selection pins this session to a single
	// provider to keep upstream prompt caches warm.
	const sessionId =
		c.req.header("x-session-id")?.trim() ||
		c.req.header("x-session-affinity")?.trim() ||
		c.req.header("session_id")?.trim() ||
		c.req.header("session-id")?.trim() ||
		prompt_cache_key ||
		user ||
		undefined;
	let {
		messages,
		temperature,
		max_tokens,
		top_p,
		frequency_penalty,
		presence_penalty,
		tools,
		// Mutable: a gateway-run web search drops a `"required"` choice once no
		// tool is left to call.
		tool_choice,
	} = validationResult.data;
	// Routing-only stand-in for a session id: identifies the conversation from
	// its opening messages so its turns stay on one provider's prompt cache.
	// Derived before any gateway-side message rewriting.
	const conversationAffinityKey = sessionId
		? undefined
		: deriveConversationAffinityKey(messages);
	messages = foldAssistantRefusals(messages);

	// Debug: Log tools received from the AI SDK (development only)
	if (process.env.NODE_ENV !== "production" && tools && tools.length > 0) {
		logger.debug("Tools received by gateway", { count: tools.length });
		for (const tool of tools) {
			if (tool.type === "function") {
				logger.debug(`Function tool: ${tool.function?.name || "unknown"}`, {
					hasParameters: !!tool.function?.parameters,
					parametersPreview: tool.function?.parameters
						? JSON.stringify(tool.function.parameters).slice(0, 500)
						: "none",
				});
			} else if (tool.type === "web_search") {
				logger.debug("Web search tool configured");
			}
		}
	}

	// If web_search parameter is true, automatically add the web_search tool
	if (web_search && (!tools || !tools.some((t) => t.type === "web_search"))) {
		tools = tools ?? [];
		tools.push({
			type: "web_search" as const,
		});
	}

	// OpenAI's `web_search_options` is the same request as a web_search tool;
	// fold it into one so everything downstream reads a single shape. Fields
	// the caller set on the tool itself take precedence.
	if (web_search_options) {
		const location = web_search_options.user_location?.approximate;
		const fromOptions = {
			...(web_search_options.search_context_size && {
				search_context_size: web_search_options.search_context_size,
			}),
			...(location && { user_location: location }),
		};
		tools = tools ?? [];
		const index = tools.findIndex((tool) => tool.type === "web_search");
		if (index === -1) {
			tools.push({ type: "web_search" as const, ...fromOptions });
		} else {
			tools[index] = {
				...fromOptions,
				...tools[index],
			} as (typeof tools)[number];
		}
	}

	// Detect whether the caller marked any content with `cache_control` for an
	// explicit-cache flow. Providers with a split read rate (e.g., Alibaba: 10%
	// explicit vs. 20% implicit) consume this flag in calculateCosts to bill
	// cached read tokens at the right rate.
	const explicitCacheUsed = messages.some(
		(m) =>
			Array.isArray(m.content) &&
			m.content.some(
				(part) =>
					part &&
					typeof part === "object" &&
					(part as { cache_control?: unknown }).cache_control !== undefined,
			),
	);

	// Extract reasoning.effort and reasoning.max_tokens for unified reasoning configuration
	const reasoning_object_effort = validationResult.data.reasoning?.effort;
	const anthropicSafeguards = extractAnthropicSafeguards(
		validationResult.data.anthropic_safeguards?.safeguards,
		validationResult.data.anthropic_safeguards?.betas
			.filter(isSafeguardBeta)
			.join(","),
	);
	const reasoning_max_tokens = validationResult.data.reasoning?.max_tokens;
	const reasoning_context = validationResult.data.reasoning?.context;
	const reasoning_mode = validationResult.data.reasoning?.mode;

	// Validate that reasoning_effort and reasoning.effort are not both specified
	if (
		validationResult.data.reasoning_effort !== undefined &&
		reasoning_object_effort !== undefined
	) {
		return c.json(
			{
				error: {
					message:
						"Cannot specify both reasoning_effort and reasoning.effort. Use one or the other.",
					type: "invalid_request_error",
					code: "invalid_request",
				},
			},
			400,
		);
	}

	// Extract reasoning_effort as mutable variable for auto-routing modification
	// Use reasoning.effort if provided, otherwise use top-level reasoning_effort.
	// "none" is preserved and forwarded to OpenAI (its newer reasoning models
	// accept it); for other providers it is normalized to "off" downstream in
	// prepareRequestBody.
	const requestedReasoningEffort =
		reasoning_object_effort ?? validationResult.data.reasoning_effort;
	let reasoning_effort = requestedReasoningEffort;

	// Reject n > 1 with streaming + function tools: the streaming tool-call
	// aggregator keys deltas only by tc.index (the tool position within a
	// choice), so concurrent function calls across choices would collide.
	// Native web_search tools (and the web_search: true flag) don't flow
	// through that aggregator — they're handled upstream — so they're
	// exempt. n > 1 with streaming text-only output is fully supported.
	if (n !== undefined && n > 1 && stream && tools) {
		const functionToolsCount = tools.filter(
			(t: { type: string }) => t.type === "function",
		).length;
		if (functionToolsCount > 0) {
			return c.json(
				{
					error: {
						message:
							"The `n` parameter with values greater than 1 is not supported in combination with `stream: true` and function tools. Use streaming without function tools, send a non-streaming request, or call the API multiple times.",
						type: "invalid_request_error",
						param: "n",
						code: "unsupported_parameter_combination",
					},
				},
				400,
			);
		}
	}

	// Check if messages contain images for vision capability filtering
	const hasImages = messagesContainImages(messages as BaseMessage[]);
	const inputImageCount = countInputImages(messages);
	const hasAudio = messagesContainAudio(messages as BaseMessage[]);
	const audioFormats = hasAudio
		? getAudioFormatsFromMessages(messages as BaseMessage[])
		: [];
	const hasDocuments = messagesContainDocuments(messages as BaseMessage[]);
	const hasAssistantPrefill = messagesEndWithAssistant(
		messages as BaseMessage[],
	);
	const loadsTools = requestLoadsTools(
		messages as BaseMessage[],
		tools,
		tool_choice,
	);

	// Extract web_search tool from tools array if present
	// The web_search tool is a special tool that enables native web search for providers that support it
	let webSearchTool: WebSearchTool | undefined;
	// A cache-only search (`external_web_access: false`, Codex's default) is
	// kept apart from `webSearchTool`, so it never drives validation, routing,
	// or billing. Request shaping forwards it to upstreams with a cache-only
	// mode (OpenAI's Responses API) and drops it everywhere else.
	let cachedOnlyWebSearchTool: WebSearchTool | undefined;
	if (tools && Array.isArray(tools)) {
		// allowed_domains and blocked_domains are mutually exclusive; providers
		// accept only one, and silently preferring one would drop the caller's
		// other filter. Check every entry — only the first web_search tool is
		// extracted below, so a conflicting duplicate must be rejected here.
		if (
			tools.some(
				(tool) =>
					tool.type === "web_search" &&
					tool.allowed_domains?.length &&
					tool.blocked_domains?.length,
			)
		) {
			return c.json(
				{
					error: {
						message:
							"The web_search tool cannot specify both allowed_domains and blocked_domains. Use one or the other.",
						type: "invalid_request_error",
						param: "tools",
						code: "unsupported_parameter_combination",
					},
				},
				400,
			);
		}
		const webSearchToolIndex = tools.findIndex(
			(tool: any) => tool.type === "web_search",
		);
		if (webSearchToolIndex !== -1) {
			// Cast to any to access properties since the schema allows both function and web_search tools
			const foundTool = tools[webSearchToolIndex] as any;
			const extracted: WebSearchTool = {
				type: "web_search",
				user_location: foundTool.user_location,
				search_context_size: foundTool.search_context_size,
				max_uses: foundTool.max_uses,
				allowed_domains: foundTool.allowed_domains,
				blocked_domains: foundTool.blocked_domains,
				// `tool_choice: {type: "web_search"}` demands a search rather than
				// offering one. Carried on the extracted tool so routing, request
				// shaping and billing all read the caller's intent from one place.
				forced:
					typeof tool_choice === "object" &&
					tool_choice !== null &&
					tool_choice.type === "web_search",
			};
			// Remove the web_search tool from the tools array so it's not sent as a regular tool
			tools.splice(webSearchToolIndex, 1);
			if (foundTool.external_web_access === false) {
				cachedOnlyWebSearchTool = { ...extracted, external_web_access: false };
				// Nothing else was offered: validate as a tool-free request.
				if (tools.length === 0) {
					tools = undefined;
				}
			} else {
				webSearchTool = extracted;
			}
		}
	}

	// A tool_choice that only forces web search says nothing about function
	// tools, so it must not make a request look like it needs function-tool
	// support — that would filter out providers that can search but not call
	// functions, and reject custom models configured with tools disabled.
	const forcesFunctionTools =
		tool_choice !== undefined &&
		!(
			typeof tool_choice === "object" &&
			tool_choice !== null &&
			tool_choice.type === "web_search"
		);

	// Estimate prompt tokens once so all routing decisions can reuse the
	// same value (e.g. cache-support weighting kicks in for large prompts).
	// Uses a cheap chars/4 heuristic — accuracy is intentionally traded
	// for throughput on the gateway hot path.
	let routingPromptTokens = 0;
	if (messages && messages.length > 0) {
		routingPromptTokens = encodeChatMessages(messages);
	}
	if (tools && tools.length > 0) {
		routingPromptTokens += Math.round(JSON.stringify(tools).length / 4);
	}

	// The API surface the caller actually used: "chat-completions" unless
	// /v1/messages, /v1/responses or /v1/images re-dispatched the request through
	// here. Declared ahead of the log wrappers so every log path can record it.
	const apiOrigin = resolveChatApiOrigin(c);
	let providerTokens: number | undefined;

	// Extract and validate source from x-source header with HTTP-Referer fallback
	let source = validateSource(
		c.req.header("x-source"),
		c.req.header("HTTP-Referer"),
	);

	// Extract User-Agent header for logging
	const userAgent = c.req.header("User-Agent") ?? undefined;

	if (!source) {
		source = detectCodingAgentFromUserAgent(userAgent);
	}

	if (source) {
		source = normalizeSourceToAgentId(source);
	}

	// If source is still unrecognized, try X-Title header
	if (!source || !isRecognizedCodingAgent(source)) {
		const fromTitle = detectCodingAgentFromTitle(
			c.req.header("X-Title") ?? c.req.header("X-OpenRouter-Title"),
		);
		if (fromTitle) {
			source = fromTitle;
		}
	}

	// If still unrecognized, try HTTP-Referer pattern matching
	if (!source || !isRecognizedCodingAgent(source)) {
		const fromReferer = detectCodingAgentFromReferer(
			c.req.header("HTTP-Referer"),
		);
		if (fromReferer) {
			source = fromReferer;
		}
	}

	// Final fallback: UA detection for unrecognized x-source values
	if (source && !isRecognizedCodingAgent(source)) {
		const detectedFromUa = detectCodingAgentFromUserAgent(userAgent);
		if (detectedFromUa) {
			source = detectedFromUa;
		}
	}

	// Check if debug mode is enabled via x-debug header
	const debugMode =
		c.req.header("x-debug") === "true" ||
		process.env.FORCE_DEBUG_MODE === "true" ||
		process.env.NODE_ENV !== "production";

	// Constants for raw data logging
	const MAX_RAW_DATA_SIZE = 1 * 1024 * 1024; // 1MB limit for raw logging data
	// Maximum buffer size for streaming responses (configurable via env var, default 50MB)
	const MAX_BUFFER_SIZE = getMaxBufferedBytes();
	// Only skip buffer rescans once the buffer is large enough for the rescan
	// cost to matter; below this the O(n²) accumulation cost is negligible
	const SSE_SCAN_SKIP_MIN_BUFFER = 64 * 1024;

	c.header("x-request-id", requestId);

	// Extract custom X-LLMGateway-* headers
	const customHeaders = extractCustomHeaders(c);

	const clientSafetyParams = getClientSafetyIdentifierParams(rawBody);

	// Read Responses API context from in-memory Map (set by /v1/responses proxy).
	// Uses a lookup key passed via header; actual data is never in headers.
	// External callers cannot exploit this: the key is a resp_ + shortid(24) that
	// only exists in the Map for the duration of a single app.request() call, and
	// getResponsesContext() deletes on read (one-time use).
	const responsesContextKey = c.req.header("x-responses-context-key");
	const responsesContext = responsesContextKey
		? getResponsesContext(responsesContextKey)
		: undefined;
	const logIdOverride = responsesContext?.logId ?? modelChain?.finalLogId;
	const finalLogId = logIdOverride ?? shortid();

	// Priciest models the router could have picked for an auto / smart /
	// dynamic route request; filled while routing, priced per log row below.
	const routingBaselineCandidates: RoutingBaselineCandidate[] = [];

	const getRoutingBaselineFields = async (
		logData: LogInsertData,
	): Promise<
		Pick<LogInsertData, "routingBaselineModel" | "routingBaselineCost">
	> => {
		if (
			routingBaselineCandidates.length === 0 ||
			sponsoredOnboarding ||
			logData.cached ||
			logData.retried ||
			typeof logData.cost !== "number" ||
			!isRoutedRequestedModel(logData.requestedModel)
		) {
			return {};
		}
		let baseline: Awaited<ReturnType<typeof computeRoutingBaseline>>;
		try {
			baseline = await computeRoutingBaseline({
				candidates: routingBaselineCandidates,
				usage: logData,
				actualCost: logData.cost,
				actualModel: logData.usedModel,
				organizationId: logData.organizationId,
			});
		} catch (error) {
			// An insight column must never cost us the log row itself.
			logger.error("Failed to compute routing baseline", {
				requestId: logData.requestId,
				error: toError(error),
			});
			return {};
		}
		return baseline
			? {
					routingBaselineModel: baseline.model,
					routingBaselineCost: baseline.cost,
				}
			: {};
	};

	// Wrapper that logs Responses API proxy requests under the resp_ id the
	// client sees. Only override the id for the final log entry (retried !==
	// true) to avoid PK conflicts when the request retries across multiple
	// providers.
	// Set once smart routing resolves a sticky session, so every final log
	// entry feeds the session's turn and cache tracking.
	let smartRoutingSessionStore: SmartRoutingSessionStore | undefined;
	// Filled once the request is known to belong to a shared coding-agent
	// session, so its final log entry also records the session's turn.
	const sharedSession: { prepared?: PreparedSharedSession } = {};
	const insertLogEntry = async (logData: LogInsertData) => {
		if (sharedSession.prepared && !logData.retried) {
			captureSharedSession(sharedSession.prepared, logData);
		}
		if (smartRoutingSessionStore && !logData.retried) {
			void trackPendingWork(
				smartRoutingSessionStore.recordActivity({
					finishReason: logData.canceled
						? "canceled"
						: (logData.unifiedFinishReason ??
							getUnifiedFinishReason(
								logData.finishReason,
								logData.usedProvider,
							)),
					provider: logData.usedProvider,
					promptTokens: Math.round(Number(logData.promptTokens ?? 0)),
					cachedTokens: Math.round(Number(logData.cachedTokens ?? 0)),
					outputTokens: Math.round(Number(logData.completionTokens ?? 0)),
					extendedCacheWrite: Number(logData.cacheWrite1hTokens ?? 0) > 0,
				}),
			);
		}
		return await insertLog({
			// Service tiers default from the request-level requested tier and the
			// served tier resolved so far, so every log path (guardrail/validation
			// rejections, cache hits, streaming/upstream errors, fetch errors)
			// records them. Explicit values in logData still win.
			requestedServiceTier,
			usedServiceTier: servedServiceTier,
			upstreamClientRequestId,
			upstreamRequestId,
			...webSearchLogFields(
				logData,
				internalWebSearch?.search.engine,
				nativeWebSearchCount,
				internalWebSearch?.count,
			),
			...(await getRoutingBaselineFields(logData)),
			...logData,
			...(clientSafetyParams.safety_identifier !== undefined && {
				params: { ...logData.params, ...clientSafetyParams },
			}),
			...(logIdOverride && !logData.retried ? { id: logIdOverride } : {}),
		});
	};

	// Check for X-No-Fallback header to disable provider fallback on low uptime
	const xNoFallbackHeaderSet =
		c.req.raw.headers.has("x-no-fallback") ||
		c.req.raw.headers.has("X-No-Fallback");
	const noFallback =
		c.req.raw.headers.get("x-no-fallback") === "true" ||
		c.req.raw.headers.get("X-No-Fallback") === "true";
	const googleInteractions =
		c.req.raw.headers.get("x-google-interactions") === "true";
	const routesGoogleInteractions =
		googleInteractions &&
		googleInteractionsCover({
			webSearchTool,
			image_config,
			n,
			reasoning_max_tokens,
		});

	// Store the original llmgateway model ID for logging purposes
	const initialRequestedModel = modelInput;

	// === Early API key and organization validation for coding model restriction ===
	// We need to fetch these early to check coding model restrictions before capability checks
	const token = extractApiToken(c);

	const apiKey = await findApiKeyByToken(token);

	if (!apiKey) {
		throw new HTTPException(401, {
			message:
				"Unauthorized: Invalid LLMGateway API token. The token could not be found. Go to the LLMGateway 'API Keys' page to generate a new token.",
		});
	}

	if (apiKey.status !== "active") {
		throw new HTTPException(401, {
			message:
				"Unauthorized: This LLMGateway API token is not active (it may be disabled or deleted). Go to the LLMGateway 'API Keys' page to generate a new token.",
		});
	}

	// Airside carrier listings: a "provider/model" id that misses the static
	// catalogue may be an approved Airside listing — resolve it from the DB
	// before the (throwing) static parse. Runs after authentication so
	// unauthenticated traffic cannot drive these lookups.
	const airsideResolution = await resolveAirsideModel(modelInput);

	// Parse model input to resolve model, provider, and custom provider name
	const parseResult =
		airsideResolution?.parseResult ?? parseModelInput(modelInput);
	let requestedModel = parseResult.requestedModel;
	// resolveAirsideModel settled Airside ownership for this id — for every
	// provider on a bare-name request, only for the pinned pair otherwise.
	const airsideCheckedModel = requestedModel;
	const airsideCheckedProvider = parseResult.requestedProvider;
	let customProviderName = parseResult.customProviderName;
	let requestedRegion = parseResult.requestedRegion;

	// Count input images from messages for cost calculation
	const countsAllInputImages =
		requestedModel === "gemini-3-pro-image" ||
		requestedModel === "gemini-3-pro-image-preview" ||
		requestedModel === "gemini-3.1-flash-image" ||
		requestedModel === "gemini-3.1-flash-image-preview" ||
		requestedModel === "gemini-3.1-flash-lite-image" ||
		requestedModel === "gemini-nano-banana-2.1" ||
		requestedModel === "gemini-nano-banana-3";
	// Models priced per reference image are matched on the routed model, so auto
	// routing bills them too. They only forward the last user message's images
	// upstream.
	const inputImageCountFor = (billedModel: string): number =>
		countsAllInputImages
			? countInputImages(messages)
			: models.some(
						(m) =>
							m.id === billedModel &&
							m.providers.some((p) => "perInputImagePrice" in p),
				  )
				? countInputImages(
						[...messages]
							.reverse()
							.filter((m) => m.role === "user")
							.slice(0, 1),
					)
				: 0;

	// Resolve model info and filter deactivated providers
	const modelInfoResult =
		airsideResolution?.modelInfoResult ??
		resolveModelInfo(requestedModel, parseResult.requestedProvider);
	const useExpandedRoutingProviders =
		Boolean(modelInfoResult.requestedProvider) &&
		modelInfoResult.requestedProvider !== "llmgateway" &&
		modelInfoResult.requestedProvider !== "custom";
	const expandedActiveModelProviders = expandAllProviderRegions(
		modelInfoResult.modelInfo.providers,
	);
	const expandedAllModelProviders = expandAllProviderRegions(
		modelInfoResult.allModelProviders,
	);
	let routingExpandedModelProviders = expandedActiveModelProviders;
	let modelInfo = {
		...modelInfoResult.modelInfo,
		providers: useExpandedRoutingProviders
			? expandedActiveModelProviders
			: modelInfoResult.modelInfo.providers,
	};
	let allModelProviders = useExpandedRoutingProviders
		? expandedAllModelProviders
		: modelInfoResult.allModelProviders;
	let requestedProvider = modelInfoResult.requestedProvider;
	// A gateway-run search round is pinned by the gateway, not the caller, so it
	// gets no pinned-provider rate limit exemption.
	const explicitRateLimitProvider =
		webSearchLoopRound || modelChain?.fallback
			? undefined
			: modelInfoResult.requestedProvider;
	const explicitRateLimitModel = modelInfoResult.modelInfo.id;

	// If a specific region was requested (e.g. "alibaba/qwen-plus:cn-beijing"),
	// filter providers to only those matching the requested region
	if (requestedRegion) {
		const regionProviders = expandedActiveModelProviders.filter(
			(p) => p.region === requestedRegion,
		);
		modelInfo = {
			...modelInfo,
			providers: regionProviders,
		};
		allModelProviders = expandedAllModelProviders.filter(
			(p) => p.region === requestedRegion,
		);
		if (regionProviders.length === 0) {
			if (isEuGatewayMode()) {
				throw modelNotAvailableInRegionError(requestedModel);
			}
			throw new HTTPException(400, {
				message: `Region '${requestedRegion}' is not available for model ${requestedModel}`,
			});
		}
	}

	// EU mode: a model without any EU-resident deployment (or a custom
	// provider), or an explicit provider without one, is rejected up front,
	// never routed elsewhere. Auto and smart routing pick among EU-resident
	// candidates further down.
	if (
		isEuGatewayMode() &&
		modelInfoResult.modelInfo.id !== "auto" &&
		modelInfoResult.modelInfo.id !== "smart" &&
		(requestedProvider === "custom" ||
			customProviderName !== undefined ||
			expandedActiveModelProviders.length === 0 ||
			(useExpandedRoutingProviders &&
				!expandedActiveModelProviders.some(
					(p) => p.providerId === requestedProvider,
				)))
	) {
		throw modelNotAvailableInRegionError(requestedModel);
	}

	// Realtime models and the ASR models that transcribe their input audio are
	// only served over the dedicated WebSocket endpoint. Check them before the
	// output-based gate below: transcription-only ASR models declare
	// "transcription" output, whose dedicated endpoint is /v1/audio/transcriptions
	// — the wrong pointer for models served over /v1/realtime.
	if (
		modelInfo.providers.length > 0 &&
		modelInfo.providers.every(
			(p) => p.realtime === true || p.realtimeTranscription === true,
		)
	) {
		throw new HTTPException(400, {
			message: `Model ${requestedModel} is a realtime model and cannot be used with /v1/chat/completions. Connect to the ${modelInfo.providers.some((p) => p.realtimeProtocol === "live") ? "/v1/live/sessions" : "/v1/realtime"} WebSocket endpoint instead.`,
		});
	}

	// Models whose sole output capability isn't text or image are served by
	// dedicated endpoints (/v1/audio/speech, /v1/videos, /v1/ocr,
	// /v1/embeddings). validateModelCapabilities() rejects them later, but only
	// after the dev/chat-plan restriction checks below, which would surface a
	// misleading "not available for coding plans" error first. Reject them here
	// with the correct endpoint pointer. Image-only models (e.g.
	// grok-image) are intentionally allowed — they are served by the
	// chat-completions image flow.
	validateModelOutput(modelInfo, requestedModel, ["text", "image"]);

	// Validate that models requiring image input have at least one image in the request
	if (
		modelInfo.imageInputRequired &&
		!hasImages &&
		countInputImages(messages) === 0
	) {
		throw new HTTPException(400, {
			message: `Model ${requestedModel} requires at least one image input. Please include an image in your request.`,
		});
	}

	// LLM SDK: ephemeral end-user session tokens are bound to one wallet.
	// Validate expiry + load the wallet now; below we present an "effective"
	// project (forced credits mode) and organization (credits mirror the wallet
	// balance) so the existing credit-gating logic bills the wallet, while the
	// log's endCustomerWalletId redirects the worker's debit to that wallet.
	// (Shared with embeddings/moderations via apps/gateway/src/lib/end-user-session.ts.)
	// Both lookups depend only on the api key, so they run concurrently.
	const [endUserWalletOrNull, initialProject] = await Promise.all([
		loadEndUserWallet(apiKey),
		findProjectById(apiKey.projectId),
	]);
	const endUserWallet = endUserWalletOrNull ?? undefined;

	// Test-mode end-user wallets are funded by Stripe-sandbox top-ups, so they may
	// only spend on free models — force free-models-only auto routing for them, and
	// reject explicitly-requested paid models below once `modelInfo` is resolved.
	const effectiveFreeModelsOnly =
		free_models_only || endUserWallet?.mode === "test";

	// Get the project to determine mode for routing decisions
	let project = initialProject;

	if (!project) {
		throw new HTTPException(500, {
			message: "Could not find project",
		});
	}

	// Check if project is deleted (archived)
	if (project.status === "deleted") {
		throw new HTTPException(410, {
			message: "Project has been archived and is no longer accessible",
		});
	}

	await assertMemberProjectAccess(apiKey, project.organizationId);
	// A request that may be served at zero cost (a custom provider, or a catalog
	// model priced at zero everywhere) defers the per-member budget and per-key
	// usage limits until routing has picked the mapping. Every other request is
	// refused here, before routing spends classifier or moderation calls on it:
	// that includes dynamic routes (billable classifiers) and web search (a
	// gateway search is billed on top of the route). User-level limits take
	// priority over the key's own.
	const spendLimitsDeferred =
		!webSearchTool &&
		!parseResult.dynamicRouteName &&
		(requestedProvider === "custom" || isZeroCostModel(modelInfo));
	if (spendLimitsDeferred) {
		assertApiKeyNotExpired(apiKey);
	} else {
		await assertMemberWithinBudget(apiKey.createdBy, project.organizationId);
		assertApiKeyWithinUsageLimits(apiKey);
		await assertProjectWithinBudget(project, apiKey);
	}

	// End-user sessions always bill via wallet credits through llmgateway's own
	// provider keys — never the developer's BYO keys.
	if (endUserWallet) {
		assertOriginAllowed(c, project);
		project = withCreditsMode(project);
	}

	const providerDiscountResolver = createProviderDiscountResolver(
		project.organizationId,
	);
	const providerRoutingScoreMultiplierResolver =
		createProviderRoutingScoreMultiplierResolver();

	// Candidates demoted by hybrid keyed-provider preference or the
	// reasoning-effort ranking stay in the scores as last-resort retry targets:
	// their worst-rank score keeps them behind every preferred candidate, but the
	// retry loop can still escape to them when those fail.
	const appendDemotedProviderScores = async (
		metadata: RoutingMetadata,
		demotedCandidates: ProviderModelMapping[],
		modelId: string,
		hybridDemoted = true,
	) => {
		const seenProviderIds = new Set(
			metadata.providerScores.map((score) => score.providerId),
		);
		const maxScore = Math.max(
			0,
			...metadata.providerScores.map((score) => score.score),
		);
		let offset = 0;
		for (const candidate of demotedCandidates) {
			if (seenProviderIds.has(candidate.providerId)) {
				continue;
			}
			seenProviderIds.add(candidate.providerId);
			const { price, discount } = await getDiscountedProviderSelectionPrice(
				candidate,
				modelId,
				{
					organizationId: project.organizationId,
					providerDiscountResolver,
				},
			);
			metadata.providerScores.push({
				providerId: candidate.providerId,
				region: candidate.region,
				score: maxScore + 1000 + offset,
				price: price.toNumber(),
				discount: discount.toNumber(),
				cacheSupported: providerSupportsCaching(candidate),
				...(hybridDemoted ? { hybrid_demoted: true } : {}),
			});
			offset++;
		}
	};

	// Which provider/model/region actually served the request. The non-streaming
	// path gets this from `transformResponseToOpenai`; streaming has to build it
	// itself so both surfaces report the same routing identity.
	const buildRoutingIdentityMetadata = () => ({
		requested_model: initialRequestedModel,
		requested_provider: requestedProvider ?? null,
		used_model: usedInternalModel,
		used_provider: usedProvider,
		// Omitted for providers without regional deployments (OpenAI, Anthropic, …).
		...(usedRegion ? { used_region: usedRegion } : {}),
		underlying_used_model: usedInternalModel,
	});

	// Set once a request body exists, and again when a retry builds a new one.
	let reportedReasoningEffort: ResponseMetadataExtras["reasoningEffort"];
	const recordAppliedReasoningEffort = (
		body: ProviderRequestBody | FormData,
	) => {
		if (requestedReasoningEffort !== undefined) {
			reportedReasoningEffort = {
				requested: requestedReasoningEffort,
				applied: getAppliedReasoningEffort(body, requestedReasoningEffort),
			};
		}
	};

	const buildFinalResponseMetadata = (discount?: number | null) =>
		toResponseMetadataExtras({
			logId: finalLogId,
			organizationId: project.organizationId,
			projectId: apiKey.projectId,
			discount: discount ?? null,
			// Surface the requested vs served tier so callers can detect downgrades.
			// Read at call time, so the streaming final usage chunk reflects the tier
			// resolved from the upstream response.
			requestedServiceTier,
			usedServiceTier: servedServiceTier,
			reasoningEffort: reportedReasoningEffort,
		});

	let configIndex = 0; // Index for round-robin environment variables

	// Filter region candidates based on available keys.
	// - credits mode: only keep regions a platform credential covers (a managed
	//   credential pinned to the region, or — for providers with no managed
	//   credential — the env key, whose base value covers the default region)
	// - hybrid mode: providers with a DB key keep all regions (user chose their region);
	//   providers without a DB key are filtered like credits mode
	// - api-keys mode: no filtering (all regions available, user picks via DB key)
	const initialOrganizationLookup = findOrganizationById(
		project.organizationId,
	);
	const [managedRegionAvailability, dbProviderKeys, initialOrganization] =
		await Promise.all([
			project.mode === "api-keys"
				? EMPTY_MANAGED_PROVIDER_AVAILABILITY
				: initialOrganizationLookup.then(
						async (org) =>
							await findManagedProviderAvailability(
								undefined,
								undefined,
								undefined,
								undefined,
								project.organizationId,
								getLicensedOrganizationEnvVariant(org),
							),
					),
			project.mode === "hybrid"
				? findActiveProviderKeys(project.organizationId)
				: [],
			initialOrganizationLookup,
		]);
	if (project.mode === "credits") {
		modelInfo = {
			...modelInfo,
			providers: filterRegionsByAvailableKeys(
				modelInfo.providers,
				managedRegionAvailability,
			),
		};
		routingExpandedModelProviders = filterRegionsByAvailableKeys(
			routingExpandedModelProviders,
			managedRegionAvailability,
		);
		allModelProviders = filterRegionsByAvailableKeys(
			allModelProviders,
			managedRegionAvailability,
		);
	} else if (project.mode === "hybrid") {
		const providersWithDbKeys = new Set(dbProviderKeys.map((k) => k.provider));
		const filterHybridRegions = (
			expanded: ProviderModelMapping[],
		): ProviderModelMapping[] =>
			expanded.filter(
				(mapping) =>
					// Providers with a DB key: keep all regions
					providersWithDbKeys.has(mapping.providerId) ||
					// Providers without a DB key: filter like credits mode
					platformKeyCoversMappingRegion(mapping, managedRegionAvailability),
			);
		modelInfo = {
			...modelInfo,
			providers: filterHybridRegions(modelInfo.providers),
		};
		routingExpandedModelProviders = filterHybridRegions(
			routingExpandedModelProviders,
		);
		allModelProviders = filterHybridRegions(allModelProviders);
	}

	let organization = initialOrganization;

	if (!organization) {
		throw new HTTPException(500, {
			message: "Could not find organization",
		});
	}

	assertOrganizationUsable(organization);

	// Organization data retention level. Captured here (right after the org is
	// resolved) so every log path — including the early rejections below and the
	// insertLog wrapper further down — can decide whether payload fields should
	// be persisted. Orgs backing end-user wallets are always regular PAYG orgs,
	// so the withWalletCredits substitution below never changes this value.
	// A sponsored onboarding call is treated as non-retaining. Storage is billed
	// separately from inference — the worker debits data_storage_cost for every
	// mode, "even when inference itself was free or zeroed" — so leaving it on
	// would push the zero-credit org we just waived the charge for into negative
	// credits. Forcing it here rather than zeroing at each cost site keeps the
	// two in step: no stored payloads, therefore no storage to charge for.
	const zeroDataRetentionEnabled = isZeroDataRetentionEnabled(
		organization,
		apiKey,
	);
	const retentionLevel =
		sponsoredOnboarding || zeroDataRetentionEnabled
			? "none"
			: getEffectiveRetentionLevel(organization, apiKey);

	// Surface gateway-side rejections (guardrails, unsupported parameters,
	// rate limits) in the activity feed as a client_error so users can see why
	// the request never reached a provider. Uses _insertLog directly: the local
	// insertLog wrapper is declared further down and would be in its temporal
	// dead zone here.
	// Set once image safety flags the request: later rejections (e.g. a rate
	// limit) must not log its images either.
	let redactRejectedImages = false;
	const logGatewayRejection = async (rejection: {
		message: string;
		statusCode: number;
		statusText: string;
		cause: string;
		responseText?: string;
		/** Drop the request's images from the log (unscreened images). */
		redactImages?: boolean;
		finishReason?: "client_error" | "gateway_error";
	}) => {
		try {
			await _insertLog(
				{
					...createLogEntry(
						requestId,
						project,
						apiKey,
						undefined,
						"",
						undefined,
						"llmgateway",
						requestedModel,
						requestedProvider,
						(rejection.redactImages || redactRejectedImages
							? redactImages(messages as BaseMessage[])
							: messages) as any[],
						temperature,
						max_tokens,
						top_p,
						frequency_penalty,
						presence_penalty,
						reasoning_effort,
						reasoning_max_tokens,
						effort as "low" | "medium" | "high" | undefined,
						response_format,
						tools,
						tool_choice,
						source,
						customHeaders,
						debugMode,
						userAgent,
						image_config,
					),
					...(logIdOverride ? { id: logIdOverride } : {}),
					...(rejection.redactImages || redactRejectedImages
						? { rawRequest: null, upstreamRequest: null }
						: {}),
					apiOrigin,
					sessionId: sessionId ?? null,
					content: null,
					responseSize: 0,
					finishReason: rejection.finishReason ?? "client_error",
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: true,
					streamed: !!stream,
					canceled: false,
					errorDetails: {
						statusCode: rejection.statusCode,
						statusText: rejection.statusText,
						responseText: rejection.responseText ?? rejection.message,
						cause: rejection.cause,
					},
					duration: 0,
					timeToFirstToken: null,
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					requestCost: 0,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost: 0,
					estimatedCost: false,
					discount: null,
					pricingTier: null,
					requestedServiceTier,
					usedServiceTier: null,
					dataStorageCost: "0",
				},
				{ retentionLevel },
			);
		} catch (error) {
			logger.error("Failed to log gateway rejection", {
				error: toError(error),
				cause: rejection.cause,
			});
		}
	};

	// Note: the end-user-wallet credits substitution (withWalletCredits) happens
	// further below — orgs backing end-user wallets are always regular
	// PAYG/credits orgs, never dev-plan orgs, so it cannot affect the dev-plan
	// service-tier default applied here.
	const isDevPlan = Boolean(
		organization?.kind === "devpass" && organization.devPlan !== "none",
	);

	// Which env-var variant (`__ENTERPRISE` / `__PLANS` overrides) applies to
	// this org's env-credential reads. Undefined = base vars only.
	const envVariant = getLicensedOrganizationEnvVariant(organization);

	// Apply the dev-plan flex default only when a mapping and credential support it.
	if (
		isDevPlan &&
		organization.devPlanServiceTier === "flex" &&
		service_tier === undefined
	) {
		const orgKeysForDefaultTier = await findActiveProviderKeys(
			project.organizationId,
		);
		const flexMappings = modelInfo.providers.filter(
			(mapping) =>
				providerMatchesRequestedProvider(mapping, requestedProvider) &&
				mappingSupportsRequestedServiceTier(
					modelInfo.id,
					mapping,
					"flex",
					configIndex,
					envVariant,
				),
		);
		const tierEligibleProviderIds = await findServiceTierEligibleProviderIds(
			flexMappings.map((mapping) => mapping.providerId),
			orgKeysForDefaultTier,
			project.mode,
			envVariant,
			project.organizationId,
		);
		const supportsDefaultFlex = tierEligibleProviderIds.size > 0;
		if (supportsDefaultFlex) {
			service_tier = "flex";
			// Record the defaulted tier so the log and the response metadata show
			// the tier the request was actually routed and processed under, not
			// just what the client typed.
			requestedServiceTier = "flex";
			serviceTierSource = "coding-plan-default";
		}
	}

	// Coding (dev) plans only sell the standard and flex tiers — the dashboard
	// setting is limited to those, and this is the server-side half of that gate:
	// without it a client could opt into priority per request and burn plan
	// credits at the tier's premium multiplier (2.5x on OpenAI, 1.8x on Google),
	// which dev-plan pricing does not account for. Rejected rather than silently
	// clamped to standard, matching how an ineligible `routing` strategy is
	// handled and the gateway's general rule that a requested tier is never
	// quietly downgraded. Checked before the tier-narrowing block below so the
	// error names the plan restriction instead of a model's missing tier support.
	if (isDevPlan && service_tier === "priority") {
		throw new HTTPException(403, {
			message: `Service tier 'priority' is not available on coding plans. Use 'flex' or 'default'.`,
			cause: "unsupported_service_tier",
		});
	}

	if (isRequestedServiceTier(service_tier)) {
		// Captured: closures reassign `service_tier`, which defeats narrowing.
		const routedServiceTier = service_tier;
		const serviceTierCandidateProviders = modelInfo.providers.filter(
			(mapping) => providerMatchesRequestedProvider(mapping, requestedProvider),
		);
		const serviceTierSupportedProviders = serviceTierCandidateProviders.filter(
			(mapping) =>
				mappingSupportsRequestedServiceTier(
					modelInfo.id,
					mapping,
					routedServiceTier,
					configIndex,
					envVariant,
				),
		);

		if (serviceTierSupportedProviders.length === 0) {
			const scopedModel =
				requestedProvider &&
				requestedProvider !== "llmgateway" &&
				requestedProvider !== "custom"
					? `${requestedProvider}/${modelInfo.id}`
					: modelInfo.id;
			const errorMessage = `Service tier '${service_tier}' is not available for model ${scopedModel}.`;

			await logGatewayRejection({
				message: errorMessage,
				statusCode: 400,
				statusText: "Bad Request",
				cause: "unsupported_service_tier",
				responseText: JSON.stringify({
					message: errorMessage,
					service_tier,
					model: scopedModel,
				}),
			});

			return c.json(
				{
					error: {
						message: errorMessage,
						type: "invalid_request_error",
						param: "service_tier",
						code: "unsupported_service_tier",
					},
				},
				400,
			);
		}

		const supportsRequestedTier = (mapping: ProviderModelMapping) =>
			providerMatchesRequestedProvider(mapping, requestedProvider) &&
			mappingSupportsRequestedServiceTier(
				modelInfo.id,
				mapping,
				routedServiceTier,
				configIndex,
				envVariant,
			);
		// This narrowing happens long before any score is computed, so a mapping
		// dropped here never appears in the election at all.
		recordPreRoutingDrops(
			serviceTierCandidateProviders,
			serviceTierSupportedProviders,
			serviceTierSource === "coding-plan-default"
				? `service tier '${service_tier}' (coding plan default) not supported`
				: `service tier '${service_tier}' not supported`,
			"service_tier",
		);
		modelInfo = {
			...modelInfo,
			providers: modelInfo.providers.filter(supportsRequestedTier),
		};
		routingExpandedModelProviders = routingExpandedModelProviders.filter(
			supportsRequestedTier,
		);
		allModelProviders = allModelProviders.filter(supportsRequestedTier);
	}

	// End-user session: present the wallet balance as the organization's credits
	// so all downstream credit-gating evaluates the wallet, not the developer's
	// org. The real organization.credits row is never touched — the worker debits
	// the wallet (see apps/gateway/src/lib/end-user-session.ts).
	if (endUserWallet) {
		organization = withWalletCredits(organization, endUserWallet);
	}

	// A routing strategy only has meaning for multi-provider model-id routing.
	// If the request also pins a specific provider (e.g. `openai/gpt-4o` or a
	// custom provider), the strategy can't influence anything, so reject the
	// contradiction explicitly instead of silently ignoring it. Only an explicit
	// request `routing` errors — a project default still applies harmlessly.
	if (
		routing !== undefined &&
		requestedProvider !== undefined &&
		requestedProvider !== "llmgateway"
	) {
		throw new HTTPException(400, {
			message:
				"The `routing` strategy is only supported for model-id routing and cannot be combined with a specific provider. Remove the provider prefix from `model` to use a routing strategy, or drop the `routing` field.",
		});
	}

	// Opt-in routing targets (max_price, preferred_max_latency,
	// preferred_min_throughput). Without them every helper here is a no-op.
	const maxPriceRejection = {
		message:
			"No eligible provider has known, fixed token rates within max_price.",
		statusCode: 400,
		statusText: "Bad Request",
		cause: "max_price_exceeded",
	} as const;
	const rejectRoute = async (
		rejection: Parameters<typeof logGatewayRejection>[0] & {
			statusCode: 400;
		},
	): Promise<never> => {
		await logGatewayRejection(rejection);
		throw new HTTPException(rejection.statusCode, {
			message: rejection.message,
			cause: rejection.cause,
		});
	};
	const withinMaxPrice = (mapping: ProviderModelMapping, modelId: string) =>
		!max_price ||
		priceWithinCeiling(mapping, modelId, max_price, requestedServiceTier);
	// Reads only the routing metrics already loaded for selection.
	const performanceRoutes = (
		metricsMap: ReadonlyMap<string, ProviderMetrics>,
	) =>
		preferredPerformanceRoutes(
			metricsMap,
			preferred_max_latency,
			preferred_min_throughput,
		);
	if (
		isDevPlan &&
		(preferred_max_latency !== undefined ||
			preferred_min_throughput !== undefined)
	) {
		await rejectRoute({
			message:
				"Latency and throughput preferences are not available on coding plans.",
			statusCode: 400,
			statusText: "Bad Request",
			cause: "unsupported_performance_targets",
		});
	}

	let routingCfg = await getResolvedRoutingConfig(
		project.id,
		organization,
		organization.kind,
		isRecognizedCodingAgent(source),
	);
	// Routing strategies only affect multi-provider selection. When the request
	// pins a specific provider (e.g. `openai/gpt-4o`), the same routingCfg is
	// reused for region selection and fallback scoring, so leave it untouched.
	if (!useExpandedRoutingProviders) {
		// Resolve the effective routing strategy: an explicit request `routing`
		// wins, otherwise fall back to the project's configured default.
		let effectiveRouting = routing ?? project.defaultRoutingStrategy;
		// Coding (dev) plans optimize for prompt caching and only allow the
		// default weighted routing or the price strategy; throughput/latency would
		// route to the fastest provider regardless of cache support. Reject an
		// explicit ineligible request, but silently clamp a stale project default
		// so existing requests keep working.
		if (
			isDevPlan &&
			effectiveRouting !== "auto" &&
			effectiveRouting !== "price"
		) {
			if (routing !== undefined) {
				throw new HTTPException(400, {
					message: `The "${routing}" routing strategy is not available on coding plans. Use "auto" (default) or "price".`,
				});
			}
			effectiveRouting = "auto";
		}

		routingCfg = applyRoutingPreference(routingCfg, effectiveRouting);
	}

	// Sticky-session routing: when the request carries a session id and the
	// project has session stickiness enabled, provider selection is scored
	// normally and then pinned for the session via this store. The store is
	// keyed per (org, model, session); creating it lazily per model id keeps the
	// final routing decision pinned without affecting region sub-selection.
	const sessionStickyEnabled = Boolean(sessionId) && routingCfg.session.enabled;
	// Sticky sessions keep their own uptime policy, so a pinned custom provider
	// is only dropped once the session threshold would break the pin anyway.
	const customLowUptimeThreshold = sessionStickyEnabled
		? Math.min(
				routingCfg.retry.lowUptimeFallbackThreshold,
				routingCfg.session.uptimeThreshold,
			)
		: routingCfg.retry.lowUptimeFallbackThreshold;
	const sessionStores = new Map<
		string,
		ReturnType<typeof createSessionProviderStore>
	>();
	const pendingSessionPins = new Set<string>();
	// Set when scored routing pinned a session-less conversation, so a
	// successful fallback can move the pin to the provider that served it.
	let conversationPinStore:
		ReturnType<typeof createConversationProviderStore> | undefined;
	// Replayed provider-bound reasoning only verifies where it was produced, so
	// the provider recorded for it outranks the session pin, and pins requests
	// without a session id too. The key is pinned at credential selection.
	// Looked up whenever the last assistant turn carries bound reasoning or
	// tool calls: a Gemini signature may only exist in the cache, keyed by call.
	const reasoningPin = await lookupReasoningPin(
		project.organizationId,
		messages,
	);
	// Only a model whose mapping on the pinned provider returns bound reasoning
	// is held there; image and other non-reasoning models route normally.
	const reasoningPinFor = (modelId: string) =>
		reasoningPinBindsModel(
			reasoningPin,
			modelInfo.id === modelId
				? modelInfo.providers
				: models.find((model) => model.id === modelId)?.providers,
		)
			? reasoningPin
			: undefined;
	// The organization's own key a pin names may be pending deletion, so no
	// active-key list contains it. Routing counts it as a key for its provider
	// for the models it binds; credential selection then uses exactly it.
	const pinnedByokKey =
		reasoningPin?.source === "byok" && reasoningPin.providerKeyId
			? await findPinnableProviderKey(reasoningPin.providerKeyId)
			: undefined;
	const reasoningPinnedKey =
		pinnedByokKey &&
		!pinnedByokKey.managed &&
		pinnedByokKey.organizationId === project.organizationId &&
		pinnedByokKey.provider === reasoningPin?.provider
			? pinnedByokKey
			: undefined;
	const withReasoningPinnedKey = (
		keys: InferSelectModel<typeof tables.providerKey>[],
		modelId: string,
	) =>
		reasoningPinnedKey &&
		reasoningPinFor(modelId) &&
		!keys.some((key) => key.id === reasoningPinnedKey.id)
			? [...keys, reasoningPinnedKey]
			: keys;
	// A managed credential the conversation is pinned to keeps its provider
	// routable even at its own rate limit: it is the only credential that can
	// verify the replay, and pinned traffic is exempt from key caps.
	const managedAvailabilityFor = async (
		variant: Parameters<typeof findManagedProviderAvailability>[0],
		modelId: string,
		rateLimited?: ReadonlySet<string>,
		rateLimitExemption?: ProviderKeyRateLimitExemption,
	) => {
		const pinnedManagedKeyId =
			reasoningPinFor(modelId)?.source === "managed"
				? reasoningPin?.providerKeyId
				: undefined;
		if (!pinnedManagedKeyId) {
			return await findManagedProviderAvailability(
				variant,
				modelId,
				rateLimited,
				rateLimitExemption,
				project.organizationId,
			);
		}
		const limited = new Set(
			rateLimited ??
				(await findRateLimitedManagedKeyIds(rateLimitExemption, modelId)),
		);
		limited.delete(pinnedManagedKeyId);
		return await findManagedProviderAvailability(
			variant,
			modelId,
			limited,
			undefined,
			project.organizationId,
		);
	};
	const createSessionStore = (modelId: string) => {
		const modelReasoningPin = reasoningPinFor(modelId);
		const reasoningPinnedProvider = async () =>
			modelReasoningPin ? { providerId: modelReasoningPin.provider } : null;
		if (!sessionStickyEnabled || !sessionId) {
			return modelReasoningPin
				? { get: reasoningPinnedProvider, set: async () => {} }
				: undefined;
		}
		let store = sessionStores.get(modelId);
		if (!store) {
			const persistent = createSessionProviderStore(
				project.organizationId,
				modelId,
				sessionId,
				routingCfg.session.ttlSeconds,
			);
			let initialPin: ReturnType<typeof persistent.get> | undefined;
			store = {
				get: () => {
					initialPin ??= reasoningPinnedProvider().then(
						async (pinned) => pinned ?? (await persistent.get()),
					);
					return initialPin;
				},
				// Commit the final pin only after the rate-limit gate accepts it.
				set: async () => {
					pendingSessionPins.add(modelId);
				},
			};
			sessionStores.set(modelId, store);
		}
		return store;
	};

	// Snapshot the existing pin before any routing can create or replace it.
	let initialProviderFallback = modelChain?.fallback ?? false;
	// The gateway moved this request off its pinned provider (cap or low uptime),
	// so a failure on the substitute may fall back like an unpinned request.
	let pinRerouted = false;
	const providerRateLimitExemption = (
		providerId: string,
		fallback = false,
	) => ({
		sessionPinned: !fallback && providerId === existingSessionProvider,
		explicitProvider:
			!fallback &&
			providerId === explicitRateLimitProvider &&
			modelInfo.id === explicitRateLimitModel,
	});
	// Soft/lax provider key caps grant the same exemptions as provider caps.
	// Only valid once routing reads the session pin (existingSessionProvider).
	const providerKeyRateLimitExemption = (providerId: string) =>
		providerRateLimitExemption(providerId, initialProviderFallback);
	const consumeProviderRateLimit = (providerId: string, fallback: boolean) =>
		checkProviderRateLimit(
			project.organizationId,
			providerId,
			modelInfo.id,
			providerRateLimitExemption(
				providerId,
				fallback ||
					initialProviderFallback ||
					providerId !== initialRateLimitProvider,
			),
		);
	const rejectProviderRateLimit = async (
		result: ProviderRateLimitResult,
	): Promise<never> => {
		// A cap of 0 is how we switch a provider off: our outage for whoever
		// pinned it, not a rate limit the caller can wait out.
		if (
			requestedProvider &&
			result.blockedBy.some((window) => result.limits[window].limit === 0)
		) {
			const message = pinnedProviderUnavailableMessage(
				requestedProvider,
				modelInfo.id,
				noFallback,
			);
			await logGatewayRejection({
				message,
				statusCode: 503,
				statusText: "Service Unavailable",
				cause: PINNED_PROVIDER_UNAVAILABLE,
				finishReason: "gateway_error",
			});
			throw new HTTPException(503, { message });
		}
		const message = describeProviderRateLimitRejection(c, result);
		await logGatewayRejection({
			message,
			statusCode: 429,
			statusText: "Too Many Requests",
			cause: "rate_limit_exceeded",
		});
		throw new HTTPException(429, { message });
	};

	// Keep low-uptime rerouting conservative for encrypted-reasoning mappings.
	const usedProviderEncryptsReasoning = () =>
		modelInfo.providers.some(
			(p) => p.providerId === usedProvider && usesEncryptedReasoning(p),
		);
	// Check replayed data at retry time, after cached Google signatures are
	// restored. Reasoning capability alone does not bind a fresh request.
	// Only a mapping that returns provider-bound reasoning can use the replayed
	// payloads, so only such a mapping holds the request to its provider; image
	// and other non-reasoning mappings keep cross-provider fallback.
	// OpenAI-format encrypted reasoning is dropped on a retry that leaves its
	// credential (see resolveProviderContextForRetry), so only reasoning that
	// cannot be dropped — Gemini signatures — still blocks fallback.
	// Session affinity preserves caches, but must not prevent error fallback.
	const isProviderPinned = () =>
		hasProviderBoundReasoning(stripAccountBoundReasoning(messages).messages) &&
		usedProviderEncryptsReasoning();

	// Spread last into the final error of a rerouted request: the caller asked
	// for the pinned provider, so a substitute's fault text would only confuse.
	const reroutedPinError = () =>
		pinRerouted && requestedProvider
			? {
					message: pinnedProviderUnavailableMessage(
						requestedProvider,
						modelInfo.id,
						noFallback,
					),
					type: "upstream_error",
					code: PINNED_PROVIDER_UNAVAILABLE,
					responseText: undefined,
					details: undefined,
				}
			: undefined;

	const retryRequestedProvider = () =>
		pinRerouted ? undefined : requestedProvider;
	// A low-uptime reroute keeps the pinned provider in the scores, ranked first;
	// a retry must not go back to it.
	const retryProviderScores = () =>
		(routingMetadata?.providerScores ?? []).filter(
			(score) => !pinRerouted || score.providerId !== requestedProvider,
		);

	const retryProjectContext = {
		mode: project.mode,
		organizationId: project.organizationId,
	};
	const organizationSafetyIdentifier = organization.safetyIdentifier;
	const retryOrganizationContext = {
		id: organization.id,
		credits: organization.credits,
		plan: organization.plan,
		kind: organization.kind,
		devPlan: organization.devPlan,
		devPlanPaygEnabled: organization.devPlanPaygEnabled,
		devPlanCreditsLimit: organization.devPlanCreditsLimit,
		devPlanCreditsUsed: organization.devPlanCreditsUsed,
		devPlanPremiumCreditsUsed: organization.devPlanPremiumCreditsUsed,
		devPlanPremiumWeekStart: organization.devPlanPremiumWeekStart,
		devPlanDailyCreditsUsed: organization.devPlanDailyCreditsUsed,
		devPlanDayStart: organization.devPlanDayStart,
		devPlanExpiresAt: organization.devPlanExpiresAt,
		chatPlan: organization.chatPlan,
		chatPlanCreditsLimit: organization.chatPlanCreditsLimit,
		chatPlanCreditsUsed: organization.chatPlanCreditsUsed,
		chatPlanExpiresAt: organization.chatPlanExpiresAt,
	};

	// Run guardrails check for enterprise organizations
	let guardrailResult: Awaited<ReturnType<typeof checkGuardrails>> | undefined;
	if (hasOrganizationEnterpriseFeature(organization, "guardrails")) {
		guardrailResult = await checkGuardrails({
			organizationId: project.organizationId,
			projectId: project.id,
			messages: messages as Parameters<typeof checkGuardrails>[0]["messages"],
			classify: createGuardrailClassifier(c),
		});

		if (guardrailResult.classifier?.error) {
			// Classifier rules fail open; pattern rules still applied.
			logger.warn("guardrail_classifier_failed", {
				organizationId: project.organizationId,
				projectId: project.id,
				apiKeyId: apiKey.id,
				questions: guardrailResult.classifier.questions,
				error: guardrailResult.classifier.error,
			});
		}

		const recordViolation = async (violation: RuleViolation) => {
			try {
				await logViolation(project.organizationId, violation, {
					apiKeyId: apiKey.id,
					model: requestedModel,
					retainSensitiveContent: retentionLevel === "retain",
				});
			} catch (error) {
				// The request outcome must not depend on the audit write.
				logger.error("guardrail_violation_log_failed", {
					organizationId: project.organizationId,
					ruleId: violation.ruleId,
					error: toError(error),
				});
			}
		};

		if (guardrailResult.blocked) {
			for (const violation of guardrailResult.violations) {
				await recordViolation(violation);
			}

			const blockedViolations = guardrailResult.violations.map((v) => ({
				rule_id: v.ruleId,
				rule_name: v.ruleName,
				category: v.category,
				action: v.action,
			}));
			const blockedCategories = [
				...new Set(guardrailResult.violations.map((v) => v.category)),
			];
			const blockedRuleIds = guardrailResult.violations.map((v) => v.ruleId);
			const errorMessage =
				guardrailResult.violations.length === 1 && guardrailResult.violations[0]
					? `Request blocked by content policy: ${guardrailResult.violations[0].ruleName} (rule ${guardrailResult.violations[0].ruleId}, category ${guardrailResult.violations[0].category})`
					: `Request blocked by content policy: ${guardrailResult.violations.length} violations (categories: ${blockedCategories.join(", ")}; rules: ${blockedRuleIds.join(", ")})`;

			// Surface the block in the activity feed as a client_error so users
			// can see that the gateway rejected their request before any provider
			// was contacted.
			await logGatewayRejection({
				message: errorMessage,
				statusCode: 400,
				statusText: "Bad Request",
				cause: "guardrail_violation",
				responseText: JSON.stringify({
					message: errorMessage,
					violations: blockedViolations,
				}),
			});

			// Return the structured violation details directly. HTTPException's
			// `cause` is dropped by the global error handler, so callers would
			// otherwise only see the generic message.
			return c.json(
				{
					error: {
						message: errorMessage,
						type: "guardrail_violation",
						param: null,
						code: "content_policy_violation",
						violations: blockedViolations,
					},
				},
				400,
			);
		}

		// Apply redactions if any
		if (guardrailResult.redactions.length > 0) {
			messages = applyRedactions(
				messages as Parameters<typeof applyRedactions>[0],
				guardrailResult.redactions,
			) as typeof messages;
		}

		// Log non-blocking violations (redact/warn)
		for (const violation of guardrailResult.violations.filter(
			(v) => v.action !== "block",
		)) {
			await recordViolation(violation);
		}
	}

	// Dev plans are inference-only — image generation is never allowed.
	// Embeddings and video generation are blocked at their respective
	// endpoints. We check the model's
	// declared output formats (and the legacy imageGenerations provider
	// flag) so chat-completions models that emit images — e.g. Gemini
	// *-flash-image with output: ["text", "image"] — are also blocked.
	const modelEmitsImages =
		modelInfo.output?.includes("image") === true ||
		modelInfo.providers.some((p) => p.imageGenerations === true);
	if (isDevPlan && modelEmitsImages) {
		throw new HTTPException(403, {
			message: `Image generation is not available for coding plans. Coding plans only include text-based inference.`,
		});
	}

	// Image models called directly (or through messages/responses) draw from
	// the same image concurrency budget as /v1/images, which already holds
	// the slot when it forwards here.
	if (modelEmitsImages) {
		const imageSlot = await acquireCurrentMediaSlot("images");
		if (!imageSlot.allowed) {
			return renderConcurrencyLimit(c, imageSlot.limit, "images");
		}
	}

	// Source restriction is gated behind DEVPASS_ENFORCE_SOURCE_RESTRICTION so it
	// can be enabled later. While disabled (default), all sources are allowed —
	// the `source` value is still normalized and recorded in logs above, so we
	// get correct x-source attribution without blocking any requests.
	const isDevPlanSourceRestricted = Boolean(
		organization?.kind === "devpass" &&
		organization.devPlan !== "none" &&
		process.env.DEVPASS_ENFORCE_SOURCE_RESTRICTION === "true",
	);
	if (isDevPlanSourceRestricted && !isRecognizedCodingAgent(source)) {
		throw new HTTPException(403, {
			message: `DevPass coding plans are restricted to recognized coding agents. Your request was not identified as coming from a supported tool. Please ensure your coding tool sends an identifiable User-Agent header or x-source header. Supported agents: ${getSupportedAgentsList()}.`,
		});
	}

	// Provider-targeting model strings (`provider/model`, `custom/model`) are
	// never allowed on dev plans — only canonical model ids. Direct and
	// custom provider routing is never unlocked on coding plans.
	if (isDevPlan) {
		if (
			requestedProvider &&
			requestedProvider !== "llmgateway" &&
			requestedProvider !== "custom"
		) {
			throw new HTTPException(403, {
				message: `Direct provider routing is not available on coding plans. Use the canonical model id (e.g. \`${modelInfo.id}\`) without a provider prefix and let the gateway handle routing.`,
			});
		}

		if (requestedProvider === "custom") {
			throw new HTTPException(403, {
				message: `Custom provider routing is not available on coding plans. Use the canonical model id (e.g. \`${modelInfo.id}\`) without a provider prefix and let the gateway handle routing.`,
			});
		}
	}

	// Coding plans only allow models/provider mappings with cached input pricing.
	// The model-level check denies models with no cached mapping at all.
	// The specific-provider check denies a request like `groq/gpt-oss-120b` where the
	// model qualifies as coding overall but the named mapping itself is uncached.
	if (isDevPlan) {
		if (!isCodingModel(modelInfo)) {
			throw new HTTPException(403, {
				message: `Model ${modelInfo.id} is not available for coding plans. Coding plans only include models optimized for coding tasks with prompt caching, tool calling, JSON output, and streaming support.`,
			});
		}
	}

	// Chat plan Starter tier is restricted to non-premium models. Plus and Pro
	// tiers have access to everything. This applies to all requests on a
	// chat org with chatPlan === "starter" — there's no per-request
	// "promote to regular credits" path, so an unrestricted Starter would
	// silently burn chat-plan/regular credits instead of nudging the upgrade.
	const isStarterChatPlan = Boolean(
		organization?.kind === "chat" && organization.chatPlan === "starter",
	);
	if (!canUseModel(modelInfo as ModelDefinition, organization)) {
		const message = enterpriseOnlyModelMessage(modelInfo.id);
		await logGatewayRejection({
			message,
			statusCode: 403,
			statusText: "Forbidden",
			cause: "enterprise_only_model",
		});
		throw new HTTPException(403, { message });
	}

	if (isStarterChatPlan && !isChatPlanModelAllowed("starter", modelInfo.id)) {
		throw new HTTPException(403, {
			message: `Model ${modelInfo.id} is not available on the Starter chat plan. Upgrade to Plus or Pro at lounge.llmgateway.io/pricing to access frontier models.`,
		});
	}

	// Validate model capabilities (JSON output, reasoning, tools, web search, documents)
	try {
		validateModelCapabilities(modelInfo, requestedModel, requestedProvider, {
			response_format,
			reasoning_effort,
			reasoning_max_tokens,
			reasoning_mode,
			verbosity,
			tools,
			tool_choice,
			webSearchTool,
			hasImages,
			inputImageCount,
			hasDocuments,
			hasAssistantPrefill,
		});
	} catch (capabilityError) {
		// The /v1/messages layer flags requests that used Anthropic's explicit-budget
		// thinking API (`thinking.type: "enabled"`). On adaptive-only models the
		// mapped reasoning.max_tokens is unsupported and validateModelCapabilities
		// rejects it. Mirror Anthropic's own "use adaptive thinking" 400 and surface
		// it in the activity feed as a client_error — the raw capability error is
		// OpenAI-flavored (mentions a field the native client never sent) and isn't
		// logged otherwise, so the user never sees the rejected request in history.
		// Only the gateway's own hop sets this signal; external callers cannot.
		const usedAnthropicBudgetThinking =
			isInternalApiOrigin(c) &&
			c.req.header("x-llmgateway-thinking-type") === "enabled";
		if (
			usedAnthropicBudgetThinking &&
			reasoning_max_tokens !== undefined &&
			capabilityError instanceof HTTPException &&
			capabilityError.message.includes("reasoning.max_tokens")
		) {
			// Only point the caller at adaptive thinking when the model actually
			// supports it; on models with no reasoning support at all, telling them
			// to switch to "thinking.type.adaptive" would just trade one 400 for
			// another.
			const providersForAdaptiveCheck = requestedProvider
				? modelInfo.providers.filter(
						(p) => (p as ProviderModelMapping).providerId === requestedProvider,
					)
				: modelInfo.providers;
			const supportsAdaptiveThinking = providersForAdaptiveCheck.some(
				(p) => (p as ProviderModelMapping).reasoningMode === "adaptive",
			);
			const message = supportsAdaptiveThinking
				? `"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`
				: `"thinking" is not supported for this model. Remove the "thinking" parameter or use a model that supports extended thinking.`;
			await logGatewayRejection({
				message,
				statusCode: 400,
				statusText: "Bad Request",
				cause: "unsupported_reasoning_budget",
			});
			throw new HTTPException(400, { message });
		}
		// The provider used to answer this one, so the caller saw it in history.
		if (
			capabilityError instanceof HTTPException &&
			capabilityError.message.includes("images per request")
		) {
			await logGatewayRejection({
				message: capabilityError.message,
				statusCode: 400,
				statusText: "Bad Request",
				cause: "too_many_images",
				// Image screening has not run yet.
				redactImages: true,
			});
		}
		throw capabilityError;
	}

	// An offered web_search tool is exactly that — an offer. Every provider is
	// free to answer without searching, and a 200 with no citations and no
	// search cost is the ordinary outcome when a model decides the question
	// doesn't need one.
	//
	// Some upstreams can only search on demand (see `webSearchForcedOnly`).
	// Routing prefers a provider that can elect its own search, but when the
	// resolved model has none — every mapping is search-on-demand-only, or the
	// caller pinned one — there is nothing to prefer. Drop the offer rather
	// than failing the request: declining to search is a normal answer, while a
	// 400 would reject a request that works today.
	if (webSearchTool && !webSearchTool.forced) {
		const candidates = requestedProvider
			? modelInfo.providers.filter(
					(p) => (p as ProviderModelMapping).providerId === requestedProvider,
				)
			: modelInfo.providers;
		const canElectSearch = candidates.some(
			(p) =>
				((p as ProviderModelMapping).webSearch === true &&
					(p as ProviderModelMapping).webSearchForcedOnly !== true) ||
				usesGatewayWebSearch(p as ProviderModelMapping),
		);
		if (!canElectSearch) {
			webSearchTool = undefined;
		}
	}

	let usedProvider = requestedProvider;
	// Canonical LLM Gateway model id. Used for every internal
	// lookup: pricing, discount, rate-limit, IAM, key selection. Initially
	// the user's requested model; reset to `modelInfo.id` once the model is
	// resolved, and re-set on auto-route when the resolved model changes.
	let usedInternalModel: string = requestedModel;
	// Provider-specific upstream model id. Reserved for sending the request
	// to the upstream provider API — derived from the chosen provider
	// mapping after routing. Empty until routing resolves a mapping.
	let usedExternalId: string = requestedModel;
	let usedRegion: string | undefined = requestedRegion;
	let routingMetadata: RoutingMetadata | undefined;
	// Verdict a dynamic route's classifier nodes branched on, recorded on the
	// log so an operator can see why a branch was taken.
	let dynamicRouteClassification: RequestClassification | null = null;
	// Set when an "auto" request ran against an organization-configured
	// candidate list. Declared at function scope so the late-built metadata
	// paths below can attach the decision no matter which branch produced it.
	let smartRoutingClassification: RequestClassification | null = null;
	let smartRoutingDecision: RoutingMetadata["smartRouting"] | undefined;
	let smartRoutingEffort: SmartRoutingEffort | undefined;

	// Resolve a named dynamic route ("dynamic/<name>") to its target model and
	// optional provider restriction. Official models continue through the auto
	// candidate path below. A custom target is parsed here so the ordinary custom
	// provider validation, catalog pricing, IAM and compliance paths can handle it.
	let dynamicRouteSelection:
		| {
				name: string;
				version: number;
				model: string;
				providers?: string[];
				path: string[];
		  }
		| undefined;
	if (parseResult.dynamicRouteName) {
		const dynamicRouteName = parseResult.dynamicRouteName;
		if (!hasOrganizationEnterpriseFeature(organization, "advanced_routing")) {
			throw new HTTPException(403, {
				message:
					"Dynamic routes require an enterprise plan that includes advanced routing. Contact us at contact@llmgateway.io to upgrade.",
			});
		}
		const publishedRoute = await getPublishedDynamicRoute(
			project.id,
			dynamicRouteName,
		);
		if (!publishedRoute) {
			throw new HTTPException(404, {
				message: `Dynamic route "${dynamicRouteName}" not found, disabled, or has no published version`,
			});
		}
		// Resolved before evaluation so the evaluator stays synchronous and pure,
		// and only when the graph actually branches on a verdict — a route
		// without a classifier node never pays for the call.
		if (graphUsesClassifier(publishedRoute.graph)) {
			dynamicRouteClassification = await resolveDynamicRouteClassification({
				organization,
				context: {
					requestId,
					project,
					apiKey,
					retentionLevel,
					requestedModel,
					source,
					userAgent,
					apiOrigin,
				},
				sessionId,
				sessionStickyEnabled,
				routingCfg,
				messages: (messages ?? []) as BaseMessage[],
				tools,
				hasImages,
				requestSignal: c.req.raw.signal,
				classifierBillable:
					getAvailableCredits(organization).totalAvailableCredits > 0,
			});
		}

		let evaluation: DynamicRouteEvaluation;
		try {
			evaluation = evaluateDynamicRoute(publishedRoute.graph, {
				classification: dynamicRouteClassification,
				getHeader: (name) => c.req.header(name),
				body: rawBody as Record<string, unknown>,
				metadata: {
					orgId: project.organizationId,
					projectId: project.id,
					apiKeyId: apiKey.id,
					plan: organization.plan,
				},
				splitKey: sessionId ?? requestId,
			});
		} catch (error) {
			if (!(error instanceof DynamicRouteEvaluationError)) {
				throw error;
			}
			throw new HTTPException(400, {
				message: `Dynamic route "${dynamicRouteName}" evaluation failed: ${toError(error).message}`,
			});
		}
		if (evaluation.status === "end") {
			throw new HTTPException(400, {
				message: `Dynamic route "${dynamicRouteName}" ended without resolving to a model`,
			});
		}
		dynamicRouteSelection = {
			name: publishedRoute.name,
			version: publishedRoute.version,
			model: evaluation.model,
			providers: evaluation.providers,
			path: evaluation.path,
		};
		routingBaselineCandidates.push(
			...prefetchRoutingBaselineDiscounts(
				getDynamicRouteBaselineCandidates(publishedRoute.graph),
				project.organizationId,
			),
		);

		const customTarget = parseCustomDynamicRouteModelRef(evaluation.model);
		if (customTarget) {
			if (isEuGatewayMode()) {
				throw modelNotAvailableInRegionError(evaluation.model);
			}
			if (effectiveFreeModelsOnly) {
				throw new HTTPException(400, {
					message: `Dynamic route "${publishedRoute.name}" resolved to model "${evaluation.model}" which is not available with free_models_only`,
				});
			}
			requestedModel = customTarget.modelName as Model;
			customProviderName = customTarget.providerName;
			requestedRegion = undefined;
			const targetModelInfo = resolveModelInfo(requestedModel, "custom");
			routingExpandedModelProviders = expandAllProviderRegions(
				targetModelInfo.modelInfo.providers,
			);
			modelInfo = targetModelInfo.modelInfo;
			allModelProviders = targetModelInfo.allModelProviders;
			requestedProvider = targetModelInfo.requestedProvider;
			usedProvider = requestedProvider;
			usedInternalModel = requestedModel;
			usedExternalId = requestedModel;
			usedRegion = requestedRegion;
		}
	}

	// Get image size limits from environment variables or use defaults
	const freeLimitMB = imageSizeLimitMB(
		process.env.IMAGE_SIZE_LIMIT_FREE_MB,
		50,
	);
	const proLimitMB = imageSizeLimitMB(process.env.IMAGE_SIZE_LIMIT_PRO_MB, 100);
	const enterpriseLimitMB = imageSizeLimitMB(
		process.env.IMAGE_SIZE_LIMIT_ENTERPRISE_MB,
		proLimitMB,
	);

	// Determine max image size based on plan. Enterprise is never capped below
	// Pro — bucketing it with free rejected enterprise uploads at the free limit
	// and then told them to contact us about raising their Enterprise limits.
	const userPlan = getLicensedOrganizationPlan(
		organization?.id,
		organization?.plan,
	);
	const maxImageSizeMB =
		userPlan === "enterprise"
			? enterpriseLimitMB
			: userPlan === "pro"
				? proLimitMB
				: freeLimitMB;

	// Validate IAM rules for model access
	// Pass modelInfo (with deactivated providers already filtered) so IAM validation
	// only considers active providers. This prevents a deny rule from being bypassed
	// when the only remaining active provider is a denied one but deactivated providers
	// are still "allowed" by the IAM rules.
	const clientIp = getClientIpFromRequest(c);
	const requestedModelAlias = parseResult.dynamicRouteName
		? undefined
		: getRequestedModelAlias(modelInput, modelInfo.id);
	const iamRules = await findRequestIamRules(apiKey, project.organizationId);
	const iamValidation = await validateRequestModelAccess({
		apiKey,
		organizationId: project.organizationId,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: modelInfo.id,
		requestedProvider,
		customProviderName,
		requestedModelAlias,
		activeModelInfo: modelInfo,
		clientIp,
		iamRules,
	});
	const routingCustomProviderKeysById = new Map<
		string,
		InferSelectModel<typeof tables.providerKey>
	>();
	const routingCustomModelsByName = new Map<string, CustomModel[]>();
	if (
		requestedProvider === undefined &&
		hasOrganizationEnterpriseFeature(organization, "custom_providers") &&
		project.mode !== "credits" &&
		!isDevPlan
	) {
		const [providerKeys, customModels] = await Promise.all([
			findActiveProviderKeys(project.organizationId),
			findActiveCustomModels(project.organizationId),
		]);
		for (const key of providerKeys) {
			if (key.provider === "custom" && key.name !== null) {
				routingCustomProviderKeysById.set(key.id, key);
			}
		}
		for (const customModel of customModels) {
			const matchingModels =
				routingCustomModelsByName.get(customModel.modelName) ?? [];
			matchingModels.push(customModel);
			routingCustomModelsByName.set(customModel.modelName, matchingModels);
		}
	}
	const customRoutingMappings = (
		await Promise.all(
			(routingCustomModelsByName.get(modelInfo.id) ?? [])
				.filter(customModelHasRoutingPrice)
				.map(async (customModel) => {
					const providerKey = routingCustomProviderKeysById.get(
						customModel.providerKeyId,
					);
					if (!providerKey?.name) {
						return undefined;
					}
					const mapping: CustomAutoRoutingMapping = {
						...customModelToProviderMapping(customModel),
						customProviderKeyId: providerKey.id,
						customProviderName: providerKey.name,
					};
					const customIam = await validateRequestModelAccess({
						apiKey,
						organizationId: project.organizationId,
						providerAccessRestriction: organization.providerAccessRestriction,
						requestedModel: modelInfo.id,
						requestedProvider: "custom",
						customProviderName: providerKey.name,
						requestedModelAlias,
						activeModelInfo: { ...modelInfo, providers: [mapping] },
						clientIp,
						smartRouting: true,
						iamRules,
					});
					return customIam.allowed ? mapping : undefined;
				}),
		)
	).filter(
		(mapping): mapping is CustomAutoRoutingMapping => mapping !== undefined,
	);
	if (!iamValidation.allowed && customRoutingMappings.length === 0) {
		throwIamException(iamValidation.reason ?? "Model access denied");
	}
	if (customRoutingMappings.length > 0) {
		modelInfo = {
			...modelInfo,
			providers: [...modelInfo.providers, ...customRoutingMappings],
		};
		routingExpandedModelProviders = [
			...routingExpandedModelProviders,
			...customRoutingMappings,
		];
		allModelProviders = [...allModelProviders, ...customRoutingMappings];
	}
	// IAM allowed providers - used to filter available providers during routing
	const iamAllowedProviders = iamValidation.allowedProviders;

	// IAM-filtered model providers for routing and retry fallback paths.
	// Recomputed after auto-routing because that block replaces modelInfo.
	let iamFilteredModelProviders = iamValidation.allowed
		? iamAllowedProviders
			? modelInfo.providers.filter(
					(p) =>
						isCustomAutoRoutingMapping(p) ||
						iamAllowedProviders.includes(p.providerId),
				)
			: modelInfo.providers
		: customRoutingMappings;
	let expandedIamFilteredModelProviders = iamValidation.allowed
		? iamAllowedProviders
			? routingExpandedModelProviders.filter(
					(p) =>
						isCustomAutoRoutingMapping(p) ||
						iamAllowedProviders.includes(p.providerId),
				)
			: routingExpandedModelProviders
		: customRoutingMappings;

	// The staff-managed provider access restriction narrows candidates inside
	// IAM validation; record what it dropped so routing metadata explains why a
	// provider was skipped.
	const recordProviderAccessRestrictionDrops = (
		modelId: string,
		providers: readonly ProviderModelMapping[],
		list: FilteredProvider[] = preRoutingFilteredProviders,
	) => {
		const restriction = organization.providerAccessRestriction;
		if (!restriction) {
			return;
		}
		for (const provider of providers) {
			if (
				!isCustomAutoRoutingMapping(provider) &&
				!isProviderMappingAllowedByRestriction(
					restriction,
					provider.providerId,
					modelId,
				)
			) {
				recordFilteredProvider(list, provider.providerId, [
					exclusionReason("provider_access_restriction"),
				]);
			}
		}
	};
	if (requestedProvider === undefined && iamValidation.allowed) {
		recordProviderAccessRestrictionDrops(modelInfo.id, modelInfo.providers);
	}

	// Resolved before the compliance gate: a custom provider key's self-attested
	// posture is what the policy is evaluated against, and the auto-routing
	// filter below is synchronous, so the attestation must already be in hand.
	// Do not move the compliance gate above this block. Relies on
	// unique(organizationId, name) on provider_key: this row is the same one the
	// request-execution path resolves later.
	let customProviderKey =
		requestedProvider === "custom" && customProviderName
			? await findCustomProviderKey(project.organizationId, customProviderName)
			: undefined;
	if (
		requestedProvider === "custom" &&
		customProviderName &&
		!customProviderKey
	) {
		throw new HTTPException(400, {
			message: `Provider '${customProviderName}' not found.`,
		});
	}
	const [effectiveProviders, ownProviderKeys] = getActiveCompliancePolicy(
		organization,
		apiKey,
	)
		? await Promise.all([
				getEffectiveProviders(),
				project.mode === "credits"
					? []
					: findActiveProviderKeys(project.organizationId),
			])
		: [undefined, []];
	const ownKeyProvidersFor = (modelId: string) =>
		getOwnKeyProviders(
			project.mode,
			withReasoningPinnedKey(ownProviderKeys, modelId),
			modelId,
		);
	let complianceContext: ComplianceCheckContext = {
		effectiveProviders,
		customAttestation: customProviderKey?.complianceAttestation ?? null,
		customProviderName,
	};

	// Enterprise provider compliance guardrails: drop providers that do not meet
	// the org's required certifications/data policies, and block the request when
	// none remain. Applied after every (re)computation of the IAM-filtered arrays.
	const compliancePolicy = getActiveCompliancePolicy(organization, apiKey);
	const blockApiTraining = blocksApiTraining(compliancePolicy);

	const complianceContextFor = (
		provider: ProviderModelMapping,
		modelId = modelInfo.id,
	): ComplianceCheckContext =>
		isCustomAutoRoutingMapping(provider)
			? {
					customAttestation:
						routingCustomProviderKeysById.get(provider.customProviderKeyId)
							?.complianceAttestation ?? null,
					customProviderName: provider.customProviderName,
				}
			: {
					...complianceContext,
					mappingDataPolicy: provider.dataPolicy,
					ownKeyProviders: ownKeyProvidersFor(modelId),
				};

	// Which policy rules a dropped mapping failed, recorded next to the coarse
	// "compliance" code so the routing analytics can break the total down by rule
	// instead of reporting one opaque bucket.
	const complianceDetailReasons = (
		provider: ProviderModelMapping,
	): ProviderFilterReason[] =>
		compliancePolicy
			? getComplianceFailureReasons(
					provider.providerId,
					modelInfo.id,
					compliancePolicy,
					complianceContextFor(provider),
				).map((failure) => exclusionReason(complianceExclusionReason(failure)))
			: [];

	const applyCompliancePolicy = <T extends ProviderModelMapping>(
		list: T[],
		servedModelId = modelInfo.id,
	): T[] =>
		compliancePolicy
			? list.filter((provider) => {
					const context = complianceContextFor(provider, servedModelId);
					return (
						isProviderIdCompliant(
							provider.providerId,
							compliancePolicy,
							context,
						) && isModelIdCompliant(modelInfo.id, compliancePolicy, context)
					);
				})
			: list;

	const enforceCompliancePolicy = async () => {
		if (!compliancePolicy) {
			return;
		}
		const candidates = iamFilteredModelProviders;
		const compliantProviders = applyCompliancePolicy(candidates);
		recordPreRoutingDrops(
			iamFilteredModelProviders,
			compliantProviders,
			"excluded by compliance policy",
			"compliance",
			complianceDetailReasons,
		);
		iamFilteredModelProviders = compliantProviders;
		expandedIamFilteredModelProviders = applyCompliancePolicy(
			expandedIamFilteredModelProviders,
		);
		// A pinned provider (e.g. "deepseek/...") is selected directly rather than
		// from the filtered array, so check it explicitly. Auto/unpinned routing
		// relies on the emptiness check below.
		const pinnedBlocked =
			usedProvider !== undefined &&
			usedProvider !== "llmgateway" &&
			usedProvider !== "custom" &&
			!isProviderIdCompliant(usedProvider, compliancePolicy, {
				...complianceContext,
				mappingDataPolicy: modelInfo.providers.find(
					(provider) => provider.providerId === usedProvider,
				)?.dataPolicy,
				ownKeyProviders: ownKeyProvidersFor(modelInfo.id),
			});
		if (iamFilteredModelProviders.length === 0 || pinnedBlocked) {
			await logComplianceBlock(project.organizationId, {
				apiKeyId: apiKey.id,
				model: requestedModel,
			});
			throw new HTTPException(403, {
				message: complianceBlockMessage(
					modelInfo.id,
					ownKeyBlockReason(
						pinnedBlocked
							? candidates.filter(
									(provider) => provider.providerId === usedProvider,
								)
							: candidates,
						compliancePolicy,
						{
							...complianceContext,
							ownKeyProviders: ownKeyProvidersFor(modelInfo.id),
						},
					),
				),
			});
		}
	};

	if (isDevPlan) {
		const cachedInputProviders = iamFilteredModelProviders.filter(
			providerSupportsCachedInput,
		);
		recordPreRoutingDrops(
			iamFilteredModelProviders,
			cachedInputProviders,
			CODING_PLAN_CACHED_INPUT_FILTER_REASON,
			"coding_plan_cache",
		);
		iamFilteredModelProviders = cachedInputProviders;
		expandedIamFilteredModelProviders =
			expandedIamFilteredModelProviders.filter(providerSupportsCachedInput);
		if (iamFilteredModelProviders.length === 0) {
			throw new HTTPException(403, {
				message: `No provider with cached input pricing is available for model ${modelInfo.id}. Coding plans require providers with prompt caching support.`,
			});
		}
	}

	// Exclude providers without a credential in a tier-capable region.
	let serviceTierOrgKeys:
		InferSelectModel<typeof tables.providerKey>[] | undefined;
	const enforceServiceTierKeyEligibility = async () => {
		if (!isRequestedServiceTier(service_tier)) {
			return;
		}
		if (serviceTierOrgKeys === undefined) {
			serviceTierOrgKeys = await findActiveProviderKeys(project.organizationId);
		}
		const pinnedProvider =
			usedProvider !== undefined &&
			usedProvider !== "llmgateway" &&
			usedProvider !== "custom"
				? usedProvider
				: undefined;
		const tierEligibleProviderIds = await findServiceTierEligibleProviderIds(
			[
				...expandedIamFilteredModelProviders.map(
					(provider) => provider.providerId,
				),
				...iamFilteredModelProviders.map((provider) => provider.providerId),
				...(pinnedProvider ? [pinnedProvider] : []),
			],
			serviceTierOrgKeys,
			project.mode,
			envVariant,
			project.organizationId,
		);
		const tierEligibleProviders = iamFilteredModelProviders.filter((provider) =>
			tierEligibleProviderIds.has(provider.providerId),
		);
		recordPreRoutingDrops(
			iamFilteredModelProviders,
			tierEligibleProviders,
			`no service-tier-eligible key for '${service_tier}'`,
			"service_tier_key",
		);
		iamFilteredModelProviders = tierEligibleProviders;
		expandedIamFilteredModelProviders =
			expandedIamFilteredModelProviders.filter((provider) =>
				tierEligibleProviderIds.has(provider.providerId),
			);
		const pinnedIneligible =
			pinnedProvider !== undefined &&
			!tierEligibleProviderIds.has(pinnedProvider);
		if (iamFilteredModelProviders.length === 0 || pinnedIneligible) {
			throw new HTTPException(400, {
				message: `No provider key is available in a region that supports service tier '${service_tier}'${pinnedIneligible ? ` for ${usedProvider}` : ""}.`,
			});
		}
	};

	const rejectUnsupportedSafeguards = async (): Promise<never> => {
		const message =
			"No compatible provider is available for the requested Anthropic safeguards. Use Claude on Anthropic, Amazon Bedrock, Google Vertex AI or Microsoft Foundry, or remove safeguards (in Claude Code, CLAUDE_CODE_AUTO_MODE_SERVER=0 uses billed client-side classifier requests until February 16, 2027).";
		await logGatewayRejection({
			message,
			statusCode: 400,
			statusText: "Bad Request",
			cause: "unsupported_anthropic_safeguards",
		});
		throw new HTTPException(400, {
			message,
			cause: "unsupported_anthropic_safeguards",
		});
	};
	const enforceAnthropicSafeguards = async () => {
		if (!anthropicSafeguards) {
			return;
		}
		const supportsSafeguards = (provider: ProviderModelMapping) =>
			mappingSupportsAnthropicSafeguards(provider);
		const eligible = iamFilteredModelProviders.filter(supportsSafeguards);
		recordPreRoutingDrops(
			iamFilteredModelProviders,
			eligible,
			"Anthropic server-side safeguards not supported",
			"anthropic_safeguards",
		);
		iamFilteredModelProviders = eligible;
		expandedIamFilteredModelProviders =
			expandedIamFilteredModelProviders.filter(supportsSafeguards);
		// Auto/smart reach this check after resolving a real provider. Custom
		// transports and non-Claude mappings of a supporting provider cannot
		// forward safeguards and must not bypass this guard.
		if (
			eligible.length === 0 ||
			(usedProvider !== undefined &&
				!eligible.some((provider) => provider.providerId === usedProvider))
		) {
			await rejectUnsupportedSafeguards();
		}
	};

	// For auto/smart routing, modelInfo is still the synthetic "llmgateway"
	// model here; compliance is enforced after the real model/provider is
	// resolved (and the candidate set is compliance-filtered during selection
	// below).
	if (usedInternalModel !== "auto" && usedInternalModel !== "smart") {
		await enforceCompliancePolicy();
		await enforceServiceTierKeyEligibility();
		await enforceAnthropicSafeguards();
	}

	// Pricing override for custom-provider requests that match an enterprise
	// custom model catalog entry. Threaded into every calculateCosts call below
	// so the request is billed at the catalog rates; undefined otherwise (those
	// requests stay unbilled, as before).
	const findAirsidePricingMapping = () =>
		airsideResolution?.pricingMappings.find(
			(mapping) =>
				mapping.providerId === usedProvider &&
				(mapping.region ?? null) === (usedRegion ?? null),
		);
	// auto, dynamic routes and cross-model fallbacks pick their target from
	// the static catalogue, so the served pair may be Airside-owned without
	// resolveAirsideModel having seen it.
	const resolveAirsidePricingMapping = async (): Promise<
		ProviderModelMapping | undefined
	> => {
		const fromResolution = findAirsidePricingMapping();
		if (
			fromResolution ||
			(usedInternalModel === airsideCheckedModel &&
				(airsideCheckedProvider === undefined ||
					usedProvider === airsideCheckedProvider)) ||
			!usedProvider ||
			usedProvider === "custom" ||
			usedProvider === "llmgateway"
		) {
			return fromResolution;
		}
		const listed = await findAirsideModel(usedProvider, usedInternalModel);
		if (!listed) {
			return undefined;
		}
		// The owner's filed prices govern the whole pair: bill a served region
		// at its filed regional price, and anything else at the canonical
		// default-region price.
		const expanded = expandProviderRegions(
			airsideListingToModelDefinition(listed).mapping,
		);
		return (
			expanded.find(
				(mapping) => (mapping.region ?? null) === (usedRegion ?? null),
			) ?? expanded.find((mapping) => mapping.region === undefined)
		);
	};
	let customPricingMapping: ProviderModelMapping | undefined =
		findAirsidePricingMapping();
	// The canonical Airside row governs request validation as well as
	// billing, so it replaces the static mapping in finalModelInfo.
	const applyAirsidePricingMapping = (
		mapping: ProviderModelMapping | undefined,
	) => {
		customPricingMapping = mapping;
		if (!mapping) {
			return;
		}
		const base =
			finalModelInfo ??
			(models.find((m) => m.id === usedInternalModel) as
				ModelDefinition | undefined) ??
			modelInfo;
		finalModelInfo = {
			...base,
			providers: [
				...base.providers.filter((p) => p.providerId !== mapping.providerId),
				mapping,
			],
		};
	};
	const applySelectedCustomProvider = (
		provider: ProviderModelMapping,
		keysById: ReadonlyMap<
			string,
			InferSelectModel<typeof tables.providerKey>
		> = routingCustomProviderKeysById,
	) => {
		if (!isCustomAutoRoutingMapping(provider)) {
			return;
		}
		const providerKey = keysById.get(provider.customProviderKeyId);
		customProviderName = provider.customProviderName;
		customProviderKey = providerKey;
		customPricingMapping = provider;
		complianceContext = {
			effectiveProviders,
			customAttestation: providerKey?.complianceAttestation ?? null,
			customProviderName: provider.customProviderName,
		};
	};

	// Validate the custom provider against the database if one was requested
	if (customProviderKey) {
		// Resolve the per-key custom model catalog entry. When the key is
		// restricted to its catalog, requests for undefined models are rejected so
		// cost attribution and limits are always known.
		const customModelEntry = await findCustomModel(
			customProviderKey.id,
			requestedModel,
		);

		if (customProviderKey.customModelsOnly && !customModelEntry) {
			throw new HTTPException(400, {
				message: `Model '${requestedModel}' is not defined in the custom catalog for provider '${customProviderName}'.`,
			});
		}

		if (customModelEntry) {
			customPricingMapping = customModelToProviderMapping(customModelEntry);

			// Apply catalog limits + capabilities to the mock model info so the
			// rest of the pipeline reflects the defined values.
			modelInfo = {
				...modelInfo,
				providers: [customPricingMapping],
			};

			// Enforce catalog capability flags when explicitly disabled. The shared
			// validateModelCapabilities() intentionally skips custom providers (no
			// static catalog), so gate here using the per-key catalog. Unset (null)
			// flags stay permissive — the upstream provider enforces what we don't
			// know.
			if (customModelEntry.vision === false && hasImages) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is not configured to accept image input. Remove the image content or enable vision for this custom model.`,
				});
			}
			if (customModelEntry.audio === false && hasAudio) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is not configured to accept audio input. Remove the audio content or enable audio for this custom model.`,
				});
			}
			if (
				customModelEntry.tools === false &&
				(forcesFunctionTools || (tools && tools.length > 0))
			) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is not configured to support tool calls. Remove the tools/tool_choice parameter or enable tools for this custom model.`,
				});
			}
			// Custom model records use jsonOutput for both JSON modes.
			if (
				customModelEntry.jsonOutput === false &&
				(response_format?.type === "json_object" ||
					response_format?.type === "json_schema")
			) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is not configured to support JSON output mode.`,
				});
			}
			if (
				customModelEntry.reasoning === false &&
				(reasoning_effort !== undefined || reasoning_max_tokens !== undefined)
			) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is not configured to support reasoning. Remove the reasoning parameters or enable reasoning for this custom model.`,
				});
			}
			// Custom upstreams are called with chat-completions bodies, which have
			// no reasoning.mode field to carry the value.
			if (reasoning_mode !== undefined) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' does not support reasoning.mode. Remove the reasoning.mode parameter; it is only available on OpenAI GPT-5.6 models.`,
				});
			}
			if (customModelEntry.streaming === "false" && stream) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is configured as non-streaming. Set stream: false.`,
				});
			}
			if (customModelEntry.streaming === "only" && !stream) {
				throw new HTTPException(400, {
					message: `Model '${requestedModel}' is configured as streaming-only. Set stream: true.`,
				});
			}

			// Enforce context window and max output when the catalog defines them.
			// Custom providers bypass the auto-route context filter, so check here.
			if (
				customModelEntry.maxOutput !== null &&
				max_tokens !== undefined &&
				max_tokens > customModelEntry.maxOutput
			) {
				throw new HTTPException(400, {
					message: `max_tokens (${max_tokens}) exceeds the configured maxOutput (${customModelEntry.maxOutput}) for model '${requestedModel}'.`,
				});
			}

			if (customModelEntry.contextSize !== null) {
				let estimatedInputTokens =
					messages && messages.length > 0
						? encodeChatMessages(messages, requestedModel)
						: 0;
				if (tools && tools.length > 0) {
					estimatedInputTokens += Math.round(JSON.stringify(tools).length / 4);
				}
				// Reserve completion budget even when max_tokens is omitted, mirroring
				// the auto-route default buffer, so a prompt can't fill the entire
				// context window and leave no room for output.
				const implicitOutputBudget = Math.min(
					customModelEntry.maxOutput ?? 4096,
					4096,
				);
				const requiredContextSize =
					estimatedInputTokens + (max_tokens ?? implicitOutputBudget);
				if (requiredContextSize > customModelEntry.contextSize) {
					throw new HTTPException(400, {
						message: `Request requires ~${requiredContextSize} tokens which exceeds the configured context size (${customModelEntry.contextSize}) for model '${requestedModel}'.`,
					});
				}
			}
		}
	}

	// Apply routing logic after apiKey and project are available.
	// "auto" and "smart" share this candidate loop. They differ only in where
	// the candidate list comes from: "auto" is the fixed built-in set and is
	// frozen so existing callers keep their behaviour, while "smart" uses the
	// organization's configured list and classifier.
	const isSmartRoutingModel = usedInternalModel === "smart";
	if (
		(usedProvider === "llmgateway" &&
			(usedInternalModel === "auto" || isSmartRoutingModel)) ||
		usedInternalModel === "auto" ||
		isSmartRoutingModel
	) {
		// Auto-routing and the context-window check below should react to image
		// payloads, not just text (issue #2112). Recompute the estimate with an
		// image-aware count instead of reusing the text-only routingPromptTokens.
		// requestedModel may be "auto" here, in which case no per-model image
		// table is found and the shared default per-image token count is used.
		// This is kept separate from routingPromptTokens, which stays text-only:
		// that value backs the billing-fallback usage numbers and image input is
		// priced separately via imageInputCost in costs.ts (counting images
		// there would double count).
		let estimatedInputTokens = 0;
		if (messages && messages.length > 0) {
			estimatedInputTokens = encodeChatMessages(messages, requestedModel);
		}
		if (tools && tools.length > 0) {
			estimatedInputTokens += Math.round(JSON.stringify(tools).length / 4);
		}

		// Estimate the full context needed based on the request
		let requiredContextSize = estimatedInputTokens;

		// Add max_tokens if specified
		if (max_tokens) {
			requiredContextSize += max_tokens;
		} else {
			// Add a default buffer for completion tokens if not specified
			requiredContextSize += 4096;
		}

		// Get available providers based on project mode. The availability set is
		// computed per candidate model inside the loop below, because a provider
		// key or managed credential restricted via allowedModels only counts as
		// available for the models it lists.
		const providerKeys = await findActiveProviderKeys(project.organizationId);
		// Region locks from DB provider keys, so auto-routing honors an org's
		// configured region (e.g. aws_bedrock_region: "eu") instead of being
		// collapsed to the pinned default by applyPinnedDefaultRegions.
		const autoProviderLockedRegions = buildProviderLockedRegions(providerKeys);
		// Keys at one of their own key-wide caps cannot serve any candidate this
		// request, so read those once; per-model caps are added per candidate.
		const rateLimitedProviderKeyIds =
			await getRateLimitedProviderKeyIds(providerKeys);
		const rateLimitedManagedKeyIds =
			project.mode === "api-keys"
				? new Set<string>()
				: await findRateLimitedManagedKeyIds();
		const customProviderKeysById = new Map(
			providerKeys
				.filter((key) => key.provider === "custom" && key.name !== null)
				.map((key) => [key.id, key]),
		);
		const activeCustomModels =
			project.mode !== "credits" && !isDevPlan
				? await findActiveCustomModels(project.organizationId)
				: [];
		const activeCustomModelsByName = new Map<string, CustomModel[]>();
		for (const customModel of activeCustomModels) {
			const matchingModels =
				activeCustomModelsByName.get(customModel.modelName) ?? [];
			matchingModels.push(customModel);
			activeCustomModelsByName.set(customModel.modelName, matchingModels);
		}
		const airsidePairs = await listAirsidePairs();
		const airsideListingsByModel = new Map<string, AirsideListedModel[]>();
		const airsideOwnedModelIds = new Set(
			airsidePairs.unlisted.map((pair) => pair.modelId),
		);
		for (const listing of airsidePairs.listings) {
			const listings = airsideListingsByModel.get(listing.model.id) ?? [];
			listings.push(listing);
			airsideListingsByModel.set(listing.model.id, listings);
			airsideOwnedModelIds.add(listing.model.id);
		}

		// Enterprise organizations can replace the built-in candidate set with
		// their own, optionally ranked by a classifier. A project override wins
		// over the organization default; losing enterprise access falls back to
		// the built-in list rather than honouring a stale config.
		// "smart" is an explicit opt-in, so it never degrades quietly into the
		// built-in "auto" set: a caller that asked for their configured models
		// and silently got someone else's defaults has no way to notice.
		if (isSmartRoutingModel && !isSmartRoutingAvailable(organization.kind)) {
			throw new HTTPException(403, {
				message:
					'Smart routing is not available for this organization. Use "auto" or a specific model.',
			});
		}
		const smartRoutingConfig =
			project.smartRoutingConfig ?? organization.smartRoutingConfig ?? null;
		if (isSmartRoutingModel && !smartRoutingConfig) {
			throw new HTTPException(400, {
				message:
					"Smart routing is not configured. Choose the models it may resolve to under Organization settings → Smart Routing, or use a specific model.",
			});
		}
		// free_models_only narrows the configured list rather than replacing it:
		// the list is a governance boundary, so a request parameter must not be
		// able to route outside what the organization allowed. A dynamic route
		// has already fixed the model, so it bypasses the list entirely.
		const configuredSmartModels =
			isSmartRoutingModel && smartRoutingConfig && !dynamicRouteSelection
				? smartRoutingConfig.models
				: null;
		const eligibleSmartModels =
			configuredSmartModels ?? DEFAULT_SMART_ROUTING_MODELS;
		const smartRoutingClassifier = configuredSmartModels
			? smartRoutingConfig!.classifier
			: "none";

		let selectedModel: ModelDefinition | undefined;
		let selectedProviders: ProviderModelMapping[] = [];
		// Per model: mappings the reasoning-effort preference ranked out, kept as
		// last-resort retry targets for the selected model.
		const effortDemotedByModel = new Map<string, ProviderModelMapping[]>();
		let selectedFilteredProviders: Array<{
			providerId: string;
			reasons: string[];
		}> = [];
		// Every model that survived filtering, so the classifier can rank the
		// full candidate set instead of the loop picking the cheapest in place.
		const smartRoutingCandidates: Array<{
			modelId: string;
			modelDef: ModelDefinition;
			providers: ProviderModelMapping[];
			filteredOut: FilteredProvider[];
			price: number;
		}> = [];
		const now = new Date(); // Cache current time for deprecation checks
		const autoFilterOpts = {
			anthropicSafeguards: Boolean(anthropicSafeguards),
			webSearchTool: !!webSearchTool,
			webSearchForced: !!webSearchTool?.forced,
			responseFormatType: response_format?.type,
			hasImages,
			inputImageCount,
			hasAudio,
			audioFormats,
			hasDocuments,
			hasAssistantPrefill,
			loadsTools,
			googleInteractions: routesGoogleInteractions,
			// web_search is extracted from tools above and can leave an empty
			// array; an empty tools list must not require function-tool support.
			hasTools:
				(tools !== undefined && tools.length > 0) || forcesFunctionTools,
			// Auto routing can pick another model entirely, so a mapping that would
			// have to downgrade the requested tool_choice is dropped outright rather
			// than merely deprioritized.
			toolChoice: tool_choice,
			strictToolChoice: !dynamicRouteSelection,
			reasoningEffort: reasoning_effort,
			reasoningPinnedProvider: reasoningPin?.provider,
			reasoningMaxTokens: reasoning_max_tokens,
			reasoningMode: reasoning_mode,
			noReasoning: no_reasoning,
			maxTokens: max_tokens,
			n,
			stream,
		};

		// Track whether the compliance policy is what removed every candidate, so
		// a no-selection result fails closed with the policy 403 + security event
		// instead of the generic errors / hardcoded fallback below.
		let anyPreComplianceCandidate = false;
		let anyPostComplianceCandidate = false;
		let autoOwnKeyBlockReason: string | undefined;
		let blockedAutoRateLimit: ProviderRateLimitResult | undefined;
		let excludedByPrice = false;
		// Route or list models whose every mapping is past its deactivation date.
		const retiredModelIds = new Set<string>();

		for (const staticModelDef of models) {
			const mergedModel = airsideOwnedModelIds.has(staticModelDef.id)
				? mergeAirsideListingsIntoModel(
						staticModelDef,
						airsideListingsByModel.get(staticModelDef.id) ?? [],
						airsidePairs.unlisted,
					)
				: undefined;
			const modelDef = mergedModel?.modelInfo ?? staticModelDef;
			if (
				modelDef.id === "auto" ||
				modelDef.id === "smart" ||
				modelDef.id === "custom"
			) {
				continue;
			}

			// Checked before every filter below, so none of them hides the reason.
			// Reads the catalogue's own mappings: a live model without an EU
			// deployment is not retired.
			const isConfiguredTarget = dynamicRouteSelection
				? modelDef.id === dynamicRouteSelection.model
				: configuredSmartModels?.includes(modelDef.id);
			const targetMappings = isConfiguredTarget
				? expandAllCatalogueProviderRegions(
						(mergedModel?.allModelProviders ??
							modelDef.providers) as ProviderModelMapping[],
					)
				: [];
			if (
				targetMappings.length > 0 &&
				targetMappings.every(
					(mapping) => mapping.deactivatedAt && now > mapping.deactivatedAt,
				) &&
				!activeCustomModelsByName
					.get(modelDef.id)
					?.some(customModelHasRoutingPrice)
			) {
				retiredModelIds.add(modelDef.id);
				continue;
			}

			// Skip models that can't emit text. Auto routes chat completions, so
			// audio/video/embedding/image-only output models (e.g. tts-1) must never
			// be candidates — they fail upstream on /v1/chat/completions. This guard
			// also applies on the audio-input path below, where the allowlist check
			// is intentionally relaxed.
			const candidateOutput = (modelDef as ModelDefinition).output;
			if (candidateOutput && !candidateOutput.includes("text")) {
				continue;
			}

			if (!canUseModel(modelDef as ModelDefinition, organization)) {
				continue;
			}

			// Starter chat plan can't reach blocked frontier models. Enforce it
			// during auto-selection too, otherwise an "auto" request would skip
			// the pre-routing check above and resolve to a blocked model.
			if (
				isStarterChatPlan &&
				!isChatPlanModelAllowed("starter", modelDef.id)
			) {
				continue;
			}

			// A dynamic route already resolved the target model, so candidates
			// narrow to exactly that model instead of the auto allowlist.
			// free_models_only (including test-mode end-user wallets) still
			// applies: a route resolving to a paid model must not select it.
			if (dynamicRouteSelection) {
				if (modelDef.id !== dynamicRouteSelection.model) {
					continue;
				}
				if (effectiveFreeModelsOnly && !("free" in modelDef && modelDef.free)) {
					continue;
				}
			}
			// A configured list is exhaustive: the audio/documents bypass and the
			// Haiku size heuristic below describe the built-in candidate set only,
			// and applying them would route outside what the organization allowed.
			else if (configuredSmartModels) {
				if (!configuredSmartModels.includes(modelDef.id)) {
					continue;
				}
				if (effectiveFreeModelsOnly && !("free" in modelDef && modelDef.free)) {
					continue;
				}
			}
			// When free_models_only is true, only consider models marked as free
			// Otherwise, only consider hardcoded allowed models
			else if (effectiveFreeModelsOnly) {
				if (!("free" in modelDef && modelDef.free)) {
					continue;
				}
			} else if (
				!eligibleSmartModels.includes(modelDef.id) &&
				!hasAudio &&
				!hasDocuments
			) {
				continue;
			} else if (
				estimatedInputTokens > 10_000 &&
				modelDef.id === "claude-haiku-4-5"
			) {
				// Prefer Sonnet over Haiku for larger prompts once the input crosses 10k tokens
				continue;
			}

			// Retired mappings are gone upstream. Audio/document requests widen
			// the candidate set to the whole catalogue, where a long-deactivated
			// mapping would otherwise win on price.
			const activeMappings = expandAllProviderRegions(
				modelDef.providers as ProviderModelMapping[],
			).filter(
				(mapping) => !(mapping.deactivatedAt && now > mapping.deactivatedAt),
			);
			if (
				activeMappings.length === 0 &&
				!activeCustomModelsByName.has(modelDef.id)
			) {
				continue;
			}

			// Validate IAM rules for this candidate model and filter providers.
			// We must re-evaluate per model because iamAllowedProviders was computed
			// for the "auto" model which only has the "llmgateway" provider.
			const candidateIam = await validateRequestModelAccess({
				apiKey,
				organizationId: project.organizationId,
				providerAccessRestriction: organization.providerAccessRestriction,
				requestedModel: modelDef.id,
				activeModelInfo: modelDef,
				clientIp,
				smartRouting: true,
				iamRules,
			});
			const candidateAllowedProviders = candidateIam.allowedProviders;

			const candidateRateLimitedKeyIds =
				await withModelRateLimitedProviderKeyIds(
					rateLimitedProviderKeyIds,
					providerKeys,
					modelDef.id,
				);
			const { availableProviders, providersWithKeys } =
				getAvailableProvidersForProjectMode(
					project.mode,
					withReasoningPinnedKey(
						providerKeys.filter(
							(key) => !candidateRateLimitedKeyIds.has(key.id),
						),
						modelDef.id,
					).filter((key) =>
						providerKeyAllowsModel(key.allowedModels, modelDef.id),
					),
					activeMappings.map((mapping) => mapping.providerId),
					await managedAvailabilityFor(
						envVariant,
						modelDef.id,
						project.mode === "api-keys"
							? rateLimitedManagedKeyIds
							: await withModelRateLimitedManagedKeyIds(
									rateLimitedManagedKeyIds,
									modelDef.id,
								),
					),
				);

			const candidateProviders = preferConcreteRegionalMappings(
				applyPinnedDefaultRegions(
					project.mode === "credits"
						? filterRegionsByAvailableKeys(
								activeMappings,
								managedRegionAvailability,
							)
						: activeMappings,
					{
						explicitLocks: autoProviderLockedRegions,
						requestedRegion,
					},
				),
			);
			// Check if any of the model's providers are available
			const availableModelProviders = candidateIam.allowed
				? candidateProviders.filter(
						(provider) =>
							availableProviders.includes(provider.providerId) &&
							(!candidateAllowedProviders ||
								candidateAllowedProviders.includes(provider.providerId)) &&
							(!dynamicRouteSelection?.providers ||
								dynamicRouteSelection.providers.includes(provider.providerId)),
					)
				: [];
			const customAvailableProviders = (
				await Promise.all(
					(activeCustomModelsByName.get(modelDef.id) ?? [])
						.filter(customModelHasRoutingPrice)
						.map(async (customModel) => {
							const providerKey = customProviderKeysById.get(
								customModel.providerKeyId,
							);
							if (!providerKey?.name) {
								return undefined;
							}
							if (
								effectiveFreeModelsOnly &&
								[
									customModel.inputPrice,
									customModel.outputPrice,
									customModel.requestPrice,
								]
									.filter((price): price is string => price !== null)
									.some((price) => Number(price) !== 0)
							) {
								return undefined;
							}
							if (
								dynamicRouteSelection?.providers &&
								!dynamicRouteSelection.providers.some((provider) =>
									[
										"custom",
										providerKey.name,
										`custom:${providerKey.name}`,
									].includes(provider),
								)
							) {
								return undefined;
							}

							const mapping: CustomAutoRoutingMapping = {
								...customModelToProviderMapping(customModel),
								customProviderKeyId: providerKey.id,
								customProviderName: providerKey.name,
							};
							const customIam = await validateRequestModelAccess({
								apiKey,
								organizationId: project.organizationId,
								providerAccessRestriction:
									organization.providerAccessRestriction,
								requestedModel: modelDef.id,
								requestedProvider: "custom",
								customProviderName: providerKey.name,
								activeModelInfo: { ...modelDef, providers: [mapping] },
								clientIp,
								smartRouting: true,
								iamRules,
							});
							return customIam.allowed ? mapping : undefined;
						}),
				)
			).filter(
				(provider): provider is CustomAutoRoutingMapping =>
					provider !== undefined,
			);
			const cachedFilteredProviders = isDevPlan
				? availableModelProviders.filter(providerSupportsCachedInput)
				: availableModelProviders;

			// Drop providers that don't meet the org's compliance policy so auto
			// routing picks a compliant provider instead of being blocked later. A
			// model excluded by the policy's model lists loses all its providers.
			const catalogueComplianceFilteredProviders =
				compliancePolicy && !isModelIdCompliant(modelDef.id, compliancePolicy)
					? []
					: applyCompliancePolicy(cachedFilteredProviders, modelDef.id);
			const customComplianceFilteredProviders = compliancePolicy
				? customAvailableProviders.filter((provider) => {
						const providerKey = customProviderKeysById.get(
							provider.customProviderKeyId,
						);
						const context: ComplianceCheckContext = {
							customAttestation: providerKey?.complianceAttestation ?? null,
							customProviderName: provider.customProviderName,
						};
						return (
							isModelIdCompliant(modelDef.id, compliancePolicy, context) &&
							isProviderIdCompliant("custom", compliancePolicy, context)
						);
					})
				: customAvailableProviders;
			const preComplianceProviders = [
				...cachedFilteredProviders,
				...customAvailableProviders,
			];
			const complianceFilteredProviders = [
				...catalogueComplianceFilteredProviders,
				...customComplianceFilteredProviders,
			];
			if (preComplianceProviders.length > 0) {
				anyPreComplianceCandidate = true;
				if (complianceFilteredProviders.length > 0) {
					anyPostComplianceCandidate = true;
				} else if (
					compliancePolicy &&
					isModelIdCompliant(modelDef.id, compliancePolicy)
				) {
					autoOwnKeyBlockReason ??= ownKeyBlockReason(
						cachedFilteredProviders,
						compliancePolicy,
						{
							...complianceContext,
							ownKeyProviders: ownKeyProvidersFor(modelDef.id),
						},
					);
				}
			}
			// Filter by context size requirement, reasoning capability, and deprecation status
			const filteredOutForModel: FilteredProvider[] = [];
			recordProviderAccessRestrictionDrops(
				modelDef.id,
				candidateProviders.filter((provider) =>
					availableProviders.includes(provider.providerId),
				),
				filteredOutForModel,
			);
			const compliantProviders = new Set(complianceFilteredProviders);
			for (const provider of preComplianceProviders) {
				if (!compliantProviders.has(provider)) {
					recordFilteredProvider(filteredOutForModel, provider.providerId, [
						exclusionReason("compliance"),
						...(compliancePolicy
							? getComplianceFailureReasons(
									provider.providerId,
									modelDef.id,
									compliancePolicy,
									isCustomAutoRoutingMapping(provider)
										? {
												customAttestation:
													customProviderKeysById.get(
														provider.customProviderKeyId,
													)?.complianceAttestation ?? null,
												customProviderName: provider.customProviderName,
											}
										: complianceContextFor(provider, modelDef.id),
								).map((failure) =>
									exclusionReason(complianceExclusionReason(failure)),
								)
							: []),
					]);
				}
			}
			const suitableProviders = complianceFilteredProviders.filter(
				(provider) => {
					// Skip deprecated provider mappings
					if (provider.deprecatedAt && now > provider.deprecatedAt!) {
						recordFilteredProvider(filteredOutForModel, provider.providerId, [
							exclusionReason("deprecated"),
						]);
						return false;
					}

					// Use the provider's context size, defaulting to a reasonable value if not specified
					const modelContextSize = provider.contextSize ?? 8192;
					if (modelContextSize < requiredContextSize) {
						recordFilteredProvider(filteredOutForModel, provider.providerId, [
							exclusionReason("context_size"),
						]);
						return false;
					}

					const reasons = getProviderFilterReasons(provider, autoFilterOpts);
					if (reasons.length > 0) {
						recordFilteredProvider(
							filteredOutForModel,
							provider.providerId,
							reasons,
						);
						return false;
					}

					if (!withinMaxPrice(provider, modelDef.id)) {
						excludedByPrice = true;
						recordFilteredProvider(filteredOutForModel, provider.providerId, [
							exclusionReason("max_price"),
						]);
						return false;
					}

					return true;
				},
			);
			// A dynamic route has already fixed the model, so treat its providers like
			// pinned-model candidates: prefer mappings that honour tool_choice, but keep
			// the downgrade-to-auto fallback when none do.
			const effortSuitableProviders = preferDeclaredReasoningEffortProviders(
				suitableProviders,
				autoFilterOpts,
				filteredOutForModel,
			);
			const toolChoiceSuitableProviders = dynamicRouteSelection
				? preferToolChoiceCapableProviders(
						effortSuitableProviders,
						autoFilterOpts,
						filteredOutForModel,
					)
				: effortSuitableProviders;
			effortDemotedByModel.set(
				modelDef.id,
				suitableProviders.filter(
					(provider) =>
						provider.providerId !== "custom" &&
						!effortSuitableProviders.includes(provider),
				),
			);
			const deduplicatedSuitableProviders =
				await keepCheapestCustomRoutingMapping(
					dropLowUptimeCustomProviders(
						toolChoiceSuitableProviders,
						modelDef.id,
						customLowUptimeThreshold,
						filteredOutForModel,
					),
					modelDef.id,
					project.organizationId,
					providerDiscountResolver,
				);
			// Remove exhausted routes before ranking models or preferring BYOK.
			let rateLimitEligibleProviders = deduplicatedSuitableProviders;
			if (rateLimitEligibleProviders.length > 0) {
				const pin = await createSessionStore(modelDef.id)?.get();
				const { enforcedLimits, sessionExemptible } =
					await filterRateLimitedProviders(
						project.organizationId,
						rateLimitEligibleProviders.map((provider) => ({
							providerId: provider.providerId,
							model: modelDef.id,
						})),
					);
				rateLimitEligibleProviders = rateLimitEligibleProviders.filter(
					(provider) => {
						const limit = enforcedLimits.get(provider.providerId);
						if (
							!limit ||
							(provider.providerId === pin?.providerId &&
								sessionExemptible.has(provider.providerId))
						) {
							return true;
						}
						blockedAutoRateLimit ??= limit;
						recordFilteredProvider(filteredOutForModel, provider.providerId, [
							exclusionReason("rate_limited"),
						]);
						return false;
					},
				);
			}
			const inPlaceToolProviders = preferInPlaceToolProviders(
				rateLimitEligibleProviders,
				autoFilterOpts,
				filteredOutForModel,
			);
			if (inPlaceToolProviders !== rateLimitEligibleProviders) {
				effortDemotedByModel.set(
					modelDef.id,
					preferInPlaceToolProviders(
						[
							...inPlaceToolProviders,
							...(effortDemotedByModel.get(modelDef.id) ?? []),
						],
						autoFilterOpts,
					).filter((provider) => !inPlaceToolProviders.includes(provider)),
				);
			}
			const preferredSuitableProviders = preferProvidersWithKeys(
				project.mode,
				inPlaceToolProviders,
				providersWithKeys,
			);

			if (preferredSuitableProviders.length > 0) {
				// Rank the model by its cheapest suitable provider, then defer the
				// pick to the selection step below so a classifier can see every
				// candidate rather than only the running cheapest.
				let modelPrice = Number.MAX_VALUE;
				let cheapestProvider: ProviderModelMapping | undefined;
				for (const provider of preferredSuitableProviders) {
					const { price } = await getDiscountedProviderSelectionPrice(
						provider,
						modelDef.id,
						{
							organizationId: project.organizationId,
							providerDiscountResolver,
						},
					);
					if (price.toNumber() < modelPrice) {
						modelPrice = price.toNumber();
						cheapestProvider = provider;
					}
				}
				if (cheapestProvider) {
					// Audio/document requests widen the candidate set to every
					// capable model; the baseline stays within the routing list.
					if (
						!dynamicRouteSelection &&
						eligibleSmartModels.includes(modelDef.id)
					) {
						routingBaselineCandidates.push(
							...prefetchRoutingBaselineDiscounts(
								[
									{
										modelId: modelDef.id,
										providerId: cheapestProvider.providerId,
										region: cheapestProvider.region,
									},
								],
								project.organizationId,
							),
						);
					}
					smartRoutingCandidates.push({
						modelId: modelDef.id,
						modelDef,
						providers: preferredSuitableProviders,
						filteredOut: filteredOutForModel,
						price: modelPrice,
					});
				}
			}
		}

		if (smartRoutingCandidates.length === 0 && blockedAutoRateLimit) {
			await rejectProviderRateLimit(blockedAutoRateLimit);
		}

		// A sticky session keeps its model and effort across turns, and only
		// re-evaluates them between turns once the provider's cache expired or
		// a periodic work scan is due.
		smartRoutingSessionStore =
			configuredSmartModels &&
			smartRoutingClassifier === "jev" &&
			sessionStickyEnabled &&
			sessionId
				? createSmartRoutingSessionStore(
						project.organizationId,
						project.id,
						sessionId,
						routingCfg.session.ttlSeconds,
					)
				: undefined;
		// Among the models too, one that adds tools in place wins over the others.
		const inPlaceToolCandidates = loadsTools
			? smartRoutingCandidates.filter((candidate) =>
					candidate.providers.every((provider) =>
						mappingAddsToolsInPlace(provider, routesGoogleInteractions),
					),
				)
			: [];
		const smartRoutingSelection = await selectSmartRoutingModel({
			candidates:
				inPlaceToolCandidates.length > 0
					? inPlaceToolCandidates
					: smartRoutingCandidates,
			configuredModels: configuredSmartModels,
			classifier: smartRoutingClassifier,
			fallbackModel: configuredSmartModels
				? smartRoutingConfig?.fallbackModel
				: undefined,
			callerEffort: reasoning_effort !== undefined,
			// The classifier sends prompt text to TypeSafe, so an org whose
			// compliance policy disallows that provider must not have its prompts
			// sent there — same fail-closed rule as the model-backed content
			// filter below. Routing then falls back to the cheapest candidate.
			// EU mode never sends prompts to it (it runs outside the EU).
			classifierAllowed:
				!isEuGatewayMode() &&
				(!compliancePolicy ||
					isProviderIdCompliant("typesafe", compliancePolicy)),
			// The classifier is billed as credits before the credit check below
			// runs, so an empty balance must never reach it: otherwise every
			// rejected request still costs money and drives the balance negative.
			classifierBillable:
				getAvailableCredits(organization).totalAvailableCredits > 0,
			sessionStore: smartRoutingSessionStore,
			messages: (messages ?? []) as BaseMessage[],
			toolNames: (tools ?? [])
				.map((tool) =>
					tool.type === "function" ? tool.function?.name : undefined,
				)
				.filter((name): name is string => Boolean(name)),
			hasImages,
			estimatedInputTokens,
			context: {
				requestId,
				project,
				apiKey,
				retentionLevel,
				requestedModel,
				source,
				userAgent,
				apiOrigin,
			},
			requestSignal: c.req.raw.signal,
		});
		if (smartRoutingSelection) {
			const { candidate, classification, decision, effort } =
				smartRoutingSelection;
			selectedModel = {
				...candidate.modelDef,
				providers: candidate.providers,
			};
			selectedProviders = candidate.providers;
			selectedFilteredProviders = candidate.filteredOut;
			smartRoutingClassification = classification;
			smartRoutingDecision = decision;
			smartRoutingEffort = effort;
		}

		let providerAgnosticSelectedProviders = selectedProviders;

		// If we found a suitable model, use the cheapest provider from it
		if (selectedModel && selectedProviders.length > 0) {
			// Fetch uptime/latency metrics from last 5 minutes for provider selection
			const metricsCombinations = selectedProviders.map((p) => ({
				modelId: selectedModel.id,
				providerId: p.providerId,
				region: p.region,
			}));
			const metricsMap = await getProviderMetricsForRouting(
				metricsCombinations,
				routingCfg,
				{
					projectId: project.id,
					promptTokens: routingPromptTokens,
					session: sessionStickyEnabled,
				},
				service_tier,
			);
			applyCustomProviderUptime(
				metricsMap,
				selectedModel.id,
				selectedProviders,
			);
			providerAgnosticSelectedProviders =
				await collapseProvidersToBestRegionPerProvider(
					selectedProviders,
					selectedModel,
					{
						metricsMap,
						preferredRoutes: performanceRoutes(metricsMap),
						providerOrder: dynamicRouteSelection?.providers,
						isStreaming: stream,
						promptTokens: routingPromptTokens,
						session: sessionStickyEnabled,
						routingConfig: routingCfg,
						organizationId: project.organizationId,
					},
				);

			const cheapestResult = await getCheapestFromAvailableProviders(
				providerAgnosticSelectedProviders,
				selectedModel,
				{
					metricsMap,
					preferredRoutes: performanceRoutes(metricsMap),
					isStreaming: stream,
					promptTokens: routingPromptTokens,
					sessionProviderStore: createSessionStore(selectedModel.id),
					providerOrder: dynamicRouteSelection?.providers,
					routingConfig: routingCfg,
					organizationId: project.organizationId,
					providerDiscountResolver,
					providerRoutingScoreMultiplierResolver,
				},
			);

			if (cheapestResult) {
				usedProvider = cheapestResult.provider.providerId;
				usedInternalModel = selectedModel.id;
				usedExternalId = cheapestResult.provider.externalId;
				usedRegion = cheapestResult.provider.region;
				applySelectedCustomProvider(
					cheapestResult.provider,
					customProviderKeysById,
				);
				routingMetadata = {
					...cheapestResult.metadata,
					...getNoFallbackRoutingMetadata(noFallback, xNoFallbackHeaderSet),
					...filteredProvidersMetadata(selectedFilteredProviders),
				};
				await appendDemotedProviderScores(
					routingMetadata,
					effortDemotedByModel.get(selectedModel.id) ?? [],
					selectedModel.id,
					false,
				);
			} else {
				// Fallback to first available provider if price comparison fails
				usedProvider = selectedProviders[0].providerId;
				usedInternalModel = selectedModel.id;
				usedExternalId = selectedProviders[0].externalId;
				applySelectedCustomProvider(
					selectedProviders[0],
					customProviderKeysById,
				);
			}

			if (usedProvider === "custom") {
				providerAgnosticSelectedProviders =
					providerAgnosticSelectedProviders.filter(
						(provider) =>
							provider.providerId !== "custom" ||
							(isCustomAutoRoutingMapping(provider) &&
								provider.customProviderName === customProviderName),
					);
			} else {
				providerAgnosticSelectedProviders =
					providerAgnosticSelectedProviders.filter(
						(provider) => provider.providerId !== "custom",
					);
			}
		} else {
			// Before the rejections below: a retired model stays unavailable
			// whatever the caller changes in the request.
			const configuredTargets = dynamicRouteSelection
				? [dynamicRouteSelection.model]
				: configuredSmartModels;
			if (configuredTargets?.every((id) => retiredModelIds.has(id))) {
				const retired = deactivatedModelError(
					configuredTargets[0],
					configuredTargets[0],
				);
				await logGatewayRejection({
					message: retired.message,
					statusCode: 410,
					statusText: "Gone",
					cause: "model_deactivated",
				});
				throw retired;
			}
			// Compliance removed every otherwise-available candidate: fail closed
			// with the policy 403 + security event rather than the generic errors or
			// the hardcoded fallback below.
			if (
				compliancePolicy &&
				anyPreComplianceCandidate &&
				!anyPostComplianceCandidate
			) {
				await logComplianceBlock(project.organizationId, {
					apiKeyId: apiKey.id,
					model: requestedModel,
				});
				throw new HTTPException(403, {
					message: complianceBlockMessage(modelInfo.id, autoOwnKeyBlockReason),
				});
			}
			if (anthropicSafeguards) {
				await rejectUnsupportedSafeguards();
			}
			if (max_price) {
				await rejectRoute(
					excludedByPrice
						? maxPriceRejection
						: {
								message:
									"No available provider could be found for auto routing.",
								statusCode: 400,
								statusText: "Bad Request",
								cause: "no_available_provider",
							},
				);
			}
			// A dynamic route must never silently fall back to the hardcoded
			// default model — fail with the route's resolved target instead.
			if (dynamicRouteSelection) {
				throw new HTTPException(400, {
					message: effectiveFreeModelsOnly
						? `Dynamic route "${dynamicRouteSelection.name}" resolved to model "${dynamicRouteSelection.model}" which is not available with free_models_only`
						: `Dynamic route "${dynamicRouteSelection.name}" resolved to model "${dynamicRouteSelection.model}" but no matching provider is currently available for this request`,
				});
			}
			// A configured candidate list is exhaustive: falling back to the
			// built-in default would route to a model the organization did not
			// allow, so fail instead.
			if (configuredSmartModels) {
				throw new HTTPException(400, {
					message: effectiveFreeModelsOnly
						? "None of the configured smart-routing models are free. Remove free_models_only or use a specific model."
						: "None of the configured smart-routing models are available for this request",
				});
			}
			if (effectiveFreeModelsOnly) {
				// If free_models_only is true but no suitable model found, return error
				throw new HTTPException(400, {
					message:
						"No free models are available for auto routing. Remove free_models_only parameter or use a specific model.",
				});
			} else if (no_reasoning) {
				// If no_reasoning is true but no suitable model found, return error
				throw new HTTPException(400, {
					message:
						"No non-reasoning models are available for auto routing. Remove no_reasoning parameter or use a specific model.",
				});
			}
			// Default fallback if no suitable model is found - use cheapest allowed model
			usedInternalModel = "claude-haiku-4-5";
			usedExternalId = "claude-haiku-4-5";
			usedProvider = "anthropic";
		}
		// Update modelInfo to the selected model so retry/fallback logic can find
		// alternative providers. Without this, modelInfo still points to the "auto"
		// model definition which only has "llmgateway" as a provider, preventing retries.
		if (selectedModel) {
			modelInfo = {
				...selectedModel,
				// Effort-demoted mappings stay reachable as last-resort retry targets.
				providers: [
					...providerAgnosticSelectedProviders,
					...(effortDemotedByModel.get(selectedModel.id) ?? []),
				],
			};
		} else {
			// Fallback case: look up the default model definition
			const fallbackModelDef = models.find((m) => m.id === "claude-haiku-4-5");
			if (fallbackModelDef) {
				modelInfo = {
					...fallbackModelDef,
					providers: fallbackModelDef.providers,
				};
			}
		}
		// Clear requestedProvider so retry/fallback logic knows this was auto-routed
		requestedProvider = undefined;

		// Re-validate IAM against the resolved model so deny_providers /
		// allow_providers rules are enforced for retries and the single-provider
		// shortcut.  The original iamAllowedProviders was computed for the "auto"
		// model (which only has the "llmgateway" provider) and is not meaningful
		// for the resolved model.
		const resolvedIamValidation = await validateRequestModelAccess({
			apiKey,
			organizationId: project.organizationId,
			providerAccessRestriction: organization.providerAccessRestriction,
			requestedModel: modelInfo.id,
			requestedProvider: usedProvider === "custom" ? "custom" : undefined,
			customProviderName:
				usedProvider === "custom" ? customProviderName : undefined,
			activeModelInfo: modelInfo,
			clientIp,
			smartRouting: true,
			iamRules,
		});
		if (!resolvedIamValidation.allowed) {
			throwIamException(resolvedIamValidation.reason ?? "Model access denied");
		}
		const allowedProviders = resolvedIamValidation.allowedProviders;
		// The no-candidate fallback above pins its provider without consulting
		// the staff-managed restriction. Only an org with a restriction set can
		// be refused here; every other org keeps the existing behavior.
		if (organization.providerAccessRestriction && usedProvider !== "custom") {
			const restricted = evaluateProviderAccessRestriction(
				organization.providerAccessRestriction,
				modelInfo,
				usedProvider,
			);
			if (!restricted.allowed) {
				throwIamException(restricted.reason ?? "Model access denied");
			}
		}
		iamFilteredModelProviders = allowedProviders
			? modelInfo.providers.filter((p) =>
					allowedProviders.includes(p.providerId),
				)
			: modelInfo.providers;
		expandedIamFilteredModelProviders = allowedProviders
			? expandAllProviderRegions(modelInfo.providers).filter((p) =>
					allowedProviders.includes(p.providerId),
				)
			: expandAllProviderRegions(modelInfo.providers);
		if (isDevPlan) {
			const cachedInputProviders = iamFilteredModelProviders.filter(
				providerSupportsCachedInput,
			);
			recordPreRoutingDrops(
				iamFilteredModelProviders,
				cachedInputProviders,
				CODING_PLAN_CACHED_INPUT_FILTER_REASON,
				"coding_plan_cache",
			);
			iamFilteredModelProviders = cachedInputProviders;
			expandedIamFilteredModelProviders =
				expandedIamFilteredModelProviders.filter(providerSupportsCachedInput);
		}
		await enforceCompliancePolicy();
		await enforceServiceTierKeyEligibility();
		await enforceAnthropicSafeguards();
	} else if (
		(usedProvider === "llmgateway" && usedInternalModel === "custom") ||
		usedInternalModel === "custom"
	) {
		usedProvider = "llmgateway";
		usedInternalModel = "custom";
		usedExternalId = "custom";
	}

	// Price ceiling: drop routes whose catalogue token rates are unknown,
	// variable or above max_price before any provider is chosen, so routing,
	// session pins and retries only see affordable routes.
	let uncappedExpandedProviders: ProviderModelMapping[] | undefined;
	if (max_price && usedInternalModel !== "custom") {
		uncappedExpandedProviders = expandedIamFilteredModelProviders;
		const affordable = (mappings: ProviderModelMapping[]) =>
			mappings.filter((mapping) => withinMaxPrice(mapping, modelInfo.id));
		const affordableRegions = affordable(expandedIamFilteredModelProviders);
		// A provider stays eligible when one of its concrete regions fits, even if
		// its default rates do not; region selection and the final route check
		// only ever dispatch to an affordable region.
		const capped = iamFilteredModelProviders.filter(
			(mapping) =>
				withinMaxPrice(mapping, modelInfo.id) ||
				affordableRegions.some(
					(region) => region.providerId === mapping.providerId,
				),
		);
		recordPreRoutingDrops(
			iamFilteredModelProviders,
			capped,
			"token price unknown, variable or above max_price",
			"max_price",
		);
		iamFilteredModelProviders = capped;
		expandedIamFilteredModelProviders = affordableRegions;
		allModelProviders = affordable(allModelProviders);
		if (
			!expandedIamFilteredModelProviders.length ||
			(requestedProvider &&
				requestedProvider !== "llmgateway" &&
				!expandedIamFilteredModelProviders.some(
					(mapping) =>
						mapping.providerId === requestedProvider &&
						(!requestedRegion || mapping.region === requestedRegion),
				))
		) {
			await rejectRoute(maxPriceRejection);
		}
	}

	// Wall for sandbox wallets: a test-mode end-user wallet may only spend on free
	// models. Auto routing already filtered to free models above; this rejects an
	// explicitly-requested (or custom) paid model with a pointer to the auto route.
	assertTestWalletModelAllowed(endUserWallet, modelInfo);

	const existingSessionProvider = modelChain?.fallback
		? undefined
		: (await createSessionStore(modelInfo.id)?.get())?.providerId;

	// Peek the requested provider's caps before region selection below, which
	// pins the session: read afterwards, a brand-new session would look already
	// pinned and slip past a soft limit.
	const requestedProviderRateLimitPeek =
		usedProvider &&
		requestedProvider &&
		requestedProvider !== "llmgateway" &&
		requestedProvider !== "custom"
			? await peekProviderRateLimit(
					project.organizationId,
					usedProvider,
					modelInfo.id,
				)
			: undefined;

	// When a specific provider is requested and it has multiple mappings (for example,
	// regional variants), pick the best eligible mapping up front so the request and
	// any low-uptime fallback logic operate on the concrete provider-region pair.
	if (
		usedProvider &&
		usedProvider !== "llmgateway" &&
		usedProvider !== "custom"
	) {
		// Under max_price only affordable regions of the pinned provider remain.
		const allSameProviderMappings = (
			max_price ? expandedIamFilteredModelProviders : modelInfo.providers
		).filter((p) => p.providerId === usedProvider);
		let sameProviderMappings = isDevPlan
			? allSameProviderMappings.filter(providerSupportsCachedInput)
			: allSameProviderMappings;
		if (isDevPlan && sameProviderMappings.length === 0) {
			throw new HTTPException(403, {
				message: `Provider ${usedProvider} does not offer cached input pricing for model ${modelInfo.id}. Coding plans require providers with prompt caching support; choose another provider.`,
			});
		}
		if (hasAudio) {
			sameProviderMappings = sameProviderMappings.filter(
				(p) =>
					p.audio === true &&
					(audioFormats.length === 0 ||
						audioFormats.every((fmt) =>
							googleProviderSupportsAudioFormat(p.providerId, fmt),
						)),
			);
			if (sameProviderMappings.length === 0) {
				throw new HTTPException(400, {
					message: `Provider ${usedProvider} does not support audio input for model ${modelInfo.id}.`,
				});
			}
		}
		if (hasDocuments) {
			sameProviderMappings = sameProviderMappings.filter(
				(p) => p.document === true,
			);
			if (sameProviderMappings.length === 0) {
				throw new HTTPException(400, {
					message: `Provider ${usedProvider} does not support document input for model ${modelInfo.id}.`,
				});
			}
		}
		// A routable root (an Airside listing's default deployment) stays a
		// candidate next to its regional variants; only synthetic roots are
		// dropped in favor of concrete regions.
		const sameProviderRoutingMappings = sameProviderMappings.some(
			(p) => p.region,
		)
			? sameProviderMappings.filter((p) => p.region || p.routableRoot === true)
			: sameProviderMappings;

		if (
			sameProviderMappings.length > 1 ||
			(max_price && sameProviderMappings.some((p) => p.region))
		) {
			let lockedRegion = usedRegion;

			if (
				!lockedRegion &&
				(project.mode === "api-keys" || project.mode === "hybrid")
			) {
				const providerKey = await findProviderKey(
					project.organizationId,
					usedProvider,
					modelInfo.id || usedInternalModel,
					undefined,
					buildByokKeyFilter(modelInfo.id || usedInternalModel),
					undefined,
					modelInfo.id || usedInternalModel,
				);
				lockedRegion = providerKey
					? resolveExplicitRegionFromProviderKey(providerKey)
					: undefined;
			}

			const providerLockedRegions = lockedRegion
				? new Map([[usedProvider, lockedRegion]])
				: undefined;
			if (
				isDevPlan &&
				lockedRegion &&
				!sameProviderMappings.some((p) => p.region === lockedRegion)
			) {
				throw new HTTPException(403, {
					message: `Region '${lockedRegion}' for provider ${usedProvider} does not offer cached input pricing for model ${modelInfo.id}. Coding plans require providers with prompt caching support; choose another region.`,
				});
			}
			const eligibleMappings = filterEligibleModelProviders(
				sameProviderRoutingMappings,
				{
					allProviderVariants: modelInfo.providers,
					providerLockedRegions,
					webSearchTool,
					responseFormatType: response_format?.type,
					hasImages,
					inputImageCount,
					hasAudio,
					audioFormats,
					hasDocuments,
					hasAssistantPrefill,
					loadsTools,
					googleInteractions: routesGoogleInteractions,
					toolChoice: tool_choice,
					maxTokens: max_tokens,
					reasoningEffort: reasoning_effort,
					reasoningPinnedProvider: reasoningPin?.provider,
					n,
					stream,
				},
			);

			if (eligibleMappings.length > 0) {
				let selectedMapping = eligibleMappings[0];

				if (eligibleMappings.length > 1) {
					const metricsCombinations = eligibleMappings.map((provider) => ({
						modelId: modelInfo.id,
						providerId: provider.providerId,
						region: provider.region,
					}));
					const metricsMap = await getProviderMetricsForRouting(
						metricsCombinations,
						routingCfg,
						{
							projectId: project.id,
							promptTokens: routingPromptTokens,
							session: sessionStickyEnabled,
						},
						service_tier,
					);
					const bestRegionResult = await getCheapestFromAvailableProviders(
						eligibleMappings,
						modelInfo as ModelDefinition & {
							id: string;
							output?: string[];
						},
						{
							metricsMap,
							preferredRoutes: performanceRoutes(metricsMap),
							isStreaming: stream,
							promptTokens: routingPromptTokens,
							sessionProviderStore: createSessionStore(modelInfo.id),
							routingConfig: routingCfg,
							organizationId: project.organizationId,
							providerDiscountResolver,
							providerRoutingScoreMultiplierResolver,
						},
					);

					selectedMapping = bestRegionResult?.provider ?? eligibleMappings[0];
				}

				usedInternalModel = modelInfo.id;
				usedExternalId = selectedMapping.externalId;
				usedRegion = selectedMapping.region;
			}
		} else if (sameProviderMappings.length === 1) {
			usedInternalModel = modelInfo.id;
			usedExternalId = sameProviderMappings[0].externalId;
			usedRegion ??= (sameProviderMappings[0] as ProviderModelMapping).region;
		}

		if (
			!usedRegion &&
			// Only force a region when every candidate is regional — a selected
			// region-less routable root legitimately serves without one.
			!sameProviderRoutingMappings.some(
				(p) => !(p as ProviderModelMapping).region,
			)
		) {
			const firstRegionalMatch = sameProviderRoutingMappings.find(
				(p) => (p as ProviderModelMapping).region,
			) as ProviderModelMapping | undefined;
			if (firstRegionalMatch) {
				usedRegion = firstRegionalMatch.region;
				usedInternalModel = modelInfo.id;
				usedExternalId = firstRegionalMatch.externalId;
			}
		}
	}

	const contentFilterMode = getContentFilterMode();
	const contentFilterMethod = getContentFilterMethod();
	// A follow-up round of gateway-run search repeats the conversation the first
	// round already filtered, plus web results the caller never wrote.
	const shouldApplyGatewayContentFilter =
		contentFilterMode !== "disabled" &&
		!organization.contentFilterExempt &&
		shouldApplyContentFilterToModel(requestedModel) &&
		!webSearchLoopRound?.followUp;
	const keywordContentFilterMatch =
		shouldApplyGatewayContentFilter && contentFilterMethod === "keywords"
			? checkContentFilter(messages as BaseMessage[])
			: null;
	// A model-backed content filter sends prompts to its classifier's provider.
	// When the org's compliance policy disallows that provider, skip it so prompt
	// data never reaches a non-compliant one (fail closed on the data guarantee).
	const contentFilterClassifierAllowed = (
		classifier: ContentFilterClassifier,
	) => isContentFilterClassifierCompliant(classifier, compliancePolicy);
	// Text-only classifiers delegate image parts to OpenAI moderation, which is
	// only permitted when OpenAI itself is compliant for this organization.
	const openAiContentFilterAllowed = contentFilterClassifierAllowed("openai");
	const contentFilterContext = {
		requestId,
		organizationId: project.organizationId,
		projectId: project.id,
		apiKeyId: apiKey.id,
		childSafetyCounted: modelChain?.childSafetyCounted,
	};
	// Image safety screens the images before any classifier or the provider
	// sees them. A blocking scan is awaited here; otherwise it runs in the
	// background and only keeps flagged images from the classifiers.
	// Only a request with images reads the settings here, so a text-only one
	// keeps its early exits.
	// An edit's markup image goes to the provider too; screen it with them.
	const imageSafetyMessages: BaseMessage[] = image_config?.markup
		? [
				...(messages as BaseMessage[]),
				{
					role: "user",
					content: [
						{
							type: "image_url",
							image_url: { url: image_config.markup.image_url },
						},
					],
				},
			]
		: (messages as BaseMessage[]);
	const requestHasImages = listRequestImages(imageSafetyMessages).length > 0;
	const imageSafetySettings = requestHasImages
		? await getContentFilterSettings()
		: null;
	const imageSafetyActive =
		imageSafetySettings !== null &&
		isImageSafetyActive(imageSafetySettings, organization);
	const imageSafetyScan =
		webSearchLoopRound?.followUp || !imageSafetySettings
			? null
			: startImageSafetyScan({
					messages: imageSafetyMessages,
					settings: imageSafetySettings,
					organization,
					context: contentFilterContext,
					origin: {
						endpoint: "chat",
						model: usedInternalModel,
						zeroDataRetention: zeroDataRetentionEnabled,
					},
					provider: usedProvider,
					signal: c.req.raw.signal,
				});
	// Hashes only, recorded in the background; nothing checks them.
	if (!webSearchLoopRound?.followUp) {
		recordImageHashes({
			messages: imageSafetyMessages,
			direction: "input",
			endpoint: "chat",
			settings: imageSafetySettings,
			organization,
			context: contentFilterContext,
			zeroDataRetention: zeroDataRetentionEnabled,
		});
	}
	// Videos (base64 `file` parts) have their own switches.
	const requestVideos = listRequestVideos(messages as BaseMessage[]);
	const videoSafetySettings =
		requestVideos.length > 0
			? (imageSafetySettings ?? (await getContentFilterSettings()))
			: null;
	if (!webSearchLoopRound?.followUp) {
		recordVideoHashes({
			videos: requestVideos,
			direction: "input",
			endpoint: "chat",
			settings: videoSafetySettings,
			organization,
			context: contentFilterContext,
			zeroDataRetention: zeroDataRetentionEnabled,
		});
	}
	const videoSafetyScan =
		webSearchLoopRound?.followUp || !videoSafetySettings
			? null
			: startVideoSafetyScan({
					videos: requestVideos,
					preserveMessages: messages as BaseMessage[],
					settings: videoSafetySettings,
					organization,
					context: contentFilterContext,
					origin: {
						endpoint: "chat",
						model: usedInternalModel,
						zeroDataRetention: zeroDataRetentionEnabled,
					},
					provider: usedProvider,
					signal: c.req.raw.signal,
				});
	const [imageSafety, videoSafety] = await Promise.all([
		imageSafetyScan?.blocking ? imageSafetyScan.outcome : null,
		videoSafetyScan?.blocking ? videoSafetyScan.outcome : null,
	]);
	// A block from either scan wins over the other's failure.
	const mediaSafetyBlocked =
		imageSafety?.action === "blocked" || videoSafety?.action === "blocked";
	if (videoSafety?.action === "failed_closed" && !mediaSafetyBlocked) {
		const message =
			"Video screening is temporarily unavailable. Please retry shortly.";
		await logGatewayRejection({
			message,
			statusCode: 503,
			statusText: "Service Unavailable",
			cause: "video_safety_unavailable",
			responseText: JSON.stringify({ message }),
			redactImages: true,
		});
		throw new HTTPException(503, { message });
	}
	if (imageSafety?.action === "failed_closed" && !mediaSafetyBlocked) {
		const message =
			"Image screening is temporarily unavailable. Please retry shortly.";
		await logGatewayRejection({
			message,
			statusCode: 503,
			statusText: "Service Unavailable",
			cause: "image_safety_unavailable",
			responseText: JSON.stringify({ message }),
			// The images could not be screened: they stay out of the log.
			redactImages: true,
		});
		throw new HTTPException(503, { message });
	}
	const imageSafetyBlocked = mediaSafetyBlocked;
	// A scan-only verdict can still be pending (or flagged) when a later
	// rejection is logged, so those logs never keep the images either.
	redactRejectedImages =
		imageSafetyBlocked ||
		(imageSafetyScan !== null && !imageSafetyScan.blocking);
	// A follow-up search round repeats the images the first round screened;
	// they do not go to OpenAI moderation a second time.
	const imagesCleared =
		webSearchLoopRound?.followUp && imageSafetyActive
			? async () => false
			: imageSafetyScan?.imagesCleared;
	// One moderation call per image, whichever filter or check reads it. Only an
	// image the env filter failed on goes out again.
	const imageModeration = createOpenAIImageModeration();
	const envFilterClassifier: ContentFilterClassifier | null =
		contentFilterMethod === "keywords" ? null : contentFilterMethod;
	const envContentFilterResult: ContentFilterCheckResult | null =
		!imageSafetyBlocked &&
		shouldApplyGatewayContentFilter &&
		envFilterClassifier !== null &&
		contentFilterClassifierAllowed(envFilterClassifier)
			? await runContentFilterClassifier(
					envFilterClassifier,
					messages as BaseMessage[],
					contentFilterContext,
					c.req.raw.signal,
					// The env filter has always read the whole conversation.
					{
						imagesAllowed: openAiContentFilterAllowed,
						openaiScope: "full",
						imagesCleared,
						imageModeration,
					},
				)
			: null;
	const contentFilterMatched =
		keywordContentFilterMatch !== null ||
		envContentFilterResult?.flagged === true;
	const shouldRerouteContentFilter =
		contentFilterMode === "enabled" && contentFilterMatched;
	let contentFilterRoutingExcludedProviders: ProviderModelMapping[] = [];
	let contentFilterRoutingApplied = false;

	// Check provider RPM caps for specifically requested providers
	// If rate-limited, route to an alternative (or 429 if no-fallback)
	if (usedProvider && requestedProvider && requestedProviderRateLimitPeek) {
		const baseModelId = (modelInfo as ModelDefinition).id;
		const rateLimitPeek = requestedProviderRateLimitPeek;

		if (
			rateLimitPeek.rateLimited &&
			!getProviderRateLimitBypassReason(
				rateLimitPeek,
				providerRateLimitExemption(usedProvider),
			)
		) {
			if (noFallback) {
				await rejectProviderRateLimit(rateLimitPeek);
			}

			// Attempt to re-route to alternative providers (same pattern as low-uptime fallback)
			const providerIds = modelInfo.providers
				.filter(
					(p) => !(p.providerId === usedProvider && p.region === usedRegion),
				)
				.map((p) => p.providerId);

			if (providerIds.length > 0) {
				const providerKeys = await findProviderKeysByProviders(
					project.organizationId,
					providerIds,
				);
				const { availableProviders, providersWithKeys } =
					getAvailableProvidersForProjectMode(
						project.mode,
						withReasoningPinnedKey(
							await excludeRateLimitedProviderKeys(
								providerKeys,
								providerKeyRateLimitExemption,
								baseModelId,
							),
							baseModelId,
						).filter((key) =>
							providerKeyAllowsModel(key.allowedModels, baseModelId),
						),
						providerIds,
						await managedAvailabilityFor(
							envVariant,
							baseModelId,
							undefined,
							providerKeyRateLimitExemption,
						),
					);

				const rateLimitContextTierMinSize = getContextTierMinSize(
					baseModelId,
					modelInfo.providers,
				);
				const availableModelProviders = preferConcreteRegionalMappings(
					applyPinnedDefaultRegions(iamFilteredModelProviders, {
						explicitLocks: buildProviderLockedRegions(providerKeys),
						requestedRegion,
					}),
				).filter((provider) => {
					if (!availableProviders.includes(provider.providerId)) {
						return false;
					}
					if (
						provider.providerId === usedProvider &&
						provider.region === usedRegion
					) {
						return false;
					}
					if (
						rateLimitContextTierMinSize !== undefined &&
						provider.contextSize !== undefined &&
						provider.contextSize < rateLimitContextTierMinSize
					) {
						return false;
					}
					if (webSearchTool && !supportsWebSearch(provider)) {
						return false;
					}
					// Same rule the routing filter applies: search-on-demand-only
					// mappings are not fallback candidates unless the caller forced.
					if (
						webSearchTool &&
						!webSearchTool.forced &&
						(provider as ProviderModelMapping).webSearchForcedOnly === true
					) {
						return false;
					}
					if (
						response_format?.type === "json_object" &&
						provider.jsonOutput !== true
					) {
						return false;
					}
					if (
						response_format?.type === "json_schema" &&
						provider.jsonOutputSchema !== true
					) {
						return false;
					}
					if (hasImages && provider.vision !== true) {
						return false;
					}
					const maxChatInputImages = (provider as ProviderModelMapping)
						.maxChatInputImages;
					if (
						maxChatInputImages !== undefined &&
						inputImageCount > maxChatInputImages
					) {
						return false;
					}
					if (hasAudio && provider.audio !== true) {
						return false;
					}
					if (
						hasAudio &&
						audioFormats.length > 0 &&
						!audioFormats.every((fmt) =>
							googleProviderSupportsAudioFormat(provider.providerId, fmt),
						)
					) {
						return false;
					}
					if (hasDocuments && provider.document !== true) {
						return false;
					}
					return true;
				});

				const candidatesForRouting = await pickNonRateLimitedCandidates(
					project.organizationId,
					baseModelId,
					preferInPlaceToolProviders(
						availableModelProviders,
						{
							loadsTools,
							googleInteractions: routesGoogleInteractions,
							reasoningPinnedProvider: reasoningPin?.provider,
						},
						preRoutingFilteredProviders,
					),
				);
				const preferredCandidatesForRouting = preferProvidersWithKeys(
					project.mode,
					candidatesForRouting,
					providersWithKeys,
				);

				if (preferredCandidatesForRouting.length > 0) {
					const rawModelForFallback = modelInfo;
					const modelWithPricing = rawModelForFallback
						? {
								...rawModelForFallback,
								providers: expandAllProviderRegions(
									rawModelForFallback.providers as ProviderModelMapping[],
								),
							}
						: undefined;

					if (modelWithPricing) {
						const metricsCombinations = preferredCandidatesForRouting.map(
							(p) => ({
								modelId: modelWithPricing.id,
								providerId: p.providerId,
								region: p.region,
							}),
						);
						const allMetricsMap = await getProviderMetricsForRouting(
							metricsCombinations,
							routingCfg,
							{
								projectId: project.id,
								promptTokens: routingPromptTokens,
								session: sessionStickyEnabled,
							},
							service_tier,
						);

						const cheapestResult = await getCheapestFromAvailableProviders(
							preferredCandidatesForRouting,
							modelWithPricing,
							{
								metricsMap: allMetricsMap,
								preferredRoutes: performanceRoutes(allMetricsMap),
								isStreaming: stream,
								promptTokens: routingPromptTokens,
								sessionProviderStore: createSessionStore(modelWithPricing.id),
								routingConfig: routingCfg,
								organizationId: project.organizationId,
								providerDiscountResolver,
								providerRoutingScoreMultiplierResolver,
							},
						);

						if (cheapestResult) {
							recordFilteredProvider(
								preRoutingFilteredProviders,
								requestedProvider,
								[exclusionReason("rate_limited")],
							);
							pinRerouted = cheapestResult.provider.providerId !== usedProvider;
							initialProviderFallback ||= pinRerouted;
							usedProvider = cheapestResult.provider.providerId;
							usedInternalModel = modelInfo.id;
							usedExternalId = cheapestResult.provider.externalId;
							usedRegion = cheapestResult.provider.region;
							routingMetadata = {
								...cheapestResult.metadata,
								selectionReason: "rate-limit-fallback",
								originalProvider: requestedProvider,
								originalProviderRateLimited: true,
								...getNoFallbackRoutingMetadata(
									noFallback,
									xNoFallbackHeaderSet,
								),
								...filteredProvidersMetadata(),
							};
							const preferredCandidateSet = new Set(
								preferredCandidatesForRouting,
							);
							await appendDemotedProviderScores(
								routingMetadata,
								candidatesForRouting.filter(
									(candidate) => !preferredCandidateSet.has(candidate),
								),
								modelWithPricing.id,
							);
						}
					}
				}
			}
			// If no alternative providers available, continue with the rate-limited one (fail-open)
		}
	}

	// Check uptime for specifically requested providers (not llmgateway or custom)
	// If uptime is below 80%, route to an alternative provider instead
	// Skip this fallback if X-No-Fallback header is set, and for encrypted-reasoning
	// mappings: another provider rejects the conversation's reasoning payloads.
	if (
		!noFallback &&
		usedProvider &&
		requestedProvider &&
		requestedProvider !== "llmgateway" &&
		requestedProvider !== "custom" &&
		!usedProviderEncryptsReasoning()
	) {
		// Find the base model ID for metrics lookup
		// Since custom providers are excluded above, modelInfo always has 'id'
		const baseModelId = (modelInfo as ModelDefinition).id;

		// Fetch uptime metrics for the requested provider
		const metricsMap = await getProviderMetricsForRouting(
			[
				{
					modelId: baseModelId,
					providerId: usedProvider,
					region: usedRegion,
				},
			],
			routingCfg,
			undefined,
			service_tier,
		);

		const metrics = metricsMap.get(
			metricsKey(baseModelId, usedProvider, usedRegion),
		);

		// If we have metrics and uptime is below the configured threshold, route to an alternative
		if (
			metrics &&
			metrics.uptime !== undefined &&
			metrics.uptime < routingCfg.retry.lowUptimeFallbackThreshold
		) {
			const currentUptime = metrics.uptime;
			// Get available providers for routing
			const providerIds = modelInfo.providers
				.filter(
					(p) => !(p.providerId === usedProvider && p.region === usedRegion),
				) // Exclude the exact low-uptime provider+region pair
				.map((p) => p.providerId);

			if (providerIds.length > 0) {
				const providerKeys = await findProviderKeysByProviders(
					project.organizationId,
					providerIds,
				);
				const { availableProviders, providersWithKeys } =
					getAvailableProvidersForProjectMode(
						project.mode,
						withReasoningPinnedKey(
							await excludeRateLimitedProviderKeys(
								providerKeys,
								providerKeyRateLimitExemption,
								baseModelId,
							),
							baseModelId,
						).filter((key) =>
							providerKeyAllowsModel(key.allowedModels, baseModelId),
						),
						providerIds,
						await managedAvailabilityFor(
							envVariant,
							baseModelId,
							undefined,
							providerKeyRateLimitExemption,
						),
					);

				// Filter model providers to only those available (excluding the low-uptime one)
				// If web search is requested, also filter to providers that support it
				// If JSON output is requested, also filter to providers that support it
				const filteredOutProvidersFallback: Array<{
					providerId: string;
					reasons: string[];
				}> = [];
				const availableModelProviders = filterEligibleModelProviders(
					preferConcreteRegionalMappings(
						applyPinnedDefaultRegions(expandedIamFilteredModelProviders, {
							explicitLocks: buildProviderLockedRegions(providerKeys),
							requestedRegion,
						}),
					),
					{
						allProviderVariants: modelInfo.providers,
						availableProviders,
						webSearchTool,
						responseFormatType: response_format?.type,
						hasImages,
						inputImageCount,
						hasAudio,
						audioFormats,
						hasDocuments,
						hasAssistantPrefill,
						loadsTools,
						googleInteractions: routesGoogleInteractions,
						toolChoice: tool_choice,
						maxTokens: max_tokens,
						reasoningEffort: reasoning_effort,
						reasoningPinnedProvider: reasoningPin?.provider,
						n,
						stream,
						contextTierMinSize: getContextTierMinSize(
							baseModelId,
							modelInfo.providers,
						),
					},
					filteredOutProvidersFallback,
				).filter(
					(provider) =>
						!(
							provider.providerId === usedProvider &&
							provider.region === usedRegion
						),
				);
				const uptimeFallbackCandidates = await pickNonRateLimitedCandidates(
					project.organizationId,
					baseModelId,
					availableModelProviders,
				);

				if (uptimeFallbackCandidates.length > 0) {
					const rawModelForFallback = modelInfo;
					const modelWithPricing = rawModelForFallback
						? {
								...rawModelForFallback,
								providers: expandAllProviderRegions(
									rawModelForFallback.providers as ProviderModelMapping[],
								),
							}
						: undefined;

					if (modelWithPricing) {
						// Fetch metrics for all available providers
						const metricsCombinations = uptimeFallbackCandidates.map((p) => ({
							modelId: modelWithPricing.id,
							providerId: p.providerId,
							region: p.region,
						}));
						const allMetricsMap = await getProviderMetricsForRouting(
							metricsCombinations,
							routingCfg,
							{
								projectId: project.id,
								promptTokens: routingPromptTokens,
								session: sessionStickyEnabled,
							},
							service_tier,
						);
						const providerAgnosticCandidates =
							await collapseProvidersToBestRegionPerProvider(
								uptimeFallbackCandidates,
								modelWithPricing,
								{
									metricsMap: allMetricsMap,
									preferredRoutes: performanceRoutes(allMetricsMap),
									isStreaming: stream,
									promptTokens: routingPromptTokens,
									session: sessionStickyEnabled,
									routingConfig: routingCfg,
									organizationId: project.organizationId,
								},
							);

						// Filter to only providers with better uptime than the original
						// to avoid falling back to worse providers
						const betterUptimeProviders = providerAgnosticCandidates.filter(
							(p) => {
								const providerMetrics = allMetricsMap.get(
									metricsKey(modelWithPricing.id, p.providerId, p.region),
								);
								// If no metrics, assume the provider is healthy (100% uptime)
								// If has metrics, only include if uptime is better than original
								return (
									!providerMetrics ||
									(providerMetrics.uptime ?? 100) > currentUptime
								);
							},
						);
						// Prefer keyed providers only among the better-uptime candidates:
						// escaping the degraded provider takes priority, so a healthy
						// credits-backed provider still wins over staying degraded when no
						// keyed candidate has better uptime.
						const preferredBetterUptimeProviders = preferProvidersWithKeys(
							project.mode,
							betterUptimeProviders,
							providersWithKeys,
						);

						// Only proceed with fallback if there are providers with better uptime
						// Otherwise stick with the original provider
						if (preferredBetterUptimeProviders.length > 0) {
							const cheapestResult = await getCheapestFromAvailableProviders(
								preferredBetterUptimeProviders,
								modelWithPricing,
								{
									metricsMap: allMetricsMap,
									preferredRoutes: performanceRoutes(allMetricsMap),
									isStreaming: stream,
									promptTokens: routingPromptTokens,
									sessionProviderStore: createSessionStore(modelWithPricing.id),
									routingConfig: routingCfg,
									organizationId: project.organizationId,
									providerDiscountResolver,
									providerRoutingScoreMultiplierResolver,
								},
							);

							// Get price info for the original requested provider to include in scores
							const originalProviderInfo = modelInfo.providers.find(
								(p) => p.providerId === requestedProvider,
							);
							const {
								price: originalProviderPrice,
								discount: originalProviderDiscount,
							} = await getDiscountedProviderSelectionPrice(
								originalProviderInfo,
								modelWithPricing.id,
								{
									organizationId: project.organizationId,
									providerDiscountResolver,
								},
							);

							// Create score entry for the original requested provider
							const originalProviderScore = {
								providerId: requestedProvider,
								score: -1, // Negative score indicates this provider was skipped due to low uptime
								price: originalProviderPrice.toNumber(),
								discount: originalProviderDiscount.toNumber(),
								uptime: currentUptime,
								latency: metrics.averageLatency,
								throughput: metrics.throughput,
								cacheSupported: providerSupportsCaching(originalProviderInfo),
							};

							if (cheapestResult) {
								pinRerouted ||=
									cheapestResult.provider.providerId !== usedProvider;
								initialProviderFallback ||= pinRerouted;
								usedProvider = cheapestResult.provider.providerId;
								usedInternalModel = modelInfo.id;
								usedExternalId = cheapestResult.provider.externalId;
								usedRegion = cheapestResult.provider.region;
								routingMetadata = {
									...cheapestResult.metadata,
									selectionReason: "low-uptime-fallback",
									originalProvider: requestedProvider,
									originalProviderUptime: currentUptime,
									// Add the original provider's score to the scores array
									providerScores: [
										originalProviderScore,
										...cheapestResult.metadata.providerScores,
									],
									...getNoFallbackRoutingMetadata(
										noFallback,
										xNoFallbackHeaderSet,
									),
									...filteredProvidersMetadata(filteredOutProvidersFallback),
								};
								const preferredBetterUptimeSet = new Set(
									preferredBetterUptimeProviders,
								);
								await appendDemotedProviderScores(
									routingMetadata,
									betterUptimeProviders.filter(
										(candidate) => !preferredBetterUptimeSet.has(candidate),
									),
									modelWithPricing.id,
								);
							}
						}
					}
				}
			}
			// If no alternative providers available, continue with the requested one
		}
	}

	if (!usedProvider) {
		if (iamFilteredModelProviders.length === 0) {
			throw new HTTPException(403, {
				message: `Access denied: No providers are allowed for model ${modelInfo.id} after applying IAM rules. All active providers for this model are denied by your API key's IAM configuration.`,
			});
		}

		// Only a genuinely single candidate may skip provider selection. A bare
		// model id (no provider prefix) leaves `modelInfo.providers` un-expanded:
		// one entry per provider, its `region` undefined and the concrete regions
		// still inside its `regions` array. Gating on that count alone therefore
		// pins `usedRegion = undefined` for a provider with several regions and
		// sends the request to the provider's default region, so `qwen3.7-plus`
		// and `alibaba/qwen3.7-plus` — the same request, two spellings — resolve
		// different regions at different prices. Gate on the expanded count as
		// well so those candidates go through the routing branch below, which
		// prices the regions against each other. Providers that pin their default
		// region (AWS Bedrock) are collapsed straight back to it there by
		// `applyPinnedDefaultRegions`, so their routing is unchanged.
		// Under max_price the routing branch below applies key region locks and
		// the context-tier filter to the affordable regions. It also answers a
		// request whose only candidate takes fewer images than it carries.
		if (
			!max_price &&
			!iamFilteredModelProviders.some(
				(provider) =>
					provider.maxChatInputImages !== undefined &&
					inputImageCount > provider.maxChatInputImages,
			) &&
			iamFilteredModelProviders.length === 1 &&
			expandedIamFilteredModelProviders.length === 1
		) {
			// In EU mode the raw entry may be a synthetic root whose only EU
			// region survived expansion, so take the expanded candidate.
			const singleCandidate = isEuGatewayMode()
				? expandedIamFilteredModelProviders[0]
				: iamFilteredModelProviders[0];
			usedProvider = singleCandidate.providerId;
			usedInternalModel = modelInfo.id;
			usedExternalId = singleCandidate.externalId;
			usedRegion = singleCandidate.region;
			applySelectedCustomProvider(singleCandidate);
			// This shortcut bypasses provider selection (and with it the sticky
			// pinning inside getCheapestFromAvailableProviders), but the session is
			// now genuinely served by this provider — e.g. a service_tier request
			// narrowed the candidates to the one tier-capable provider. Persist the
			// pin so later requests in the same session with a wider candidate list
			// (e.g. after the tier is dropped again) stay on this provider and keep
			// its prompt cache warm instead of re-scoring to a different provider.
			const singleProviderSessionStore = createSessionStore(modelInfo.id);
			if (singleProviderSessionStore) {
				await singleProviderSessionStore.set(usedProvider, usedRegion);
			}
		} else {
			const providerIds = iamFilteredModelProviders.map((p) => p.providerId);
			const providerKeys = await findProviderKeysByProviders(
				project.organizationId,
				providerIds,
			);
			const routedModelId = (modelInfo as ModelDefinition).id;
			const { availableProviders, providersWithKeys } =
				getAvailableProvidersForProjectMode(
					project.mode,
					withReasoningPinnedKey(
						await excludeRateLimitedProviderKeys(
							providerKeys,
							providerKeyRateLimitExemption,
							routedModelId,
						),
						routedModelId,
					).filter((key) =>
						providerKeyAllowsModel(key.allowedModels, routedModelId),
					),
					providerIds,
					await managedAvailabilityFor(
						envVariant,
						routedModelId,
						undefined,
						providerKeyRateLimitExemption,
					),
				);

			// Build a map of provider → locked region from DB provider keys.
			// When a user sets a region in their provider key (e.g. alibaba_region: "cn-beijing"),
			// only that region should be a candidate — not all expanded regions.
			const providerLockedRegions = buildProviderLockedRegions(providerKeys);

			// Filter model providers to only those eligible for this request
			const preparedModelProviders = preferConcreteRegionalMappings(
				applyPinnedDefaultRegions(expandedIamFilteredModelProviders, {
					explicitLocks: providerLockedRegions,
					requestedRegion,
				}),
			);
			const eligibilityOptions = {
				allProviderVariants: modelInfo.providers,
				availableProviders,
				providerLockedRegions,
				webSearchTool,
				responseFormatType: response_format?.type,
				hasImages,
				inputImageCount,
				hasAudio,
				audioFormats,
				hasDocuments,
				hasAssistantPrefill,
				toolChoice: tool_choice,
				maxTokens: max_tokens,
				reasoningEffort: reasoning_effort,
				reasoningPinnedProvider: reasoningPin?.provider,
				contextTierMinSize: getContextTierMinSize(
					routedModelId,
					modelInfo.providers,
				),
			};
			const filteredOutProvidersDirect: FilteredProvider[] = [];
			const effortDemotedProviders: ProviderModelMapping[] = [];
			const eligibleModelProviders = filterEligibleModelProviders(
				preparedModelProviders,
				{ ...eligibilityOptions, n, stream },
				filteredOutProvidersDirect,
				effortDemotedProviders,
			);
			const availableModelProviders = await keepCheapestCustomRoutingMapping(
				dropLowUptimeCustomProviders(
					eligibleModelProviders,
					modelInfo.id,
					customLowUptimeThreshold,
					filteredOutProvidersDirect,
				),
				modelInfo.id,
				project.organizationId,
				providerDiscountResolver,
			);

			if (availableModelProviders.length === 0) {
				// The ceiling, not keys or capabilities, emptied the pool.
				if (
					max_price &&
					uncappedExpandedProviders &&
					filterEligibleModelProviders(
						preferConcreteRegionalMappings(
							applyPinnedDefaultRegions(uncappedExpandedProviders, {
								explicitLocks: providerLockedRegions,
								requestedRegion,
							}),
						),
						{ ...eligibilityOptions, n, stream },
					).length > 0
				) {
					await rejectRoute(maxPriceRejection);
				}
				const audience =
					project.mode === "api-keys" ? "configured" : "available";
				// When an n-specific constraint (the upstream cap or streaming)
				// excluded every otherwise-eligible mapping, surface that precisely
				// instead of the generic no-provider message. Attribute against the
				// providers that passed every other filter for this request (re-running
				// eligibility without the n-specific filters), not modelInfo.providers —
				// the full variant set includes mappings excluded for unrelated reasons
				// (vision, region, keys, …) and would misattribute the failure to n.
				if (n !== undefined && n > 1) {
					const candidateMappings = filterEligibleModelProviders(
						preparedModelProviders,
						eligibilityOptions,
					);
					const nCapableMappings = candidateMappings.filter(
						(p) => p.supportsN === true,
					);
					if (
						stream &&
						nCapableMappings.length > 0 &&
						nCapableMappings.every((p) => p.supportsNStreaming === false)
					) {
						throw new HTTPException(400, {
							message: `Model ${usedInternalModel} does not support the n parameter for multiple choices with streaming. Send a non-streaming request instead.`,
						});
					}
					if (
						nCapableMappings.length > 0 &&
						nCapableMappings.every((p) => p.maxN !== undefined && n > p.maxN)
					) {
						const maxSupportedN = Math.max(
							...nCapableMappings.map((p) => p.maxN ?? 0),
						);
						throw new HTTPException(400, {
							message: `Model ${usedInternalModel} supports at most ${maxSupportedN} choices per request (n <= ${maxSupportedN}).`,
						});
					}
				}
				// A trailing assistant message is ordinary traffic, so its mere
				// presence says nothing about why routing came up empty. Only blame
				// assistant prefill when dropping that constraint would have left a
				// candidate — otherwise the failure is about keys, regions or another
				// capability and must keep its own message.
				const excludedOnlyByAssistantPrefill =
					hasAssistantPrefill &&
					filterEligibleModelProviders(preparedModelProviders, {
						...eligibilityOptions,
						n,
						stream,
						hasAssistantPrefill: false,
					}).length > 0;
				const excludedOnlyByImageCount =
					inputImageCount > 0
						? filterEligibleModelProviders(preparedModelProviders, {
								...eligibilityOptions,
								n,
								stream,
								inputImageCount: undefined,
							})
						: [];
				const smallerWindowMappings =
					eligibilityOptions.contextTierMinSize === undefined
						? []
						: filterEligibleModelProviders(preparedModelProviders, {
								...eligibilityOptions,
								n,
								stream,
								contextTierMinSize: undefined,
							});
				if (smallerWindowMappings.length > 0) {
					const pinnable = Array.from(
						new Set(smallerWindowMappings.map((p) => p.providerId)),
					)
						.map((providerId) => `${providerId}/${usedInternalModel}`)
						.join(", ");
					throw new HTTPException(400, {
						message: `No provider serving the full context window of model ${usedInternalModel} is available. Deployments with a smaller window only serve requests that name them: ${pinnable}.`,
					});
				}
				if (excludedOnlyByImageCount.length > 0 && !hasAudio) {
					const limit = Math.max(
						...excludedOnlyByImageCount.map((p) => p.maxChatInputImages ?? 0),
					);
					const message = `The ${audience} providers for model ${usedInternalModel} accept at most ${limit} images per request, counted across every message; this request carries ${inputImageCount}. Send fewer images, or use another model.`;
					await logGatewayRejection({
						message,
						statusCode: 400,
						statusText: "Bad Request",
						cause: "too_many_images",
					});
					throw new HTTPException(400, { message });
				}
				throw new HTTPException(400, {
					message: hasAudio
						? `No provider with audio support is available for model ${usedInternalModel}. The request contains audio but none of the ${audience} providers support audio input.`
						: hasImages
							? `No provider with vision support is available for model ${usedInternalModel}. The request contains images but none of the ${audience} providers support vision.`
							: excludedOnlyByAssistantPrefill
								? `No provider that accepts a trailing assistant message is available for model ${usedInternalModel}. The conversation ends on an assistant turn but none of the ${audience} providers support assistant prefill.`
								: project.mode === "api-keys"
									? `No provider key set for any of the providers that support model ${usedInternalModel}. Please add the provider key in the settings or switch the project mode to credits or hybrid.`
									: `No available provider could be found for model ${usedInternalModel}`,
				});
			}

			const contentFilterRoutingDecision = getContentFilterRoutingDecision(
				availableModelProviders,
				shouldRerouteContentFilter,
			);
			const contentFilterPreferredProviders =
				contentFilterRoutingDecision.candidates;
			contentFilterRoutingExcludedProviders =
				contentFilterRoutingDecision.excludedProviders;
			contentFilterRoutingApplied = contentFilterRoutingDecision.rerouted;
			// Filter out rate-limited providers during routing. Rate limits must be
			// peeked across the full candidate list (not just keyed providers) so
			// hybrid mode can overflow to credits-backed providers when every keyed
			// candidate is rate limited.
			const {
				rateLimited: rateLimitedProviderIds,
				sessionExemptible,
				enforcedLimits,
			} = await filterRateLimitedProviders(
				project.organizationId,
				contentFilterPreferredProviders.map((p) => ({
					providerId: p.providerId,
					model: (modelInfo as ModelDefinition).id,
				})),
			);
			const sessionExemptProvider =
				existingSessionProvider &&
				sessionExemptible.has(existingSessionProvider)
					? existingSessionProvider
					: undefined;
			const uncappedProviders = contentFilterPreferredProviders.filter(
				(candidate) =>
					!enforcedLimits.has(candidate.providerId) ||
					candidate.providerId === sessionExemptProvider,
			);
			// After the caps, so a capped in-place provider does not fail a request
			// that another provider can serve.
			const inPlaceToolOptions = {
				loadsTools,
				googleInteractions: routesGoogleInteractions,
				reasoningPinnedProvider: reasoningPin?.provider,
			};
			const inPlaceToolProviders = preferInPlaceToolProviders(
				uncappedProviders,
				inPlaceToolOptions,
				filteredOutProvidersDirect,
			);
			const narrowedToInPlaceTools = inPlaceToolProviders !== uncappedProviders;
			const routingCandidates = getRoutingCandidatesForProjectMode(
				project.mode,
				inPlaceToolProviders,
				new Set(
					[...rateLimitedProviderIds].filter(
						(providerId) => providerId !== sessionExemptProvider,
					),
				),
				providersWithKeys,
			);
			if (routingCandidates.length === 0 && enforcedLimits.size > 0) {
				await rejectProviderRateLimit([...enforcedLimits.values()][0]);
			}

			const routingCandidateProviderIds = new Set(
				routingCandidates.map((candidate) => candidate.providerId),
			);
			for (const providerId of rateLimitedProviderIds) {
				if (!routingCandidateProviderIds.has(providerId)) {
					recordFilteredProvider(filteredOutProvidersDirect, providerId, [
						exclusionReason("rate_limited"),
					]);
				}
			}

			// Airside-only models have no static entry; their synthesized
			// definition carries the filed (regional) prices so selection can
			// still score candidates instead of taking the first one.
			const rawModelWithPricing = modelInfo;
			const modelWithPricing = rawModelWithPricing
				? {
						...rawModelWithPricing,
						providers: [
							...expandAllProviderRegions(
								rawModelWithPricing.providers as ProviderModelMapping[],
							),
							...availableModelProviders.filter(isCustomAutoRoutingMapping),
						],
					}
				: undefined;

			if (modelWithPricing) {
				// Fetch uptime/latency metrics from last 5 minutes for provider selection
				const metricsCombinations = routingCandidates.map((provider) => ({
					modelId: modelWithPricing.id,
					providerId: provider.providerId,
					region: provider.region,
				}));
				const metricsMap = await getProviderMetricsForRouting(
					metricsCombinations,
					routingCfg,
					{
						projectId: project.id,
						promptTokens: routingPromptTokens,
						session: sessionStickyEnabled,
					},
					service_tier,
				);
				applyCustomProviderUptime(
					metricsMap,
					modelWithPricing.id,
					routingCandidates,
				);
				const providerAgnosticCandidates =
					await collapseProvidersToBestRegionPerProvider(
						routingCandidates,
						modelWithPricing,
						{
							metricsMap,
							preferredRoutes: performanceRoutes(metricsMap),
							isStreaming: stream,
							promptTokens: routingPromptTokens,
							session: sessionStickyEnabled,
							routingConfig: routingCfg,
							organizationId: project.organizationId,
						},
					);

				const cheapestResult = await getCheapestFromAvailableProviders(
					providerAgnosticCandidates,
					modelWithPricing,
					{
						metricsMap,
						preferredRoutes: performanceRoutes(metricsMap),
						isStreaming: stream,
						promptTokens: routingPromptTokens,
						sessionProviderStore: createSessionStore(modelWithPricing.id),
						routingConfig: routingCfg,
						organizationId: project.organizationId,
						providerDiscountResolver,
						providerRoutingScoreMultiplierResolver,
					},
				);

				if (cheapestResult) {
					// Apply provider preference hysteresis to reduce unnecessary switching.
					// Skip for exploration requests — they exist to refresh per-provider
					// metrics — and for sticky sessions, which already pin the provider
					// per-session via the session store inside provider selection.
					// Replayed provider-bound reasoning pins the provider the same way.
					let selectedProvider = cheapestResult.provider;
					let hysteresisSelectionReason =
						cheapestResult.metadata.selectionReason;
					const reasoningPinApplied =
						reasoningPinFor(modelWithPricing.id)?.provider ===
						cheapestResult.provider.providerId;

					// A conversation sent without a session id stays on the
					// provider that served its previous turn, so the upstream
					// implicit prompt cache built there keeps hitting. Only worth a
					// pin when the prompt is large enough to be cached at all.
					const conversationStore =
						conversationAffinityKey &&
						routingCfg.sticky.enabled &&
						!sessionStickyEnabled &&
						!reasoningPinApplied &&
						routingPromptTokens >= routingCfg.thresholds.cachePromptTokens
							? createConversationProviderStore(
									project.organizationId,
									modelWithPricing.id,
									conversationAffinityKey,
									routingCfg.sticky.ttlSeconds,
								)
							: undefined;
					conversationPinStore = conversationStore;
					const conversationPin = await conversationStore?.get();
					// Match the pinned region among all regional candidates: the
					// collapsed list only keeps each provider's best region right
					// now, which may not be the one holding the warm cache.
					const conversationCandidate = conversationPin
						? resolveConversationProvider(
								conversationPin,
								routingCandidates,
								routingCandidates.map((candidate) => ({
									providerId: candidate.providerId,
									region: candidate.region,
									score: 0,
									uptime: metricsMap.get(
										metricsKey(
											modelWithPricing.id,
											candidate.providerId,
											candidate.region,
										),
									)?.uptime,
								})),
								routingCfg.sticky,
							)
						: null;

					if (conversationCandidate) {
						selectedProvider = conversationCandidate;
						hysteresisSelectionReason = "conversation-sticky";
					} else if (
						hysteresisSelectionReason !== "random-exploration" &&
						routingCfg.sticky.enabled &&
						!max_price &&
						!cheapestResult.metadata.providerScores.some(
							(score) => score.meetsPerformanceTargets,
						) &&
						!sessionStickyEnabled &&
						!reasoningPinApplied
					) {
						const preferred = await getPreferredProvider(
							project.organizationId,
							modelWithPricing.id,
						);

						if (preferred) {
							const stableCandidate = resolvePreferredProvider(
								preferred,
								providerAgnosticCandidates,
								cheapestResult.metadata.providerScores,
								routingCfg.sticky,
							);
							if (stableCandidate) {
								selectedProvider = stableCandidate;
								hysteresisSelectionReason = "stable-preferred";
							} else {
								void setPreferredProvider(
									project.organizationId,
									modelWithPricing.id,
									cheapestResult.provider.providerId,
									cheapestResult.provider.region,
									routingCfg.sticky,
								);
							}
						} else {
							void setPreferredProvider(
								project.organizationId,
								modelWithPricing.id,
								cheapestResult.provider.providerId,
								cheapestResult.provider.region,
								routingCfg.sticky,
							);
						}
					}

					// (Re)pin on every turn so the TTL tracks the conversation's
					// activity rather than its start.
					if (conversationStore) {
						void conversationStore.set(
							selectedProvider.providerId,
							selectedProvider.region,
						);
					}

					usedProvider = selectedProvider.providerId;
					usedInternalModel = modelWithPricing.id;
					usedExternalId = selectedProvider.externalId;
					usedRegion = selectedProvider.region;
					applySelectedCustomProvider(selectedProvider);
					if (usedProvider === "custom") {
						modelInfo = {
							...modelInfo,
							providers: modelInfo.providers.filter(
								(provider) =>
									provider.providerId !== "custom" ||
									(isCustomAutoRoutingMapping(provider) &&
										provider.customProviderName === customProviderName),
							),
						};
					} else {
						modelInfo = {
							...modelInfo,
							providers: modelInfo.providers.filter(
								(provider) => provider.providerId !== "custom",
							),
						};
					}
					routingMetadata = addContentFilterRoutingMetadata(
						{
							...cheapestResult.metadata,
							selectedProvider: usedProvider,
							selectionReason: hysteresisSelectionReason,
							...getNoFallbackRoutingMetadata(noFallback, xNoFallbackHeaderSet),
							...filteredProvidersMetadata(filteredOutProvidersDirect),
						},
						contentFilterMatched,
						contentFilterRoutingExcludedProviders,
					);
					// When every candidate is capped, routing fails open. Those providers
					// were scored and remain candidates, so annotate their existing entries.
					for (const score of routingMetadata.providerScores) {
						if (rateLimitedProviderIds.has(score.providerId)) {
							score.rate_limited = true;
						}
					}
					{
						await appendDemotedProviderScores(
							routingMetadata,
							contentFilterPreferredProviders.filter(
								(candidate) =>
									!routingCandidateProviderIds.has(candidate.providerId) &&
									!rateLimitedProviderIds.has(candidate.providerId) &&
									(!narrowedToInPlaceTools ||
										inPlaceToolProviders.includes(candidate)),
							),
							modelWithPricing.id,
						);
						await appendDemotedProviderScores(
							routingMetadata,
							narrowedToInPlaceTools
								? preferInPlaceToolProviders(
										[...inPlaceToolProviders, ...effortDemotedProviders],
										inPlaceToolOptions,
									).filter(
										(candidate) => !inPlaceToolProviders.includes(candidate),
									)
								: effortDemotedProviders,
							modelWithPricing.id,
							false,
						);
					}
				} else {
					usedProvider = routingCandidates[0].providerId;
					usedInternalModel = modelInfo.id;
					usedExternalId = routingCandidates[0].externalId;
					usedRegion = routingCandidates[0].region;
					applySelectedCustomProvider(routingCandidates[0]);
				}
			} else {
				usedProvider = routingCandidates[0].providerId;
				usedInternalModel = modelInfo.id;
				usedExternalId = routingCandidates[0].externalId;
				usedRegion = routingCandidates[0].region;
				applySelectedCustomProvider(routingCandidates[0]);
			}
		}
	}

	if (!usedProvider) {
		throw new HTTPException(500, {
			message: "An error occurred while routing the request",
		});
	}

	// Set routing metadata for direct provider selection (when routing was skipped)
	if (!routingMetadata && usedProvider && usedProvider !== "llmgateway") {
		// Determine the selection reason based on how the provider was selected
		let selectionReason: string;
		if (requestedProvider && requestedProvider !== "llmgateway") {
			selectionReason = "direct-provider-specified";
		} else if (iamFilteredModelProviders.length === 1) {
			// The single-candidate shortcut above skipped provider selection. Only
			// claim the model has a single provider when the catalog says so:
			// otherwise the candidates were narrowed to one by request-scoped
			// filters (service tier, coding-plan prompt caching, IAM, compliance),
			// and `filteredProviders` explains which ones dropped out.
			selectionReason =
				countActiveCatalogueProviders(modelInfo.id) > 1
					? "single-candidate-after-filtering"
					: "single-provider-available";
		} else {
			selectionReason = "fallback-first-available";
		}

		// A provider the access restriction denies was never a candidate, so it
		// must not be listed as available or scored.
		let routingMetadataProviders = allModelProviders.filter(
			(provider) =>
				(!anthropicSafeguards ||
					mappingSupportsAnthropicSafeguards(provider)) &&
				(isCustomAutoRoutingMapping(provider) ||
					isProviderMappingAllowedByRestriction(
						organization.providerAccessRestriction,
						provider.providerId,
						modelInfo.id,
					)),
		);
		let directProviderRegionWasExplicit = false;

		if (
			selectionReason === "direct-provider-specified" &&
			requestedProvider &&
			requestedProvider !== "custom"
		) {
			let explicitDirectRegion = requestedRegion;
			if (
				!explicitDirectRegion &&
				(project.mode === "api-keys" || project.mode === "hybrid")
			) {
				const providerKey = await findProviderKey(
					project.organizationId,
					requestedProvider,
					modelInfo.id || usedInternalModel,
					undefined,
					buildByokKeyFilter(modelInfo.id || usedInternalModel),
					undefined,
					modelInfo.id || usedInternalModel,
				);
				explicitDirectRegion = providerKey
					? resolveExplicitRegionFromProviderKey(providerKey)
					: undefined;
			}

			directProviderRegionWasExplicit = Boolean(explicitDirectRegion);
			const providerLockedRegions = explicitDirectRegion
				? new Map([[requestedProvider, explicitDirectRegion]])
				: undefined;
			const directProviderMappings = applyPinnedDefaultRegions(
				allModelProviders.filter(
					(provider) => provider.providerId === requestedProvider,
				),
				{ explicitLocks: providerLockedRegions, requestedRegion },
			);
			const directProviderRegionalMappings = directProviderMappings.filter(
				(provider) => provider.region || provider.routableRoot === true,
			);
			routingMetadataProviders = filterEligibleModelProviders(
				directProviderMappings.some((provider) => provider.region)
					? directProviderRegionalMappings
					: directProviderMappings,
				{
					allProviderVariants: modelInfo.providers,
					providerLockedRegions,
					webSearchTool,
					responseFormatType: response_format?.type,
					hasImages,
					inputImageCount,
					hasAudio,
					audioFormats,
					hasDocuments,
					hasAssistantPrefill,
					loadsTools,
					googleInteractions: routesGoogleInteractions,
					toolChoice: tool_choice,
					maxTokens: max_tokens,
					reasoningEffort: reasoning_effort,
					reasoningPinnedProvider: reasoningPin?.provider,
					n,
					stream,
				},
			);

			if (directProviderRegionWasExplicit) {
				const selectedDirectProvider =
					routingMetadataProviders.find(
						(provider) =>
							provider.providerId === usedProvider &&
							provider.region === usedRegion,
					) ??
					routingMetadataProviders.find(
						(provider) => provider.providerId === usedProvider,
					);

				routingMetadataProviders = selectedDirectProvider
					? [selectedDirectProvider]
					: [];
			}
		}

		// Fetch metrics for all eligible providers to include in routing metadata
		const baseModelId = (modelInfo as ModelDefinition).id;
		let metricsMap: Map<string, ProviderMetrics> = new Map();

		if (baseModelId && usedProvider !== "custom") {
			const metricsCombinations = routingMetadataProviders.map((provider) => ({
				modelId: baseModelId,
				providerId: provider.providerId,
				region: provider.region,
			}));
			metricsMap = await getProviderMetricsForRouting(
				metricsCombinations,
				routingCfg,
				{
					projectId: project.id,
					promptTokens: routingPromptTokens,
					session: sessionStickyEnabled,
				},
				service_tier,
			);
		}

		const weightedScores =
			selectionReason === "direct-provider-specified" &&
			directProviderRegionWasExplicit
				? null
				: await getCheapestFromAvailableProviders(
						routingMetadataProviders,
						modelInfo as ModelDefinition & {
							id: string;
							output?: string[];
						},
						{
							// No session store here: this call only computes scores for
							// routing metadata and must not re-pin the session.
							metricsMap,
							preferredRoutes: performanceRoutes(metricsMap),
							isStreaming: stream,
							promptTokens: routingPromptTokens,
							session: sessionStickyEnabled,
							routingConfig: routingCfg,
							organizationId: project.organizationId,
							providerDiscountResolver,
							providerRoutingScoreMultiplierResolver,
						},
					);

		const allProviderScores =
			weightedScores?.metadata.providerScores ??
			(await Promise.all(
				routingMetadataProviders.map(async (p) => {
					const metrics = metricsMap.get(
						metricsKey(baseModelId, p.providerId, p.region),
					);
					const { price, discount } = await getDiscountedProviderSelectionPrice(
						p,
						baseModelId,
						{
							organizationId: project.organizationId,
							providerDiscountResolver,
						},
					);

					return {
						providerId: p.providerId,
						region: p.region,
						score:
							selectionReason === "direct-provider-specified" &&
							directProviderRegionWasExplicit
								? 1
								: 0,
						price: price.toNumber(),
						discount: discount.toNumber(),
						uptime: metrics?.uptime ?? 0,
						latency: metrics?.averageLatency ?? 0,
						throughput: metrics?.throughput ?? 0,
					};
				}),
			));

		routingMetadata = addContentFilterRoutingMetadata(
			{
				availableProviders: routingMetadataProviders.map((p) => p.providerId),
				selectedProvider: usedProvider,
				selectionReason,
				providerScores: allProviderScores,
				...getNoFallbackRoutingMetadata(noFallback, xNoFallbackHeaderSet),
				...filteredProvidersMetadata(),
			},
			contentFilterMatched,
			contentFilterRoutingExcludedProviders,
		);
	}

	if (smartRoutingDecision && routingMetadata) {
		routingMetadata.smartRouting = smartRoutingDecision;
	}

	if (dynamicRouteSelection && routingMetadata) {
		routingMetadata.dynamicRoute = {
			name: dynamicRouteSelection.name,
			version: dynamicRouteSelection.version,
			path: dynamicRouteSelection.path,
			...(dynamicRouteClassification
				? {
						classifier: {
							kind: "jev" as const,
							difficulty: dynamicRouteClassification.difficulty,
							difficultyScore: dynamicRouteClassification.difficultyScore,
							task: dynamicRouteClassification.task,
							outputType: dynamicRouteClassification.outputType,
						},
					}
				: {}),
		};
	}

	// Record where the processing tier came from. A dev-plan (DevPass) org's
	// default tier narrows routing exactly like an explicit one, so without this
	// the log shows a tier the caller never asked for and no reason for the
	// narrowed candidate list.
	if (routingMetadata && serviceTierSource) {
		routingMetadata = {
			...routingMetadata,
			serviceTierSource,
		};
	}

	// Re-resolve the model definition for the routed provider so we have the
	// expanded providers list (regions flattened) downstream.
	let finalModelInfo: ModelDefinition | undefined;

	if (usedProvider === "custom") {
		finalModelInfo = {
			id: usedInternalModel,
			family: "custom",
			providers: [
				// Reuse the resolved catalog mapping (pricing, limits, capabilities)
				// when this custom model has an enterprise catalog entry; otherwise
				// fall back to a zero-price mock. Custom providers have no static
				// catalog entry, so without an override the gateway cannot know their
				// limits/capabilities — capability validation is skipped for custom
				// providers and the upstream provider enforces its own limits.
				customPricingMapping ?? {
					providerId: "custom" as const,
					externalId: usedExternalId,
					inputPrice: "0",
					outputPrice: "0",
					streaming: true,
				},
			],
		};
	} else {
		const rawFinalModelInfo = modelInfo;
		if (rawFinalModelInfo) {
			finalModelInfo = {
				...rawFinalModelInfo,
				providers: expandAllProviderRegions(rawFinalModelInfo.providers),
			};
		}
	}

	// Check if this is an image generation model. Identify the routed mapping
	// by (providerId, region) — externalId is upstream-only and no longer
	// participates in mapping selection.
	const findFinalProviderMapping = (
		providerId: string | undefined,
		region: string | undefined,
	) =>
		finalModelInfo
			? selectProviderMapping(finalModelInfo.providers, providerId, region)
			: undefined;
	const getUsedProviderMapping = () =>
		findFinalProviderMapping(usedProvider, usedRegion);
	if (usedProvider !== "custom") {
		const airsideMapping = await resolveAirsidePricingMapping();
		if (airsideResolution || airsideMapping) {
			applyAirsidePricingMapping(airsideMapping);
		}
	}

	// The billed rates of the chosen route, Airside and custom pricing
	// included, must also fit the ceiling.
	const routeWithinMaxPrice = (
		provider: string | undefined,
		region: string | undefined,
	) => {
		if (!max_price) {
			return true;
		}
		const billable =
			provider === "custom"
				? customPricingMapping
				: (airsideResolution?.pricingMappings.find(
						(mapping) =>
							mapping.providerId === provider &&
							(mapping.region ?? null) === (region ?? null),
					) ??
					(provider === usedProvider && region === usedRegion
						? customPricingMapping
						: undefined) ??
					findFinalProviderMapping(provider, region));
		return !!billable && withinMaxPrice(billable, modelInfo.id);
	};
	const initialPriceRegion = usedRegion;
	if (!routeWithinMaxPrice(usedProvider, usedRegion)) {
		await rejectRoute(maxPriceRejection);
	}

	// Deferred spend limits (see `spendLimitsDeferred`): a route that can never
	// cost money never adds to the key's usage or the member's spend, so the
	// limits must not reject it. Only now is the served mapping known.
	if (spendLimitsDeferred) {
		const zeroCostRoute =
			finalModelInfo !== undefined &&
			isZeroCostModel(finalModelInfo, getUsedProviderMapping());
		await assertMemberWithinBudget(apiKey.createdBy, project.organizationId, {
			free: zeroCostRoute,
		});
		assertApiKeyWithinUsageLimits(apiKey, { free: zeroCostRoute });
		await assertProjectWithinBudget(project, apiKey, { free: zeroCostRoute });
	}

	// Set when the mapping declares how its endpoint takes web search. Such a
	// search is billed only on evidence in the response, never inferred.
	const usedWebSearchFormat = () => getUsedProviderMapping()?.webSearchFormat;

	const promptUsageScope = (): PromptUsageScope => ({
		organizationId: project.organizationId,
		providerKeyId: providerKey?.id,
		sessionId,
		provider: usedProvider!,
		transport: transportProvider,
		region: usedRegion,
		model: usedInternalModel,
		mapping: customPricingMapping ?? getUsedProviderMapping(),
	});
	const sentPrompt = (): Prompt => ({
		messages,
		tools,
		responseFormat: response_format,
		webSearchTool: webSearchTool ?? cachedOnlyWebSearchTool,
	});
	const rememberReportedPrompt = (
		usage: PromptUsage,
		searches: number | null,
	) => {
		if (!isImageGeneration && shouldBillCancelledRequests()) {
			rememberPromptUsage(
				promptUsageScope(),
				sentPrompt(),
				usage,
				!!searches,
				explicitCacheUsed,
			);
		}
	};
	const estimateCanceledPrompt = async () =>
		await estimateCanceledPromptUsage(
			promptUsageScope(),
			sentPrompt(),
			requestBody,
			explicitCacheUsed,
			!!webSearchTool,
		);
	// A canceled request may end before the provider names the tier it serves.
	// Flex is the cheaper one, so it is assumed when it was asked for.
	const canceledServiceTier = () =>
		servedServiceTier ??
		(getForwardedServiceTier(
			usedInternalModel,
			usedProvider!,
			usedRegion,
			service_tier,
			configIndex,
			envVariant,
		) === "flex"
			? "flex"
			: null);
	// Whether the current attempt reached the provider.
	let providerCalled = false;
	/** A request canceled without output or usage: its prompt, estimated. */
	const priceCanceledPrompt = async (searches: number | null) => {
		if (!providerCalled) {
			return null;
		}
		const { fromEarlierTurn, ...usage } = await estimateCanceledPrompt();
		const costs = await calculateCosts(
			usedInternalModel,
			usedProvider!,
			usedRegion ?? null,
			usage.promptTokens,
			0, // No completion tokens
			usage.cachedTokens,
			undefined, // Nothing to estimate from, both counts are given
			null, // No reasoning tokens
			0, // No output images
			undefined,
			inputImageCountFor(usedInternalModel),
			// The earlier turn shows what the conversation costs without one.
			fromEarlierTurn ? null : searches,
			project.organizationId,
			undefined, // imageQuality
			null, // reportedImageInputTokens
			null, // reportedImageOutputTokens
			{
				cacheWriteTokens: usage.cacheWriteTokens,
				cacheWrite1hTokens: usage.cacheWrite1hTokens,
				explicitCacheUsed,
				servedServiceTier: canceledServiceTier(),
				customPricing: customPricingMapping,
			},
		);
		return {
			...costs,
			promptTokens: costs.promptTokens ?? usage.promptTokens,
			// An estimate of none is no count.
			cachedTokens: usage.cachedTokens || null,
			cacheWriteTokens: usage.cacheWriteTokens || null,
			cacheWrite1hTokens: usage.cacheWrite1hTokens || null,
		};
	};
	const imageGenProviderMapping = getUsedProviderMapping();
	let airsideCustomBaseUrl = await resolveAirsideProviderBaseUrl(usedProvider);
	let transportProvider = getProviderApiTransport(
		usedProvider,
		getRequestApiFormat(imageGenProviderMapping, !!webSearchTool),
	);
	let isImageGeneration = imageGenProviderMapping?.imageGenerations === true;
	// A route or model list can resolve to an image model the request did not
	// name; it draws from the same image budget (a no-op when already held).
	if (
		isImageGeneration ||
		((finalModelInfo ?? modelInfo) as ModelDefinition).output?.includes(
			"image",
		) === true
	) {
		const imageSlot = await acquireCurrentMediaSlot("images");
		if (!imageSlot.allowed) {
			return renderConcurrencyLimit(c, imageSlot.limit, "images");
		}
	}
	const usesAwsBedrockConverse = () =>
		isAwsBedrockConverse(usedProvider, getUsedProviderMapping()?.apiFormat);
	// Claude on Bedrock signs thinking for Bedrock, not the Anthropic transport.
	const thinkingProvider = (): Provider | undefined =>
		usedProvider === "aws-bedrock" ? usedProvider : undefined;

	// `usedModelMapping` is the log column that stores the upstream model id.
	let usedModelMapping = usedExternalId;
	let usedModelFormatted = formatUsedModelForDisplay(
		usedProvider,
		usedInternalModel,
		customProviderName,
		usedRegion,
	); // Store in LLMGateway format

	// Auto-set reasoning_effort for auto-routing when model supports reasoning
	// Skip when web_search tool is present since it's incompatible with "minimal" reasoning effort
	let autoReasoningEffortPick: AutoReasoningEffortPick | undefined;
	if (
		(requestedModel === "auto" || requestedModel === "smart") &&
		reasoning_effort === undefined &&
		finalModelInfo &&
		!webSearchTool
	) {
		// Check if the selected model supports reasoning
		const selectedModelSupportsReasoning = finalModelInfo.providers.some(
			(provider) => provider.reasoning === true,
		);

		if (selectedModelSupportsReasoning) {
			// Smart routing chose an effort tier for this request (or session).
			// Without one, a request the classifier rated hard still gets a real
			// thinking budget: the minimal default exists to keep easy
			// auto-routed requests cheap, and applying it to a hard request wastes
			// the model it selected.
			//
			// Only when the caller left room for an answer, though. Thinking is
			// drawn from the same max_tokens budget as the response, and a hard
			// prompt at "medium" was measured spending ~2000 reasoning tokens — so
			// on a tight budget a higher tier returns finish_reason "length" with
			// empty content, and it would do so on exactly the hardest requests.
			let effortTier: SmartRoutingEffort =
				smartRoutingEffort ??
				(smartRoutingClassification?.difficulty === "high" ? "medium" : "low");
			if (
				effortTier === "high" &&
				max_tokens !== undefined &&
				max_tokens < SMART_ROUTING_HIGH_EFFORT_MIN_MAX_TOKENS
			) {
				effortTier = "medium";
			}
			if (
				effortTier === "medium" &&
				max_tokens !== undefined &&
				max_tokens < SMART_ROUTING_MEDIUM_EFFORT_MIN_MAX_TOKENS
			) {
				effortTier = "low";
			}
			autoReasoningEffortPick = {
				modelId: usedInternalModel,
				effortTier,
			};
			const autoEffort = pickAutoReasoningEffort(
				usedInternalModel,
				getUsedProviderMapping()?.reasoningEfforts,
				effortTier,
			);
			if (autoEffort) {
				reasoning_effort = autoEffort;
			}
		}
	}

	// The harness keeps "smart" selected, so the resolved model and effort (and
	// why they changed, on the turn they did) are reported alongside it.
	if (smartRoutingDecision) {
		c.header("x-llmgateway-smart-model", usedInternalModel);
		if (reasoning_effort !== undefined) {
			c.header("x-llmgateway-smart-effort", reasoning_effort);
		}
		if (smartRoutingDecision.switch) {
			c.header(
				"x-llmgateway-smart-change",
				describeSmartRoutingSwitch(smartRoutingDecision.switch),
			);
		}
	}

	let url: string | undefined;

	// Get the provider key for the selected provider based on project mode

	let providerKey: InferSelectModel<typeof tables.providerKey> | undefined;
	// Platform-managed credential (credits mode): the database-backed
	// replacement for the provider's LLM_* env vars. Kept separate from
	// `providerKey` so BYOK-only behaviour (free-model gating, billing) keeps
	// treating a credits-mode request as a credits-mode request.
	let managedKey: InferSelectModel<typeof tables.providerKey> | undefined;
	let usedToken: string | undefined;
	let usedApiKeyHash: string | undefined;
	let envVarName: string | undefined; // Environment variable name for health tracking
	// ID for tracked-key health attribution. Equal to providerKey.id when the
	// DB-provided key is what's actually sent. Cleared when a region-specific
	// env var override replaces the token, so health failures route to the env
	// credential via envVarName instead of blaming an unused DB key. Endpoint
	// and option resolution still use providerKey for BYOK base URLs/options.
	let trackedKeyHealthId: string | undefined;
	// Whose key the current attempt is sending. Derived from `providerKey`
	// alone — exactly like the `organizationProviderKeyId` that decides
	// `usedMode` in createLogEntry — so the routing view can never claim an
	// attempt ran on the caller's own key while billing it as credits.
	// Read at each attempt because a retry can swap the credential (a failing
	// BYOK key falling back to the platform credential in hybrid mode).
	function currentCredentialSource(): RoutingCredentialSource {
		return providerKey ? "byok" : "platform";
	}
	// Whether the current attempt sent the organization's safety identifier;
	// mirrors the prepareRequestBody argument.
	function sentOrganizationSafetyIdentifier(): boolean {
		return (
			!providerKey &&
			forwardedSafetyIdentifier(managedKey, organizationSafetyIdentifier) !==
				undefined
		);
	}
	// How the current attempt's credential is named to the organization that
	// owns it. Reads `providerKey` only, so a platform credential contributes
	// nothing: its name and mask are operator-only and must never reach a
	// tenant's routing view.
	function currentProviderKeyIdentity(): {
		providerKeyId?: string;
		providerKeyLabel?: string;
	} {
		if (!providerKey) {
			return {};
		}
		return {
			providerKeyId: providerKey.id,
			providerKeyLabel: providerKeyLabel(providerKey),
		};
	}
	// Records a failed upstream attempt before its log row is written, so the
	// row carries the full routing trail. A terminal attempt takes finalLogId,
	// which is what earlier attempts' retriedByLogId points at.
	function recordFailedAttempt(
		attempts: RoutingAttempt[],
		provider: string,
		statusCode: number,
		errorType: string,
		willRetry: boolean,
	): string {
		const logId = willRetry ? shortid() : finalLogId;
		attempts.push(
			buildRoutingAttempt(
				provider,
				usedInternalModel,
				statusCode,
				errorType,
				false,
				{
					region: usedRegion,
					apiKeyHash: usedApiKeyHash,
					credentialSource: currentCredentialSource(),
					...currentProviderKeyIdentity(),
					logId,
				},
			),
		);
		routingMetadata = withRoutingAttempts(
			routingMetadata ?? directProviderRoutingMetadata(provider),
			attempts,
		);
		return logId;
	}
	// The credential the current attempt sends, as recorded against the
	// account-bound reasoning it produces.
	function currentReasoningCredential(): ReasoningCredential | undefined {
		if (!usedApiKeyHash || !usedProvider) {
			return undefined;
		}
		const base = { provider: usedProvider, apiKeyHash: usedApiKeyHash };
		if (providerKey) {
			return { ...base, source: "byok", providerKeyId: providerKey.id };
		}
		if (managedKey) {
			return { ...base, source: "managed", providerKeyId: managedKey.id };
		}
		if (envVarName) {
			return { ...base, source: "env", envVarName };
		}
		return undefined;
	}
	// Skip Vertex credentials pinned to a region that cannot serve the tier.
	const serviceTierKeyFilter = isRequestedServiceTier(service_tier)
		? providerKeySupportsServiceTier
		: undefined;
	// Skip keys whose allowedModels exclude the model, like the retry path.
	const byokKeyFilter = buildByokKeyFilter(
		usedInternalModel,
		serviceTierKeyFilter,
		blockApiTraining,
	);
	if (
		project.mode === "credits" &&
		(usedProvider === "custom" || usedProvider === "llmgateway")
	) {
		throw new HTTPException(400, {
			message:
				"Custom providers are not supported in credits mode. Please change your project settings to API keys or hybrid mode.",
		});
	}

	// Replayed account-bound reasoning only verifies on the credential that
	// produced it, so that credential replaces normal key selection.
	const pinnedCredential = usedProviderEncryptsReasoning()
		? await resolveReasoningCredentialPin({
				organizationId: project.organizationId,
				variant: envVariant,
				projectMode: project.mode,
				provider: usedProvider,
				model: usedInternalModel,
				pin: reasoningPin,
			})
		: undefined;
	const pinnedPlatformCredential =
		pinnedCredential?.kind === "platform"
			? pinnedCredential.credential
			: undefined;

	if (project.mode === "api-keys") {
		// Get the provider key from the database using cached helper function
		if (usedProvider === "custom" && customProviderName) {
			providerKey = await findCustomProviderKey(
				project.organizationId,
				customProviderName,
				usedInternalModel,
				undefined,
				providerKeyRateLimitExemption,
			);
		} else if (pinnedCredential?.kind === "byok") {
			providerKey = pinnedCredential.providerKey;
		} else {
			providerKey = await findProviderKey(
				project.organizationId,
				usedProvider,
				usedInternalModel,
				undefined,
				byokKeyFilter,
				providerKeyRateLimitExemption,
				usedInternalModel,
			);
		}

		if (!providerKey) {
			// An own key added after admission: refuse it like admission would.
			if (
				compliancePolicy &&
				blockApiTraining &&
				ownKeyMayTrain(usedProvider) &&
				(await resolveEligibleProviderKeys({
					projectMode: project.mode,
					organizationId: project.organizationId,
					provider: usedProvider,
					usedInternalModel,
					serviceTierKeyFilter,
				}))
			) {
				await logComplianceBlock(project.organizationId, {
					apiKeyId: apiKey.id,
					model: requestedModel,
				});
				throw new HTTPException(403, {
					message: complianceBlockMessage(
						usedInternalModel,
						ownKeyBlockReason(
							[{ providerId: usedProvider }],
							compliancePolicy,
							complianceContext,
						),
					),
				});
			}
			await assertProviderKeysNotRateLimited(
				project.organizationId,
				usedProvider,
				{
					customProviderName,
					filter: byokKeyFilter,
					rateLimitExemption: providerKeyRateLimitExemption,
					model: usedInternalModel,
				},
			);
			const providerDisplayName =
				usedProvider === "custom" && customProviderName
					? customProviderName
					: usedProvider;
			throw new HTTPException(400, {
				message: `No API key set for provider: ${providerDisplayName}. Please add a provider key in your settings or add credits and switch to credits or hybrid mode.`,
			});
		}

		usedToken = readProviderKey(providerKey);
		trackedKeyHealthId = providerKey.id;
		if (
			modelHasRegionalMappingsForProvider(
				finalModelInfo ?? modelInfo,
				usedProvider,
			)
		) {
			const keyConfiguredRegion = resolveRegionFromProviderKey(providerKey);
			usedRegion ??= keyConfiguredRegion;
			// The BYOK key is always used for the requested region (no silent env
			// fallback), so a mismatch surfaces as an upstream auth error; log it
			// for support diagnosis.
			if (
				usedRegion &&
				keyConfiguredRegion &&
				keyConfiguredRegion !== usedRegion
			) {
				logger.warn("BYOK provider key region differs from request region", {
					organizationId: project.organizationId,
					provider: usedProvider,
					providerKeyId: providerKey.id,
					keyRegion: keyConfiguredRegion,
					requestedRegion: usedRegion,
				});
			}
		}
	} else if (project.mode === "credits") {
		// Check regular credits, dev plan credits, and chat plan credits.
		await assertDevPlanPremiumCapNotExceeded(
			organization,
			(finalModelInfo ?? modelInfo) as ModelDefinition,
			true,
		);
		assertDevPlanDailyCapNotExceeded(organization, true);
		const {
			devPlanCreditsRemaining,
			chatPlanCreditsRemaining,
			totalAvailableCredits,
		} = getAvailableCredits(organization);

		// We trust the bare `modelInfo.free` flag here: free models are always
		// marked explicitly in the catalog, so a `free: true` model is intended
		// to be usable without credits. Do not switch this to isModelTrulyFree.
		if (
			totalAvailableCredits <= 0 &&
			!((finalModelInfo ?? modelInfo) as ModelDefinition).free
		) {
			if (
				organization.chatPlan !== "none" &&
				chatPlanCreditsRemaining <= 0 &&
				devPlanCreditsRemaining <= 0
			) {
				const renewalDate = organization.chatPlanExpiresAt
					? new Date(organization.chatPlanExpiresAt).toLocaleDateString()
					: "your next billing date";
				throw new HTTPException(402, {
					message: `Chat Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
				});
			}
			if (organization.devPlan !== "none" && devPlanCreditsRemaining <= 0) {
				throw buildDevPlanCreditLimitError(organization);
			}
			// Only the plain zero-balance case is waived for onboarding: a brand new
			// organization has no credits, and the call is never debited, so there is
			// nothing here to protect. The plan allowances above are still enforced —
			// an exhausted Dev/Chat plan is a cap the subscriber agreed to, not a
			// starting balance, and sponsorship must not become a way around it.
			if (!sponsoredOnboarding) {
				throw new HTTPException(402, {
					message: endUserWallet
						? EMPTY_WALLET_MESSAGE
						: `Organization ${organization.id} has insufficient credits`,
				});
			}
		}

		// Per-org daily/monthly USD spend caps. Applies to regular pay-as-you-go
		// orgs only (kind/enterprise/enabled gates live inside checkSpendLimit);
		// free models are exempt. For wallet-funded end-user sessions, the hold
		// below checks the part the wallet cannot cover.
		await assertSpendLimit(
			c,
			organization,
			((finalModelInfo ?? modelInfo) as ModelDefinition).free === true,
		);

		if (usedProvider === "llmgateway") {
			throw new HTTPException(400, {
				message:
					"Custom models require a provider key configured in your organization settings.",
			});
		}

		const platformCredential =
			pinnedPlatformCredential ??
			(await resolvePlatformCredential(usedProvider, {
				selectionScope: usedInternalModel,
				model: usedInternalModel,
				variant: envVariant,
				organizationId: project.organizationId,
				region: usedRegion,
				requiresServiceTier: isRequestedServiceTier(service_tier),
				rateLimitExemption: providerKeyRateLimitExemption,
			}));
		managedKey = platformCredential.managedKey;
		usedToken = platformCredential.token;
		configIndex = platformCredential.configIndex;
		envVarName = platformCredential.envVarName;
		trackedKeyHealthId = managedKey?.id;

		// Override with region-specific env var if a non-default region is selected.
		// Managed credentials are already selected per region, so this only
		// applies to the env-var path. Health attribution must follow the
		// credential we actually send. A pinned env credential already names
		// the exact var that produced the replayed reasoning.
		if (usedRegion && !managedKey && !pinnedPlatformCredential) {
			const regionEnvVarName = getRegionSpecificEnvVarName(
				usedProvider,
				usedRegion,
				envVariant,
			);
			if (regionEnvVarName) {
				const regionToken = process.env[regionEnvVarName];
				if (regionToken) {
					usedToken = regionToken;
					envVarName = regionEnvVarName;
					configIndex = 0;
				}
			}
		}
	} else if (project.mode === "hybrid") {
		// First try to get the provider key from the database
		if (usedProvider === "custom" && customProviderName) {
			providerKey = await findCustomProviderKey(
				project.organizationId,
				customProviderName,
				usedInternalModel,
				undefined,
				providerKeyRateLimitExemption,
			);
		} else if (pinnedCredential) {
			// A platform pin leaves providerKey unset, so the platform branch
			// below serves it.
			providerKey =
				pinnedCredential.kind === "byok"
					? pinnedCredential.providerKey
					: undefined;
		} else {
			providerKey = await findProviderKey(
				project.organizationId,
				usedProvider,
				usedInternalModel,
				undefined,
				byokKeyFilter,
				providerKeyRateLimitExemption,
				usedInternalModel,
			);
		}

		if (providerKey) {
			usedToken = readProviderKey(providerKey);
			trackedKeyHealthId = providerKey.id;
			if (
				modelHasRegionalMappingsForProvider(
					finalModelInfo ?? modelInfo,
					usedProvider,
				)
			) {
				const keyConfiguredRegion = resolveRegionFromProviderKey(providerKey);
				usedRegion ??= keyConfiguredRegion;
				// The BYOK key is always used for the requested region (no silent env
				// fallback), so a mismatch surfaces as an upstream auth error; log it
				// for support diagnosis.
				if (
					usedRegion &&
					keyConfiguredRegion &&
					keyConfiguredRegion !== usedRegion
				) {
					logger.warn("BYOK provider key region differs from request region", {
						organizationId: project.organizationId,
						provider: usedProvider,
						providerKeyId: providerKey.id,
						keyRegion: keyConfiguredRegion,
						requestedRegion: usedRegion,
					});
				}
			}
		} else {
			// Custom providers have no platform credential to fall back to.
			if (usedProvider === "custom") {
				await assertProviderKeysNotRateLimited(
					project.organizationId,
					usedProvider,
					{
						customProviderName,
						rateLimitExemption: providerKeyRateLimitExemption,
					},
				);
			}
			// No API key available, fall back to credits
			// This path bills org credits with a platform credential exactly like
			// the `credits` branch above, so it needs the same spend-cap gate —
			// otherwise a capped org could keep spending simply by using a hybrid
			// project with no matching provider key.
			await assertSpendLimit(
				c,
				organization,
				isModelTrulyFree((finalModelInfo ?? modelInfo) as ModelDefinition),
			);
			// Check regular credits, dev plan credits, and chat plan credits.
			await assertDevPlanPremiumCapNotExceeded(
				organization,
				(finalModelInfo ?? modelInfo) as ModelDefinition,
				true,
			);
			assertDevPlanDailyCapNotExceeded(organization, true);
			const {
				devPlanCreditsRemaining,
				chatPlanCreditsRemaining,
				totalAvailableCredits,
			} = getAvailableCredits(organization);

			if (
				totalAvailableCredits <= 0 &&
				!isModelTrulyFree((finalModelInfo ?? modelInfo) as ModelDefinition)
			) {
				if (
					organization.chatPlan !== "none" &&
					chatPlanCreditsRemaining <= 0 &&
					devPlanCreditsRemaining <= 0
				) {
					const renewalDate = organization.chatPlanExpiresAt
						? new Date(organization.chatPlanExpiresAt).toLocaleDateString()
						: "your next billing date";
					throw new HTTPException(402, {
						message: `No API key set for provider. Chat Plan credit limit reached. Upgrade your plan or wait for renewal on ${renewalDate}.`,
					});
				}
				if (organization.devPlan !== "none" && devPlanCreditsRemaining <= 0) {
					throw buildDevPlanCreditLimitError(
						organization,
						"No API key set for provider. ",
					);
				}
				// See the matching gate above: sponsorship waives only the plain
				// zero-balance case, never a plan allowance.
				if (!sponsoredOnboarding) {
					throw new HTTPException(402, {
						message:
							"No API key set for provider and organization has insufficient credits",
					});
				}
			}

			if (usedProvider === "llmgateway") {
				throw new HTTPException(400, {
					message:
						"Custom models require a provider key configured in your organization settings.",
				});
			}

			const platformCredential =
				pinnedPlatformCredential ??
				(await resolvePlatformCredential(usedProvider, {
					selectionScope: usedInternalModel,
					model: usedInternalModel,
					variant: envVariant,
					organizationId: project.organizationId,
					region: usedRegion,
					requiresServiceTier: isRequestedServiceTier(service_tier),
					rateLimitExemption: providerKeyRateLimitExemption,
				}));
			managedKey = platformCredential.managedKey;
			usedToken = platformCredential.token;
			configIndex = platformCredential.configIndex;
			envVarName = platformCredential.envVarName;
			trackedKeyHealthId = managedKey?.id;

			// Override with region-specific env var if a non-default region is selected.
			// Managed credentials are already selected per region, so this only
			// applies to the env-var path. Health attribution must follow the
			// credential we actually send.
			if (usedRegion && !managedKey && !pinnedPlatformCredential) {
				const regionEnvVarName = getRegionSpecificEnvVarName(
					usedProvider,
					usedRegion,
					envVariant,
				);
				if (regionEnvVarName) {
					const regionToken = process.env[regionEnvVarName];
					if (regionToken) {
						usedToken = regionToken;
						envVarName = regionEnvVarName;
						configIndex = 0;
					}
				}
			}
		}
	} else {
		throw new HTTPException(400, {
			message: `Invalid project mode: ${project.mode}`,
		});
	}

	// Check email verification and rate limits for free models (only when using credits/environment tokens)
	if (
		isModelTrulyFree((finalModelInfo ?? modelInfo) as ModelDefinition) &&
		!providerKey
	) {
		await validateFreeModelUsage(
			c,
			project.organizationId,
			usedInternalModel,
			modelInfo as ModelDefinition,
			// Keyed on the secret-verified signal, not the `onboarding` body flag:
			// that flag is client-supplied, so trusting it let any unverified account
			// use free models by asserting its own onboarding.
			{ skipEmailVerification: sponsoredOnboarding },
		);
	}

	// Consume a rate-limit slot for the chosen provider (routing already filtered rate-limited ones)
	const initialRateLimitProvider = usedProvider;
	{
		const providerRateLimitResult = await consumeProviderRateLimit(
			usedProvider,
			false,
		);

		if (providerRateLimitResult.bypassReason) {
			const scoreEntry = routingMetadata?.providerScores.find(
				(score) => score.providerId === usedProvider,
			);
			if (scoreEntry) {
				scoreEntry.rate_limited = true;
			}
			logger.info("Provider rate limit bypassed for pinned request", {
				organizationId: project.organizationId,
				provider: usedProvider,
				model: modelInfo.id,
				reason: providerRateLimitResult.bypassReason,
			});
		}

		// Race condition: between peek and consume, the window may have filled.
		// Lax and zero caps require an exemption even when every candidate is capped.
		if (!providerRateLimitResult.allowed) {
			if (
				modelChain ||
				(noFallback && requestedProvider) ||
				mustEnforceProviderRateLimit(providerRateLimitResult)
			) {
				await rejectProviderRateLimit(providerRateLimitResult);
			}
			// Otherwise proceed — the provider was the best available option from routing
			logger.warn(
				"Provider rate limit exceeded after routing (race condition), proceeding anyway",
				{
					organizationId: project.organizationId,
					provider: usedProvider,
					model: modelInfo.id,
					blockedBy: getExceededProviderRateLimitLabels(
						providerRateLimitResult.blockedBy,
					),
				},
			);
		}
		// Serving an explicitly requested provider skips provider selection and
		// its pinning, so pin here: the session's later requests then count as
		// ongoing under a soft limit and stay on this provider's prompt cache.
		if (
			sessionStickyEnabled &&
			sessionId &&
			(pendingSessionPins.has(modelInfo.id) ||
				(providerRateLimitResult.allowed &&
					requestedProviderRateLimitPeek &&
					usedProvider === requestedProvider))
		) {
			await createSessionProviderStore(
				project.organizationId,
				modelInfo.id,
				sessionId,
				routingCfg.session.ttlSeconds,
			).set(usedProvider, usedRegion);
		}
	}

	// Check if organization has credits for data retention costs
	// Data storage is billed at $0.01 per 1M tokens, so we need credits when retention is enabled.
	// A sponsored onboarding call is exempt: its storage cost is zeroed below, so
	// there is nothing to fund. Without this, a new account that turned retention
	// on before finishing the wizard hits the very 402 this path exists to avoid.
	// A request image safety blocked is answered with the block, not a 402.
	if (
		organization &&
		retentionLevel === "retain" &&
		!sponsoredOnboarding &&
		!imageSafetyBlocked
	) {
		const { totalAvailableCredits } = getAvailableCredits(organization);

		if (totalAvailableCredits <= 0) {
			throw new HTTPException(402, {
				message:
					"Organization has insufficient credits for data retention. Data retention requires credits for storage costs ($0.01 per 1M tokens). Please add credits or disable data retention in organization settings.",
			});
		}
	}

	if (!usedToken) {
		throw new HTTPException(500, {
			message: `No token`,
		});
	}

	usedApiKeyHash = getApiKeyFingerprint(usedToken);
	routingMetadata = withUsedCredential(
		routingMetadata,
		usedApiKeyHash,
		currentCredentialSource(),
		currentProviderKeyIdentity(),
	);

	// The SA JSON is the long-lived credential (kept in usedApiKeyHash above
	// for health tracking); the short-lived access token travels in the
	// Authorization header, so swap usedToken for downstream header builders.
	// Keep the SA JSON: the endpoint derives the project from it when the
	// credential carries no explicit project setting.
	let vertexServiceAccountJson: string | undefined;
	if (usesServiceAccountAccessToken(usedProvider)) {
		vertexServiceAccountJson = usedToken;
		usedToken = await getGcpServiceAccountAccessToken(usedToken);
	}

	const contentFilterBlocked =
		contentFilterMode === "enabled" &&
		contentFilterMatched &&
		!contentFilterRoutingApplied;

	// Tiered gateway content filter, keyed on the provider the request was routed
	// to. Reuses the env filter's moderation result when it ran on the same
	// classifier so a request never triggers a duplicate moderation call. Only a
	// verdict that can block is awaited; otherwise the classifier runs in the
	// background and its evaluation is attached to the log once it settles.
	let tieredContentFilter: TieredContentFilterOutcome = null;
	let pendingTieredContentFilter: Promise<TieredContentFilterOutcome> | null =
		null;
	const [contentFilterSettings, eligibleProviderKeys] = await Promise.all([
		getContentFilterSettings(),
		routingMetadata
			? resolveEligibleProviderKeys({
					projectMode: project.mode,
					organizationId: project.organizationId,
					provider: usedProvider,
					usedInternalModel,
					serviceTierKeyFilter,
					blockApiTraining,
				})
			: undefined,
	]);
	if (routingMetadata && eligibleProviderKeys) {
		routingMetadata = { ...routingMetadata, eligibleProviderKeys };
	}
	// An edit's markup image is sent beside the messages; screen it with them.
	const contentFilterMessages: BaseMessage[] = image_config?.markup
		? [
				...(messages as BaseMessage[]),
				{
					role: "user",
					content: [
						{
							type: "image_url",
							image_url: { url: image_config.markup.image_url },
						},
					],
				},
			]
		: (messages as BaseMessage[]);
	const tieredContentFilterPlan = await resolveTieredContentFilterPlan(
		organization,
		usedProvider,
		contentFilterSettings,
		undefined,
		{
			hasImageInput:
				buildOpenAIContentFilterImageInputs(contentFilterMessages).length > 0,
			generatesImages:
				isImageGeneration ||
				((finalModelInfo ?? modelInfo) as ModelDefinition).output?.includes(
					"image",
				) === true,
		},
	);
	// An image safety block needs no further classification.
	if (tieredContentFilterPlan && !imageSafetyBlocked) {
		const started = await startTieredContentFilter({
			plan: tieredContentFilterPlan,
			messages: contentFilterMessages,
			context: contentFilterContext,
			signal: c.req.raw.signal,
			imagesAllowed: openAiContentFilterAllowed,
			classifierAllowed: contentFilterClassifierAllowed,
			// The env filter never saw the markup image.
			existing: image_config?.markup ? null : envContentFilterResult,
			imagesCleared,
			imageModeration: withoutFailedImages(imageModeration),
			origin: {
				endpoint: "chat",
				model: usedInternalModel,
				zeroDataRetention: zeroDataRetentionEnabled,
			},
		});
		tieredContentFilter = started.outcome;
		pendingTieredContentFilter = started.pending;
	}
	const tierContentFilterBlocked = isContentFilterBlocked(
		tieredContentFilter?.evaluation,
	);

	const contentFilterLogFields = (tiered: TieredContentFilterOutcome) => {
		const evaluation = tiered?.evaluation ?? null;
		const results = envContentFilterResult ? [envContentFilterResult] : [];
		for (const result of tiered?.results ?? []) {
			if (!results.includes(result)) {
				results.push(result);
			}
		}
		return {
			// Preserve monitor tagging, and also tag successful reroutes triggered
			// by a gateway content-filter match so the decision remains visible.
			tagged:
				(contentFilterMode === "monitor" && contentFilterMatched) ||
				contentFilterRoutingApplied ||
				evaluation?.violation === true,
			// Stored for every moderated request; the 30-day data retention cleanup
			// nulls it again, so the extra jsonb per sampled row is bounded.
			response: getContentFilterLogResponse(results),
			evaluation,
		};
	};
	// Images flagged, blocked or unscreenable under fail-closed never stay in
	// the log, matching what the client is refused.
	const withholdsImages = (outcome: {
		flagged: boolean;
		action: string;
	}): boolean =>
		outcome.flagged ||
		outcome.action === "blocked" ||
		outcome.action === "failed_closed";
	// Screen of the images the model returns; set once the response is in.
	let outputImageScan: StartedImageSafetyScan | null = null;
	const publishLog = async (
		tiered: TieredContentFilterOutcome,
		logData: Parameters<typeof _insertLog>[0],
		options?: Parameters<typeof _insertLog>[1],
	) => {
		const contentFilter = contentFilterLogFields(tiered);
		// Images image safety flagged never stay in the customer-visible log. A
		// follow-up search round does not know the first round's verdict, so
		// it keeps no images in its log at all.
		const redactFlaggedImages =
			Array.isArray(logData.messages) &&
			((webSearchLoopRound?.followUp === true && imageSafetyActive) ||
				(imageSafetyScan !== null &&
					withholdsImages(await imageSafetyScan.outcome)));
		// A withheld generated image lives in the raw provider response.
		const redactGeneratedImages =
			outputImageScan !== null &&
			withholdsImages(await outputImageScan.outcome);
		return await _insertLog(
			{
				...logData,
				// Debug payloads carry the same images; they are dropped.
				...(redactFlaggedImages
					? {
							messages: redactImages(logData.messages as BaseMessage[]),
							rawRequest: null,
							upstreamRequest: null,
						}
					: {}),
				...(redactGeneratedImages
					? {
							rawResponse: null,
							upstreamResponse: null,
							// Image generations log their images as data URLs.
							...(typeof logData.content === "string"
								? {
										content: logData.content.replace(
											/data:image\/[\w.+-]+;base64,[\w+/=]+/g,
											"[image removed]",
										),
									}
								: {}),
						}
					: {}),
				sessionId: logData.sessionId ?? sessionId ?? null,
				apiOrigin: logData.apiOrigin ?? apiOrigin,
				promptId: promptExpansion.applied?.promptId ?? null,
				promptVersion: promptExpansion.applied?.version ?? null,
				promptLabel: promptExpansion.applied?.label ?? null,
				internalContentFilter: contentFilter.tagged
					? true
					: logData.internalContentFilter,
				gatewayContentFilterResponse:
					logData.gatewayContentFilterResponse ?? contentFilter.response,
				gatewayContentFilterEvaluation:
					logData.gatewayContentFilterEvaluation ?? contentFilter.evaluation,
			},
			// Default the retention level from the resolved organization so payload
			// fields are stripped before publishing to the log queue for
			// non-retaining orgs. A caller-supplied value still wins.
			{
				retentionLevel,
				providerTokens: logData.retried ? undefined : providerTokens,
				...options,
			},
		);
	};
	const insertLog = async (
		logData: Parameters<typeof _insertLog>[0],
		options?: Parameters<typeof _insertLog>[1],
	): Promise<void> => {
		// A background image scan also decides what the row may keep.
		const backgroundImageScans = [imageSafetyScan, outputImageScan]
			.filter((scan) => scan !== null && !scan.blocking)
			.map((scan) => scan!.outcome);
		if (!pendingTieredContentFilter && backgroundImageScans.length === 0) {
			await publishLog(tieredContentFilter, logData, options);
			return;
		}
		const id = logData.id ?? shortid();
		logData = { ...logData, id };
		await holdWalletCostEarly(logData, id);
		// Never hold the response for a background evaluation: publish the row
		// once it settles.
		const deferredWrite = Promise.all([
			pendingTieredContentFilter ?? tieredContentFilter,
			...backgroundImageScans,
		])
			.then(async ([tiered]) => await publishLog(tiered, logData, options))
			.catch((error: unknown) => {
				logger.error("Failed to insert log after content filter", {
					requestId,
					error: toError(error),
				});
			});
		// An error answer would otherwise be logged a second time meanwhile.
		if (!logData.retried) {
			markRequestLogged(logData.id);
		}
		// A background response waits for this row to learn what it billed.
		trackHopLogWrite(logData.id, deferredWrite);
		void trackPendingWork(deferredWrite);
	};

	if (contentFilterBlocked || tierContentFilterBlocked || imageSafetyBlocked) {
		// A child-safety block points to help resources; the env keyword filter has no groups.
		const contentFilterMessage = imageSafetyBlocked
			? GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
			: tierContentFilterBlocked && tieredContentFilter
				? getContentFilterEvaluationMessage(
						tieredContentFilterPlan,
						tieredContentFilter.evaluation,
					)
				: GATEWAY_CONTENT_FILTER_MESSAGE;
		const contentFilterResponseId = `chatcmpl-${Date.now()}`;
		const contentFilterCreated = Math.floor(Date.now() / 1000);

		// Log the filtered request under the model it was routed to; it never
		// reached that provider, so the usage rollups skip it by finish reason.
		try {
			await insertLog(
				{
					...createLogEntry(
						requestId,
						project,
						apiKey,
						undefined,
						usedModelFormatted,
						usedModelMapping,
						usedProvider,
						requestedModel,
						requestedProvider,
						// Flagged images never reach the customer-visible log; the
						// preserved payload keeps them, encrypted.
						(imageSafetyBlocked
							? redactImages(messages as BaseMessage[])
							: messages) as any[],
						temperature,
						max_tokens,
						top_p,
						frequency_penalty,
						presence_penalty,
						undefined,
						undefined,
						effort as "low" | "medium" | "high" | undefined,
						response_format,
						tools,
						tool_choice,
						source,
						customHeaders,
						c.req.header("x-debug") === "true",
						c.req.header("user-agent"),
					),
					...(modelChain && { id: finalLogId }),
					content: contentFilterMessage,
					responseSize: contentFilterMessage.length,
					finishReason: "llmgateway_content_filter",
					unifiedFinishReason: "content_filter",
					internalContentFilter: true,
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: false,
					streamed: !!stream,
					canceled: false,
					errorDetails: null,
					duration: 0,
					timeToFirstToken: null,
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					requestCost: 0,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost: 0,
					estimatedCost: false,
					discount: null,
					pricingTier: null,
					dataStorageCost: "0",
				},
				{ retentionLevel },
			);
		} catch {
			// Silently ignore logging failures
		}

		if (stream) {
			return streamSSE(c, async (sseStream) => {
				const chunk = {
					id: contentFilterResponseId,
					object: "chat.completion.chunk",
					created: contentFilterCreated,
					model: requestedModel,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: contentFilterMessage,
							},
							finish_reason: "content_filter",
						},
					],
				};
				await sseStream.writeSSE({
					data: JSON.stringify(chunk),
					id: "0",
				});
				await sseStream.writeSSE({ data: "[DONE]" });
			});
		}

		return c.json({
			id: contentFilterResponseId,
			object: "chat.completion",
			created: contentFilterCreated,
			model: requestedModel,
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: contentFilterMessage,
					},
					finish_reason: "content_filter",
				},
			],
			usage: {
				prompt_tokens: 0,
				completion_tokens: 0,
				total_tokens: 0,
			},
		});
	}

	// Check if the selected provider supports reasoning (from specific mapping, not
	// any). Resolves the exact (providerId, region) mapping when available and falls
	// back to the region-agnostic mapping otherwise — unpinned routing leaves
	// `modelInfo.providers` un-expanded (root mapping only, `region: undefined`)
	// while `usedRegion` resolves to a concrete value (e.g. AWS Bedrock's `global`),
	// so an exact-region lookup would silently drop reasoning support.
	const selectedProviderMapping = selectProviderMapping(
		modelInfo.providers,
		usedProvider,
		usedRegion,
	);
	let supportsReasoning = selectedProviderMapping?.reasoning === true;
	let splitTaggedReasoning =
		selectedProviderMapping?.splitTaggedReasoning === true;
	let healStreamingJsonOutput =
		selectedProviderMapping?.healStreamingJsonOutput === true;

	// Check if messages contain existing tool calls or tool results
	// If so, use Chat Completions API instead of Responses API
	const hasExistingToolCalls = messages.some(
		(msg: any) => msg.tool_calls ?? msg.role === "tool",
	);

	// Settings of whichever database-backed credential is active: the BYOK
	// provider key, or the platform-managed credential serving credits mode
	// (whose `config` column replaces the provider's LLM_* env vars).
	const credentialOptions = providerKey
		? (providerKey.options ?? undefined)
		: managedCredentialOptions(managedKey);
	const credentialBaseUrl = providerKey
		? (providerKey.baseUrl ?? undefined)
		: undefined;
	// A managed credential describes itself completely, so env vars must not
	// leak into its endpoint resolution any more than they do for BYOK.
	const usesDatabaseCredential =
		providerKey !== undefined || managedKey !== undefined;

	// Strip :region suffix, then apply azure_deployment_name override if set
	// so users can target deployments whose names differ from the registry.
	const azureDeploymentName =
		usedProvider === "azure"
			? credentialOptions?.azure_deployment_name
			: undefined;
	const upstreamModelName =
		azureDeploymentName ||
		getUpstreamModelId(
			usedProvider,
			usedInternalModel,
			usedExternalId,
			usedRegion,
			{
				providerKeyOptions: credentialOptions,
				skipEnvVars: usesDatabaseCredential,
				configIndex,
				variant: envVariant,
			},
		);

	// Resolve the Google Vertex token type from the live request state so the
	// endpoint (`?key=` query param) and the headers (`Authorization: Bearer`)
	// always agree. Reads the current `let`s so it stays correct across retries
	// that mutate provider/key/configIndex via applyContext.
	//
	// A region-specific env override replaces `usedToken` while keeping
	// `providerKey` set and clearing `trackedKeyHealthId`; in that case the DB
	// key is no longer the active credential, so its token-type option must not
	// apply and env-based resolution should win. Hence we gate on
	// `trackedKeyHealthId`, not `providerKey`.
	function resolveActiveVertexTokenType(): VertexTokenType | undefined {
		if (transportProvider !== "google-vertex") {
			return undefined;
		}
		if (usedProvider !== "google-vertex") {
			return "api-key";
		}
		const dbKeyIsActiveCredential = trackedKeyHealthId !== undefined;
		return resolveVertexTokenType(
			usedProvider,
			dbKeyIsActiveCredential ? credentialOptions : undefined,
			configIndex,
			dbKeyIsActiveCredential,
			envVariant,
		);
	}

	// EU mode: last check on the elected deployment and credential before the
	// endpoint is resolved. Candidate lists are already EU-only; this keeps any
	// path that bypassed them from reaching a non-EU deployment.
	if (usedProvider && isEuGatewayMode()) {
		assertEuResidentCandidate(
			requestedModel,
			{ providerId: usedProvider, region: usedRegion, customProviderName },
			providerKey,
		);
	}

	try {
		if (!usedProvider) {
			throw new HTTPException(400, {
				message: "No provider available for the requested model",
			});
		}

		// A custom Airside carrier has no catalogue endpoint definition: route
		// it like a BYOK custom provider, to the OpenAI-compatible base URL
		// registered on its approved claim.
		const activeVertexTokenType = resolveActiveVertexTokenType();
		const endpointProvider = airsideCustomBaseUrl ? "custom" : usedProvider;
		const buildUrl = (endpointOptions: typeof credentialOptions) =>
			getProviderEndpoint(
				endpointProvider,
				credentialBaseUrl ?? airsideCustomBaseUrl,
				upstreamModelName,
				isGoogleCompatibleProvider(transportProvider)
					? usedToken
					: vertexServiceAccountJson,
				stream,
				supportsReasoning,
				hasExistingToolCalls,
				endpointOptions,
				configIndex,
				isImageGeneration,
				usedRegion,
				usesDatabaseCredential,
				usedInternalModel,
				activeVertexTokenType,
				envVariant,
				getRequestApiFormat(getUsedProviderMapping(), !!webSearchTool),
			);
		url = await routeProjectlessVertexEndpoint(
			buildUrl(credentialOptions),
			usedProvider === "google-vertex" &&
				!airsideCustomBaseUrl &&
				activeVertexTokenType === "api-key"
				? usedToken
				: undefined,
			(project) =>
				buildUrl({ ...credentialOptions, google_vertex_project_id: project }),
			getProviderFetch(credentialBaseUrl),
		);

		// If region is still unset but the provider supports regions, resolve the
		// default region so it appears in logs and metadata. A region-less Vertex
		// mapping runs wherever its credential points, so it stays region-less.
		if (!usedRegion) {
			const providerDef = providers.find((p) => p.id === usedProvider) as
				{ regionConfig?: { defaultRegion: string } } | undefined;
			if (
				providerDef?.regionConfig &&
				(getRegionScopedDefaultRegion(usedProvider) !== undefined ||
					modelHasRegionalMappingsForProvider(
						finalModelInfo ?? modelInfo,
						usedProvider,
					))
			) {
				usedRegion = providerDef.regionConfig.defaultRegion;
			}
		}

		// Re-compute usedModelFormatted now that region may have been resolved
		if (usedRegion) {
			usedModelFormatted = formatUsedModelForDisplay(
				usedProvider,
				usedInternalModel,
				customProviderName,
				usedRegion,
			);
		}
	} catch (error) {
		if (error instanceof EuResidencyError) {
			throw modelNotAvailableInRegionError(requestedModel);
		}
		if (usedProvider === "llmgateway" && usedInternalModel !== "custom") {
			throw new HTTPException(400, {
				message: `Invalid model: ${usedInternalModel} for provider: ${usedProvider}`,
			});
		}

		// A malformed setting on the organization's own provider key is a
		// client configuration error, not a gateway fault. The same error from a
		// managed credential or env var stays a 500: that is our config.
		if (providerKey && error instanceof ProviderConfigError) {
			const message = `Could not use provider: ${usedProvider}. ${error.message}. Replace the provider key with one whose settings are valid.`;
			await logGatewayRejection({
				message,
				statusCode: 400,
				statusText: "Bad Request",
				cause: "invalid_provider_key_settings",
			});
			throw new HTTPException(400, { message });
		}

		throw new HTTPException(500, {
			message: `Could not use provider: ${usedProvider}. ${error instanceof Error ? error.message : ""}`,
		});
	}

	let useResponsesApi = url?.includes("/responses") ?? false;

	if (!url) {
		throw new HTTPException(400, {
			message: `No base URL set for provider: ${usedProvider}. Please add a base URL in your settings.`,
		});
	}

	// Credential selection can move the route to another region.
	if (
		usedRegion !== initialPriceRegion &&
		!routeWithinMaxPrice(usedProvider, usedRegion)
	) {
		await rejectRoute(maxPriceRejection);
	}

	// Check if caching is enabled for this project. Dev plan orgs never get
	// gateway-level response caching — the feature is offered only on regular
	// (non-devpass) organizations.
	const {
		enabled: projectCachingEnabled,
		duration: cacheDuration,
		providerCacheControlMode: configuredProviderCacheControlMode,
		providerCacheAutoTtl: configuredProviderCacheAutoTtl,
	} = await isCachingEnabled(project.id);
	const providerCacheAutoTtl = hasInternalClientCacheMarkers(c)
		? "5m"
		: configuredProviderCacheAutoTtl;
	const providerCacheControlMode = zeroDataRetentionEnabled
		? "off"
		: configuredProviderCacheControlMode;
	// Per-request opt-out, mirroring X-No-Fallback. Agent workloads that retry a
	// byte-identical request expect a fresh sample rather than a replay, so let
	// a caller bypass the response cache (both read and write) without turning
	// the project setting off.
	const noCache = !!modelChain || c.req.header("x-no-cache") === "true";
	// Shared sessions (enterprise): set when this request takes part. Its
	// answer draws on one member's earlier sessions, so it is neither cached
	// nor replayed for another caller.
	const sharedSessionsConfig = resolveSharedSessionParticipation({
		organization,
		project,
		apiKey,
		source,
		sessionId,
		hasFunctionTools: tools?.some((tool) => tool.type === "function") === true,
		zeroDataRetentionEnabled: zeroDataRetentionEnabled || sponsoredOnboarding,
	});
	// A cached generated image would skip the output screen, so image models
	// are not cached while image safety is on.
	// Read before dispatch, so the output screen never needs a second read
	// after the provider has already generated (and billed) the image.
	const outputImageSafetySettings =
		isImageGeneration ||
		((finalModelInfo ?? modelInfo) as ModelDefinition).output?.includes(
			"image",
		) === true
			? (imageSafetySettings ?? (await getContentFilterSettings()))
			: null;
	const screensGeneratedImages =
		outputImageSafetySettings !== null &&
		isImageSafetyActive(outputImageSafetySettings, organization);
	// EU mode stores no content, so it never caches responses.
	const cachingEnabled =
		max_price !== undefined ||
		organization.devPlan !== "none" ||
		noCache ||
		zeroDataRetentionEnabled ||
		sharedSessionsConfig !== null ||
		screensGeneratedImages ||
		isEuGatewayMode()
			? false
			: projectCachingEnabled;

	let cacheKey: string | null = null;
	let streamingCacheKey: string | null = null;

	if (cachingEnabled) {
		const cachePayload = {
			provider: usedProvider,
			model: usedInternalModel,
			messages,
			temperature,
			max_tokens,
			top_p,
			frequency_penalty,
			presence_penalty,
			response_format,
			tools: tools?.length ? tools : undefined,
			tool_choice,
			parallel_tool_calls,
			webSearchTool: webSearchTool ?? cachedOnlyWebSearchTool,
			reasoning_effort,
			reasoning_max_tokens,
			// Schema documents omitting reasoning.context as equivalent to "auto"
			reasoning_context:
				reasoning_context === "auto" ? undefined : reasoning_context,
			reasoning_mode,
			prompt_cache_key,
			prompt_cache_retention,
			prompt_cache_options,
			n,
			service_tier,
			// A reply cached without safeguard verdicts must not answer a request
			// that asked for them, or Claude Code falls back to its billed classifier.
			anthropic_safeguards: anthropicSafeguards,
			// /v1/messages replies carry Anthropic-only fields chat completions
			// replies leave out. Undefined keeps existing keys unchanged.
			messages_endpoint: apiOrigin === "messages" || undefined,
			verbosity,
			effort,
			image_config,
			sensitive_word_check,
			plugins: plugins?.length ? plugins : undefined,
			stop,
			seed,
		};

		if (stream) {
			streamingCacheKey = generateStreamingCacheKey(project.id, cachePayload);
			const cachedStreamingResponse =
				await getStreamingCache(streamingCacheKey);
			if (cachedStreamingResponse?.metadata.completed) {
				// Extract final content and metadata from cached chunks
				let fullContent = "";
				let fullRefusal = "";
				let fullReasoningContent = "";
				let promptTokens = null;
				let completionTokens = null;
				let totalTokens = null;
				let reasoningTokens = null;
				let cachedTokens = null;
				let cacheWriteTokens: number | null = null;
				let cacheWrite5mTokens: number | null = null;
				let cacheWrite1hTokens: number | null = null;
				let audioInputTokens: number | null = null;
				let rawCachedResponseData = ""; // Raw SSE data from cached response
				let cachedResponseSize = 0; // Track size incrementally to avoid expensive stringify

				for (const chunk of cachedStreamingResponse.chunks) {
					// Track response size incrementally (sum of chunk data lengths + overhead)
					cachedResponseSize += chunk.data.length + 50; // 50 bytes overhead per chunk for metadata
					// Reconstruct raw SSE data for logging only in debug mode and within size limit
					if (debugMode && rawCachedResponseData.length < MAX_RAW_DATA_SIZE) {
						const sseString = `${chunk.event ? `event: ${chunk.event}\n` : ""}data: ${chunk.data}${chunk.eventId ? `\nid: ${chunk.eventId}` : ""}\n\n`;
						rawCachedResponseData += sseString;
					}

					try {
						// Skip "[DONE]" markers as they are not JSON
						if (chunk.data === "[DONE]") {
							continue;
						}

						const chunkData = JSON.parse(chunk.data);

						// Extract content and reasoning from every choice so a cached
						// n > 1 stream replay reconstructs the full logging buffer
						// rather than only choice 0.
						if (Array.isArray(chunkData.choices)) {
							for (const choice of chunkData.choices) {
								if (typeof choice?.delta?.content === "string") {
									fullContent += choice.delta.content;
								}
								if (typeof choice?.delta?.refusal === "string") {
									fullRefusal += choice.delta.refusal;
								}
								if (typeof choice?.delta?.reasoning === "string") {
									fullReasoningContent += choice.delta.reasoning;
								}
							}
						}

						// Extract usage information (usually in the last chunks)
						if (chunkData.usage) {
							if (chunkData.usage.prompt_tokens) {
								promptTokens = chunkData.usage.prompt_tokens;
							}
							if (chunkData.usage.completion_tokens) {
								completionTokens = chunkData.usage.completion_tokens;
							}
							if (chunkData.usage.total_tokens) {
								totalTokens = chunkData.usage.total_tokens;
							}
							if (chunkData.usage.reasoning_tokens) {
								reasoningTokens = chunkData.usage.reasoning_tokens;
							}
							if (chunkData.usage.prompt_tokens_details?.cached_tokens) {
								cachedTokens =
									chunkData.usage.prompt_tokens_details.cached_tokens;
							}
							const chunkCacheWrite =
								chunkData.usage.prompt_tokens_details?.cache_write_tokens ??
								chunkData.usage.prompt_tokens_details?.cache_creation_tokens;
							if (chunkCacheWrite !== undefined && chunkCacheWrite !== null) {
								cacheWriteTokens = chunkCacheWrite;
							}
							const chunkCacheWrite5m =
								chunkData.usage.prompt_tokens_details?.cache_creation
									?.ephemeral_5m_input_tokens;
							if (
								chunkCacheWrite5m !== undefined &&
								chunkCacheWrite5m !== null
							) {
								cacheWrite5mTokens = chunkCacheWrite5m;
							}
							const chunkCacheWrite1h =
								chunkData.usage.prompt_tokens_details?.cache_creation
									?.ephemeral_1h_input_tokens;
							if (
								chunkCacheWrite1h !== undefined &&
								chunkCacheWrite1h !== null
							) {
								cacheWrite1hTokens = chunkCacheWrite1h;
							}
							const chunkAudioTokens =
								chunkData.usage.prompt_tokens_details?.audio_tokens;
							if (chunkAudioTokens !== undefined && chunkAudioTokens !== null) {
								audioInputTokens = chunkAudioTokens;
							}
						}
					} catch (e) {
						// Skip malformed chunks
						logger.warn("Failed to parse cached chunk", {
							error: e instanceof Error ? e : new Error(String(e)),
						});
					}
				}

				// Log the cached streaming request with reconstructed content
				// Extract plugin IDs for logging (cached streaming)
				const cachedStreamingPluginIds = plugins?.map((p) => p.id) ?? [];

				const baseLogEntry = createLogEntry(
					requestId,
					project,
					apiKey,
					providerKey?.id,
					usedModelFormatted,
					usedModelMapping,
					usedProvider,
					initialRequestedModel,
					requestedProvider,
					messages,
					temperature,
					max_tokens,
					top_p,
					frequency_penalty,
					presence_penalty,
					reasoning_effort,
					reasoning_max_tokens,
					effort,
					response_format,
					tools,
					tool_choice,
					source,
					customHeaders,
					debugMode,
					userAgent,
					image_config,
					routingMetadata,
					rawBody,
					rawCachedResponseData, // Raw SSE data from cached response
					null, // No upstream request for cached response
					rawCachedResponseData, // Raw SSE data from cached response (same for both)
					cachedStreamingPluginIds,
					undefined, // No plugin results for cached response
				);

				// Calculate costs for cached response
				const costs = await calculateCosts(
					usedInternalModel,
					usedProvider,
					usedRegion ?? null,
					promptTokens ?? null,
					completionTokens ?? null,
					cachedTokens ?? null,
					undefined,
					reasoningTokens ?? null,
					0, // outputImageCount
					undefined, // imageSize
					0, // inputImageCount: cached prompt tokens already include images
					null, // webSearchCount
					project.organizationId,
					undefined,
					null,
					null,
					{
						cacheWriteTokens,
						cacheWrite1hTokens,
						audioInputTokens,
						explicitCacheUsed,
						customPricing: customPricingMapping,
					},
				);

				await insertLogEntry({
					...baseLogEntry,
					providerKeyId: trackedKeyHealthId ?? null,
					id: finalLogId,
					duration: 0, // No processing time for cached response
					timeToFirstToken: null, // Not applicable for cached response
					timeToFirstReasoningToken: null, // Not applicable for cached response
					responseSize: cachedResponseSize,
					content: withRefusal(fullContent, fullRefusal) || null,
					reasoningContent: fullReasoningContent || null,
					finishReason: cachedStreamingResponse.metadata.finishReason,
					promptTokens:
						(costs.promptTokens ?? promptTokens)?.toString() ?? null,
					completionTokens: completionTokens?.toString() ?? null,
					totalTokens: costs.imageInputTokens
						? (
								(costs.promptTokens ?? promptTokens ?? 0) +
								(completionTokens ?? 0)
							).toString()
						: (totalTokens?.toString() ?? null),
					reasoningTokens: reasoningTokens?.toString() ?? null,
					cachedTokens: cachedTokens?.toString() ?? null,
					cacheWriteTokens: cacheWriteTokens?.toString() ?? null,
					cacheWrite5mTokens: cacheWrite5mTokens?.toString() ?? null,
					cacheWrite1hTokens: cacheWrite1hTokens?.toString() ?? null,
					hasError: false,
					streamed: true,
					canceled: false,
					errorDetails: null,
					// Gateway response cache hits are served entirely from Redis with no
					// upstream provider call, so they are free. Keep token counts for
					// analytics but record zero cost (matches the worker's `!cached`
					// billing skip and the documented `cost: 0` dashboard behavior).
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					cacheWriteInputCost: 0,
					requestCost: 0,
					webSearchCost: 0,
					imageInputTokens: costs.imageInputTokens?.toString() ?? null,
					imageOutputTokens: costs.imageOutputTokens?.toString() ?? null,
					imageInputCost: 0,
					imageOutputCost: 0,
					audioInputTokens: costs.audioInputTokens?.toString() ?? null,
					audioInputCost: 0,
					cost: 0,
					estimatedCost: costs.estimatedCost,
					discount: costs.discount ?? null,
					pricingTier: costs.pricingTier ?? null,
					pricingPeriod: costs.pricingPeriod ?? null,
					dataStorageCost: "0",
					cached: true,
					toolResults:
						(cachedStreamingResponse.metadata as { toolResults?: any })
							?.toolResults ?? null,
				});

				const cachedResponseMetadata = {
					...buildFinalResponseMetadata(costs.discount ?? null),
					cached: true,
				};
				c.header("x-llmgateway-cache", "HIT");
				let hasMetadataChunk = false;
				for (
					let chunkIndex = cachedStreamingResponse.chunks.length - 1;
					chunkIndex >= 0;
					chunkIndex--
				) {
					const chunk = cachedStreamingResponse.chunks[chunkIndex];
					if (!chunk) {
						continue;
					}
					const isMetadataChunk = (() => {
						if (chunk.data === "[DONE]") {
							return false;
						}
						try {
							const parsed: unknown = JSON.parse(chunk.data);
							return (
								typeof parsed === "object" &&
								parsed !== null &&
								!Array.isArray(parsed) &&
								("usage" in parsed || "metadata" in parsed)
							);
						} catch {
							return false;
						}
					})();
					if (isMetadataChunk) {
						hasMetadataChunk = true;
						break;
					}
				}

				// Return cached streaming response by replaying chunks with original timing
				return streamSSE(
					c,
					async (stream) => {
						let previousTimestamp = 0;

						for (const chunk of cachedStreamingResponse.chunks) {
							// Calculate delay based on original chunk timing
							const delay = Math.max(0, chunk.timestamp - previousTimestamp);
							// Cap the delay to prevent excessively long waits (max 1 second)
							const cappedDelay = Math.min(delay, 1000);

							if (cappedDelay > 0) {
								await new Promise<void>((resolve) => {
									setTimeout(() => resolve(), cappedDelay);
								});
							}

							let data = chunk.data;
							if (hasMetadataChunk && chunk.data !== "[DONE]") {
								let parsed: Record<string, unknown> | undefined;
								try {
									const parsedValue: unknown = JSON.parse(chunk.data);
									if (
										typeof parsedValue === "object" &&
										parsedValue !== null &&
										!Array.isArray(parsedValue) &&
										("usage" in parsedValue || "metadata" in parsedValue)
									) {
										parsed = parsedValue;
									}
								} catch {
									parsed = undefined;
								}
								if (parsed) {
									const metadata =
										typeof parsed.metadata === "object" &&
										parsed.metadata !== null &&
										!Array.isArray(parsed.metadata)
											? parsed.metadata
											: {};
									data = JSON.stringify({
										...parsed,
										// The replay is free; the stored chunk still carries the
										// original call's cost.
										...(parsed.usage
											? {
													usage: zeroCostsOnCachedResponseUsage(
														parsed.usage as Record<string, unknown>,
													),
												}
											: {}),
										metadata: {
											...metadata,
											...cachedResponseMetadata,
										},
									});
								}
							} else if (!hasMetadataChunk && chunk.data === "[DONE]") {
								// No usage/metadata chunk in the cached stream — emit a
								// synthetic metadata chunk before [DONE] so consumers always
								// receive logId, organizationId, projectId, and discount.
								await stream.writeSSE({
									data: JSON.stringify({ metadata: cachedResponseMetadata }),
									id: `${chunk.eventId}-metadata`,
								});
							}

							await stream.writeSSE({
								data,
								id: String(chunk.eventId),
								event: chunk.event,
							});

							previousTimestamp = chunk.timestamp;
						}
					},
					async (error) => {
						if (error.name === "AbortError") {
							logger.info("Cached stream replay aborted by client", {
								path: c.req.path,
							});
						} else {
							logger.error("Error replaying cached stream", error);
						}
					},
				);
			}
		} else {
			cacheKey = generateCacheKey(project.id, cachePayload);
			const cachedResponse = cacheKey ? await getCache(cacheKey) : null;
			if (cachedResponse) {
				// Log the cached request
				const duration = 0; // No processing time needed

				// Calculate costs for cached response
				const cachedCosts = await calculateCosts(
					usedInternalModel,
					usedProvider,
					usedRegion ?? null,
					cachedResponse.usage?.prompt_tokens ?? null,
					cachedResponse.usage?.completion_tokens ?? null,
					cachedResponse.usage?.prompt_tokens_details?.cached_tokens ?? null,
					undefined,
					cachedResponse.usage?.reasoning_tokens ?? null,
					0, // outputImageCount
					undefined, // imageSize
					0, // inputImageCount: cached prompt tokens already include images
					null, // webSearchCount
					project.organizationId,
					undefined,
					null,
					null,
					{
						cacheWriteTokens:
							cachedResponse.usage?.prompt_tokens_details?.cache_write_tokens ??
							cachedResponse.usage?.prompt_tokens_details
								?.cache_creation_tokens ??
							null,
						cacheWrite1hTokens:
							cachedResponse.usage?.prompt_tokens_details?.cache_creation
								?.ephemeral_1h_input_tokens ?? null,
						audioInputTokens:
							cachedResponse.usage?.prompt_tokens_details?.audio_tokens ?? null,
						explicitCacheUsed,
						customPricing: customPricingMapping,
					},
				);

				// A replay is served from Redis with no upstream call, so it is free
				// and must not report the original call's cost. Mark it explicitly
				// too — byte-identical bodies are otherwise indistinguishable from a
				// fresh sample, and the replayed usage (e.g. a prompt-cache write)
				// describes the original request, not this one.
				const responseForCurrentRequest =
					withCurrentRequestMetadataOnOpenAiResponse(
						{
							...cachedResponse,
							usage: zeroCostsOnCachedResponseUsage(cachedResponse.usage),
						},
						requestId,
						{
							logId: finalLogId,
							organizationId: project.organizationId,
							projectId: apiKey.projectId,
							discount: cachedCosts.discount ?? null,
							cached: true,
						},
					);
				c.header("x-llmgateway-cache", "HIT");

				// Extract plugin IDs for logging (cached non-streaming)
				const cachedPluginIds = plugins?.map((p) => p.id) ?? [];

				const baseLogEntry = createLogEntry(
					requestId,
					project,
					apiKey,
					providerKey?.id,
					usedModelFormatted,
					usedModelMapping,
					usedProvider,
					initialRequestedModel,
					requestedProvider,
					messages,
					temperature,
					max_tokens,
					top_p,
					frequency_penalty,
					presence_penalty,
					reasoning_effort,
					reasoning_max_tokens,
					effort,
					response_format,
					tools,
					tool_choice,
					source,
					customHeaders,
					debugMode,
					userAgent,
					image_config,
					routingMetadata,
					rawBody,
					responseForCurrentRequest,
					null, // No upstream request for cached response
					responseForCurrentRequest, // upstream response is same as cached response
					cachedPluginIds,
					undefined, // No plugin results for cached response
				);

				// Estimate cached response size based on content to avoid expensive stringify.
				// Aggregate every choice so n > 1 cache hits keep indices > 0 in the log row.
				const cachedChoices = Array.isArray(cachedResponse.choices)
					? cachedResponse.choices
					: [];
				let cachedContent: string | null = null;
				let cachedRefusal: string | null = null;
				let cachedReasoningContent: string | null = null;
				for (const cachedChoice of cachedChoices) {
					const choiceContent = cachedChoice?.message?.content;
					if (typeof choiceContent === "string") {
						cachedContent = (cachedContent ?? "") + choiceContent;
					}
					const choiceRefusal = cachedChoice?.message?.refusal;
					if (typeof choiceRefusal === "string") {
						cachedRefusal = (cachedRefusal ?? "") + choiceRefusal;
					}
					const choiceReasoning = cachedChoice?.message?.reasoning;
					if (typeof choiceReasoning === "string") {
						cachedReasoningContent =
							(cachedReasoningContent ?? "") + choiceReasoning;
					}
				}
				const estimatedCachedSize =
					(cachedContent?.length ?? 0) +
					(cachedRefusal?.length ?? 0) +
					(cachedReasoningContent?.length ?? 0) +
					500; // overhead for metadata

				await insertLogEntry({
					...baseLogEntry,
					providerKeyId: trackedKeyHealthId ?? null,
					id: finalLogId,
					duration,
					timeToFirstToken: null, // Not applicable for cached response
					timeToFirstReasoningToken: null, // Not applicable for cached response
					responseSize: estimatedCachedSize,
					content: withRefusal(cachedContent, cachedRefusal),
					reasoningContent: cachedReasoningContent ?? null,
					finishReason: cachedResponse.choices?.[0]?.finish_reason ?? null,
					// Non-streaming responses are cached in OpenAI format, so the
					// stored finish_reason is already normalized (e.g. "stop"). Map it
					// with the OpenAI (default) branch by passing a null provider —
					// mapping it against the upstream provider's native format (e.g.
					// "anthropic", which never emits "stop") would resolve to UNKNOWN
					// and log a spurious "Unknown finish reason encountered" error.
					unifiedFinishReason: getUnifiedFinishReason(
						cachedResponse.choices?.[0]?.finish_reason ?? null,
						null,
					),
					promptTokens:
						(
							cachedCosts.promptTokens ?? cachedResponse.usage?.prompt_tokens
						)?.toString() ?? null,
					completionTokens: cachedResponse.usage?.completion_tokens ?? null,
					totalTokens: cachedCosts.imageInputTokens
						? (
								(cachedCosts.promptTokens ??
									cachedResponse.usage?.prompt_tokens ??
									0) +
								(cachedResponse.usage?.completion_tokens ?? 0) +
								(cachedResponse.usage?.reasoning_tokens ?? 0)
							).toString()
						: (cachedResponse.usage?.total_tokens ?? null),
					reasoningTokens: cachedResponse.usage?.reasoning_tokens ?? null,
					cachedTokens:
						cachedResponse.usage?.prompt_tokens_details?.cached_tokens ?? null,
					cacheWriteTokens:
						(
							cachedResponse.usage?.prompt_tokens_details?.cache_write_tokens ??
							cachedResponse.usage?.prompt_tokens_details?.cache_creation_tokens
						)?.toString() ?? null,
					cacheWrite5mTokens:
						cachedResponse.usage?.prompt_tokens_details?.cache_creation?.ephemeral_5m_input_tokens?.toString() ??
						null,
					cacheWrite1hTokens:
						cachedResponse.usage?.prompt_tokens_details?.cache_creation?.ephemeral_1h_input_tokens?.toString() ??
						null,
					hasError: false,
					streamed: false,
					canceled: false,
					errorDetails: null,
					// Gateway response cache hits are served entirely from Redis with no
					// upstream provider call, so they are free. Keep token counts for
					// analytics but record zero cost (matches the worker's `!cached`
					// billing skip and the documented `cost: 0` dashboard behavior).
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					cacheWriteInputCost: 0,
					requestCost: 0,
					webSearchCost: 0,
					imageInputTokens: cachedCosts.imageInputTokens?.toString() ?? null,
					imageOutputTokens: cachedCosts.imageOutputTokens?.toString() ?? null,
					imageInputCost: 0,
					imageOutputCost: 0,
					audioInputTokens: cachedCosts.audioInputTokens?.toString() ?? null,
					audioInputCost: 0,
					cost: 0,
					estimatedCost: cachedCosts.estimatedCost,
					discount: cachedCosts.discount ?? null,
					pricingTier: cachedCosts.pricingTier ?? null,
					pricingPeriod: cachedCosts.pricingPeriod ?? null,
					dataStorageCost: "0",
					cached: true,
					toolResults: cachedResponse.choices?.[0]?.message?.tool_calls ?? null,
				});

				return c.json(
					isInternalApiOrigin(c)
						? responseForCurrentRequest
						: stripRefusalOrderFlag(responseForCurrentRequest),
				);
			}
		}
	}

	// Validate max_tokens against model's maxOutput limit
	if (max_tokens !== undefined && finalModelInfo) {
		const providerMapping = getUsedProviderMapping();

		if (
			providerMapping &&
			"maxOutput" in providerMapping &&
			providerMapping.maxOutput !== undefined
		) {
			if (max_tokens > providerMapping.maxOutput) {
				throw new HTTPException(400, {
					message: `The requested max_tokens (${max_tokens}) exceeds the maximum output tokens allowed for model ${usedInternalModel} (${providerMapping.maxOutput})`,
				});
			}
		}
	}

	// Check if streaming is requested and if the model/provider combination supports it
	// For image generation models, we'll fake streaming by converting the response
	// While image safety is on, any model that can return images answers in
	// one piece, so its images are screened before the client sees them.
	const fakeStreamingForImageGen =
		stream && (isImageGeneration || screensGeneratedImages);
	const streamingSupport =
		getUsedProviderMapping()?.streaming ??
		getModelStreamingSupport(usedInternalModel, usedProvider, usedRegion);
	// When the provider only supports streaming, force it even if the client didn't request it.
	// The upstream request uses effectiveStream; the client response uses stream.
	const forceStream = streamingSupport === "only" && !stream;
	// OpenAI/Azure image streaming only supports n=1. Force SSE for single-image
	// requests to keep the connection alive past Azure's 122s synchronous wall
	// and use AI_STREAMING_TIMEOUT_MS. Collapse the response to JSON (or fake
	// client SSE); batches use the provider's non-streaming response.
	let forceImageStreamUpstream =
		isImageGeneration &&
		(image_config?.n ?? 1) === 1 &&
		supportsImageStreamUpstream(image_config?.output_format) &&
		(usedProvider === "openai" || usedProvider === "azure");
	const effectiveStream = fakeStreamingForImageGen
		? false
		: stream || forceStream;

	if (stream) {
		if (!isImageGeneration && streamingSupport === false) {
			throw new HTTPException(400, {
				message: `Model ${usedInternalModel} with provider ${usedProvider} does not support streaming`,
			});
		}
	}

	// Check if effort parameter is supported by the specific provider being used
	if (effort !== undefined && finalModelInfo) {
		const providerMapping = getUsedProviderMapping();

		if (providerMapping) {
			const params = providerMapping.supportedParameters;
			if (!params?.includes("effort")) {
				throw new HTTPException(400, {
					message: `Model ${usedInternalModel} with provider ${usedProvider} does not support the effort parameter. Try using provider 'anthropic' instead.`,
				});
			}
		}
	}

	// Reject n > 1 when the resolved provider mapping does not advertise
	// supportsN. We only forward n upstream for providers/models that bill
	// input tokens once and accumulate output across choices natively
	// (currently OpenAI Chat Completions and Google Gemini 2.5 models).
	if (n !== undefined && n > 1 && finalModelInfo) {
		const providerMapping = getUsedProviderMapping();
		if (!providerMapping?.supportsN) {
			throw new HTTPException(400, {
				message: `Model ${usedInternalModel} with provider ${usedProvider} does not support the n parameter for multiple choices. Send n separate requests instead.`,
			});
		}
		// Google caps candidateCount at 8 and rejects it entirely on
		// streamGenerateContent, so surface clear 400s instead of opaque
		// upstream INVALID_ARGUMENT errors.
		if (providerMapping.maxN !== undefined && n > providerMapping.maxN) {
			throw new HTTPException(400, {
				message: `Model ${usedInternalModel} with provider ${usedProvider} supports at most ${providerMapping.maxN} choices per request (n <= ${providerMapping.maxN}).`,
			});
		}
		if (effectiveStream && providerMapping.supportsNStreaming === false) {
			throw new HTTPException(400, {
				message: `Model ${usedInternalModel} with provider ${usedProvider} does not support the n parameter for multiple choices with streaming. Send a non-streaming request instead.`,
			});
		}
	}

	// Save original parameters before provider-specific stripping for retry fallback
	const originalRequestParams: OriginalRequestParams = {
		temperature,
		max_tokens,
		top_p,
		frequency_penalty,
		presence_penalty,
	};

	// Strip unsupported parameters based on model's supportedParameters
	const strippedParameters: string[] = [];
	if (finalModelInfo) {
		const providerMapping = getUsedProviderMapping();
		const supported = providerMapping?.supportedParameters;
		if (supported && supported.length > 0) {
			if (temperature !== undefined && !supported.includes("temperature")) {
				temperature = undefined;
				strippedParameters.push("temperature");
			}
			if (top_p !== undefined && !supported.includes("top_p")) {
				top_p = undefined;
				strippedParameters.push("top_p");
			}
			if (
				frequency_penalty !== undefined &&
				!supported.includes("frequency_penalty")
			) {
				frequency_penalty = undefined;
				strippedParameters.push("frequency_penalty");
			}
			if (
				presence_penalty !== undefined &&
				!supported.includes("presence_penalty")
			) {
				presence_penalty = undefined;
				strippedParameters.push("presence_penalty");
			}
			if (max_tokens !== undefined && !supported.includes("max_tokens")) {
				max_tokens = undefined;
				strippedParameters.push("max_tokens");
			}
		}
	}
	// Attach stripped parameters to routing metadata
	if (strippedParameters.length > 0 && routingMetadata) {
		routingMetadata.strippedParameters = strippedParameters;
	}

	// Anthropic does not allow temperature and top_p to be set simultaneously
	if (isAnthropicMessagesProvider(transportProvider)) {
		if (temperature !== undefined && top_p !== undefined) {
			top_p = undefined;
		}
	}

	temperature = clampTemperature(
		temperature,
		usedProvider,
		getUsedProviderMapping(),
	);

	// Check if the request can be canceled
	let requestCanBeCanceled =
		providers.find((p) => p.id === usedProvider)?.cancellation === true;

	const clientDisconnected = () =>
		requestCanBeCanceled && c.req.raw.signal.aborted;

	// For Google providers, enrich messages with cached thought_signatures
	// This is needed for multi-turn tool call conversations with Gemini 3+
	if (
		isGoogleCompatibleProvider(transportProvider) &&
		!zeroDataRetentionEnabled
	) {
		const toolCallsWithoutSignature = messages.flatMap((message) =>
			message.role === "assistant" && Array.isArray(message.tool_calls)
				? message.tool_calls.filter(
						(toolCall) =>
							toolCall.id && !toolCall.extra_content?.google?.thought_signature,
					)
				: [],
		);
		if (toolCallsWithoutSignature.length > 0) {
			try {
				// thought_signature is stored as a plain string, not JSON
				const cachedSignatures = await redisClient.mget(
					...toolCallsWithoutSignature.map(
						(toolCall) => `thought_signature:${toolCall.id}`,
					),
				);
				for (const [index, toolCall] of toolCallsWithoutSignature.entries()) {
					const cachedSignature = cachedSignatures[index];
					if (cachedSignature) {
						// Add to extra_content so transformGoogleMessages can find it
						if (!(toolCall as any).extra_content) {
							(toolCall as any).extra_content = {};
						}
						if (!(toolCall as any).extra_content.google) {
							(toolCall as any).extra_content.google = {};
						}
						(toolCall as any).extra_content.google.thought_signature =
							cachedSignature;
					}
				}
			} catch {
				// Silently fail - thought_signature is optional
			}
		}
	}

	// The tier this attempt will actually be sent at, resolved against the
	// provider, region and credential that were finally selected. Asserted (not
	// silently downgraded) so an explicitly requested tier can never be served —
	// and billed — as standard without the caller knowing.
	const initialForwardedServiceTier = getForwardedServiceTier(
		usedInternalModel,
		usedProvider,
		usedRegion,
		service_tier,
		configIndex,
		envVariant,
	);
	assertServiceTierHonored({
		clientRequestedServiceTier: clientRequestedServiceTier(),
		forwardedServiceTier: initialForwardedServiceTier,
		provider: usedProvider,
		model: usedInternalModel,
		region: usedRegion,
	});

	// The upstream has no native web search, so the gateway searches and adds
	// the results to the prompt. From here on the request is a plain chat
	// request: retries and fallbacks reuse the enriched messages and never
	// search again. A skipped search still clears the tool: the upstream
	// cannot search, and nothing is billed.
	const usedMappingForSearch = getUsedProviderMapping();
	if (
		webSearchTool &&
		usedMappingForSearch &&
		usesGatewayWebSearch(usedMappingForSearch)
	) {
		if (isEuGatewayMode()) {
			throw webSearchNotAvailableInRegionError();
		}
		const engine = resolveGatewayWebSearchEngine(organization?.webSearchEngine);
		const skip = internalWebSearchSkipReason({
			toolChoice: tool_choice,
			engineCompliant:
				!compliancePolicy ||
				isWebSearchEngineCompliant(engine, compliancePolicy, {
					effectiveProviders,
				}),
			// BYOK searches are charged to credits by the worker, so they need
			// credits up front like data retention does.
			unfundedByokSearch:
				currentCredentialSource() === "byok" &&
				!sponsoredOnboarding &&
				!!organization &&
				getAvailableCredits(organization).totalAvailableCredits <= 0,
		});
		if (skip) {
			logger.info("Internal web search skipped", {
				requestId,
				engine,
				reason: skip,
			});
		}
		// Models that call tools search the way native search does: the model
		// decides whether and what to search, reads the results, may search
		// again, then answers. Each model call is its own gateway request.
		// Excluded: a required search the mapping cannot force; /v1/responses,
		// which logs its one request under the response id; and a caller
		// function that already uses the search function's name.
		const canForceSearchFunction = mappingSupportsToolChoice(
			usedMappingForSearch,
			{ type: "function", function: { name: WEB_SEARCH_FUNCTION_NAME } },
		);
		const callerUsesSearchName = (tools ?? []).some(
			(tool) =>
				tool.type === "function" &&
				tool.function.name === WEB_SEARCH_FUNCTION_NAME,
		);
		if (
			!skip &&
			usedMappingForSearch.tools === true &&
			(n === undefined || n <= 1) &&
			usedProvider !== "custom" &&
			!airsideCustomBaseUrl &&
			apiOrigin !== "responses" &&
			!callerUsesSearchName &&
			(!webSearchTool.forced || canForceSearchFunction) &&
			typeof rawBody === "object" &&
			rawBody !== null
		) {
			const {
				web_search: _webSearchFlag,
				web_search_options: _webSearchOptions,
				...loopBody
			} = rawBody as Record<string, unknown>;
			const callerTools = Array.isArray(loopBody.tools)
				? (loopBody.tools as Array<{ type?: string }>).filter(
						(tool) => tool?.type !== "web_search",
					)
				: [];
			const callerToolChoice = loopBody.tool_choice;
			const loopResponse = await runWebSearchLoop({
				body: {
					...loopBody,
					tools: callerTools.length > 0 ? callerTools : undefined,
					tool_choice:
						typeof callerToolChoice === "object" &&
						callerToolChoice !== null &&
						(callerToolChoice as { type?: string }).type === "web_search"
							? undefined
							: callerToolChoice,
				},
				pin: {
					provider: usedProvider,
					model: usedInternalModel,
					region: requestedRegion,
				},
				stream: stream === true,
				forced: webSearchTool.forced === true,
				canForceFunction: canForceSearchFunction,
				maxSearches: webSearchTool.max_uses,
				engine,
				price: GATEWAY_WEB_SEARCH_ENGINES[engine].price,
				requestId,
				dispatch: gatewayRoundDispatcher(c, apiOrigin, requestId),
				search: async (query) =>
					await runInternalWebSearch(
						engine,
						[query],
						webSearchTool!,
						requestId,
						project.organizationId,
					),
				streamResponse: (pipe) =>
					streamSSE(c, async (sseStream) => {
						let eventId = 0;
						await pipe(async (data) => {
							await sseStream.writeSSE({ data, id: String(eventId++) });
						});
					}),
			});
			if (loopResponse) {
				return loopResponse;
			}
		}
		const fallbackQuery = skip
			? null
			: buildWebSearchQuery(messages as BaseMessage[]);
		// An LLM writes the queries and, for an offered tool, decides whether
		// the turn needs a search at all. Only where the policy admits the
		// planner's provider; otherwise the latest message is the query.
		const plan =
			fallbackQuery &&
			(!compliancePolicy ||
				isProviderIdCompliant(WEB_SEARCH_PLANNER_PROVIDER, compliancePolicy, {
					effectiveProviders,
				}))
				? await planWebSearch(
						messages as BaseMessage[],
						webSearchTool.forced === true,
						requestId,
						project.organizationId,
					)
				: null;
		const queries =
			!fallbackQuery || plan?.search === false
				? null
				: plan?.queries.length
					? plan.queries
					: [fallbackQuery];
		const search = queries
			? await runInternalWebSearch(
					engine,
					queries,
					webSearchTool,
					requestId,
					project.organizationId,
				)
			: null;
		// `tool_choice: {type: "web_search"}` demands a search: answering
		// without one would hide that it never ran.
		if (webSearchTool.forced && (skip || (queries && !search))) {
			const status =
				skip === "unfunded_byok_search"
					? 402
					: skip === "compliance_policy"
						? 403
						: 503;
			throw new HTTPException(status, {
				message:
					skip === "compliance_policy"
						? `Web search is required by tool_choice, but the organization's web search engine (${GATEWAY_WEB_SEARCH_ENGINES[engine].name}) does not meet the compliance policy. Choose a model with native web search or a compliant engine.`
						: skip === "unfunded_byok_search"
							? "Web search is required by tool_choice, but the organization has no credits for the gateway-run search. Please add credits."
							: "Web search is required by tool_choice, but the search engine is unavailable. Please retry.",
			});
		}
		if (search) {
			internalWebSearch = {
				search,
				price: GATEWAY_WEB_SEARCH_ENGINES[engine].price,
			};
			messages = injectWebSearchResults(
				messages as BaseMessage[],
				search,
			) as typeof messages;
		}
		webSearchTool = undefined;
		// web_search was the only tool: send a tool-free request.
		if (tools?.length === 0) {
			tools = undefined;
			if (tool_choice === "required") {
				tool_choice = undefined;
			}
		}
	} else if (webSearchTool) {
		// Native search keeps the tool, which only a native upstream takes, so
		// retries stay on native mappings.
		iamFilteredModelProviders = iamFilteredModelProviders.filter(
			(p) => (p as ProviderModelMapping).webSearch === true,
		);
	}

	// Shared sessions: a coding agent's session starts with the developer's
	// earlier sessions from other agents. Added last, after every classifier
	// and filter has read the caller's own messages.
	sharedSession.prepared = await prepareSharedSession({
		config: sharedSessionsConfig,
		organizationId: project.organizationId,
		apiKey,
		source,
		sessionId,
		messages: messages as BaseMessage[],
	});
	const sharedContext = sharedSession.prepared?.context;
	if (sharedContext) {
		messages = injectSharedSessionContext(
			messages as BaseMessage[],
			sharedContext.text,
		) as typeof messages;
		c.header(
			SHARED_SESSIONS_RESPONSE_HEADER,
			String(sharedContext.sessionCount),
		);
	}

	// Encrypted reasoning another credential produced, or that an account
	// already rejected, cannot verify here, so it is left out up front rather
	// than cost a rejected attempt on every turn of the conversation.
	// Thinking blocks an upstream already rejected are left out the same way.
	const thinkingReplay = await stripRejectedAnthropicThinking(
		project.organizationId,
		messages,
	);
	const initialReplay = usedProviderEncryptsReasoning()
		? await stripForeignReasoning(
				project.organizationId,
				thinkingReplay.messages,
				currentReasoningCredential(),
			)
		: { messages: thinkingReplay.messages, stripped: false };
	if (initialReplay.stripped && routingMetadata) {
		routingMetadata.encryptedReasoningDropped = true;
	}

	let requestBody: ProviderRequestBody | FormData;
	try {
		requestBody = await prepareRequestBody(
			transportProvider,
			usedInternalModel,
			usedRegion ?? null,
			upstreamModelName,
			initialReplay.messages as BaseMessage[],
			effectiveStream,
			temperature,
			max_tokens,
			top_p,
			frequency_penalty,
			presence_penalty,
			response_format,
			tools,
			tool_choice,
			reasoning_effort,
			supportsReasoning,
			process.env.NODE_ENV === "production",
			maxImageSizeMB,
			userPlan,
			sensitive_word_check,
			image_config,
			effort,
			isImageGeneration,
			webSearchTool ?? cachedOnlyWebSearchTool,
			reasoning_max_tokens,
			useResponsesApi,
			prompt_cache_key,
			prompt_cache_retention,
			providerCacheControlMode,
			n,
			initialForwardedServiceTier,
			verbosity,
			prompt_cache_options,
			sessionId,
			reasoning_context,
			providerKey
				? undefined
				: forwardedSafetyIdentifier(managedKey, organizationSafetyIdentifier),
			getUsedProviderMapping(),
			reasoning_mode,
			providerCacheAutoTtl,
			parallel_tool_calls,
			usedWebSearchFormat(),
			providerKey?.forwardCacheControl,
			apiOrigin === "responses",
			stop,
			seed,
			googleInteractions,
		);
	} catch (e) {
		// Surface typed pre-upstream input errors in the activity feed as a
		// client_error. Without this, app.onError returns a 400 but no log row
		// is written, so the user never sees the rejected request in history.
		if (
			e instanceof InvalidFileContentError ||
			e instanceof UnsupportedAudioFormatError ||
			e instanceof UnsupportedDocumentFormatError ||
			e instanceof RequestError
		) {
			const statusCode = e instanceof RequestError ? e.statusCode : 400;
			try {
				await insertLogEntry({
					...createLogEntry(
						requestId,
						project,
						apiKey,
						undefined,
						upstreamModelName,
						undefined,
						usedProvider,
						requestedModel,
						requestedProvider,
						messages as any[],
						temperature,
						max_tokens,
						top_p,
						frequency_penalty,
						presence_penalty,
						reasoning_effort,
						reasoning_max_tokens,
						effort as "low" | "medium" | "high" | undefined,
						response_format,
						tools,
						tool_choice,
						source,
						customHeaders,
						debugMode,
						userAgent,
					),
					content: null,
					responseSize: 0,
					finishReason: "client_error",
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: true,
					streamed: !!stream,
					canceled: false,
					errorDetails: {
						statusCode,
						statusText: "Bad Request",
						responseText: e.message,
						cause: e.constructor.name,
					},
					duration: 0,
					timeToFirstToken: null,
					inputCost: 0,
					outputCost: 0,
					cachedInputCost: 0,
					requestCost: 0,
					webSearchCost: 0,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					cost: 0,
					estimatedCost: false,
					discount: null,
					pricingTier: null,
					dataStorageCost: "0",
				});
			} catch {
				// Silently ignore logging failures
			}
		}
		throw e;
	}

	recordAppliedReasoningEffort(requestBody);

	if (forceImageStreamUpstream) {
		requestBody = injectImageStreamParams(requestBody);
	}

	// Validate effective max_tokens value after prepareRequestBody
	if (
		!(requestBody instanceof FormData) &&
		hasMaxTokens(requestBody) &&
		requestBody.max_tokens !== undefined &&
		finalModelInfo
	) {
		const providerMapping = getUsedProviderMapping();
		if (
			providerMapping &&
			"maxOutput" in providerMapping &&
			providerMapping.maxOutput !== undefined
		) {
			if (requestBody.max_tokens > providerMapping.maxOutput) {
				throw new HTTPException(400, {
					message: `The effective max_tokens (${requestBody.max_tokens}) exceeds the maximum output tokens allowed for model ${usedInternalModel} (${providerMapping.maxOutput})`,
				});
			}
		}
	}

	// Switch image generation endpoints to /edits when input images are present.
	// prepareRequestBody returns a FormData (multipart/form-data) only for the
	// OpenAI/Azure edits flow.
	url = resolveImageEditUrl(url, usedProvider, requestBody, isImageGeneration);

	// Hold this request's worst-case cost while it runs, so a burst admitted
	// together cannot outspend the balance or cap headroom before billing
	// settles (see spend-reservation.ts). Only requests billed to org credits
	// or an end-user wallet through a platform credential; BYOK, sponsored and
	// free requests never debit the org.
	const holdProvider = usedProvider;
	if (
		holdProvider &&
		project.mode !== "api-keys" &&
		!providerKey &&
		!sponsoredOnboarding &&
		!isModelTrulyFree((finalModelInfo ?? modelInfo) as ModelDefinition)
	) {
		const holdOrganization = organization;
		await assertSpendHold(c, {
			org: holdOrganization,
			...(endUserWallet
				? { wallet: endUserWallet }
				: {
						availableCreditsUsd:
							getAvailableCredits(holdOrganization).totalAvailableCredits,
					}),
			estimate: async () => {
				// Model-aware, so image and file inputs count (the routing
				// estimate is text-only).
				let promptTokens = encodeChatMessages(messages, usedInternalModel);
				if (tools && tools.length > 0) {
					promptTokens += Math.round(JSON.stringify(tools).length / 4);
				}
				// The prepared body can send more than the client asked for
				// (e.g. an Anthropic thinking budget raises max_tokens).
				const prepared = preparedMaxOutputTokens(requestBody);
				const requestedMaxTokens =
					Math.max(max_tokens ?? 0, prepared ?? 0) || undefined;
				return await estimateMaxRequestCostUsd({
					model: usedInternalModel,
					provider: holdProvider,
					region: usedRegion ?? null,
					organizationId: holdOrganization.id,
					promptTokens,
					maxOutputTokens: resolveMaxOutputTokens({
						requestedMaxTokens,
						mappingMaxOutput: getUsedProviderMapping()?.maxOutput,
						contextSize: getUsedProviderMapping()?.contextSize,
						promptTokens,
						choices: n,
					}),
					customPricing: customPricingMapping,
					serviceTier: initialForwardedServiceTier,
					outputImageCount: isImageGeneration
						? Math.max(1, image_config?.n ?? n ?? 1)
						: 0,
					inputImageCount: inputImageCountFor(usedInternalModel),
					imageSize: image_config?.image_size,
					imageQuality: image_config?.image_quality,
				});
			},
		});
	}

	let perAttemptStartTime = 0;
	const failedKeys = createFailedKeyTracker();

	function rememberFailedKey(
		providerId: string,
		region: string | undefined,
		options: {
			envVarName?: string;
			configIndex?: number;
			providerKeyId?: string;
		},
	): void {
		failedKeys.remember(providerId, region, options);
	}

	// Set once a replayed thinking signature was rejected; every later attempt
	// of this request then goes without Anthropic thinking blocks.
	let retriedWithoutAnthropicThinking = false;
	async function resolveProviderContextForRetry(
		providerMapping: {
			providerId: string;
			externalId: string;
			region?: string;
		},
		streamValue: boolean,
	) {
		// EU mode: a retry or fallback never leaves the EU.
		assertEuResidentCandidate(requestedModel, providerMapping);
		// A retry moves to another credential or provider, which cannot verify
		// the encrypted reasoning another account produced, so it goes without.
		const replay = stripAccountBoundReasoning(
			retriedWithoutAnthropicThinking
				? stripAnthropicThinking(thinkingReplay.messages).messages
				: thinkingReplay.messages,
		);
		const ctx = await resolveProviderContext(
			providerMapping,
			retryProjectContext,
			retryOrganizationContext,
			modelInfo,
			originalRequestParams,
			{
				requestId,
				// Every fallback candidate re-asserts credits against a platform
				// credential, so the waiver has to travel with the retry or the
				// sponsored call 402s the moment the first provider misbehaves.
				sponsoredOnboarding,
				blockApiTraining,
				stream: streamValue,
				effectiveStream,
				messages: replay.messages as BaseMessage[],
				response_format,
				tools,
				tool_choice,
				reasoning_effort: pickFallbackReasoningEffort(
					reasoning_effort,
					autoReasoningEffortPick,
					findFinalProviderMapping(
						providerMapping.providerId,
						providerMapping.region,
					)?.reasoningEfforts,
				),
				reasoning_max_tokens,
				prompt_cache_key,
				prompt_cache_retention,
				prompt_cache_options,
				session_id: sessionId,
				safetyIdentifier: organizationSafetyIdentifier,
				effort,
				webSearchTool: webSearchTool ?? cachedOnlyWebSearchTool,
				image_config,
				sensitive_word_check,
				maxImageSizeMB,
				userPlan,
				hasExistingToolCalls,
				customProviderName,
				excludedEnvKeyIndices: failedKeys.envKeyIndicesFor(
					providerMapping.providerId,
					providerMapping.region,
				),
				// Like consumeProviderRateLimit: only the initial provider keeps
				// its session/explicit exemption on retry.
				rateLimitExemption: (providerId: string) =>
					providerRateLimitExemption(
						providerId,
						initialProviderFallback || providerId !== initialRateLimitProvider,
					),
				excludedProviderKeyIds: failedKeys.providerKeyIdsFor(
					providerMapping.providerId,
					providerMapping.region,
				),
				n,
				providerCacheControlMode,
				providerCacheAutoTtl,
				service_tier,
				clientRequestedServiceTier: clientRequestedServiceTier(),
				verbosity,
				parallel_tool_calls,
				keepUnsetToolStrict: apiOrigin === "responses",
				stop,
				seed,
				googleInteractions,
			},
		);
		if (replay.stripped) {
			contextsWithoutEncryptedReasoning.add(ctx);
		}
		return ctx;
	}
	const contextsWithoutEncryptedReasoning = new WeakSet();

	async function pinSuccessfulFallback(options: {
		failedProviders: ReadonlySet<string>;
		finishReason: string | null | undefined;
		hasError: boolean;
		canceled?: boolean;
	}): Promise<void> {
		if (
			!usedProvider ||
			options.failedProviders.size === 0 ||
			options.hasError ||
			options.canceled ||
			!["completed", "length_limit", "tool_calls"].includes(
				getUnifiedFinishReason(options.finishReason, transportProvider),
			)
		) {
			return;
		}
		if (!sessionStickyEnabled || !sessionId) {
			// A session-less conversation follows the provider that served it,
			// whose prompt cache now holds its prefix.
			await conversationPinStore?.set(usedProvider, usedRegion);
			return;
		}
		await rememberDroppedReasoning(
			retryProjectContext.organizationId,
			messages,
		);
		await createSessionProviderStore(
			retryProjectContext.organizationId,
			modelInfo.id,
			sessionId,
			routingCfg.session.ttlSeconds,
		).set(usedProvider, usedRegion);
	}

	async function applyResolvedProviderContext(
		ctx: Awaited<ReturnType<typeof resolveProviderContext>>,
	): Promise<void> {
		if (contextsWithoutEncryptedReasoning.has(ctx) && routingMetadata) {
			routingMetadata.encryptedReasoningDropped = true;
		}
		usedProvider = ctx.usedProvider;
		airsideCustomBaseUrl = ctx.airsideCustomBaseUrl;
		transportProvider = ctx.transportProvider;
		usedRegion = ctx.usedRegion;
		usedInternalModel = ctx.usedInternalModel;
		if (usedProvider !== "custom") {
			customProviderName = undefined;
			customProviderKey = undefined;
			// Airside-owned canonical pricing follows the selected provider;
			// everything else resets to static catalogue pricing.
			applyAirsidePricingMapping(await resolveAirsidePricingMapping());
		}
		usedExternalId = ctx.usedExternalId;
		usedModelFormatted = ctx.usedModelFormatted;
		usedModelMapping = ctx.usedModelMapping;
		usedToken = ctx.usedToken;
		usedApiKeyHash = ctx.usedApiKeyHash;
		providerKey = ctx.providerKey;
		managedKey = ctx.managedKey;
		trackedKeyHealthId = ctx.trackedKeyHealthId;
		configIndex = ctx.configIndex;
		envVarName = ctx.envVarName;
		url = ctx.url;
		requestBody = ctx.requestBody;
		recordAppliedReasoningEffort(requestBody);
		useResponsesApi = ctx.useResponsesApi;
		requestCanBeCanceled = ctx.requestCanBeCanceled;
		isImageGeneration = ctx.isImageGeneration;
		forceImageStreamUpstream =
			isImageGeneration &&
			(image_config?.n ?? 1) === 1 &&
			supportsImageStreamUpstream(image_config?.output_format) &&
			(usedProvider === "openai" || usedProvider === "azure");
		if (forceImageStreamUpstream) {
			requestBody = injectImageStreamParams(requestBody);
		}
		// resolveProviderContext only knows the base /images/generations endpoint;
		// apply the same /images/edits swap so retry fallbacks still hit it.
		url = resolveImageEditUrl(
			url,
			usedProvider,
			requestBody,
			isImageGeneration,
		);
		supportsReasoning = ctx.supportsReasoning;
		splitTaggedReasoning = ctx.splitTaggedReasoning ?? false;
		healStreamingJsonOutput = ctx.healStreamingJsonOutput ?? false;
		// An auto-routed effort is re-picked per fallback mapping, so the logged
		// effort has to follow what the new body carries. The header only lands
		// on non-streaming responses: a stream has already sent its headers, and
		// setting one then rebuilds a response whose body is already being read.
		// An undefined effort clears the header the first attempt set.
		reasoning_effort = ctx.reasoning_effort;
		if (smartRoutingDecision && !stream) {
			c.header("x-llmgateway-smart-effort", reasoning_effort);
		}
		temperature = ctx.temperature;
		max_tokens = ctx.max_tokens;
		top_p = ctx.top_p;
		frequency_penalty = ctx.frequency_penalty;
		presence_penalty = ctx.presence_penalty;
		routingMetadata = withUsedCredential(
			routingMetadata,
			usedApiKeyHash,
			currentCredentialSource(),
			currentProviderKeyIdentity(),
		);
		if (routingMetadata) {
			// A fallback can switch providers, so the candidate list has to follow
			// the provider now in use rather than the one routing started on.
			routingMetadata.eligibleProviderKeys = ctx.eligibleProviderKeys;
		}
		if (ctx.strippedParameters.length > 0 && routingMetadata) {
			routingMetadata.strippedParameters = [
				...new Set([
					...(routingMetadata.strippedParameters ?? []),
					...ctx.strippedParameters,
				]),
			];
		}
	}

	// A model chain must not route around an admission check (IAM, spend,
	// plan) by moving to another model. A missing credential is not a denial.
	function retryAdmissionDenied(error: unknown) {
		return (
			error instanceof HTTPException &&
			error.status < 500 &&
			!(error instanceof MissingProviderKeyError)
		);
	}

	async function tryResolveAlternateKeyForCurrentProvider(
		streamValue: boolean,
	): Promise<Awaited<ReturnType<typeof resolveProviderContext>> | null> {
		if (!usedProvider || !usedInternalModel) {
			return null;
		}

		const currentProviderKeyId = providerKey?.id;
		const currentEnvVarName = envVarName;
		const currentConfigIndex = configIndex;
		const currentToken = usedToken;

		try {
			const nextContext = await resolveProviderContextForRetry(
				{
					providerId: usedProvider,
					externalId: usedExternalId,
					region: usedRegion,
				},
				streamValue,
			);

			const isDifferentTrackedKey =
				nextContext.providerKey?.id !== undefined &&
				nextContext.providerKey.id !== currentProviderKeyId;
			const isDifferentEnvKey =
				nextContext.envVarName !== undefined &&
				(nextContext.envVarName !== currentEnvVarName ||
					nextContext.configIndex !== currentConfigIndex);
			const isDifferentToken = nextContext.usedToken !== currentToken;

			if (!isDifferentTrackedKey && !isDifferentEnvKey && !isDifferentToken) {
				return null;
			}
			if (
				!routeWithinMaxPrice(nextContext.usedProvider, nextContext.usedRegion)
			) {
				return null;
			}

			if ((await consumeProviderRateLimit(usedProvider, false)).rateLimited) {
				if (modelChain) {
					modelChain.denied = true;
				}
				return null;
			}
			return nextContext;
		} catch (error) {
			if (modelChain && retryAdmissionDenied(error)) {
				modelChain.denied = true;
			}
			return null;
		}
	}

	// Self-heal: an account rejected the replayed encrypted reasoning (no pin,
	// an expired one, a key already torn down, history from elsewhere). Retry
	// once on the same provider without it; the retry context drops it.
	let retriedWithoutEncryptedReasoning = false;
	async function tryResolveRetryWithoutEncryptedReasoning(
		streamValue: boolean,
		errorText: string | undefined,
	): Promise<Awaited<ReturnType<typeof resolveProviderContext>> | null> {
		if (
			retriedWithoutEncryptedReasoning ||
			!usedProvider ||
			!isInvalidEncryptedContentError(errorText) ||
			!stripAccountBoundReasoning(initialReplay.messages).stripped
		) {
			return null;
		}
		retriedWithoutEncryptedReasoning = true;
		await rememberRejectedReasoning(
			retryProjectContext.organizationId,
			initialReplay.messages,
			currentReasoningCredential(),
			errorText,
		);
		try {
			const nextContext = await resolveProviderContextForRetry(
				{
					providerId: usedProvider,
					externalId: usedExternalId,
					region: usedRegion,
				},
				streamValue,
			);
			if ((await consumeProviderRateLimit(usedProvider, false)).rateLimited) {
				return null;
			}
			return nextContext;
		} catch {
			return null;
		}
	}

	// Self-heal: the upstream rejected a replayed thinking signature (e.g. the
	// client changed the system prompt the block is bound to). Retry once on
	// the same provider without thinking blocks, which the upstream accepts.
	async function tryResolveRetryWithoutAnthropicThinking(
		streamValue: boolean,
		errorText: string | undefined,
	): Promise<Awaited<ReturnType<typeof resolveProviderContext>> | null> {
		if (
			retriedWithoutAnthropicThinking ||
			!usedProvider ||
			!isInvalidThinkingSignatureError(errorText) ||
			!stripAnthropicThinking(thinkingReplay.messages).stripped
		) {
			return null;
		}
		retriedWithoutAnthropicThinking = true;
		await rememberRejectedAnthropicThinking(
			retryProjectContext.organizationId,
			thinkingReplay.messages,
		);
		try {
			const nextContext = await resolveProviderContextForRetry(
				{
					providerId: usedProvider,
					externalId: usedExternalId,
					region: usedRegion,
				},
				streamValue,
			);
			if ((await consumeProviderRateLimit(usedProvider, false)).rateLimited) {
				return null;
			}
			return nextContext;
		} catch {
			return null;
		}
	}

	// The coding-plan flex default is a soft cost preference, so when the
	// provider has no Flex capacity, retry it at standard instead of failing.
	// A tier the client asked for itself is never downgraded.
	async function tryResolveStandardTierRetryContext(
		errorText: string,
		streamValue: boolean,
	): Promise<Awaited<ReturnType<typeof resolveProviderContext>> | null> {
		if (
			serviceTierSource !== "coding-plan-default" ||
			service_tier !== "flex" ||
			!usedProvider ||
			!isFlexUnavailableError(errorText)
		) {
			return null;
		}

		service_tier = undefined;
		try {
			const nextContext = await resolveProviderContextForRetry(
				{
					providerId: usedProvider,
					externalId: usedExternalId,
					region: usedRegion,
				},
				streamValue,
			);
			if (!(await consumeProviderRateLimit(usedProvider, false)).rateLimited) {
				return nextContext;
			}
		} catch (error) {
			logger.warn(
				"Failed to resolve standard-tier retry after flex_unavailable",
				{
					error: toError(error).message,
					usedProvider,
					usedInternalModel,
				},
			);
		}
		service_tier = "flex";
		return null;
	}

	// A model chain tries every eligible provider of a model before moving on.
	const maxProviderRetries = modelChain
		? (routingMetadata?.providerScores.length ?? 0)
		: routingCfg.retry.maxRetries;
	// The last attempt a chain's budget allows is terminal, so its log row is
	// the final one rather than a retried attempt.
	const providerRetryLimit = () =>
		modelChain && !chainHasAttemptBudget(modelChain) ? 0 : maxProviderRetries;

	// Whether a failure that ends this model's attempts moves to the next model
	// of a chain. Always false without `models`.
	function advancesModelChain(failure: AttemptFailure) {
		return (
			!!modelChain &&
			modelChain.hasNext &&
			!modelChain.denied &&
			!noFallback &&
			!c.req.raw.signal.aborted &&
			!contentFilterRoutingApplied &&
			!internalWebSearch &&
			!isProviderPinned() &&
			!reasoningPinFor(modelInfo.id) &&
			!hasProviderBoundReasoning(messages) &&
			canRetryChainAttempt(modelChain, failure)
		);
	}

	// Handle streaming response if requested
	// For image generation models, we skip real streaming and use fake streaming later
	// For stream-only models where the client didn't request streaming, use the non-streaming path
	// (effectiveStream forces streaming upstream, but the client gets a regular JSON response)
	if (effectiveStream && !forceStream) {
		return await streamModelAttempt(
			modelChain,
			c,
			async (stream, onEnd) => {
				let eventId = 0;
				let canceled = false;
				let streamingError: unknown = null;
				let doneSent = false; // Track if [DONE] has been sent downstream

				// Raw logging variables
				let streamingRawResponseData = ""; // Raw SSE data sent back to the client

				// Streaming cache variables
				const streamingChunks: Array<{
					data: string;
					eventId: number;
					event?: string;
					timestamp: number;
				}> = [];
				const streamStartTime = Date.now();

				// SSE keepalive to prevent proxy/load balancer timeouts.
				// Sends a single-newline comment (no trailing blank line) so buggy
				// SSE parsers (e.g. openai-python <=2.37.0, openai/openai-python#2722)
				// don't dispatch an empty-data event from a `\n\n` sequence when
				// last_event_id is already set.
				const KEEPALIVE_INTERVAL_MS = 15000;
				const keepaliveInterval = setInterval(() => {
					if (modelChain?.commitStream) {
						return;
					}
					stream.write(": ping\n").catch(() => {
						// Stream likely closed, cleanup will happen via abort handler or finally
					});
				}, KEEPALIVE_INTERVAL_MS);
				const clearKeepalive = () => clearInterval(keepaliveInterval);
				onEnd(clearKeepalive);

				// Timing tracking variables
				let timeToFirstToken: number | null = null;
				let timeToFirstReasoningToken: number | null = null;
				let firstTokenReceived = false;
				let firstReasoningTokenReceived = false;
				const streamTiming: ProviderStreamTiming = { arrivals: new WeakMap() };

				// Helper function to write SSE and capture for cache
				const writeSSEAndCache = async (sseData: {
					data: string;
					event?: string;
					id?: string;
				}) => {
					modelChain?.commitStream?.();
					await stream.writeSSE(sseData);

					// Collect raw response data for logging only in debug mode and within size limit
					if (
						debugMode &&
						streamingRawResponseData.length < MAX_RAW_DATA_SIZE
					) {
						const sseString = `${sseData.event ? `event: ${sseData.event}\n` : ""}data: ${sseData.data}${sseData.id ? `\nid: ${sseData.id}` : ""}\n\n`;
						streamingRawResponseData += sseString;
					}

					// Capture for streaming cache if enabled
					if (cachingEnabled && streamingCacheKey) {
						streamingChunks.push({
							data: sseData.data,
							eventId: sseData.id ? parseInt(sseData.id, 10) : eventId,
							event: sseData.event,
							timestamp: Date.now() - streamStartTime,
						});
					}
				};

				// Gateway-run search results go out first, where a native search
				// would surface them, so /v1/messages clients get the
				// server_tool_use + web_search_tool_result pair before the text.
				if (internalWebSearch?.search.results.length) {
					await writeSSEAndCache({
						data: JSON.stringify({
							id: `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created: Math.floor(Date.now() / 1000),
							model: usedModelFormatted,
							choices: [
								{
									index: 0,
									delta: {
										role: "assistant",
										content: "",
										annotations: toOpenAiAnnotations(
											webSearchAnnotations(internalWebSearch.search),
										),
									},
									finish_reason: null,
								},
							],
						}),
						id: String(eventId++),
					});
				}

				const writeStreamingContentFilterResponse = async ({
					billingModel,
					billingProvider,
					billingRegion,
					responseModel,
					metadata,
				}: {
					billingModel: string;
					billingProvider: Provider;
					billingRegion: string | null;
					responseModel: string;
					metadata?: Record<string, unknown>;
				}) => {
					const { calculatedPromptTokens } = estimateTokens(
						billingProvider,
						messages,
						null,
						null,
						0,
					);
					const promptTokenCount = Math.max(
						1,
						Math.round(calculatedPromptTokens ?? 1),
					);
					const streamingCosts = await calculateCosts(
						billingModel,
						billingProvider,
						billingRegion,
						promptTokenCount,
						0,
						null,
						{
							prompt: messages
								.map((m) => messageContentToString(m.content))
								.join("\n"),
							completion: "",
						},
						null,
						0,
						image_config?.image_size,
						inputImageCountFor(billingModel),
						0,
						project.organizationId,
						image_config?.image_quality,
						null,
						null,
						{
							explicitCacheUsed,
							servedServiceTier,
							customPricing: customPricingMapping,
							rejectionWithoutUsage: true,
						},
						true,
					);
					streamingCosts.dataStorageCost = toDataStorageCostNumber(
						streamingCosts.promptTokens ?? promptTokenCount,
						null,
						0,
						null,
						retentionLevel,
					);

					await writeSSEAndCache({
						data: JSON.stringify({
							id: `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created: Math.floor(Date.now() / 1000),
							model: responseModel,
							choices: [
								{
									index: 0,
									delta: {},
									finish_reason: "content_filter",
								},
							],
							...(metadata && { metadata }),
						}),
						id: String(eventId++),
					});

					const contentFilterUsage: Record<string, any> = {
						prompt_tokens: promptTokenCount,
						completion_tokens: 0,
						total_tokens: promptTokenCount,
					};
					applyExtendedUsageFields(contentFilterUsage, {
						costs: {
							inputCost: streamingCosts.inputCost,
							outputCost: streamingCosts.outputCost,
							cachedInputCost: streamingCosts.cachedInputCost,
							cacheWriteInputCost: streamingCosts.cacheWriteInputCost,
							requestCost: streamingCosts.requestCost,
							webSearchCost: streamingCosts.webSearchCost,
							contentFilterCost: streamingCosts.contentFilterCost,
							imageInputCost: streamingCosts.imageInputCost,
							imageOutputCost: streamingCosts.imageOutputCost,
							audioInputCost: streamingCosts.audioInputCost,
							totalCost: streamingCosts.totalCost,
							dataStorageCost: streamingCosts.dataStorageCost,
						},
						cachedTokens: null,
						cacheCreationTokens: null,
						reasoningTokens: null,
					});
					await writeSSEAndCache({
						data: JSON.stringify({
							id: `chatcmpl-${Date.now()}`,
							object: "chat.completion.chunk",
							created: Math.floor(Date.now() / 1000),
							model: responseModel,
							choices: [
								{
									index: 0,
									delta: {},
									finish_reason: null,
								},
							],
							usage: contentFilterUsage,
						}),
						id: String(eventId++),
					});

					await writeSSEAndCache({
						event: "done",
						data: "[DONE]",
						id: String(eventId++),
					});
					doneSent = true;
				};

				// Set up cancellation handling
				const controller = new AbortController();
				// Set up a listener for the request being aborted
				const onAbort = () => {
					clearKeepalive();
					if (requestCanBeCanceled) {
						canceled = true;
						controller.abort();
					}
				};
				onEnd(() => c.req.raw.signal.removeEventListener("abort", onAbort));

				// Hands an uncommitted stream to the next model of a chain.
				function handOffStream(advance: boolean) {
					if (!modelChain || !advance) {
						return false;
					}
					clearKeepalive();
					c.req.raw.signal.removeEventListener("abort", onAbort);
					modelChain.advance = true;
					return true;
				}

				// Add event listener for the abort event on the connection
				c.req.raw.signal.addEventListener("abort", onAbort);

				// Streaming twin of the non-streaming readBodyWithClientAbort: settle
				// an upstream body read immediately on client disconnect instead of
				// relying on the fetch AbortSignal to propagate into undici's
				// in-flight body machinery, where a late abort can be missed.
				const readBodyWithClientAbort = <T>(
					bodyPromise: Promise<T>,
				): Promise<T> =>
					raceClientAbort(
						bodyPromise,
						c.req.raw.signal,
						requestCanBeCanceled ? controller : undefined,
					);

				// Build and persist the canceled-request log, then emit the canceled
				// SSE events. Shared by the in-loop fetch-cancellation path and the
				// error-body-read cancellation path so a client disconnect is always
				// recorded as canceled rather than escaping as a stream error.
				const respondCanceledStreaming = async () => {
					// Extract plugin IDs for logging (canceled request)
					const canceledPluginIds = plugins?.map((p) => p.id) ?? [];

					// Calculate costs for cancelled request if billing is enabled
					const billCancelled = shouldBillCancelledRequests();
					const cancelledCosts = billCancelled
						? await priceCanceledPrompt(
								// If web search tool was enabled, count it as 1 search for
								// billing, except where only response evidence may count one
								webSearchTool && !usedWebSearchFormat() ? 1 : null,
							)
						: null;

					const baseLogEntry = createLogEntry(
						requestId,
						project,
						apiKey,
						providerKey?.id,
						usedModelFormatted!,
						usedModelMapping!,
						usedProvider!,
						initialRequestedModel,
						requestedProvider,
						messages,
						temperature,
						max_tokens,
						top_p,
						frequency_penalty,
						presence_penalty,
						reasoning_effort,
						reasoning_max_tokens,
						effort,
						response_format,
						tools,
						tool_choice,
						source,
						customHeaders,
						debugMode,
						userAgent,
						image_config,
						routingMetadata,
						rawBody,
						null, // No response for canceled request
						requestBody, // The request that was sent before cancellation
						null, // No upstream response for canceled request
						canceledPluginIds,
						undefined, // No plugin results for canceled request
					);

					await insertLogEntry({
						...baseLogEntry,
						id: finalLogId,
						providerKeyId: trackedKeyHealthId ?? null,
						duration: Date.now() - perAttemptStartTime,
						timeToFirstToken: null, // Not applicable for canceled request
						timeToFirstReasoningToken: null, // Not applicable for canceled request
						responseSize: 0,
						content: null,
						reasoningContent: null,
						finishReason: "canceled",
						promptTokens: cancelledCosts?.promptTokens.toString() ?? null,
						completionTokens: billCancelled ? "0" : null,
						totalTokens: cancelledCosts?.promptTokens.toString() ?? null,
						reasoningTokens: null,
						cachedTokens: cancelledCosts?.cachedTokens?.toString() ?? null,
						cacheWriteTokens:
							cancelledCosts?.cacheWriteTokens?.toString() ?? null,
						cacheWrite1hTokens:
							cancelledCosts?.cacheWrite1hTokens?.toString() ?? null,
						hasError: false,
						streamed: true,
						canceled: true,
						errorDetails: null,
						inputCost: cancelledCosts?.inputCost ?? null,
						outputCost: cancelledCosts?.outputCost ?? null,
						cachedInputCost: cancelledCosts?.cachedInputCost ?? null,
						cacheWriteInputCost: cancelledCosts?.cacheWriteInputCost ?? null,
						requestCost: cancelledCosts?.requestCost ?? null,
						webSearchCost: cancelledCosts?.webSearchCost ?? null,
						imageInputTokens:
							cancelledCosts?.imageInputTokens?.toString() ?? null,
						imageOutputTokens:
							cancelledCosts?.imageOutputTokens?.toString() ?? null,
						imageInputCost: cancelledCosts?.imageInputCost ?? null,
						imageOutputCost: cancelledCosts?.imageOutputCost ?? null,
						audioInputTokens:
							cancelledCosts?.audioInputTokens?.toString() ?? null,
						audioInputCost: cancelledCosts?.audioInputCost ?? null,
						cost: cancelledCosts?.totalCost ?? null,
						estimatedCost: cancelledCosts !== null,
						discount: cancelledCosts?.discount ?? null,
						pricingTier: cancelledCosts?.pricingTier ?? null,
						pricingPeriod: cancelledCosts?.pricingPeriod ?? null,
						dataStorageCost: billCancelled
							? calculateDataStorageCost(
									cancelledCosts?.promptTokens ?? null,
									cancelledCosts?.cachedTokens ?? null,
									0,
									null,
									retentionLevel,
								)
							: "0",
						cached: false,
						toolResults: null,
					});

					// Send a cancellation event to the client
					await writeSSEAndCache({
						event: "canceled",
						data: JSON.stringify({
							message: "Request canceled by client",
						}),
						id: String(eventId++),
					});
					await writeSSEAndCache({
						event: "done",
						data: "[DONE]",
						id: String(eventId++),
					});
					clearKeepalive();
				};

				// --- Retry loop for provider fallback ---
				const routingAttempts: RoutingAttempt[] = modelChain?.attempts ?? [];

				// Routing metadata used to ride on a separate chunk emitted after the
				// stream drained, but that chunk is skipped whenever the upstream SSE
				// carries its own `[DONE]` (the common case) — so streaming clients
				// never saw `used_provider`/`used_region`/`routing` at all. Attach it
				// to the final usage chunk instead, which is always written before
				// `[DONE]`.
				const buildStreamingFinalMetadata = (discount?: number | null) => ({
					...buildRoutingIdentityMetadata(),
					...(routingAttempts.length > 0 ? { routing: routingAttempts } : {}),
					...buildFinalResponseMetadata(discount),
				});
				const failedProviderIds = new Set<string>();
				let sameKeyRetryCount = 0;
				let lastChainAdvance = false;
				let res: Response | undefined;
				for (
					let retryAttempt = 0;
					retryAttempt <= maxProviderRetries;
					retryAttempt++
				) {
					// Type guard: narrow variables that TypeScript widens due to loop reassignment
					if (
						!usedProvider ||
						!usedToken ||
						!url ||
						!usedModelFormatted ||
						!usedModelMapping
					) {
						throw new Error("Provider context not initialized");
					}

					// Re-add abort listener every attempt (catch block removes it on
					// error); re-run onAbort if the client left between attempts.
					c.req.raw.signal.addEventListener("abort", onAbort);
					if (c.req.raw.signal.aborted) {
						onAbort();
					}

					if (retryAttempt > 0) {
						const nextProvider = selectNextProvider(
							retryProviderScores(),
							failedProviderIds,
							iamFilteredModelProviders,
							dynamicRouteSelection?.providers,
						);
						if (!nextProvider) {
							break;
						}
						if (modelChain && chainAttemptBudgetSpent(modelChain)) {
							res = undefined;
							break;
						}

						// Check and consume a rate-limit slot for the fallback candidate.
						// Using checkProviderRateLimit (not peek) so RPM/RPD counters include
						// requests routed to a provider via fallback, not just the initial pick.
						const retryRateLimitResult = await consumeProviderRateLimit(
							nextProvider.providerId,
							nextProvider.providerId !== usedProvider,
						);
						if (retryRateLimitResult.rateLimited) {
							if (modelChain) {
								modelChain.denied = true;
							}
							failedProviderIds.add(
								providerRetryKey(nextProvider.providerId, nextProvider.region),
							);
							// Mark as rate-limited in routing metadata
							const scoreEntry = routingMetadata?.providerScores.find(
								(s) => s.providerId === nextProvider.providerId,
							);
							if (scoreEntry) {
								scoreEntry.rate_limited = true;
							}
							// Don't consume a retry slot for rate-limit skips
							retryAttempt--;
							continue;
						}

						try {
							const ctx = await resolveProviderContextForRetry(
								nextProvider,
								true,
							);
							if (!routeWithinMaxPrice(ctx.usedProvider, ctx.usedRegion)) {
								throw new Error("Fallback route exceeds max_price");
							}
							await applyResolvedProviderContext(ctx);
						} catch (error) {
							if (modelChain && retryAdmissionDenied(error)) {
								modelChain.denied = true;
							}
							failedProviderIds.add(
								providerRetryKey(nextProvider.providerId, nextProvider.region),
							);
							// Don't consume a retry slot for context-resolution failures
							retryAttempt--;
							continue;
						}
					}

					// Resolved outside the try so an unhonorable tier surfaces as a
					// request error instead of being caught below and retried as an
					// upstream failure. resolveProviderContext already rejects
					// fallback candidates that cannot carry the tier, so this only
					// fires if some future routing path bypasses that filter.
					const forwardedServiceTier = getForwardedServiceTier(
						usedInternalModel,
						usedProvider,
						usedRegion,
						service_tier,
						configIndex,
						envVariant,
					);
					assertServiceTierHonored({
						clientRequestedServiceTier: clientRequestedServiceTier(),
						forwardedServiceTier,
						provider: usedProvider,
						model: usedInternalModel,
						region: usedRegion,
					});

					let immediateError: Awaited<
						ReturnType<typeof inspectImmediateStreamingProviderError>
					>["immediateError"] = null;
					// Per attempt, so a failed one never reaches a later bill.
					const held: HeldStream = { chunks: [], started: false };
					perAttemptStartTime = Date.now();
					try {
						// Clear any tier served by a previous attempt so a fallback
						// that fails before fetch returns (timeout/connection error)
						// logs no served tier instead of the prior provider's.
						servedServiceTier = null;
						upstreamClientRequestId =
							createUpstreamClientRequestId(transportProvider);
						upstreamRequestId = null;
						const headers = getProviderHeaders(transportProvider, usedToken, {
							requestId,
							// Same resolved token type as the endpoint so header auth and
							// the `?key=` query param never disagree.
							tokenType: resolveActiveVertexTokenType(),
							serviceTier: forwardedServiceTier,
							clientRequestId: upstreamClientRequestId,
						});
						headers["Content-Type"] = "application/json";

						// Add the effort beta header whenever the outgoing body uses
						// Anthropic's effort-based reasoning fields — triggered by the
						// explicit `effort` param or by a `reasoning_effort` mapped onto an
						// adaptive model (Opus 4.7+).
						if (
							anthropicRequestNeedsEffortBeta(transportProvider, requestBody)
						) {
							appendAnthropicBeta(headers, "effort-2025-11-24");
						}

						// Add structured outputs beta header for Anthropic if json_schema response_format is specified
						if (
							transportProvider === "anthropic" &&
							response_format?.type === "json_schema"
						) {
							appendAnthropicBeta(headers, "structured-outputs-2025-11-13");
						}
						for (const beta of [
							...anthropicToolBetas(transportProvider, requestBody),
							...anthropicThinkingBetas(transportProvider, requestBody),
						]) {
							appendAnthropicBeta(headers, beta);
						}

						applyAnthropicSafeguards(
							usedProvider,
							transportProvider,
							requestBody,
							headers,
							anthropicSafeguards,
						);

						// For the Gemini Developer API the processing tier is a body
						// field; Vertex uses a header set above in getProviderHeaders.
						applyGoogleServiceTier(
							requestBody,
							transportProvider,
							forwardedServiceTier,
						);

						// Create a combined signal for both timeout and cancellation
						providerCalled = false;
						const fetchSignal = createStreamingCombinedSignal(
							requestCanBeCanceled ? controller : undefined,
							routingCfg,
						);

						if (modelChain) {
							if (chainAttemptBudgetSpent(modelChain)) {
								res = undefined;
								break;
							}
							c.req.raw.signal.throwIfAborted();
							modelChain.deadline.throwIfAborted();
						}
						providerCalled = !fetchSignal.aborted;
						res = await fetchChatProvider(
							transportProvider,
							requestBody,
							url,
							{
								method: "POST",
								// SSRF: never follow redirects on an authenticated provider
								// request. A tenant-supplied baseUrl (validated at registration)
								// could still 3xx to an internal host at request time, and a
								// redirect would also leak the upstream token. Provider endpoints
								// never legitimately redirect.
								redirect: "error",
								headers,
								body: JSON.stringify(requestBody),
								signal: modelChain
									? AbortSignal.any([fetchSignal, modelChain.deadline])
									: fetchSignal,
							},
							providerKey?.baseUrl ?? airsideCustomBaseUrl,
							"long",
						);
						upstreamRequestId = getUpstreamRequestId(
							transportProvider,
							res?.headers,
						);

						logServiceTierRequest(usedProvider, forwardedServiceTier, res);
						// AI Studio reports the served tier in a response header; Vertex
						// reports it later in usageMetadata.trafficType (set below).
						// Providers that report no tier at all (Fireworks) fall back to
						// the tier the accepted request was sent at.
						servedServiceTier =
							resolveServedServiceTier({
								serviceTierHeader: res?.headers.get("x-gemini-service-tier"),
							}) ??
							assumeServedServiceTier(
								usedProvider,
								forwardedServiceTier,
								res?.ok ?? false,
							);
						if (res.ok) {
							const inspected = await readBodyWithClientAbort(
								inspectImmediateStreamingProviderError(
									res,
									transportProvider,
									streamTiming,
									!!modelChain,
									// Reasoning can take minutes: commit the headers so
									// keepalives flow. Only this model's keys and
									// providers can still take over.
									() => modelChain?.commitStream?.(),
									held,
								),
							);
							res = inspected.response;
							immediateError = inspected.immediateError;
						}
					} catch (error) {
						const heldResponse = res;
						res = undefined;
						c.req.raw.signal.removeEventListener("abort", onAbort);
						if (clientDisconnected()) {
							// Close the connection even if fetch missed the abort.
							held.reader?.cancel().catch(() => {
								// The abort has already ended the body.
							});
							if (heldResponse && held.started) {
								// Parse what is held so the cancel bills reported usage.
								res = replayCanceledResponse(heldResponse, held.chunks);
								break;
							}
							await respondCanceledStreaming();
							return;
						}

						if (isTimeoutError(error)) {
							// Handle timeout error
							const errorMessage =
								error instanceof Error ? error.message : "Request timeout";
							const timeoutCause = extractErrorCause(error);
							logger.warn("Upstream request timeout", {
								error: errorMessage,
								cause: timeoutCause,
								usedProvider,
								requestedProvider,
								usedInternalModel,
								initialRequestedModel,
								unifiedFinishReason: getUnifiedFinishReason(
									"upstream_error",
									usedProvider,
								),
							});

							// Log the timeout error in the database
							const timeoutPluginIds = plugins?.map((p) => p.id) ?? [];

							let sameProviderRetryContext: Awaited<
								ReturnType<typeof resolveProviderContext>
							> | null = null;
							rememberFailedKey(usedProvider, usedRegion, {
								envVarName,
								configIndex,
								providerKeyId: providerKey?.id ?? managedKey?.id,
							});
							sameProviderRetryContext =
								await tryResolveAlternateKeyForCurrentProvider(true);

							// Check if we should retry before logging so we can mark the log as retried
							const willRetryTimeout = shouldRetryRequest({
								requestedProvider: retryRequestedProvider(),
								noFallback,
								providerPinned: isProviderPinned(),
								errorType: "upstream_timeout",
								retryCount: retryAttempt,
								remainingProviders:
									retryProviderScores().length - failedProviderIds.size - 1,
								usedProvider,
								maxRetries: providerRetryLimit(),
							});
							const willRetrySameProvider = sameProviderRetryContext !== null;
							const willRetrySameKey =
								!modelChain &&
								!willRetrySameProvider &&
								!willRetryTimeout &&
								shouldRetrySameKey({
									usedProvider,
									providerPinned: sessionStickyEnabled || isProviderPinned(),
									errorType: "upstream_timeout",
									statusCode: 0,
									envVarName,
									envKeyCount: getEnvKeyCount(envVarName),
									hasOtherProvider: (
										routingMetadata?.providerScores ?? []
									).some((s) => s.providerId !== usedProvider),
									retryCount: sameKeyRetryCount,
									maxRetries: getSameKeyMaxRetries(),
								}) &&
								// Same-key retries re-hit the provider, so consume a rate-limit
								// slot like fallback retries do and skip the retry when limited.
								!(await consumeProviderRateLimit(usedProvider, false))
									.rateLimited;
							const chainAdvance = advancesModelChain({
								type: "upstream_timeout",
								status: 0,
								fetchError: error,
							});
							lastChainAdvance = chainAdvance;
							const willRetryRequest =
								willRetrySameProvider ||
								willRetryTimeout ||
								willRetrySameKey ||
								chainAdvance;

							const attemptLogId = recordFailedAttempt(
								routingAttempts,
								usedProvider,
								0,
								getErrorType(0),
								willRetryRequest,
							);

							const baseLogEntry = createLogEntry(
								requestId,
								project,
								apiKey,
								providerKey?.id,
								usedModelFormatted,
								usedModelMapping,
								usedProvider,
								initialRequestedModel,
								requestedProvider,
								messages,
								temperature,
								max_tokens,
								top_p,
								frequency_penalty,
								presence_penalty,
								reasoning_effort,
								reasoning_max_tokens,
								effort,
								response_format,
								tools,
								tool_choice,
								source,
								customHeaders,
								debugMode,
								userAgent,
								image_config,
								routingMetadata,
								rawBody,
								null, // No response for timeout error
								requestBody,
								null, // No upstream response for timeout error
								timeoutPluginIds,
								undefined, // No plugin results for error case
							);

							await insertLogEntry({
								...baseLogEntry,
								providerKeyId: trackedKeyHealthId ?? null,
								id: attemptLogId,
								duration: Date.now() - perAttemptStartTime,
								timeToFirstToken: null,
								timeToFirstReasoningToken: null,
								responseSize: 0,
								content: null,
								reasoningContent: null,
								finishReason: "upstream_error",
								promptTokens: null,
								completionTokens: null,
								totalTokens: null,
								reasoningTokens: null,
								cachedTokens: null,
								hasError: true,
								streamed: true,
								canceled: false,
								errorDetails: {
									statusCode: 0,
									statusText: "TimeoutError",
									responseText: errorMessage,
									cause: timeoutCause,
								},
								cachedInputCost: null,
								requestCost: null,
								webSearchCost: null,
								imageInputTokens: null,
								imageOutputTokens: null,
								imageInputCost: null,
								imageOutputCost: null,
								discount: null,
								dataStorageCost: "0",
								cached: false,
								toolResults: null,
								retried: willRetryRequest,
								retriedByLogId: willRetryRequest ? finalLogId : null,
							});

							if (willRetrySameProvider && sameProviderRetryContext) {
								await applyResolvedProviderContext(sameProviderRetryContext);
								retryAttempt--;
								continue;
							}

							if (willRetrySameKey) {
								sameKeyRetryCount++;
								await sameKeyRetryDelay(sameKeyRetryCount);
								retryAttempt--;
								continue;
							}

							if (willRetryTimeout) {
								failedProviderIds.add(
									providerRetryKey(usedProvider, usedRegion),
								);
								continue;
							}

							if (handOffStream(chainAdvance)) {
								return;
							}

							await writeSSEAndCache({
								event: "error",
								data: JSON.stringify({
									error: {
										message: clientFacingUpstreamFailureMessage(
											usedProvider,
											"Upstream provider timeout",
											errorMessage,
											currentCredentialSource(),
										),
										type: "upstream_timeout",
										code: "timeout",
										...reroutedPinError(),
									},
								}),
								id: String(eventId++),
							});
							await writeSSEAndCache({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
							clearKeepalive();
							return;
						} else if (error instanceof Error) {
							// Handle fetch errors (timeout, connection failures, etc.)
							const errorMessage = error.message;
							const fetchCause = extractErrorCause(error);
							logger.warn("Fetch error", {
								error: errorMessage,
								cause: fetchCause,
								usedProvider,
								requestedProvider,
								usedInternalModel,
								initialRequestedModel,
								unifiedFinishReason: getUnifiedFinishReason(
									"upstream_error",
									usedProvider,
								),
							});

							// Log the error in the database
							// Extract plugin IDs for logging (fetch error)
							const fetchErrorPluginIds = plugins?.map((p) => p.id) ?? [];

							let sameProviderRetryContext: Awaited<
								ReturnType<typeof resolveProviderContext>
							> | null = null;
							if (isRetryableErrorType("network_error")) {
								rememberFailedKey(usedProvider, usedRegion, {
									envVarName,
									configIndex,
									providerKeyId: providerKey?.id ?? managedKey?.id,
								});
								sameProviderRetryContext =
									await tryResolveAlternateKeyForCurrentProvider(true);
							}

							// Check if we should retry before logging so we can mark the log as retried
							const willRetryFetch = shouldRetryRequest({
								requestedProvider: retryRequestedProvider(),
								noFallback,
								providerPinned: isProviderPinned(),
								errorType: "network_error",
								retryCount: retryAttempt,
								remainingProviders:
									retryProviderScores().length - failedProviderIds.size - 1,
								usedProvider,
								maxRetries: providerRetryLimit(),
							});
							const willRetrySameProvider = sameProviderRetryContext !== null;
							const willRetrySameKey =
								!modelChain &&
								!willRetrySameProvider &&
								!willRetryFetch &&
								shouldRetrySameKey({
									usedProvider,
									providerPinned: sessionStickyEnabled || isProviderPinned(),
									errorType: "network_error",
									statusCode: 0,
									envVarName,
									envKeyCount: getEnvKeyCount(envVarName),
									hasOtherProvider: (
										routingMetadata?.providerScores ?? []
									).some((s) => s.providerId !== usedProvider),
									retryCount: sameKeyRetryCount,
									maxRetries: getSameKeyMaxRetries(),
								}) &&
								// Same-key retries re-hit the provider, so consume a rate-limit
								// slot like fallback retries do and skip the retry when limited.
								!(await consumeProviderRateLimit(usedProvider, false))
									.rateLimited;
							const chainAdvance = advancesModelChain({
								type: "network_error",
								status: 0,
								fetchError: error,
							});
							lastChainAdvance = chainAdvance;
							const willRetryRequest =
								willRetrySameProvider ||
								willRetryFetch ||
								willRetrySameKey ||
								chainAdvance;

							const attemptLogId = recordFailedAttempt(
								routingAttempts,
								usedProvider,
								0,
								getErrorType(0),
								willRetryRequest,
							);

							const baseLogEntry = createLogEntry(
								requestId,
								project,
								apiKey,
								providerKey?.id,
								usedModelFormatted,
								usedModelMapping,
								usedProvider,
								initialRequestedModel,
								requestedProvider,
								messages,
								temperature,
								max_tokens,
								top_p,
								frequency_penalty,
								presence_penalty,
								reasoning_effort,
								reasoning_max_tokens,
								effort,
								response_format,
								tools,
								tool_choice,
								source,
								customHeaders,
								debugMode,
								userAgent,
								image_config,
								routingMetadata,
								rawBody,
								null, // No response for fetch error
								requestBody, // The request that resulted in error
								null, // No upstream response for fetch error
								fetchErrorPluginIds,
								undefined, // No plugin results for error case
							);

							await insertLogEntry({
								...baseLogEntry,
								providerKeyId: trackedKeyHealthId ?? null,
								id: attemptLogId,
								duration: Date.now() - perAttemptStartTime,
								timeToFirstToken: null, // Not applicable for error case
								timeToFirstReasoningToken: null, // Not applicable for error case
								responseSize: 0,
								content: null,
								reasoningContent: null,
								finishReason: "upstream_error",
								promptTokens: null,
								completionTokens: null,
								totalTokens: null,
								reasoningTokens: null,
								cachedTokens: null,
								hasError: true,
								streamed: true,
								canceled: false,
								errorDetails: {
									statusCode: 0,
									statusText: error.name,
									responseText: errorMessage,
									cause: fetchCause,
								},
								cachedInputCost: null,
								requestCost: null,
								webSearchCost: null,
								imageInputTokens: null,
								imageOutputTokens: null,
								imageInputCost: null,
								imageOutputCost: null,
								discount: null,
								dataStorageCost: "0",
								cached: false,
								toolResults: null,
								retried: willRetryRequest,
								retriedByLogId: willRetryRequest ? finalLogId : null,
							});

							// Report key health for the selected token source
							if (envVarName !== undefined) {
								reportKeyError(
									envVarName,
									configIndex,
									0,
									undefined,
									usedInternalModel,
								);
							}
							if (trackedKeyHealthId) {
								reportTrackedKeyError(
									trackedKeyHealthId,
									0,
									undefined,
									usedInternalModel,
								);
							}

							if (willRetrySameProvider && sameProviderRetryContext) {
								await applyResolvedProviderContext(sameProviderRetryContext);
								retryAttempt--;
								continue;
							}

							if (willRetrySameKey) {
								sameKeyRetryCount++;
								await sameKeyRetryDelay(sameKeyRetryCount);
								retryAttempt--;
								continue;
							}

							if (willRetryFetch) {
								failedProviderIds.add(
									providerRetryKey(usedProvider, usedRegion),
								);
								continue;
							}

							if (handOffStream(chainAdvance)) {
								return;
							}

							// Send error event to the client
							await writeSSEAndCache({
								event: "error",
								data: JSON.stringify({
									error: {
										message: clientFacingUpstreamFailureMessage(
											usedProvider,
											"Failed to connect to provider",
											errorMessage,
											currentCredentialSource(),
										),
										type: "upstream_error",
										code: "fetch_failed",
										...reroutedPinError(),
									},
								}),
								id: String(eventId++),
							});
							await writeSSEAndCache({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
							clearKeepalive();
							return;
						} else {
							throw error;
						}
					}

					if (!res.ok) {
						const rawErrorResponseText = await readErrorBody(
							res,
							c.req.raw.signal,
							requestCanBeCanceled ? controller : undefined,
						);
						if (rawErrorResponseText === null) {
							await respondCanceledStreaming();
							return;
						}
						const errorResponseText = usesAwsBedrockConverse()
							? extractAwsBedrockHttpError(res, rawErrorResponseText)
							: rawErrorResponseText;

						// If the upstream Google provider rejected the document MIME,
						// surface a typed error event so streaming clients see the same
						// clean shape as the non-streaming path does (via app.onError).
						const documentErr = hasDocuments
							? parseGoogleUpstreamDocumentError(
									errorResponseText,
									usedProvider,
								)
							: null;

						// Determine the finish reason for error handling
						const finishReason = getFinishReasonFromError(
							res.status,
							errorResponseText,
						);

						if (hasBlockedSafetyIdentifierError(errorResponseText)) {
							reportBlockedSafetyIdentifier({
								organizationId: project.organizationId,
								projectId: apiKey.projectId,
								apiKeyId: apiKey.id,
								requestId,
								usedProvider,
								usedModel: usedInternalModel,
								sentSafetyIdentifier: sentOrganizationSafetyIdentifier(),
							});
						}

						if (
							finishReason !== "client_error" &&
							finishReason !== "content_filter"
						) {
							logger.warn("Provider error", {
								status: res.status,
								...(retentionLevel === "retain" && {
									errorText: errorResponseText,
								}),
								usedProvider,
								requestedProvider,
								usedInternalModel,
								initialRequestedModel,
								organizationId: project.organizationId,
								projectId: apiKey.projectId,
								apiKeyId: apiKey.id,
								unifiedFinishReason: getUnifiedFinishReason(
									finishReason,
									usedProvider,
								),
							});
						}

						// Log the request in the database
						// Extract plugin IDs for logging
						const streamingErrorPluginIds = plugins?.map((p) => p.id) ?? [];

						let sameProviderRetryContext: Awaited<
							ReturnType<typeof resolveProviderContext>
						> | null = await tryResolveStandardTierRetryContext(
							errorResponseText,
							true,
						);
						if (
							!sameProviderRetryContext &&
							shouldRetryAlternateKey(
								finishReason,
								res.status,
								errorResponseText,
							)
						) {
							rememberFailedKey(usedProvider, usedRegion, {
								envVarName,
								configIndex,
								providerKeyId: providerKey?.id ?? managedKey?.id,
							});
							sameProviderRetryContext =
								await tryResolveAlternateKeyForCurrentProvider(true);
						}
						sameProviderRetryContext ??=
							await tryResolveRetryWithoutEncryptedReasoning(
								true,
								errorResponseText,
							);
						sameProviderRetryContext ??=
							await tryResolveRetryWithoutAnthropicThinking(
								true,
								errorResponseText,
							);

						// Check if we should retry before logging so we can mark the log as retried
						const willRetryHttpError = shouldRetryRequest({
							requestedProvider: retryRequestedProvider(),
							noFallback,
							providerPinned: isProviderPinned(),
							errorType: finishReason,
							retryCount: retryAttempt,
							remainingProviders:
								retryProviderScores().length - failedProviderIds.size - 1,
							usedProvider,
							maxRetries: providerRetryLimit(),
						});
						const willRetrySameProvider = sameProviderRetryContext !== null;
						const willRetrySameKey =
							!modelChain &&
							!willRetrySameProvider &&
							!willRetryHttpError &&
							shouldRetrySameKey({
								usedProvider,
								providerPinned: sessionStickyEnabled || isProviderPinned(),
								errorType: finishReason,
								statusCode: res.status,
								envVarName,
								envKeyCount: getEnvKeyCount(envVarName),
								hasOtherProvider: (routingMetadata?.providerScores ?? []).some(
									(s) => s.providerId !== usedProvider,
								),
								retryCount: sameKeyRetryCount,
								maxRetries: getSameKeyMaxRetries(),
							}) &&
							// Same-key retries re-hit the provider, so consume a rate-limit
							// slot like fallback retries do and skip the retry when limited.
							!(await consumeProviderRateLimit(usedProvider, false))
								.rateLimited;
						const chainAdvance = advancesModelChain({
							type: finishReason,
							status: res.status,
							text: errorResponseText,
						});
						lastChainAdvance = chainAdvance;
						const willRetryRequest =
							willRetrySameProvider ||
							willRetryHttpError ||
							willRetrySameKey ||
							chainAdvance;

						const attemptLogId = recordFailedAttempt(
							routingAttempts,
							usedProvider,
							res.status,
							finishReason === "content_filter" ||
								finishReason === "client_error"
								? finishReason
								: getErrorType(res.status),
							willRetryRequest,
						);

						const baseLogEntry = createLogEntry(
							requestId,
							project,
							apiKey,
							providerKey?.id,
							usedModelFormatted,
							usedModelMapping,
							usedProvider,
							initialRequestedModel,
							requestedProvider,
							messages,
							temperature,
							max_tokens,
							top_p,
							frequency_penalty,
							presence_penalty,
							reasoning_effort,
							reasoning_max_tokens,
							effort,
							response_format,
							tools,
							tool_choice,
							source,
							customHeaders,
							debugMode,
							userAgent,
							image_config,
							routingMetadata,
							rawBody,
							null, // No response for error case
							requestBody, // The request that was sent and resulted in error
							null, // No upstream response for error case
							streamingErrorPluginIds,
							undefined, // No plugin results for error case
						);

						const contentFilterPromptTokens =
							finishReason === "content_filter"
								? (estimateTokens(usedProvider, messages, null, null, 0)
										.calculatedPromptTokens ?? null)
								: null;
						const contentFilterCosts =
							finishReason === "content_filter"
								? await calculateCosts(
										usedInternalModel,
										usedProvider,
										usedRegion ?? null,
										Math.max(1, Math.round(contentFilterPromptTokens ?? 1)),
										0,
										null,
										{
											prompt: messages
												.map((m) => messageContentToString(m.content))
												.join("\n"),
											completion: "",
										},
										null,
										0,
										image_config?.image_size,
										inputImageCountFor(usedInternalModel),
										0,
										project.organizationId,
										image_config?.image_quality,
										null,
										null,
										{
											servedServiceTier,
											customPricing: customPricingMapping,
											rejectionWithoutUsage: true,
										},
										true,
									)
								: null;

						await insertLogEntry({
							...baseLogEntry,
							providerKeyId: trackedKeyHealthId ?? null,
							id: attemptLogId,
							duration: Date.now() - perAttemptStartTime,
							timeToFirstToken: null,
							timeToFirstReasoningToken: null,
							responseSize: errorResponseText.length,
							content: null,
							reasoningContent: null,
							finishReason,
							promptTokens: contentFilterPromptTokens?.toString() ?? null,
							completionTokens: null,
							totalTokens: contentFilterPromptTokens?.toString() ?? null,
							reasoningTokens: null,
							cachedTokens: null,
							hasError: finishReason !== "content_filter", // content_filter is not an error
							streamed: true,
							canceled: false,
							errorDetails:
								finishReason === "content_filter"
									? null
									: {
											statusCode: res.status,
											statusText: res.statusText,
											responseText: errorResponseText,
										},
							cost: contentFilterCosts?.totalCost ?? null,
							inputCost: contentFilterCosts?.inputCost ?? null,
							outputCost: contentFilterCosts?.outputCost ?? null,
							cachedInputCost: contentFilterCosts?.cachedInputCost ?? null,
							requestCost: contentFilterCosts?.requestCost ?? null,
							webSearchCost: contentFilterCosts?.webSearchCost ?? null,
							contentFilterCost: contentFilterCosts?.contentFilterCost ?? null,
							imageInputTokens: null,
							imageOutputTokens: null,
							imageInputCost: contentFilterCosts?.imageInputCost ?? null,
							imageOutputCost: contentFilterCosts?.imageOutputCost ?? null,
							discount: contentFilterCosts?.discount ?? null,
							pricingTier: contentFilterCosts?.pricingTier ?? null,
							pricingPeriod: contentFilterCosts?.pricingPeriod ?? null,
							dataStorageCost: "0",
							cached: false,
							toolResults: null,
							retried: willRetryRequest,
							retriedByLogId: willRetryRequest ? finalLogId : null,
						});

						// Report key health for the selected token source
						// Don't report content_filter as a key error - it's intentional provider behavior
						if (envVarName !== undefined && finishReason !== "content_filter") {
							reportKeyError(
								envVarName,
								configIndex,
								res.status,
								errorResponseText,
								usedInternalModel,
							);
						}
						if (trackedKeyHealthId && finishReason !== "content_filter") {
							reportTrackedKeyError(
								trackedKeyHealthId,
								res.status,
								errorResponseText,
								usedInternalModel,
							);
						}

						if (willRetrySameProvider && sameProviderRetryContext) {
							await applyResolvedProviderContext(sameProviderRetryContext);
							retryAttempt--;
							continue;
						}

						if (willRetrySameKey) {
							sameKeyRetryCount++;
							await sameKeyRetryDelay(sameKeyRetryCount);
							retryAttempt--;
							continue;
						}

						if (willRetryHttpError) {
							failedProviderIds.add(providerRetryKey(usedProvider, usedRegion));
							continue;
						}

						if (handOffStream(chainAdvance)) {
							return;
						}

						// For content_filter, return a proper completion chunk (not an error)
						// This handles Azure ResponsibleAIPolicyViolation and similar content filtering errors
						if (finishReason === "content_filter") {
							await writeStreamingContentFilterResponse({
								billingModel: usedInternalModel,
								billingProvider: usedProvider,
								billingRegion: usedRegion ?? null,
								responseModel: formatUsedModelForDisplay(
									usedProvider,
									usedInternalModel,
									customProviderName,
									usedRegion,
								),
								metadata: {
									requested_model: initialRequestedModel,
									requested_provider: requestedProvider,
									used_model: usedInternalModel,
									used_provider: usedProvider,
									...(usedRegion && { used_region: usedRegion }),
									underlying_used_model: usedInternalModel,
								},
							});
						} else {
							// For client errors, return the original provider error response
							let errorData;
							if (documentErr) {
								errorData = {
									error: {
										message: documentErr.message,
										type: "invalid_request_error",
										param: null,
										code: "unsupported_document_format",
										mimeType: documentErr.mimeType,
										providerTarget: documentErr.providerTarget,
									},
								};
							} else if (finishReason === "client_error") {
								errorData = normalizeClientErrorBody(errorResponseText, {
									usedProvider,
									finishReason,
									status: res.status,
									statusText: res.statusText,
									requestedProvider,
									requestedModel: initialRequestedModel,
									usedInternalModel,
									credentialSource: currentCredentialSource(),
									request: rawBody,
								});
							} else {
								const clientPayload = buildUpstreamErrorClientPayload(
									usedProvider,
									res.status,
									res.statusText,
									errorResponseText,
								);
								const platformMessage = platformErrorMessage({
									finishReason,
									responseText: errorResponseText,
									credentialSource: currentCredentialSource(),
								});
								errorData = {
									error: {
										message: platformMessage ?? clientPayload.message,
										type: finishReason,
										param: null,
										code: finishReason,
										responseText: platformMessage ?? clientPayload.responseText,
										...reroutedPinError(),
									},
								};
							}

							// Tell /v1/messages the 4xx status this error would carry on
							// a non-streaming request, so it can return it as one.
							const clientErrorStatus = documentErr
								? 400
								: finishReason === "client_error" &&
									  res.status >= 400 &&
									  res.status < 500
									? res.status
									: undefined;
							await writeSSEAndCache({
								event: "error",
								data: JSON.stringify(
									apiOrigin === "messages" && clientErrorStatus !== undefined
										? {
												...errorData,
												[INTERNAL_STREAM_ERROR_STATUS_FIELD]: clientErrorStatus,
											}
										: errorData,
								),
								id: String(eventId++),
							});
							await writeSSEAndCache({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
						}

						clearKeepalive();
						return;
					}

					if (immediateError) {
						res = undefined;
						const {
							errorCode,
							errorMessage,
							errorResponseText,
							errorType,
							inferredStatusCode,
							statusText,
						} = immediateError;
						// Logs and the model chain treat a timeout as a provider failure.
						const failureReason =
							errorType === "upstream_timeout" ? "upstream_error" : errorType;

						if (hasBlockedSafetyIdentifierError(errorResponseText)) {
							reportBlockedSafetyIdentifier({
								organizationId: project.organizationId,
								projectId: apiKey.projectId,
								apiKeyId: apiKey.id,
								requestId,
								usedProvider,
								usedModel: usedInternalModel,
								sentSafetyIdentifier: sentOrganizationSafetyIdentifier(),
							});
						}

						logger.warn("Immediate streaming provider error", {
							status: inferredStatusCode,
							...(retentionLevel === "retain" && {
								errorText: errorResponseText,
							}),
							usedProvider,
							requestedProvider,
							usedInternalModel,
							initialRequestedModel,
							organizationId: project.organizationId,
							projectId: apiKey.projectId,
							apiKeyId: apiKey.id,
							unifiedFinishReason: getUnifiedFinishReason(
								errorType,
								usedProvider,
							),
						});

						const streamingErrorPluginIds = plugins?.map((p) => p.id) ?? [];

						let sameProviderRetryContext: Awaited<
							ReturnType<typeof resolveProviderContext>
						> | null = await tryResolveStandardTierRetryContext(
							errorResponseText,
							true,
						);
						if (
							!sameProviderRetryContext &&
							shouldRetryAlternateKey(
								errorType,
								inferredStatusCode,
								errorResponseText,
							)
						) {
							rememberFailedKey(usedProvider, usedRegion, {
								envVarName,
								configIndex,
								providerKeyId: providerKey?.id ?? managedKey?.id,
							});
							sameProviderRetryContext =
								await tryResolveAlternateKeyForCurrentProvider(true);
						}
						sameProviderRetryContext ??=
							await tryResolveRetryWithoutEncryptedReasoning(
								true,
								errorResponseText,
							);
						sameProviderRetryContext ??=
							await tryResolveRetryWithoutAnthropicThinking(
								true,
								errorResponseText,
							);

						const willRetryStreamingError = shouldRetryRequest({
							requestedProvider: retryRequestedProvider(),
							noFallback,
							providerPinned: isProviderPinned(),
							errorType,
							retryCount: retryAttempt,
							remainingProviders:
								retryProviderScores().length - failedProviderIds.size - 1,
							usedProvider,
							maxRetries: providerRetryLimit(),
						});
						const willRetrySameProvider = sameProviderRetryContext !== null;
						const willRetrySameKey =
							!modelChain &&
							!willRetrySameProvider &&
							!willRetryStreamingError &&
							shouldRetrySameKey({
								usedProvider,
								providerPinned: sessionStickyEnabled || isProviderPinned(),
								errorType,
								statusCode: inferredStatusCode,
								envVarName,
								envKeyCount: getEnvKeyCount(envVarName),
								hasOtherProvider: (routingMetadata?.providerScores ?? []).some(
									(s) => s.providerId !== usedProvider,
								),
								retryCount: sameKeyRetryCount,
								maxRetries: getSameKeyMaxRetries(),
							}) &&
							// Same-key retries re-hit the provider, so consume a rate-limit
							// slot like fallback retries do and skip the retry when limited.
							!(await consumeProviderRateLimit(usedProvider, false))
								.rateLimited;
						const chainAdvance = advancesModelChain({
							type: failureReason,
							status: inferredStatusCode,
							text: errorResponseText,
							streamCode: errorCode,
						});
						lastChainAdvance = chainAdvance;
						const willRetryRequest =
							willRetrySameProvider ||
							willRetryStreamingError ||
							willRetrySameKey ||
							chainAdvance;

						const attemptLogId = recordFailedAttempt(
							routingAttempts,
							usedProvider,
							inferredStatusCode,
							getErrorType(inferredStatusCode),
							willRetryRequest,
						);

						const baseLogEntry = createLogEntry(
							requestId,
							project,
							apiKey,
							providerKey?.id,
							usedModelFormatted,
							usedModelMapping,
							usedProvider,
							initialRequestedModel,
							requestedProvider,
							messages,
							temperature,
							max_tokens,
							top_p,
							frequency_penalty,
							presence_penalty,
							reasoning_effort,
							reasoning_max_tokens,
							effort,
							response_format,
							tools,
							tool_choice,
							source,
							customHeaders,
							debugMode,
							userAgent,
							image_config,
							routingMetadata,
							rawBody,
							null,
							requestBody,
							null,
							streamingErrorPluginIds,
							undefined,
						);

						await insertLogEntry({
							...baseLogEntry,
							providerKeyId: trackedKeyHealthId ?? null,
							id: attemptLogId,
							duration: Date.now() - perAttemptStartTime,
							timeToFirstToken: null,
							timeToFirstReasoningToken: null,
							responseSize: errorResponseText.length,
							content: null,
							reasoningContent: null,
							finishReason: failureReason,
							promptTokens: null,
							completionTokens: null,
							totalTokens: null,
							reasoningTokens: null,
							cachedTokens: null,
							hasError: errorType !== "content_filter",
							streamed: true,
							canceled: false,
							errorDetails:
								errorType === "content_filter"
									? null
									: {
											statusCode: inferredStatusCode,
											statusText,
											// No body when the connection failed: keep its error.
											responseText: errorResponseText || errorMessage,
										},
							cachedInputCost: null,
							requestCost: null,
							webSearchCost: null,
							imageInputTokens: null,
							imageOutputTokens: null,
							imageInputCost: null,
							imageOutputCost: null,
							discount: null,
							dataStorageCost: "0",
							cached: false,
							toolResults: null,
							retried: willRetryRequest,
							retriedByLogId: willRetryRequest ? finalLogId : null,
						});

						if (envVarName !== undefined && errorType !== "content_filter") {
							reportKeyError(
								envVarName,
								configIndex,
								inferredStatusCode,
								errorResponseText,
								usedInternalModel,
							);
						}
						if (trackedKeyHealthId && errorType !== "content_filter") {
							reportTrackedKeyError(
								trackedKeyHealthId,
								inferredStatusCode,
								errorResponseText,
								usedInternalModel,
							);
						}

						if (willRetrySameProvider && sameProviderRetryContext) {
							await applyResolvedProviderContext(sameProviderRetryContext);
							retryAttempt--;
							continue;
						}

						if (willRetrySameKey) {
							sameKeyRetryCount++;
							await sameKeyRetryDelay(sameKeyRetryCount);
							retryAttempt--;
							continue;
						}

						if (willRetryStreamingError) {
							failedProviderIds.add(providerRetryKey(usedProvider, usedRegion));
							continue;
						}

						if (handOffStream(chainAdvance)) {
							return;
						}

						{
							await writeSSEAndCache({
								event: "error",
								data: JSON.stringify({
									// Gateway-authored, so stealth redaction does not apply.
									error:
										errorCode === SAFETY_IDENTIFIER_BLOCKED_CODE
											? blockedSafetyIdentifierErrorBody({
													requestedProvider,
													usedProvider,
													requestedModel: initialRequestedModel,
													usedInternalModel,
												}).error
											: {
													...streamErrorBody({
														provider: usedProvider,
														credentialSource: currentCredentialSource(),
														statusCode: inferredStatusCode,
														errorType,
														message: errorMessage,
														code: errorCode,
														providerType: statusText,
														request: rawBody,
														responseText: errorResponseText,
														details:
															extractAnthropicErrorDetailsFromJson(
																errorResponseText,
															),
													}),
													...(errorType !== "client_error" &&
														errorType !== "content_filter" &&
														reroutedPinError()),
												},
									...(apiOrigin === "messages" &&
										errorType === "client_error" &&
										inferredStatusCode >= 400 &&
										inferredStatusCode < 500 && {
											[INTERNAL_STREAM_ERROR_STATUS_FIELD]: inferredStatusCode,
										}),
								}),
								id: String(eventId++),
							});
						}
						await writeSSEAndCache({
							event: "done",
							data: "[DONE]",
							id: String(eventId++),
						});
						clearKeepalive();
						return;
					}

					modelChain?.commitStream?.();
					break; // Fetch succeeded, exit retry loop
				} // End of retry for loop

				// Add the final attempt (successful or last failed) to routing
				if (res && res.ok && usedProvider) {
					routingAttempts.push(
						buildRoutingAttempt(
							usedProvider,
							usedInternalModel,
							res.status,
							"none",
							true,
							{
								region: usedRegion,
								apiKeyHash: usedApiKeyHash,
								credentialSource: currentCredentialSource(),
								...currentProviderKeyIdentity(),
								logId: finalLogId,
							},
						),
					);
				}

				// Update routingMetadata with all routing attempts for DB logging
				if (routingMetadata) {
					routingMetadata = withRoutingAttempts(
						routingMetadata,
						routingAttempts,
					);
				}

				// If all retries exhausted without a successful response
				if (!res?.body || !res.ok) {
					if (handOffStream(lastChainAdvance && !modelChain?.denied)) {
						return;
					}
					await writeSSEAndCache({
						event: "error",
						data: JSON.stringify({
							error: {
								message: "All provider attempts failed",
								type: "upstream_error",
								code: "all_providers_failed",
								...reroutedPinError(),
							},
						}),
						id: String(eventId++),
					});
					await writeSSEAndCache({
						event: "done",
						data: "[DONE]",
						id: String(eventId++),
					});
					clearKeepalive();
					return;
				}

				// After retry loop: narrow provider variables for the rest of the streaming body
				if (
					!usedProvider ||
					!usedToken ||
					!url ||
					!usedModelFormatted ||
					!usedModelMapping
				) {
					throw new Error("Provider context not initialized");
				}

				const reader = usesAwsBedrockConverse()
					? readAwsEventStream(res.body, MAX_BUFFER_SIZE, streamTiming)
					: res.body.getReader();
				let fullContent = "";
				// Streamed `delta.refusal` text, logged as content when no text came.
				let fullRefusal = "";
				let fullReasoningContent = "";
				let finishReason: string | null = null;
				let promptTokens = null;
				// Whether `promptTokens` is the provider's count, not an estimate.
				let promptReported = false;
				let completionTokens: number | null = null;
				let lastOutputCount: StreamedOutputCount | null = null;
				let imageReport: ImageReport | null = null;
				const tokensPerImage = () =>
					resolveByResolution(
						getUsedProviderMapping()?.imageOutputTokensByResolution,
						image_config?.image_size,
					);
				const streamedOutput = () =>
					measureStreamedOutput({
						text: fullContent + fullRefusal,
						reasoning: fullReasoningContent,
						toolCalls: streamingToolCalls,
						imageCount: outputImageCount,
						imageByteSize,
						tokensPerImage: tokensPerImage(),
						imageReport,
					});
				let totalTokens = null;
				let reasoningTokens: number | null = null;
				let cachedTokens: number | null = null;
				let cacheCreationTokens: number | null = null;
				let cacheCreation5mTokens: number | null = null;
				let cacheCreation1hTokens: number | null = null;
				let audioInputTokens: number | null = null;
				let cachedAudioInputTokens: number | null = null;
				let imageInputTokens: number | null = null;
				let imageOutputTokens: number | null = null;
				let streamingToolCalls: (ToolCall & { index?: number })[] | null = null;
				// Anthropic and Bedrock tool deltas carry only the content block
				// index; map it to the call started by the matching block start.
				const toolCallsByBlockIndex = new Map<unknown, ToolCall>();
				let imageByteSize = 0; // Track total image data size for token estimation
				let outputImageCount = 0; // Track number of output images for cost calculation
				// Track web search calls for cost calculation. Providers that report
				// no search metadata in the stream are counted up front: zai, and
				// the DashScope-compatible endpoints, which search only when the
				// caller forced it and then always do.
				let webSearchCount =
					webSearchTool &&
					!usedWebSearchFormat() &&
					(usedProvider === "zai" ||
						(usedProvider === "alibaba" && webSearchTool.forced))
						? 1
						: 0;
				const serverToolUseIndices = new Set<number>(); // Track Anthropic server_tool_use block indices
				// Accumulates Anthropic tool search calls until their result block
				// arrives, so the pair can be forwarded to native clients intact.
				const toolSearchState: AnthropicToolSearchState = new Map();
				const toolCallChoiceIndices = new Set<number>();
				const toolCallNumbering = createToolCallNumbering();
				const googleToolCallIndices = new Map<number, number>();
				const googleThoughtSignatureState = new Map<
					number,
					GoogleThoughtSignatureState
				>();
				const anthropicThinkingText: AnthropicThinkingTextState = new Map();
				let sawUpstreamDoneSentinel = false;
				let sawProviderTerminalEvent = false;
				let sawOpenAiResponsesDoneEvent = false;
				let sawOpenAiResponsesCompletedStatus = false;
				let sentDownstreamFinishReasonChunk = false;
				let handledTerminalProviderEvent = false;
				const isEmptyStream = () =>
					imageByteSize === 0 &&
					isEmptyCompletion(transportProvider, finishReason, {
						completionTokens,
						reasoningTokens,
						content: fullContent,
						refusal: fullRefusal,
						reasoningContent: fullReasoningContent,
						toolResults: streamingToolCalls,
						images: null,
					});
				let buffer = ""; // Buffer for accumulating partial data across chunks (string for SSE)

				// Per-request decoder: decoding with { stream: true } keeps partial
				// multibyte state between calls, so it must never be shared across
				// concurrent streams
				const streamTextDecoder = new TextDecoder();
				const normalizeChunk = createSseLineNormalizer();
				let rawUpstreamData = ""; // Raw data received from upstream provider
				let failedChoice: { reason: string; raw: string } | null = null;
				const failedChoiceIndices = new Set<number>();
				const streamFormatProvider: Provider = transportProvider;
				const taggedReasoningStreamState = {
					inReasoning: false,
					pending: "",
				};
				let shouldTerminateStream = false;
				// Set when the AWS EventStream parser rejects a frame outright. The
				// abort is emitted after the current chunk's valid events so the
				// client never receives data after [DONE].
				let malformedEventStreamFrame = false;
				// Read once per stream rather than once per event.
				const warnOnSseFieldInData = process.env.NODE_ENV !== "production";

				// Response healing for streaming mode
				const streamingResponseHealingEnabled = plugins?.some(
					(p) => p.id === "response-healing",
				);
				// Note: the two-tier capability check (json_object -> jsonOutput,
				// json_schema -> jsonOutputSchema) already happened at validation
				// and routing; this is a healing decision, not a capability gate.
				const streamingIsJsonResponseFormat =
					response_format?.type === "json_object" ||
					response_format?.type === "json_schema";
				// Healing buffers a single content stream and replays it after
				// repair. With n > 1 each choice has its own content stream, so
				// the single buffer would corrupt multi-choice output. Skip
				// healing in that case — JSON healing for multi-choice streams
				// is deferred to a follow-up.
				const healingDisabledByN = n !== undefined && n > 1;
				const shouldBufferForHealing =
					!healingDisabledByN &&
					streamingIsJsonResponseFormat &&
					(streamingResponseHealingEnabled === true ||
						(isAnthropicMessagesProvider(transportProvider) &&
							response_format?.type === "json_object") ||
						(usesAwsBedrockConverse() &&
							response_format?.type === "json_object") ||
						usedProvider === "novita" ||
						splitTaggedReasoning ||
						healStreamingJsonOutput);

				// Buffer for storing chunks when healing is enabled
				// We need to buffer content, track last chunk info, and replay healed content at the end
				const bufferedContentChunks: string[] = [];
				const bufferedGoogleDetails: ReasoningDetail[] = [];
				let lastChunkId: string | null = null;
				let lastChunkModel: string | null = null;
				let lastChunkCreated: number | null = null;
				const streamingPluginResults: {
					responseHealing?: {
						healed: boolean;
						healingMethod?: string;
					};
				} = {};

				try {
					while (true) {
						// Events that already arrived are still read after an abort.
						const { done, value } = await raceStreamRead<
							Awaited<ReturnType<typeof reader.read>>
						>(
							reader.read(),
							c.req.raw.signal,
							requestCanBeCanceled ? controller : undefined,
						);
						if (done) {
							break;
						}
						let receivedAt: number;
						let chunk: string;
						let pendingBytes = 0;
						if (value instanceof Uint8Array) {
							receivedAt = streamTiming.arrivals.get(value) ?? Date.now();
							chunk = streamTextDecoder.decode(value, { stream: true });
						} else {
							if ("error" in value) {
								throw value.error;
							}
							receivedAt = value.receivedAt;
							chunk = value.sse;
							if (value.invalid) {
								logger.error("Malformed AWS EventStream frame", {
									provider: usedProvider,
									model: usedInternalModel,
									binaryBufferSize: value.pendingBytes,
								});
								malformedEventStreamFrame = true;
								shouldTerminateStream = true;
							} else {
								pendingBytes = value.pendingBytes;
							}
						}

						// Log error on large chunks (1MB+) - should almost never happen
						if (chunk.length > 1024 * 1024) {
							logger.error(
								`Large chunk received: ${(chunk.length / 1024 / 1024).toFixed(2)}MB`,
							);
						}

						const normalizedChunk = normalizeChunk(chunk);
						buffer += normalizedChunk;
						// Collect raw upstream data for logging only in debug mode and within size limit
						if (debugMode && rawUpstreamData.length < MAX_RAW_DATA_SIZE) {
							rawUpstreamData += chunk;
						}

						if (
							buffer.length > MAX_BUFFER_SIZE ||
							pendingBytes > MAX_BUFFER_SIZE
						) {
							const bufferSizeMB = MAX_BUFFER_SIZE / 1024 / 1024;
							logger.error(
								`Buffer size exceeded ${bufferSizeMB}MB limit, aborting stream`,
							);

							// Send error to client
							try {
								await stream.writeSSE({
									event: "error",
									data: JSON.stringify({
										error: {
											message: `Streaming buffer exceeded ${bufferSizeMB}MB limit`,
											type: "gateway_error",
											param: null,
											code: "buffer_overflow",
										},
									}),
									id: String(eventId++),
								});
								await stream.writeSSE({
									event: "done",
									data: "[DONE]",
									id: String(eventId++),
								});
								doneSent = true;
							} catch (sseError) {
								logger.error(
									"Failed to send buffer overflow error SSE",
									sseError instanceof Error
										? sseError
										: new Error(String(sseError)),
								);
							}

							// Set error for logging
							finishReason = "gateway_error";
							streamingError = {
								message: `Streaming buffer exceeded ${bufferSizeMB}MB limit`,
								type: "buffer_overflow",
								code: "buffer_overflow",
								details: {
									bufferSize: buffer.length,
									maxBufferSize: MAX_BUFFER_SIZE,
									provider: usedProvider,
									model: usedInternalModel,
								},
							};

							break;
						}

						// Fast path: while a single large SSE event (e.g. multi-MB base64
						// image data from Gemini) accumulates across many network chunks,
						// rescanning the whole buffer on every chunk is O(n²). After each
						// scan the unconsumed buffer is always an incomplete event, so a
						// new chunk can only complete one if it contains a newline or ends
						// with a JSON closer — otherwise skip scanning until more data
						// arrives. This also keeps the buffer an unflattened rope until
						// the event can actually complete.
						if (
							buffer.length > SSE_SCAN_SKIP_MIN_BUFFER &&
							!chunkMayCompleteSseEvent(normalizedChunk) &&
							!shouldTerminateStream
						) {
							continue;
						}

						// Process SSE events from buffer
						let processedLength = 0;
						const consumeKeepalive = (end: number) => {
							processedLength = end;
						};
						const bufferCopy = buffer;

						// Look for complete SSE events, handling events at buffer start
						let searchStart = 0;
						while (searchStart < bufferCopy.length) {
							const sseEvent = nextSseDataEvent(
								bufferCopy,
								searchStart,
								consumeKeepalive,
							);
							if (!sseEvent) {
								break;
							}
							const { dataIndex, eventEnd, data: eventData } = sseEvent;

							// Debug logging for troublesome events
							// Only scan for SSE field contamination on small events to avoid
							// O(n) scans on multi-MB payloads (e.g. base64 image data).
							// Large events (>64KB) are almost always valid image/binary data.
							if (
								warnOnSseFieldInData &&
								eventData.length < 65536 &&
								(eventData.includes("event:") || eventData.includes("id:"))
							) {
								logger.warn("Event data contains SSE field", {
									...(retentionLevel === "retain" && {
										eventData:
											eventData.substring(0, 200) +
											(eventData.length > 200 ? "..." : ""),
									}),
									dataIndex,
									eventEnd,
									bufferLength: bufferCopy.length,
									provider: usedProvider,
								});
							}

							if (eventData === "[DONE]") {
								sawUpstreamDoneSentinel = true;
								if (failedChoice || streamingError || isEmptyStream()) {
									shouldTerminateStream = true;
									break;
								}

								// Set default finish_reason if not provided by the stream
								// Some providers (like Novita) don't send finish_reason in streaming chunks
								if (finishReason === null) {
									// Default to "stop" unless we have tool calls
									finishReason =
										streamingToolCalls && streamingToolCalls.length > 0
											? "tool_calls"
											: "stop";
								}

								// Calculate final usage if we don't have complete data
								let finalPromptTokens = promptTokens;
								let finalCompletionTokens = completionTokens;
								let finalTotalTokens = totalTokens;

								// Estimate missing tokens if needed using helper function
								if (finalPromptTokens === null || finalPromptTokens === 0) {
									const estimation = estimateTokens(
										usedProvider,
										messages,
										null,
										null,
										null,
									);
									finalPromptTokens = estimation.calculatedPromptTokens;
								}

								if (finalCompletionTokens === null) {
									const textTokens = estimateTokensFromContent(
										withRefusal(fullContent, fullRefusal),
									);
									// For images, estimate ~258 tokens per image + 1 token per 750 bytes
									// This is based on Google's image token calculation
									let imageTokens = 0;
									if (imageByteSize > 0) {
										// Base tokens per image (258) + additional tokens based on size
										imageTokens = 258 + Math.ceil(imageByteSize / 750);
									}
									finalCompletionTokens = textTokens + imageTokens;
								}

								if (finalTotalTokens === null) {
									finalTotalTokens =
										(finalPromptTokens ?? 0) + (finalCompletionTokens ?? 0);
								}

								// Send final usage chunk before [DONE] if we have any usage data
								if (
									finalPromptTokens !== null ||
									finalCompletionTokens !== null ||
									finalTotalTokens !== null
								) {
									// Calculate costs for streaming response
									const streamingCosts = await calculateCosts(
										usedInternalModel,
										usedProvider,
										usedRegion ?? null,
										finalPromptTokens,
										finalCompletionTokens,
										cachedTokens,
										{
											prompt: messages
												.map((m) => messageContentToString(m.content))
												.join("\n"),
											completion: withRefusal(fullContent, fullRefusal),
											toolResults: streamingToolCalls ?? undefined,
										},
										reasoningTokens,
										outputImageCount,
										image_config?.image_size,
										inputImageCountFor(usedInternalModel),
										webSearchCount,
										project.organizationId,
										image_config?.image_quality,
										imageInputTokens,
										imageOutputTokens,
										{
											cacheWriteTokens: cacheCreationTokens,
											cacheWrite1hTokens: cacheCreation1hTokens,
											audioInputTokens,
											cachedAudioInputTokens,
											explicitCacheUsed,
											servedServiceTier,
											customPricing: customPricingMapping,
										},
									);
									streamingCosts.dataStorageCost = toDataStorageCostNumber(
										streamingCosts.promptTokens ?? finalPromptTokens,
										cachedTokens,
										streamingCosts.completionTokens ?? finalCompletionTokens,
										reasoningTokens,
										retentionLevel,
									);

									// Include costs in response for all users
									const shouldIncludeCosts = true;

									// Approximate reasoning tokens when the provider streamed
									// reasoning content but no count (e.g. AWS Bedrock).
									// Display only — totals and costs use completionTokens.
									const calculatedReasoningTokens = resolveReasoningTokens(
										reasoningTokens,
										fullReasoningContent,
									);

									const finalStreamUsage: Record<string, any> = {
										prompt_tokens: Math.max(
											1,
											streamingCosts.promptTokens ?? finalPromptTokens ?? 1,
										),
										completion_tokens:
											streamingCosts.completionTokens ??
											finalCompletionTokens ??
											0,
										total_tokens: Math.max(
											1,
											(streamingCosts.promptTokens ?? finalPromptTokens ?? 0) +
												(streamingCosts.completionTokens ??
													finalCompletionTokens ??
													0),
										),
										...(calculatedReasoningTokens !== null &&
											calculatedReasoningTokens > 0 && {
												reasoning_tokens: calculatedReasoningTokens,
											}),
										...((cachedTokens !== null ||
											(cacheCreationTokens !== null &&
												cacheCreationTokens > 0)) && {
											prompt_tokens_details: {
												cached_tokens: cachedTokens ?? 0,
												...(cacheCreationTokens !== null &&
													cacheCreationTokens > 0 && {
														cache_creation_tokens: cacheCreationTokens,
													}),
												...(cacheCreationTokens !== null &&
													cacheCreationTokens > 0 &&
													(cacheCreation5mTokens !== null ||
														cacheCreation1hTokens !== null) && {
														cache_creation: {
															ephemeral_5m_input_tokens:
																cacheCreation5mTokens ??
																Math.max(
																	0,
																	cacheCreationTokens -
																		(cacheCreation1hTokens ?? 0),
																),
															ephemeral_1h_input_tokens:
																cacheCreation1hTokens ?? 0,
														},
													}),
											},
										}),
									};
									applyExtendedUsageFields(finalStreamUsage, {
										costs: shouldIncludeCosts
											? {
													inputCost: streamingCosts.inputCost,
													outputCost: streamingCosts.outputCost,
													cachedInputCost: streamingCosts.cachedInputCost,
													cacheWriteInputCost:
														streamingCosts.cacheWriteInputCost,
													requestCost: streamingCosts.requestCost,
													webSearchCost: streamingCosts.webSearchCost,
													imageInputCost: streamingCosts.imageInputCost,
													imageOutputCost: streamingCosts.imageOutputCost,
													audioInputCost: streamingCosts.audioInputCost,
													totalCost: streamingCosts.totalCost,
													dataStorageCost: streamingCosts.dataStorageCost,
												}
											: null,
										cachedTokens,
										cacheCreationTokens,
										reasoningTokens: calculatedReasoningTokens,
										audioInputTokens,
									});
									const finalUsageChunk = {
										id: `chatcmpl-${Date.now()}`,
										object: "chat.completion.chunk",
										created: Math.floor(Date.now() / 1000),
										model: usedModelFormatted,
										choices: [
											{
												index: 0,
												delta: {},
												finish_reason: null,
											},
										],
										usage: finalStreamUsage,
										metadata: buildStreamingFinalMetadata(
											streamingCosts.discount ?? null,
										),
									};

									await writeSSEAndCache({
										data: JSON.stringify(finalUsageChunk),
										id: String(eventId++),
									});
								}

								if (!shouldBufferForHealing) {
									if (splitTaggedReasoning) {
										const flushedRemainder = flushTaggedStreamingRemainder(
											taggedReasoningStreamState,
										);
										if (
											flushedRemainder.content ||
											flushedRemainder.reasoning
										) {
											await writeSSEAndCache({
												data: JSON.stringify({
													id: `chatcmpl-${Date.now()}`,
													object: "chat.completion.chunk",
													created: Math.floor(Date.now() / 1000),
													model: usedModelFormatted,
													choices: [
														{
															index: 0,
															delta: {
																...(flushedRemainder.content && {
																	content: flushedRemainder.content,
																}),
																...(flushedRemainder.reasoning && {
																	reasoning: flushedRemainder.reasoning,
																}),
															},
														},
													],
												}),
												id: String(eventId++),
											});
										}
									}

									await writeSSEAndCache({
										event: "done",
										data: "[DONE]",
										id: String(eventId++),
									});
									doneSent = true;
								}

								processedLength = eventEnd;
							} else {
								// Try to parse JSON data - it might span multiple lines
								let data;
								try {
									// The framer already parsed most events while finding
									// their boundary; reuse that instead of parsing twice.
									data = sseEvent.hasParsed
										? sseEvent.parsed
										: JSON.parse(eventData);
								} catch (e) {
									// If JSON parsing fails, this might be an incomplete event
									// Since we already validated JSON completeness above, this is likely a format issue
									// Create structured error for logging
									streamingError = {
										message:
											retentionLevel === "retain"
												? e instanceof Error
													? e.message
													: String(e)
												: "Failed to parse streaming JSON",
										type: "json_parse_error",
										code: "json_parse_error",
										details: {
											name: e instanceof Error ? e.name : "ParseError",
											...(retentionLevel === "retain" && {
												eventData: eventData.substring(0, 5000),
											}),
											provider: usedProvider,
											model: usedInternalModel,
											eventLength: eventData.length,
											bufferEnd: eventEnd,
											bufferLength: bufferCopy.length,
											timestamp: new Date().toISOString(),
										},
									};
									logger.warn("Failed to parse streaming JSON", {
										errorName: e instanceof Error ? e.name : "ParseError",
										...(retentionLevel === "retain" && {
											error: e instanceof Error ? e.message : String(e),
											eventData:
												eventData.substring(0, 200) +
												(eventData.length > 200 ? "..." : ""),
										}),
										provider: usedProvider,
										eventLength: eventData.length,
										bufferEnd: eventEnd,
										bufferLength: bufferCopy.length,
									});

									processedLength = eventEnd;
									searchStart = eventEnd;
									continue;
								}

								const awsBedrockStreamError = usesAwsBedrockConverse()
									? extractAwsBedrockStreamError(data)
									: null;
								if (
									data &&
									typeof data === "object" &&
									"response" in data &&
									data.response &&
									typeof data.response === "object" &&
									"status" in data.response &&
									data.response.status === "completed"
								) {
									sawOpenAiResponsesCompletedStatus = true;
								}
								if (
									data &&
									typeof data === "object" &&
									"type" in data &&
									typeof data.type === "string" &&
									(data.type === "response.content_part.done" ||
										data.type === "response.output_item.done" ||
										data.type === "response.output_text.done" ||
										data.type === "response.refusal.done")
								) {
									sawOpenAiResponsesDoneEvent = true;
								}
								const openAiCompatibleStreamError = awsBedrockStreamError
									? null
									: getStreamError(data);
								if (openAiCompatibleStreamError) {
									const errorResponseText = JSON.stringify(data);
									if (
										debugMode &&
										streamingRawResponseData.length < MAX_RAW_DATA_SIZE
									) {
										const rawProviderSseEvent = `data: ${errorResponseText}\n\n`;
										streamingRawResponseData += rawProviderSseEvent.substring(
											0,
											Math.max(
												0,
												MAX_RAW_DATA_SIZE - streamingRawResponseData.length,
											),
										);
									}
									const inferredStatusCode = inferStreamingErrorStatusCode(
										openAiCompatibleStreamError,
										errorResponseText,
									);
									const errorType = getFinishReasonFromError(
										inferredStatusCode,
										errorResponseText,
									);
									const blockedSafetyIdentifier =
										hasBlockedSafetyIdentifierError(errorResponseText);
									if (blockedSafetyIdentifier) {
										reportBlockedSafetyIdentifier({
											organizationId: project.organizationId,
											projectId: apiKey.projectId,
											apiKeyId: apiKey.id,
											requestId,
											usedProvider,
											usedModel: usedInternalModel,
											sentSafetyIdentifier: sentOrganizationSafetyIdentifier(),
										});
									}
									const errorMessage = blockedSafetyIdentifier
										? SAFETY_IDENTIFIER_BLOCKED_MESSAGE
										: typeof openAiCompatibleStreamError.message === "string"
											? openAiCompatibleStreamError.message
											: "Upstream provider returned a streaming error";
									const errorCode = blockedSafetyIdentifier
										? SAFETY_IDENTIFIER_BLOCKED_CODE
										: typeof openAiCompatibleStreamError.code === "string"
											? openAiCompatibleStreamError.code
											: typeof openAiCompatibleStreamError.type === "string"
												? openAiCompatibleStreamError.type
												: errorType;

									logger.info("[streaming] Provider SSE error received", {
										requestId,
										provider: usedProvider,
										model: usedInternalModel,
										errorType,
										errorCode,
										inferredStatusCode,
										errorMessage,
										errorPayload: errorResponseText.substring(0, 5000),
									});

									if (
										failedChoice &&
										(errorType === "content_filter" ||
											errorCode === "content_filter")
									) {
										processedLength = eventEnd;
										searchStart = eventEnd;
										continue;
									}
									finishReason = errorType;

									if (errorType === "content_filter") {
										await writeStreamingContentFilterResponse({
											billingModel: usedInternalModel,
											billingProvider: usedProvider,
											billingRegion: usedRegion ?? null,
											responseModel: usedModelFormatted,
										});
										handledTerminalProviderEvent = true;
									} else {
										streamingError = {
											message: errorMessage,
											type: errorType,
											code: errorCode,
											details: {
												statusCode: inferredStatusCode,
												statusText:
													typeof openAiCompatibleStreamError.type === "string"
														? openAiCompatibleStreamError.type
														: "stream_error",
												responseText: errorResponseText,
											},
										};

										await writeSSEAndCache({
											event: "error",
											data: JSON.stringify({
												error: blockedSafetyIdentifier
													? blockedSafetyIdentifierErrorBody({
															requestedProvider,
															usedProvider,
															requestedModel: initialRequestedModel,
															usedInternalModel,
														}).error
													: streamErrorBody({
															provider: usedProvider,
															credentialSource: currentCredentialSource(),
															statusCode: inferredStatusCode,
															errorType,
															message: errorMessage,
															code: errorCode,
															providerType: openAiCompatibleStreamError.type,
															request: rawBody,
															param: openAiCompatibleStreamError.param,
															responseText: errorResponseText,
														}),
											}),
											id: String(eventId++),
										});
									}

									if (!doneSent) {
										await writeSSEAndCache({
											event: "done",
											data: "[DONE]",
											id: String(eventId++),
										});
										doneSent = true;
									}
									shouldTerminateStream = true;
									processedLength = eventEnd;
									searchStart = eventEnd;
									break;
								}
								if (awsBedrockStreamError) {
									const errorType = getFinishReasonFromError(
										awsBedrockStreamError.statusCode,
										awsBedrockStreamError.responseText,
									);

									streamingError = {
										message: awsBedrockStreamError.message,
										type: errorType,
										code: awsBedrockStreamError.eventType,
										details: {
											statusCode: awsBedrockStreamError.statusCode,
											statusText: awsBedrockStreamError.eventType,
											responseText: awsBedrockStreamError.responseText,
										},
									};
									finishReason = errorType;

									await writeSSEAndCache({
										event: "error",
										data: JSON.stringify({
											error: streamErrorBody({
												provider: usedProvider,
												credentialSource: currentCredentialSource(),
												statusCode: awsBedrockStreamError.statusCode,
												errorType,
												message: awsBedrockStreamError.message,
												code: awsBedrockStreamError.eventType,
												responseText: awsBedrockStreamError.responseText,
												request: rawBody,
											}),
										}),
										id: String(eventId++),
									});
									await writeSSEAndCache({
										event: "done",
										data: "[DONE]",
										id: String(eventId++),
									});
									doneSent = true;
									shouldTerminateStream = true;
									processedLength = eventEnd;
									searchStart = eventEnd;
									break;
								}

								if (
									((data?.type === "message_stop" && !data.stop_reason) ||
										(data?.__aws_event_type === "messageStop" &&
											!data.stopReason)) &&
									!finishReason &&
									isEmptyStream()
								) {
									sawProviderTerminalEvent = true;
									shouldTerminateStream = true;
									break;
								}

								const rawFailure = failedChoiceReason(
									data?.choices,
									failedChoiceIndices,
								);
								// Transform streaming responses to OpenAI format for all providers
								let transformedData = transformStreamingToOpenai(
									streamFormatProvider,
									usedModelFormatted,
									data,
									messages,
									serverToolUseIndices,
									supportsReasoning,
									toolSearchState,
									toolCallChoiceIndices,
									{
										cacheThoughtSignatures: !zeroDataRetentionEnabled,
										googleThoughtSignatureState,
										googleToolCallIndices,
										anthropicThinkingText,
										thinkingProvider: thinkingProvider(),
									},
								);

								const transformedFailure = failedChoiceReason(
									transformedData?.choices,
									failedChoiceIndices,
								);
								const failure = rawFailure ?? transformedFailure;
								if (failure) {
									failedChoice ??= {
										reason: failure,
										raw: JSON.stringify(data),
									};
									sawProviderTerminalEvent = true;
								}
								if (failedChoice && Array.isArray(transformedData?.choices)) {
									transformedData.choices = transformedData.choices.filter(
										(choice: { index?: number }, position: number) =>
											!failedChoiceIndices.has(choice?.index ?? position),
									);
									if (
										!transformedData.choices.length &&
										!transformedData.usage
									) {
										processedLength = eventEnd;
										searchStart = eventEnd;
										continue;
									}
								}

								// Skip null events (some providers have non-data events)
								if (!transformedData) {
									processedLength = eventEnd;
									searchStart = eventEnd;
									continue;
								}
								transformedData = hideProviderErrorFields(transformedData, {
									provider: usedProvider,
									credentialSource: currentCredentialSource(),
									request: rawBody,
								});

								// Text block boundaries, citations and web search/fetch
								// blocks only matter to the /v1/messages layer that rebuilds
								// Anthropic blocks; chat completions clients get annotations.
								const streamDelta = transformedData.choices?.[0]?.delta;
								if (apiOrigin !== "messages" && streamDelta) {
									delete streamDelta.anthropic_text_block_start;
									delete streamDelta.anthropic_citation;
									if (Array.isArray(streamDelta.anthropic_native_blocks)) {
										const toolSearchBlocks =
											streamDelta.anthropic_native_blocks.filter(
												isToolSearchBlock,
											);
										if (toolSearchBlocks.length > 0) {
											streamDelta.anthropic_native_blocks = toolSearchBlocks;
										} else {
											delete streamDelta.anthropic_native_blocks;
										}
									}
								}

								if (usedProviderEncryptsReasoning()) {
									await rememberReasoningCredential(
										project.organizationId,
										transformedData.choices?.[0]?.delta,
										currentReasoningCredential(),
									);
								}

								if (splitTaggedReasoning) {
									const deltaContent =
										transformedData.choices?.[0]?.delta?.content;

									if (
										typeof deltaContent === "string" &&
										deltaContent.length > 0
									) {
										const splitChunk = splitTaggedStreamingContentChunk(
											deltaContent,
											taggedReasoningStreamState,
										);

										if (splitChunk.content) {
											transformedData.choices[0].delta.content =
												splitChunk.content;
										} else {
											delete transformedData.choices[0].delta.content;
										}

										if (splitChunk.reasoning) {
											transformedData.choices[0].delta.reasoning =
												(transformedData.choices[0].delta.reasoning ?? "") +
												splitChunk.reasoning;
										}
									}
								}

								// For Anthropic, if we have partial usage data, complete it
								if (
									isAnthropicMessagesProvider(transportProvider) &&
									transformedData.usage
								) {
									const usage = transformedData.usage;
									if (
										usage.output_tokens !== undefined &&
										usage.prompt_tokens === undefined
									) {
										// Estimate prompt tokens if not provided
										const estimation = estimateTokens(
											usedProvider,
											messages,
											null,
											null,
											null,
										);
										const estimatedPromptTokens =
											estimation.calculatedPromptTokens;
										transformedData.usage = {
											prompt_tokens: estimatedPromptTokens,
											completion_tokens: usage.output_tokens,
											total_tokens: estimatedPromptTokens + usage.output_tokens,
										};
									}
								}

								if (
									usedProvider === "openai" ||
									usedProvider === "azure" ||
									usedProvider === "aws-bedrock"
								) {
									const served = resolveOpenAIServiceTier(data);
									if (served !== undefined) {
										servedServiceTier = served;
									}
								}

								// For Google providers, add usage information when available
								if (isGoogleCompatibleProvider(transportProvider)) {
									const usage = extractTokenUsage(
										data,
										usedProvider,
										fullContent,
										imageByteSize,
									);

									logVertexTrafficType(
										usedProvider,
										getForwardedServiceTier(
											usedInternalModel,
											usedProvider,
											usedRegion,
											service_tier,
											configIndex,
											envVariant,
										),
										data,
									);
									{
										const served = resolveServedServiceTier({
											trafficType: data?.usageMetadata?.trafficType,
											serviceTierBody: data?.usageMetadata?.serviceTier,
										});
										if (served) {
											servedServiceTier = served;
										}
									}

									// If we have usage data from Google, add it to the streaming chunk
									if (
										usage.promptTokens !== null ||
										usage.completionTokens !== null ||
										usage.totalTokens !== null
									) {
										transformedData.usage = {
											prompt_tokens: usage.promptTokens ?? 0,
											completion_tokens: usage.completionTokens ?? 0,
											total_tokens: usage.totalTokens ?? 0,
											...(usage.reasoningTokens !== null && {
												reasoning_tokens: usage.reasoningTokens,
											}),
										};
									}
								}

								// Normalize usage.prompt_tokens_details to always include cached_tokens
								if (transformedData.usage) {
									if (transformedData.usage.prompt_tokens_details) {
										// Preserve all existing keys and only default cached_tokens
										transformedData.usage.prompt_tokens_details = {
											...transformedData.usage.prompt_tokens_details,
											cached_tokens:
												transformedData.usage.prompt_tokens_details
													.cached_tokens ?? 0,
										};
									} else {
										// Create prompt_tokens_details with cached_tokens set to 0
										transformedData.usage.prompt_tokens_details = {
											cached_tokens: 0,
										};
									}
								}

								const toolCallDeltas =
									transformedData.choices?.[0]?.delta?.tool_calls;
								if (toolCallDeltas?.length > 0) {
									// OpenAI sends a call's id, type and name once, and clients
									// append what repeats. A block start that comes twice
									// therefore goes out as an ordinary delta.
									const startedCall = toolCallsByBlockIndex.get(
										data.index ?? data.contentBlockIndex,
									);
									if (startedCall) {
										for (const toolCall of toolCallDeltas) {
											if (toolCall.id === startedCall.id) {
												delete toolCall.id;
												delete toolCall.type;
												delete toolCall.function.name;
											}
										}
									}

									if (isAnthropicMessagesProvider(transportProvider)) {
										const startedCalls = extractToolCalls(
											data,
											streamFormatProvider,
										)?.filter((call) => call.id);
										for (const newCall of startedCalls ?? []) {
											streamingToolCalls ??= [];
											const blockIndex =
												data.index ?? streamingToolCalls.length;
											const knownCall = toolCallsByBlockIndex.get(blockIndex);
											if (knownCall && knownCall.id === newCall.id) {
												// A repeated start begins the same call again
												knownCall.function = newCall.function;
											} else {
												toolCallsByBlockIndex.set(blockIndex, newCall);
												streamingToolCalls.push(newCall);
											}
										}
									}
								}

								numberToolCalls(
									streamFormatProvider,
									transformedData.choices?.[0]?.delta?.tool_calls,
									toolCallNumbering,
								);

								// When buffering for healing, strip content from chunks and buffer it
								// We still send metadata (usage, finish_reason, tool_calls) but buffer text content
								if (shouldBufferForHealing) {
									const deltaContent =
										transformedData.choices?.[0]?.delta?.content;
									if (deltaContent) {
										bufferedContentChunks.push(deltaContent);
										// Store chunk metadata for later use when sending healed content
										lastChunkId = transformedData.id ?? lastChunkId;
										lastChunkModel = transformedData.model ?? lastChunkModel;
										lastChunkCreated =
											transformedData.created ?? lastChunkCreated;
									}

									// Copy for streaming without content. Only choices[0].delta
									// is modified below, so copy that path, not the whole chunk.
									const firstChoice = transformedData.choices?.[0];
									const chunkWithoutContent = firstChoice?.delta
										? {
												...transformedData,
												choices: [
													{ ...firstChoice, delta: { ...firstChoice.delta } },
													...transformedData.choices.slice(1),
												],
											}
										: transformedData;
									if (chunkWithoutContent.choices?.[0]?.delta?.content) {
										delete chunkWithoutContent.choices[0].delta.content;
									}
									const bufferedDelta = chunkWithoutContent.choices?.[0]?.delta;
									if (
										isGoogleCompatibleProvider(transportProvider) &&
										bufferedContentChunks.length > 0 &&
										bufferedDelta?.reasoning_details
									) {
										const details =
											bufferedDelta.reasoning_details as ReasoningDetail[];
										bufferedGoogleDetails.push(
											...details.filter(isGoogleReasoningDetail),
										);
										bufferedDelta.reasoning_details = details.filter(
											(detail) => !isGoogleReasoningDetail(detail),
										);
										if (bufferedDelta.reasoning_details.length === 0) {
											delete bufferedDelta.reasoning_details;
										}
									}

									// Only send chunk if it has meaningful data (not just empty delta)
									const hasUsage = !!chunkWithoutContent.usage;
									const hasToolCalls =
										!!chunkWithoutContent.choices?.[0]?.delta?.tool_calls;
									const hasFinishReason =
										!!chunkWithoutContent.choices?.[0]?.finish_reason;
									const hasRole =
										!!chunkWithoutContent.choices?.[0]?.delta?.role;

									if (hasUsage || hasToolCalls || hasFinishReason || hasRole) {
										await writeSSEAndCache({
											data: JSON.stringify(chunkWithoutContent),
											id: String(eventId++),
										});
									}
								} else {
									await writeSSEAndCache({
										data: JSON.stringify(transformedData),
										id: String(eventId++),
									});
								}

								// Extract usage data from transformedData to update tracking variables
								if (
									transformedData.usage &&
									(streamFormatProvider === "openai" ||
										streamFormatProvider === "azure")
								) {
									const usage = transformedData.usage;
									if (
										usage.prompt_tokens !== undefined &&
										usage.prompt_tokens > 0
									) {
										promptTokens = usage.prompt_tokens;
										promptReported = true;
									}
									if (
										usage.completion_tokens !== undefined &&
										usage.completion_tokens > 0
									) {
										completionTokens = usage.completion_tokens;
									}
									if (
										usage.total_tokens !== undefined &&
										usage.total_tokens > 0
									) {
										totalTokens = usage.total_tokens;
									}
									if (usage.reasoning_tokens !== undefined) {
										reasoningTokens = usage.reasoning_tokens;
									}
								}

								// Extract finishReason from transformedData. Iterate every
								// choice so that n > 1 streams update tracking from whichever
								// choice has terminated, not just index 0.
								if (Array.isArray(transformedData.choices)) {
									for (const choice of transformedData.choices) {
										if (choice?.finish_reason) {
											// Anthropic/Vertex-Anthropic finish reasons are owned by
											// the provider-specific switch below, which reads the raw
											// stop_reason (e.g. "refusal") from message_delta. Don't
											// let the transformed message_stop chunk (mapped to
											// "stop") clobber a refusal captured moments earlier.
											if (!isAnthropicMessagesProvider(streamFormatProvider)) {
												finishReason = choice.finish_reason;
											}
											sawProviderTerminalEvent = true;
											sentDownstreamFinishReasonChunk = true;
										}
									}
								}

								// Extract content for logging using helper function
								// For providers with custom extraction logic (google-ai-studio, anthropic),
								// use raw data. For others (like aws-bedrock), use transformed OpenAI format.
								const contentChunk = extractContent(
									isGoogleCompatibleProvider(transportProvider) ||
										isAnthropicMessagesProvider(transportProvider)
										? data
										: transformedData,
									streamFormatProvider,
								);
								const refusalChunk = extractRefusal(transformedData);
								if (refusalChunk) {
									fullRefusal += refusalChunk;
								}
								if (contentChunk || refusalChunk) {
									fullContent += contentChunk;

									// Track time to first token if this is the first content chunk
									if (!firstTokenReceived) {
										timeToFirstToken = receivedAt - perAttemptStartTime;
										firstTokenReceived = true;
									}
								}

								// Track image data size for Google providers (for token estimation)
								if (isGoogleCompatibleProvider(transportProvider)) {
									const parts = data.candidates?.[0]?.content?.parts ?? [];
									for (const part of parts) {
										if (isGoogleOutputImagePart(part) && part.inlineData.data) {
											// Base64 string length * 0.75 ≈ actual byte size
											imageByteSize += Math.ceil(
												part.inlineData.data.length * 0.75,
											);
											outputImageCount++;
										}
									}
								}

								// Track web search calls for cost calculation
								// Check for web search results based on provider-specific data
								if (webSearchTool && usedWebSearchFormat()) {
									webSearchCount = Math.max(
										webSearchCount,
										reportedWebSearchCount(data),
									);
								} else if (isAnthropicMessagesProvider(transportProvider)) {
									// For Anthropic, count successful web_search_tool_result
									// blocks; errored searches carry an object and are not billed.
									// DeepSeek's final message_delta reports the billed count.
									const serverToolUse = billedServerToolUseCount(
										data.usage,
										usedProvider === "deepseek" &&
											data.type === "message_delta",
									);
									if (serverToolUse !== undefined) {
										webSearchCount = serverToolUse;
									} else if (
										data.type === "content_block_start" &&
										data.content_block?.type === "web_search_tool_result" &&
										Array.isArray(data.content_block.content)
									) {
										webSearchCount++;
									}
								} else if (isGoogleCompatibleProvider(transportProvider)) {
									// For Google, count when grounding metadata is present
									if (data.candidates?.[0]?.groundingMetadata) {
										const groundingMetadata =
											data.candidates[0].groundingMetadata;
										if (
											groundingMetadata.webSearchQueries &&
											groundingMetadata.webSearchQueries.length > 0 &&
											webSearchCount === 0
										) {
											// Only count once for the entire response
											webSearchCount =
												groundingMetadata.webSearchQueries.length;
										} else if (
											groundingMetadata.groundingChunks &&
											webSearchCount === 0
										) {
											// Fallback: count once if we have grounding chunks
											webSearchCount = 1;
										}
									}
								} else if (
									streamFormatProvider === "openai" ||
									streamFormatProvider === "azure" ||
									streamFormatProvider === "aws-mantle"
								) {
									// For OpenAI Responses API, count web_search_call.completed
									// events, unless the terminal event's usage reports the
									// billable operations itself (DeepSeek).
									const serverToolUse = billedServerToolUseCount(
										data.response?.usage,
										usedProvider === "deepseek",
									);
									if (serverToolUse !== undefined) {
										webSearchCount = serverToolUse;
									} else if (
										data.type === "response.web_search_call.completed"
									) {
										webSearchCount++;
									}
								} else if (streamFormatProvider === "perplexity") {
									// Perplexity's Agent API emits no per-search event, but
									// reports the billed invocation count on the terminal event.
									const invocations =
										data.response?.usage?.tool_calls_details?.search_web
											?.invocation;
									if (typeof invocations === "number") {
										webSearchCount = invocations;
									}
								}

								// Extract reasoning content for logging using helper function
								// For providers with custom extraction logic (google-ai-studio, anthropic),
								// use raw data. For others, use transformed OpenAI format.
								const reasoningContentChunk = extractReasoning(
									isGoogleCompatibleProvider(transportProvider) ||
										isAnthropicMessagesProvider(transportProvider)
										? data
										: transformedData,
									streamFormatProvider,
								);
								if (reasoningContentChunk) {
									fullReasoningContent += reasoningContentChunk;

									// Track time to first reasoning token if this is the first reasoning chunk
									if (!firstReasoningTokenReceived) {
										timeToFirstReasoningToken =
											receivedAt - perAttemptStartTime;
										firstReasoningTokenReceived = true;
									}
								}

								const toolCallsChunk = extractToolCalls(
									data,
									streamFormatProvider,
									transformedData,
								);
								if (toolCallsChunk && toolCallsChunk.length > 0) {
									streamingToolCalls ??= [];
									// Merge tool calls (accumulating function arguments)
									for (const newCall of toolCallsChunk) {
										let existingCall = null;

										if (newCall.id) {
											// Match by ID when the chunk carries one
											existingCall = streamingToolCalls.find(
												(call) => call.id === newCall.id,
											);
										} else if (newCall._contentBlockIndex !== undefined) {
											existingCall = toolCallsByBlockIndex.get(
												newCall._contentBlockIndex,
											);
										} else if (newCall.index !== undefined) {
											// OpenAI continuation chunks carry only index and arguments;
											// an upstream may reuse an index, so the latest call wins.
											existingCall = findLastStreamingToolCall(
												streamingToolCalls,
												(call) => call.index === newCall.index,
											);
										} else if (!newCall.function?.name) {
											existingCall = findLastStreamingToolCall(
												streamingToolCalls,
												() => true,
											);
										}

										if (existingCall) {
											// Accumulate function arguments
											if (newCall.function?.arguments) {
												existingCall.function.arguments =
													(existingCall.function.arguments ?? "") +
													newCall.function.arguments;
											}
										} else if (newCall.id || newCall.function?.name) {
											// Clean up temporary fields and add new tool call
											const cleanCall = { ...newCall };
											delete cleanCall._contentBlockIndex;
											streamingToolCalls.push(cleanCall);
											const blockIndex = isAnthropicMessagesProvider(
												streamFormatProvider,
											)
												? data.index
												: data.contentBlockIndex;
											if (blockIndex !== undefined) {
												toolCallsByBlockIndex.set(blockIndex, cleanCall);
											}
										}
									}
								}

								// Handle provider-specific finish reason extraction
								switch (streamFormatProvider) {
									case "google-ai-studio":
									case "google-vertex":
									case "quartz":
										// Preserve original Google finish reason for logging
										if (data.promptFeedback?.blockReason) {
											finishReason = data.promptFeedback.blockReason;
											sawProviderTerminalEvent = true;
										} else if (data.candidates?.[0]?.finishReason) {
											finishReason = data.candidates[0].finishReason;
											sawProviderTerminalEvent = true;
										}
										break;
									case "anthropic":
									case "vertex-anthropic":
									case "azure-anthropic":
										if (
											data.type === "message_delta" &&
											data.delta?.stop_reason
										) {
											finishReason = data.delta.stop_reason;
											sawProviderTerminalEvent = true;
										} else if (
											data.type === "message_stop" ||
											data.stop_reason
										) {
											// message_stop carries no stop_reason of its own — the
											// real terminal reason arrived in the preceding
											// message_delta. Only fall back to end_turn when we never
											// captured one, so we don't clobber e.g. a "refusal".
											finishReason =
												data.stop_reason ?? finishReason ?? "end_turn";
											sawProviderTerminalEvent = true;
										} else if (data.delta?.stop_reason) {
											finishReason = data.delta.stop_reason;
											sawProviderTerminalEvent = true;
										}
										break;
									case "aws-bedrock":
										// The client-facing finish_reason comes from the
										// transformed chunk (a refusal is surfaced as
										// content_filter). Internally, preserve the raw
										// "refusal" stop reason from the messageStop event so
										// billing can skip charging an unbilled refusal.
										if (
											data.__aws_event_type === "messageStop" &&
											data.stopReason === "refusal"
										) {
											finishReason = "refusal";
											sawProviderTerminalEvent = true;
										}
										break;
									default: // OpenAI format
										// Iterate every choice so n > 1 streams capture the
										// terminal reason from whichever index ended last.
										if (Array.isArray(data.choices)) {
											for (const choice of data.choices) {
												if (choice?.finish_reason) {
													finishReason = choice.finish_reason;
												}
											}
										}
										break;
								}

								// Extract token usage using helper function
								const usage = extractTokenUsage(
									data,
									streamFormatProvider,
									withRefusal(fullContent, fullRefusal),
									imageByteSize,
								);
								if (usage.promptTokens !== null) {
									promptTokens = usage.promptTokens;
									promptReported = usage.promptTokens > 0;
								}
								if (usage.completionTokens !== null) {
									completionTokens = usage.completionTokens;
								}
								if (usage.imageOutputTokens !== null) {
									imageOutputTokens = usage.imageOutputTokens;
									imageReport = nextImageReport(
										imageReport,
										usage.imageOutputTokens,
										outputImageCount,
										tokensPerImage(),
										Object.values(
											getUsedProviderMapping()?.imageOutputTokensByResolution ??
												{},
										),
									);
								}
								if (usage.reportedCompletionTokens !== null) {
									// The event's own output was added above, so it is covered,
									// except images beyond the image tokens it reports.
									const covered = streamedOutput();
									if (usage.imageOutputTokens !== null) {
										covered.imageTokens = usage.imageOutputTokens;
									}
									lastOutputCount = nextStreamedOutputCount(
										lastOutputCount,
										{
											tokens: usage.reportedCompletionTokens,
											reasoningTokens: usage.reasoningTokens,
											isOpening: data.type === "message_start",
										},
										covered,
									);
								}
								if (usage.totalTokens !== null) {
									totalTokens = usage.totalTokens;
								}
								if (usage.reasoningTokens !== null) {
									reasoningTokens = usage.reasoningTokens;
								}
								if (usage.cachedTokens !== null) {
									cachedTokens = usage.cachedTokens;
								}
								if (usage.cacheCreationTokens !== null) {
									cacheCreationTokens = usage.cacheCreationTokens;
								}
								if (usage.cacheCreation5mTokens !== null) {
									cacheCreation5mTokens = usage.cacheCreation5mTokens;
								}
								if (usage.cacheCreation1hTokens !== null) {
									cacheCreation1hTokens = usage.cacheCreation1hTokens;
								}
								if (usage.audioInputTokens !== null) {
									audioInputTokens = usage.audioInputTokens;
								}
								if (usage.cachedAudioInputTokens !== null) {
									cachedAudioInputTokens = usage.cachedAudioInputTokens;
								}
								if (usage.imageInputTokens !== null) {
									imageInputTokens = usage.imageInputTokens;
								}
								if (
									usage.totalTokens === null &&
									(usage.promptTokens !== null ||
										usage.completionTokens !== null) &&
									promptTokens !== null &&
									completionTokens !== null
								) {
									totalTokens = promptTokens + completionTokens;
								}

								// Estimate tokens if not provided and we have a finish reason
								if (
									finishReason &&
									!failedChoice &&
									(!promptTokens || !completionTokens)
								) {
									if (!promptTokens) {
										const estimation = estimateTokens(
											usedProvider,
											messages,
											null,
											null,
											null,
										);
										promptTokens = estimation.calculatedPromptTokens;
									}

									if (!completionTokens) {
										const textTokens = estimateTokensFromContent(
											withRefusal(fullContent, fullRefusal),
										);
										// For images, estimate ~258 tokens per image + 1 token per 750 bytes
										let imageTokens = 0;
										if (imageByteSize > 0) {
											imageTokens = 258 + Math.ceil(imageByteSize / 750);
										}
										completionTokens = textTokens + imageTokens;
									}

									totalTokens = (promptTokens ?? 0) + (completionTokens ?? 0);
								}

								processedLength = eventEnd;
							}

							searchStart = eventEnd;
						}

						// Remove processed data from buffer
						if (processedLength > 0) {
							buffer = bufferCopy.slice(processedLength);
						}

						if (malformedEventStreamFrame && !doneSent) {
							malformedEventStreamFrame = false;
							const malformedMessage =
								"Upstream sent a malformed AWS EventStream frame";
							streamingError = {
								message: malformedMessage,
								type: "upstream_error",
								code: "malformed_event_stream",
								details: {
									statusCode: 502,
									statusText: "Malformed Event Stream",
									responseText: malformedMessage,
									provider: usedProvider,
									model: usedInternalModel,
								},
							};
							finishReason = "upstream_error";

							try {
								await writeSSEAndCache({
									event: "error",
									data: JSON.stringify({
										error: {
											message: malformedMessage,
											type: "upstream_error",
											code: "malformed_event_stream",
											param: null,
											responseText: malformedMessage,
										},
									}),
									id: String(eventId++),
								});
								if (!doneSent) {
									await writeSSEAndCache({
										event: "done",
										data: "[DONE]",
										id: String(eventId++),
									});
									doneSent = true;
								}
							} catch (sseError) {
								logger.error(
									"Failed to send malformed event stream error SSE",
									toError(sseError),
								);
							}
						}

						if (shouldTerminateStream) {
							break;
						}
					}
				} catch (error) {
					if (clientDisconnected()) {
						canceled = true;
					} else if (isTimeoutError(error)) {
						const errorMessage =
							error instanceof Error ? error.message : "Stream reading timeout";
						logger.warn("Stream reading timeout", {
							error: errorMessage,
							usedProvider,
							requestedProvider,
							usedInternalModel,
							initialRequestedModel,
							unifiedFinishReason: getUnifiedFinishReason(
								"upstream_error",
								usedProvider,
							),
						});

						try {
							await stream.writeSSE({
								event: "error",
								data: JSON.stringify({
									error: {
										message: clientFacingUpstreamFailureMessage(
											usedProvider,
											"Upstream provider timeout",
											errorMessage,
											currentCredentialSource(),
										),
										type: "upstream_timeout",
										param: null,
										code: "timeout",
									},
								}),
								id: String(eventId++),
							});
							await stream.writeSSE({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
							doneSent = true;
						} catch (sseError) {
							logger.error(
								"Failed to send timeout error SSE",
								sseError instanceof Error
									? sseError
									: new Error(String(sseError)),
							);
						}

						finishReason = "upstream_error";
						streamingError = {
							message: errorMessage,
							type: "upstream_timeout",
							code: "timeout",
							details: {
								name: "TimeoutError",
								timestamp: new Date().toISOString(),
								provider: usedProvider,
								model: usedInternalModel,
							},
						};
					} else {
						const normalizedStreamingError = normalizeStreamingError({
							error,
							provider: usedProvider,
							model: usedInternalModel,
							bufferSnapshot: buffer ? buffer.substring(0, 5000) : undefined,
							phase: "upstream_read",
							// Stealth providers must not leak their identity through a
							// mid-stream read fault: the raw message, undici cause chain
							// (host / ENOTFOUND / TLS) and buffered body are scrubbed from
							// the client SSE, matching the sibling redaction at
							// chat.ts:8335 / chat.ts:9254. The internal log stays raw.
							redact: shouldRedactProviderError(usedProvider),
							platformKey: currentCredentialSource() === "platform",
							fullBuffer:
								currentCredentialSource() === "platform" ? buffer : undefined,
							request: rawBody,
						});

						const upstreamReadErrorMeta = {
							requestId,
							usedProvider,
							requestedProvider,
							usedInternalModel,
							initialRequestedModel,
							upstreamStatus: res?.status ?? null,
							upstreamStatusText: res?.statusText ?? null,
							upstreamHeaders: res
								? {
										contentType: res.headers.get("content-type"),
										contentLength: res.headers.get("content-length"),
										transferEncoding: res.headers.get("transfer-encoding"),
										requestId:
											res.headers.get("x-request-id") ??
											res.headers.get("request-id") ??
											res.headers.get("openai-request-id"),
									}
								: null,
							streamingDiagnostics: normalizedStreamingError.log.details,
							timeToFirstToken,
							timeToFirstReasoningToken,
							firstTokenReceived,
							firstReasoningTokenReceived,
							unifiedFinishReason: getUnifiedFinishReason(
								normalizedStreamingError.terminated
									? "upstream_error"
									: "gateway_error",
								usedProvider,
							),
						};

						// An upstream-side socket close (e.g. "terminated: other side
						// closed") is an expected provider disconnect, not a gateway/server
						// fault, so log it at warn severity to avoid raising server-error
						// alerts. Genuine gateway-side streaming read faults stay at error.
						if (normalizedStreamingError.terminated) {
							logger.warn(
								"Error reading upstream stream",
								toError(error),
								upstreamReadErrorMeta,
							);
						} else {
							logger.error(
								"Error reading upstream stream",
								toError(error),
								upstreamReadErrorMeta,
							);
						}

						// Forward the error to the client with the buffered content that caused the error
						try {
							await stream.writeSSE({
								event: "error",
								data: JSON.stringify({
									error: normalizedStreamingError.client,
								}),
								id: String(eventId++),
							});
							await stream.writeSSE({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
							doneSent = true;
						} catch (sseError) {
							logger.error(
								"Failed to send error SSE",
								sseError instanceof Error
									? sseError
									: new Error(String(sseError)),
							);
						}

						streamingError = normalizedStreamingError.log;
						// Classify the inference log so it isn't recorded as UNKNOWN: an
						// upstream socket close is an upstream error, a genuine read fault
						// is a gateway error.
						finishReason = normalizedStreamingError.terminated
							? "upstream_error"
							: "gateway_error";
					}
				} finally {
					// Clean up the reader to prevent file descriptor leaks
					try {
						await reader.cancel();
					} catch {
						// Ignore errors from cancel - the stream may already be aborted due to timeout
					}
					// Clean up the event listeners
					c.req.raw.signal.removeEventListener("abort", onAbort);
					if (failedChoice) {
						canceled = false;
						finishReason = failedChoice.reason;
					}

					// Log the streaming request
					const duration =
						(streamTiming.finishedAt ?? Date.now()) - perAttemptStartTime;

					// Calculate estimated tokens if not provided
					let calculatedPromptTokens = promptTokens;
					let calculatedCompletionTokens = completionTokens;
					let calculatedTotalTokens = totalTokens;

					// Estimate tokens for providers that don't provide them during streaming
					const estimatePrompt = failedChoice
						? promptTokens === null
						: !promptTokens;
					const estimateCompletion = failedChoice
						? completionTokens === null
						: !completionTokens;
					if (estimatePrompt || estimateCompletion) {
						if (estimatePrompt && messages && messages.length > 0) {
							calculatedPromptTokens = encodeChatMessages(messages);
						}

						const completionText = withRefusal(fullContent, fullRefusal);
						if (estimateCompletion && (completionText || imageByteSize > 0)) {
							// For images, estimate ~258 tokens per image + 1 token per 750 bytes
							let imageTokens = 0;
							if (imageByteSize > 0) {
								imageTokens = 258 + Math.ceil(imageByteSize / 750);
							}

							const textTokens = estimateTokensFromContent(completionText);
							calculatedCompletionTokens = textTokens + imageTokens;
						}

						calculatedTotalTokens =
							(calculatedPromptTokens ?? 0) + (calculatedCompletionTokens ?? 0);
					}

					let canceledUsageEstimated = false;
					if (canceled && !promptReported && shouldBillCancelledRequests()) {
						const usage = await estimateCanceledPrompt();
						calculatedPromptTokens = usage.promptTokens;
						cachedTokens = usage.cachedTokens || null;
						cacheCreationTokens = usage.cacheWriteTokens || null;
						cacheCreation1hTokens = usage.cacheWrite1hTokens || null;
						calculatedTotalTokens =
							usage.promptTokens + (calculatedCompletionTokens ?? 0);
					}
					if (canceled) {
						const delivered = streamedOutput();
						if (imageReport) {
							imageOutputTokens = delivered.imageTokens;
						}
						const outputTokens = canceledStreamOutputTokens({
							lastCount: lastOutputCount,
							delivered,
							maxOutput:
								Math.min(
									preparedMaxOutputTokens(requestBody) ?? Infinity,
									getUsedProviderMapping()?.maxOutput ?? Infinity,
								) * (n ?? 1),
						});
						canceledUsageEstimated =
							!promptReported ||
							!lastOutputCount ||
							(lastOutputCount.isOpening
								? delivered.text + delivered.reasoning > 0
								: outputTokens !== lastOutputCount.tokens);
						if (outputTokens !== completionTokens) {
							calculatedCompletionTokens = outputTokens;
							// A reported total can hold tokens that are in neither count, such
							// as Gemini's tool-use prompt.
							calculatedTotalTokens =
								Math.max(
									(totalTokens ?? 0) - (completionTokens ?? 0),
									calculatedPromptTokens ?? 0,
								) + (outputTokens ?? 0);
						}
					}

					// Approximate reasoning tokens when the provider streamed reasoning
					// content but no count (e.g. AWS Bedrock). Display/logging only.
					const calculatedReasoningTokens = resolveReasoningTokens(
						reasoningTokens,
						fullReasoningContent,
					);

					if (
						!streamingError &&
						!canceled &&
						finishReason === null &&
						sawOpenAiResponsesDoneEvent &&
						sawOpenAiResponsesCompletedStatus &&
						!isEmptyStream()
					) {
						sawProviderTerminalEvent = true;
						finishReason =
							streamingToolCalls && streamingToolCalls.length > 0
								? "tool_calls"
								: "stop";
					}

					const streamHasVerifiedTerminalEvent =
						sawUpstreamDoneSentinel ||
						sawProviderTerminalEvent ||
						handledTerminalProviderEvent;
					// A terminal finish reason (stop, tool_calls, length) also counts
					// as a valid stream completion — some providers (e.g. MiniMax)
					// send finish_reason but omit the [DONE] sentinel.
					const hasTerminalFinishReason =
						finishReason !== null &&
						finishReason !== "upstream_error" &&
						finishReason !== "gateway_error";
					const streamEndedWithoutTerminalEvent =
						!streamingError &&
						!canceled &&
						!streamHasVerifiedTerminalEvent &&
						!hasTerminalFinishReason;
					if (streamEndedWithoutTerminalEvent) {
						const hasBufferedNonWhitespace = /\S/u.test(buffer);
						const responseText = hasBufferedNonWhitespace
							? buffer.slice(0, 5000)
							: "Stream ended before a terminal finish reason or [DONE] event";
						// A provider can shed a stream mid-flight by writing one
						// structured JSON error as a raw body tail (not an SSE event)
						// before closing — the Gemini API does this when Flex-tier
						// capacity is shed (503 UNAVAILABLE "high demand"). Surface that
						// error instead of the generic truncation message so callers see
						// the real, retryable cause.
						const trailingUpstreamError = parseTrailingUpstreamError(buffer);
						const statusCode = trailingUpstreamError
							? inferStreamingErrorStatusCode(
									trailingUpstreamError,
									responseText,
								)
							: 502;
						const errorMessage =
							trailingUpstreamError &&
							typeof trailingUpstreamError.message === "string"
								? trailingUpstreamError.message
								: "Upstream stream terminated unexpectedly before completion";
						const errorCode = trailingUpstreamError
							? typeof trailingUpstreamError.code === "string"
								? trailingUpstreamError.code
								: typeof trailingUpstreamError.status === "string"
									? trailingUpstreamError.status
									: "stream_truncated"
							: "stream_truncated";

						logger.warn("[streaming] Stream ended without terminal event", {
							provider: usedProvider,
							model: usedInternalModel,
							bufferLength: buffer.length,
							fullContentLength: fullContent.length,
							hasTrailingUpstreamError: trailingUpstreamError !== null,
							statusCode,
							hasToolCalls:
								!!streamingToolCalls && streamingToolCalls.length > 0,
							unifiedFinishReason: getUnifiedFinishReason(
								"upstream_error",
								usedProvider,
							),
						});

						streamingError = {
							message: errorMessage,
							type: "upstream_error",
							code: errorCode,
							details: {
								statusCode,
								statusText: "Upstream Stream Terminated",
								responseText,
								timestamp: new Date().toISOString(),
								provider: usedProvider,
								model: usedInternalModel,
								bufferLength: buffer.length,
							},
						};
						finishReason = "upstream_error";

						// The raw error tail (and vocabulary) of a stealth provider, or of
						// any provider on a platform key, must not reach the client; the
						// unredacted payload above still feeds the log row.
						const onPlatformKey = currentCredentialSource() === "platform";
						const platformText = trailingUpstreamError
							? platformEmbeddedErrorMessage({
									provider: usedProvider,
									error: trailingUpstreamError,
									// Unlike the logged text not cut, as the message is not.
									responseText: buffer,
									credentialSource: currentCredentialSource(),
									request: rawBody,
								})
							: PLATFORM_PROVIDER_ERROR_MESSAGE;
						const hiddenText =
							onPlatformKey && platformText
								? platformText
								: shouldRedactProviderError(usedProvider)
									? redactedProviderErrorText(statusCode)
									: null;
						const kept = hiddenErrorFields({
							message: hiddenText ?? "",
							provider: usedProvider,
							error: trailingUpstreamError && {
								...trailingUpstreamError,
								code: errorCode,
							},
							request: rawBody,
						});
						try {
							await writeSSEAndCache({
								event: "error",
								data: JSON.stringify({
									error: {
										// Without a trailing error or a rest of the stream the
										// texts are the gateway's own.
										message:
											hiddenText && (!onPlatformKey || trailingUpstreamError)
												? hiddenText
												: errorMessage,
										type: "upstream_error",
										code: hiddenText
											? (kept.code ?? "stream_truncated")
											: errorCode,
										param: kept.param,
										responseText:
											hiddenText && (!onPlatformKey || hasBufferedNonWhitespace)
												? hiddenText
												: responseText,
										...(kept.details && { details: kept.details }),
									},
								}),
								id: String(eventId++),
							});
							await writeSSEAndCache({
								event: "done",
								data: "[DONE]",
								id: String(eventId++),
							});
							doneSent = true;
						} catch (sseError) {
							logger.error(
								"Failed to send truncated stream error SSE",
								sseError instanceof Error
									? sseError
									: new Error(String(sseError)),
							);
						}
					}

					// A finish_reason that itself signals an upstream failure (e.g.
					// finish_reason "error" with a null content delta and no error
					// event/HTTP error) is a hard error in its own right. Treat it
					// as an upstream error regardless of whether any partial content
					// arrived, instead of inferring failure from an empty response.
					const hasUpstreamErrorFinishReason =
						!streamingError &&
						(failedChoice !== null || isUpstreamFailure(finishReason));

					const hasEmptyResponse =
						!streamingError &&
						!canceled &&
						!hasUpstreamErrorFinishReason &&
						isEmptyStream();

					// A declared-format search that left no citation or usage counter
					// in the stream still shows as a prompt larger than the request.
					if (
						webSearchTool &&
						usedWebSearchFormat() &&
						webSearchCount === 0 &&
						promptTokensShowSearchContext(promptTokens, requestBody)
					) {
						webSearchCount = 1;
					}

					let streamingCostsEarly:
						Awaited<ReturnType<typeof calculateCosts>> | undefined;

					const emptyStreamingCosts = () => ({
						inputCost: null,
						outputCost: null,
						cachedInputCost: null,
						cacheWriteInputCost: null,
						requestCost: null,
						webSearchCost: null,
						webSearchCount: 0,
						contentFilterCost: null,
						imageInputTokens: null,
						imageOutputTokens: null,
						imageInputCost: null,
						imageOutputCost: null,
						audioInputTokens: null,
						audioInputCost: null,
						totalCost: null,
						promptTokens: null,
						completionTokens: null,
						cachedTokens: null,
						cacheWriteTokens: null,
						estimatedCost: false,
						discount: undefined,
						pricingTier: undefined,
						pricingPeriod: undefined,
						dataStorageCost: null as number | null,
					});
					const streamingCostProvider = usedProvider;
					const computeStreamingCosts = async (allowOutputEstimate?: boolean) =>
						await calculateCosts(
							usedInternalModel,
							streamingCostProvider,
							usedRegion ?? null,
							calculatedPromptTokens,
							calculatedCompletionTokens,
							cachedTokens,
							{
								prompt: messages
									.map((m) => messageContentToString(m.content))
									.join("\n"),
								completion: withRefusal(fullContent, fullRefusal),
								toolResults: streamingToolCalls ?? undefined,
							},
							reasoningTokens,
							outputImageCount,
							image_config?.image_size,
							inputImageCountFor(usedInternalModel),
							webSearchCount,
							project.organizationId,
							image_config?.image_quality,
							imageInputTokens,
							imageOutputTokens,
							{
								cacheWriteTokens: cacheCreationTokens,
								cacheWrite1hTokens: cacheCreation1hTokens,
								audioInputTokens,
								cachedAudioInputTokens,
								explicitCacheUsed,
								servedServiceTier: canceled
									? canceledServiceTier()
									: servedServiceTier,
								customPricing: customPricingMapping,
								allowOutputEstimate,
							},
							finishReason === "content_filter",
						);

					if (
						!canceled &&
						(hasUpstreamErrorFinishReason ||
							hasEmptyResponse ||
							(!doneSent && streamingError))
					) {
						const errorMessage = hasUpstreamErrorFinishReason
							? `Upstream provider terminated the stream with finish_reason "${finishReason}"`
							: hasEmptyResponse
								? "Response finished successfully but returned no content or tool calls"
								: "Malformed data in provider stream";
						logger.warn(errorMessage, {
							provider: usedProvider,
							model: usedInternalModel,
							finishReason,
							calculatedCompletionTokens,
							calculatedReasoningTokens,
							fullContentLength: fullContent?.length ?? 0,
							fullContentTrimmed: fullContent?.trim()?.length ?? 0,
							streamingToolCallsCount: streamingToolCalls?.length ?? 0,
							promptTokens,
							completionTokens,
							totalTokens,
							reasoningTokens,
							unifiedFinishReason: getUnifiedFinishReason(
								"upstream_error",
								usedProvider,
							),
						});

						streamingError ??= hasUpstreamErrorFinishReason
							? {
									message: errorMessage,
									type: "upstream_error",
									code: "upstream_finish_reason_error",
									details:
										finishReason !== "error"
											? errorFinishReasonDetails(
													finishReason,
													transportProvider,
													res.status,
												)
											: {
													statusCode: 502,
													statusText: "Upstream Stream Error",
													responseText: failedChoice?.raw ?? errorMessage,
													timestamp: new Date().toISOString(),
													provider: usedProvider,
													model: usedInternalModel,
												},
								}
							: errorMessage;
						finishReason = "upstream_error";

						if (!doneSent) {
							try {
								await writeSSEAndCache({
									event: "error",
									data: JSON.stringify({
										error: {
											message: errorMessage,
											type: "upstream_error",
											code: "upstream_error",
											param: null,
											responseText: errorMessage,
										},
									}),
									id: String(eventId++),
								});
								await writeSSEAndCache({
									event: "done",
									data: "[DONE]",
									id: String(eventId++),
								});
								doneSent = true;
							} catch (sseError) {
								logger.error(
									"Failed to send upstream error SSE",
									sseError instanceof Error
										? sseError
										: new Error(String(sseError)),
								);
							}
						}
					} else if (!streamingError && !doneSent) {
						if (
							finishReason &&
							!sentDownstreamFinishReasonChunk &&
							!shouldBufferForHealing
						) {
							try {
								const finishChunk = {
									id: `chatcmpl-${Date.now()}`,
									object: "chat.completion.chunk",
									created: Math.floor(Date.now() / 1000),
									model: usedModelFormatted,
									choices: [
										{
											index: 0,
											delta: {},
											finish_reason: mapFinishReasonToOpenai(
												finishReason,
												streamFormatProvider,
												!!streamingToolCalls && streamingToolCalls.length > 0,
											),
										},
									],
								};

								await writeSSEAndCache({
									data: JSON.stringify(finishChunk),
									id: String(eventId++),
								});
								sentDownstreamFinishReasonChunk = true;
							} catch (error) {
								logger.error(
									"Error sending synthesized finish chunk",
									toError(error),
								);
							}
						}

						// Calculate costs before sending usage chunk so we can include cost data
						const billCancelledRequestsEarly = shouldBillCancelledRequests();
						streamingCostsEarly =
							canceled && !billCancelledRequestsEarly
								? emptyStreamingCosts()
								: await computeStreamingCosts();
						if (streamingCostsEarly.totalCost !== null) {
							streamingCostsEarly.dataStorageCost = toDataStorageCostNumber(
								streamingCostsEarly.promptTokens ?? calculatedPromptTokens,
								cachedTokens,
								streamingCostsEarly.completionTokens ??
									calculatedCompletionTokens,
								reasoningTokens,
								retentionLevel,
							);
						}

						// Anthropic-family refusal that produced no output is not billed
						// (per Anthropic's policy: a refusal before any generated output
						// is informational only). A mid-stream refusal that already
						// produced content is billed normally.
						if (
							streamingCostsEarly.totalCost !== null &&
							isRefusalFinishReason(finishReason, transportProvider) &&
							!hasMeaningfulAssistantOutput({
								completionTokens: calculatedCompletionTokens,
								reasoningTokens,
								content: fullContent,
								refusal: fullRefusal,
								toolResults: streamingToolCalls,
								images: null,
							})
						) {
							zeroInferenceCosts(streamingCostsEarly);
						}

						// Always send final usage chunk with cost data for SDK compatibility
						try {
							const finalUsageChunk = {
								id: `chatcmpl-${Date.now()}`,
								object: "chat.completion.chunk",
								created: Math.floor(Date.now() / 1000),
								model: usedModelFormatted,
								choices: [
									{
										index: 0,
										delta: {},
										finish_reason: null,
									},
								],
								usage: (() => {
									// costs.promptTokens adds estimated image input tokens
									// only when upstream usage did not report them.
									const adjPrompt = Math.max(
										1,
										Math.round(
											streamingCostsEarly.promptTokens ??
												calculatedPromptTokens ??
												1,
										),
									);
									const adjCompletion = Math.round(
										completionTokens ?? calculatedCompletionTokens ?? 0,
									);
									const earlyUsage: Record<string, any> = {
										prompt_tokens: adjPrompt,
										completion_tokens: adjCompletion,
										total_tokens: Math.max(
											1,
											Math.round(adjPrompt + adjCompletion),
										),
										...(calculatedReasoningTokens !== null &&
											calculatedReasoningTokens > 0 && {
												reasoning_tokens: calculatedReasoningTokens,
											}),
										...((cachedTokens !== null ||
											(cacheCreationTokens !== null &&
												cacheCreationTokens > 0)) && {
											prompt_tokens_details: {
												cached_tokens: cachedTokens ?? 0,
												...(cacheCreationTokens !== null &&
													cacheCreationTokens > 0 && {
														cache_creation_tokens: cacheCreationTokens,
													}),
												...(cacheCreationTokens !== null &&
													cacheCreationTokens > 0 &&
													(cacheCreation5mTokens !== null ||
														cacheCreation1hTokens !== null) && {
														cache_creation: {
															ephemeral_5m_input_tokens:
																cacheCreation5mTokens ??
																Math.max(
																	0,
																	cacheCreationTokens -
																		(cacheCreation1hTokens ?? 0),
																),
															ephemeral_1h_input_tokens:
																cacheCreation1hTokens ?? 0,
														},
													}),
											},
										}),
									};
									applyExtendedUsageFields(earlyUsage, {
										costs: {
											inputCost: streamingCostsEarly.inputCost,
											outputCost: streamingCostsEarly.outputCost,
											cachedInputCost: streamingCostsEarly.cachedInputCost,
											cacheWriteInputCost:
												streamingCostsEarly.cacheWriteInputCost,
											requestCost: streamingCostsEarly.requestCost,
											webSearchCost: streamingCostsEarly.webSearchCost,
											contentFilterCost: streamingCostsEarly.contentFilterCost,
											imageInputCost: streamingCostsEarly.imageInputCost,
											imageOutputCost: streamingCostsEarly.imageOutputCost,
											audioInputCost: streamingCostsEarly.audioInputCost,
											totalCost: streamingCostsEarly.totalCost,
											dataStorageCost: streamingCostsEarly.dataStorageCost,
										},
										cachedTokens,
										cacheCreationTokens,
										reasoningTokens: calculatedReasoningTokens,
										imageInputTokens:
											imageInputTokens ?? streamingCostsEarly.imageInputTokens,
										imageOutputTokens: streamingCostsEarly.imageOutputTokens,
										audioInputTokens,
									});
									return earlyUsage;
								})(),
								metadata: buildStreamingFinalMetadata(
									streamingCostsEarly.discount ?? null,
								),
							};

							await writeSSEAndCache({
								data: JSON.stringify(finalUsageChunk),
								id: String(eventId++),
							});
						} catch (error) {
							logger.error("Error sending final usage chunk", toError(error));
						}

						// Send healed content if buffering was enabled
						if (
							shouldBufferForHealing &&
							bufferedContentChunks.length > 0 &&
							!streamingError
						) {
							try {
								// Combine buffered content and apply healing
								const bufferedContent = bufferedContentChunks.join("");
								const healingResult = healJsonResponse(bufferedContent);

								// Store plugin results for logging
								streamingPluginResults.responseHealing = {
									healed: healingResult.healed,
									healingMethod: healingResult.healingMethod,
								};

								if (healingResult.healed) {
									logger.debug("Streaming response healing applied", {
										method: healingResult.healingMethod,
										originalLength: healingResult.originalContent.length,
										healedLength: healingResult.content.length,
									});
									// Update fullContent with healed version for logging
									fullContent = healingResult.content;
								}

								// Send the healed (or original if no healing needed) content as a single chunk
								const healedContentChunk = {
									id: lastChunkId ?? `chatcmpl-${Date.now()}`,
									object: "chat.completion.chunk",
									created: lastChunkCreated ?? Math.floor(Date.now() / 1000),
									model: lastChunkModel ?? usedModelFormatted,
									choices: [
										{
											index: 0,
											delta: {
												content: healingResult.content,
												...(bufferedGoogleDetails.length > 0
													? {
															reasoning_details: preserveGoogleResponseText(
																bufferedGoogleDetails,
																bufferedContent,
																healingResult.content,
															),
														}
													: {}),
											},
											finish_reason: null,
										},
									],
								};

								await writeSSEAndCache({
									data: JSON.stringify(healedContentChunk),
									id: String(eventId++),
								});

								// Send finish_reason chunk
								const finishChunk = {
									id: lastChunkId ?? `chatcmpl-${Date.now()}`,
									object: "chat.completion.chunk",
									created: lastChunkCreated ?? Math.floor(Date.now() / 1000),
									model: lastChunkModel ?? usedModelFormatted,
									choices: [
										{
											index: 0,
											delta: {},
											finish_reason: mapFinishReasonToOpenai(
												finishReason,
												streamFormatProvider,
												!!streamingToolCalls && streamingToolCalls.length > 0,
											),
										},
									],
								};

								await writeSSEAndCache({
									data: JSON.stringify(finishChunk),
									id: String(eventId++),
								});
							} catch (error) {
								logger.error(
									"Error sending healed content chunk",
									toError(error),
								);
							}
						}

						// Send routing metadata for all attempts (including successful)
						if (routingAttempts.length > 0 && !doneSent) {
							try {
								const routingChunk = {
									id: `chatcmpl-${Date.now()}`,
									object: "chat.completion.chunk",
									created: Math.floor(Date.now() / 1000),
									model: formatUsedModelForDisplay(
										usedProvider,
										usedInternalModel,
										customProviderName,
										usedRegion,
									),
									choices: [
										{
											index: 0,
											delta: {},
											finish_reason: null,
										},
									],
									metadata: buildStreamingFinalMetadata(
										streamingCostsEarly.discount ?? null,
									),
								};
								await writeSSEAndCache({
									data: JSON.stringify(routingChunk),
									id: String(eventId++),
								});
							} catch (error) {
								logger.error(
									"Error sending routing metadata chunk",
									toError(error),
								);
							}
						}

						// Always send [DONE] at the end of streaming if not already sent
						if (!doneSent) {
							try {
								if (canceled) {
									// For /v1/responses, which reads this in process.
									await writeSSEAndCache({
										event: "canceled",
										data: JSON.stringify({
											message: "Request canceled by client",
										}),
										id: String(eventId++),
									});
								}
								await writeSSEAndCache({
									event: "done",
									data: "[DONE]",
									id: String(eventId++),
								});
							} catch (error) {
								logger.error("Error sending [DONE] event", toError(error));
							}
						}
					}

					// Clean up keepalive before any potentially-throwing operations (insertLog, etc.)
					// clearInterval is idempotent so calling it multiple times is safe
					clearKeepalive();

					if (splitTaggedReasoning && !fullReasoningContent) {
						const splitContent = splitReasoningFromTaggedContent(fullContent);
						if (splitContent.reasoningContent) {
							fullContent = splitContent.content ?? "";
							fullReasoningContent = splitContent.reasoningContent;
						}
					}

					// Reuse costs calculated earlier (before usage chunk was sent)
					// If we came through the error path (hasEmptyResponse), calculate now
					const billCancelledRequests = shouldBillCancelledRequests();
					// A stream that died never delivered a usage frame, so there is
					// nothing to estimate output from but partial text. Don't guess.
					const costs =
						streamingCostsEarly ??
						(canceled && !billCancelledRequests
							? emptyStreamingCosts()
							: await computeStreamingCosts(streamingError === null));

					// A stream that ended in a gateway- or upstream-side failure returns
					// an error to the caller, so it is not billed for the tokens the
					// provider emitted before dying. Cancellations are excluded so
					// aborting a stream stays billable and cannot be used as a billing
					// bypass (GHSA-724j-f2pf-phf7).
					if (
						!canceled &&
						streamingError !== null &&
						!isBilledFailureFinishReason(finishReason)
					) {
						zeroInferenceCosts(costs);
					}

					// Use costs.promptTokens as canonical value (includes image input
					// tokens for providers that exclude them from upstream usage)
					if (costs.promptTokens !== null && costs.promptTokens !== undefined) {
						const promptDelta =
							(costs.promptTokens ?? 0) - (calculatedPromptTokens ?? 0);
						if (promptDelta > 0) {
							calculatedPromptTokens = costs.promptTokens;
							calculatedTotalTokens =
								(calculatedTotalTokens ?? 0) + promptDelta;
						}
					}

					// Same for the completion count. calculateCosts derives its own
					// estimate when the provider reported none, and that estimate is what
					// the charge is computed from — so it has to be what the log records.
					// Without this the row can read "0 completion tokens" next to a large
					// output cost, which is how phantom charges stayed invisible until a
					// customer noticed them.
					if (
						costs.completionTokens !== null &&
						costs.completionTokens !== undefined
					) {
						const completionDelta =
							costs.completionTokens - (calculatedCompletionTokens ?? 0);
						if (completionDelta > 0) {
							calculatedCompletionTokens = costs.completionTokens;
							calculatedTotalTokens =
								(calculatedTotalTokens ?? 0) + completionDelta;
						}
					}

					// A successful stream that never reported a completion count means the
					// provider ignored our `stream_options: { include_usage: true }`.
					// Surface it rather than papering over it with an estimate: the fix
					// belongs in the request we send that provider, and until then its
					// output is billed at 0 rather than at a guess.
					// Deliberately narrower than the "billed on estimated token counts"
					// warning in calculateCosts, so one event never logs twice: this
					// fires only when the output ended up billed at zero.
					if (
						!streamingError &&
						!canceled &&
						!completionTokens &&
						!costs.completionTokens &&
						(fullContent.length > 0 ||
							(streamingToolCalls && streamingToolCalls.length > 0))
					) {
						logger.warn(
							"[streaming] Provider reported no completion tokens on a successful stream",
							{
								provider: usedProvider,
								model: usedInternalModel,
								finishReason,
								contentLength: fullContent.length,
								toolCallCount: streamingToolCalls?.length ?? 0,
							},
						);
					}

					// Extract plugin IDs for logging
					const streamingPluginIds = plugins?.map((p) => p.id) ?? [];

					// Determine plugin results for logging (includes healing results if applicable)
					const finalPluginResults =
						Object.keys(streamingPluginResults).length > 0
							? streamingPluginResults
							: undefined;

					if (
						typeof streamingError === "object" &&
						streamingError !== null &&
						"type" in streamingError &&
						streamingError.type === "json_parse_error"
					) {
						finishReason = "upstream_error";
					}
					const unifiedFinishReason = getUnifiedFinishReason(
						canceled ? "canceled" : finishReason,
						transportProvider,
					);
					if (canceled) {
						routingAttempts.pop();
						if (routingMetadata) {
							routingMetadata = withRoutingAttempts(
								routingMetadata,
								routingAttempts,
							);
						}
					} else if (
						streamingError !== null ||
						unifiedFinishReason === "upstream_error" ||
						unifiedFinishReason === "gateway_error"
					) {
						routingAttempts.pop();
						recordFailedAttempt(
							routingAttempts,
							usedProvider,
							res.status,
							unifiedFinishReason,
							false,
						);
					}

					const baseLogEntry = createLogEntry(
						requestId,
						project,
						apiKey,
						providerKey?.id,
						usedModelFormatted,
						usedModelMapping,
						usedProvider,
						initialRequestedModel,
						requestedProvider,
						messages,
						temperature,
						max_tokens,
						top_p,
						frequency_penalty,
						presence_penalty,
						reasoning_effort,
						reasoning_max_tokens,
						effort,
						response_format,
						tools,
						tool_choice,
						source,
						customHeaders,
						debugMode,
						userAgent,
						image_config,
						routingMetadata,
						rawBody,
						streamingError ?? streamingRawResponseData, // Raw SSE data sent back to the client
						requestBody, // The request sent to the provider
						streamingError ?? rawUpstreamData, // Raw streaming data received from upstream provider
						streamingPluginIds,
						finalPluginResults, // Plugin results including healing (if enabled)
					);

					// Enhanced logging for Google models streaming to debug missing responses
					if (isGoogleCompatibleProvider(transportProvider)) {
						logger.debug("Google model streaming response completed", {
							usedProvider,
							usedInternalModel,
							hasContent: !!fullContent,
							contentLength: fullContent.length,
							finishReason,
							promptTokens: calculatedPromptTokens,
							completionTokens: calculatedCompletionTokens,
							totalTokens: calculatedTotalTokens,
							reasoningTokens,
							streamingError: streamingError ? String(streamingError) : null,
							canceled,
							hasToolCalls:
								!!streamingToolCalls && streamingToolCalls.length > 0,
						});
					}

					// For cancelled requests, determine if we should include token counts for billing
					const shouldIncludeTokensForBilling =
						!canceled || (canceled && billCancelledRequests);

					const getStreamingErrorDetail = (key: string): unknown =>
						typeof streamingError === "object" &&
						streamingError !== null &&
						"details" in streamingError &&
						typeof streamingError.details === "object" &&
						streamingError.details !== null
							? Reflect.get(streamingError.details, key)
							: undefined;
					const streamingErrorStatusCodeDetail =
						getStreamingErrorDetail("statusCode");
					const streamingErrorStatusCode =
						typeof streamingErrorStatusCodeDetail === "number"
							? streamingErrorStatusCodeDetail
							: 500;
					const streamingErrorStatusTextDetail =
						getStreamingErrorDetail("statusText");
					const streamingErrorResponseTextDetail =
						getStreamingErrorDetail("responseText");

					await pinSuccessfulFallback({
						failedProviders: failedProviderIds,
						finishReason,
						hasError: streamingError !== null,
						canceled,
					});

					await insertLogEntry({
						...baseLogEntry,
						providerKeyId: trackedKeyHealthId ?? null,
						id: finalLogId,
						duration,
						...(streamTiming.backpressured && {
							routingMetadata: {
								...baseLogEntry.routingMetadata,
								providerTimingUnavailable: true,
							},
						}),
						timeToFirstToken: streamTiming.backpressured
							? null
							: timeToFirstToken,
						timeToFirstReasoningToken: streamTiming.backpressured
							? null
							: timeToFirstReasoningToken,
						responseSize: withRefusal(fullContent, fullRefusal).length,
						content: withRefusal(fullContent, fullRefusal),
						reasoningContent: fullReasoningContent || null,
						finishReason: canceled ? "canceled" : finishReason,
						unifiedFinishReason,
						promptTokens: shouldIncludeTokensForBilling
							? (calculatedPromptTokens?.toString() ?? null)
							: null,
						completionTokens: shouldIncludeTokensForBilling
							? (calculatedCompletionTokens?.toString() ?? null)
							: null,
						totalTokens: shouldIncludeTokensForBilling
							? (calculatedTotalTokens?.toString() ?? null)
							: null,
						reasoningTokens: shouldIncludeTokensForBilling
							? (calculatedReasoningTokens?.toString() ?? null)
							: null,
						cachedTokens: shouldIncludeTokensForBilling
							? (cachedTokens?.toString() ?? null)
							: null,
						cacheWriteTokens: shouldIncludeTokensForBilling
							? (cacheCreationTokens?.toString() ?? null)
							: null,
						cacheWrite5mTokens: shouldIncludeTokensForBilling
							? (cacheCreation5mTokens?.toString() ?? null)
							: null,
						cacheWrite1hTokens: shouldIncludeTokensForBilling
							? (cacheCreation1hTokens?.toString() ?? null)
							: null,
						hasError: streamingError !== null,
						errorDetails: streamingError
							? {
									statusCode: streamingErrorStatusCode,
									statusText:
										typeof streamingErrorStatusTextDetail === "string"
											? streamingErrorStatusTextDetail
											: "Streaming Error",
									responseText:
										typeof streamingErrorResponseTextDetail === "string"
											? streamingErrorResponseTextDetail
											: typeof streamingError === "object" &&
												  streamingError !== null &&
												  "details" in streamingError
												? JSON.stringify(streamingError)
												: streamingError instanceof Error
													? streamingError.message
													: String(streamingError),
								}
							: canceled
								? null
								: errorFinishReasonDetails(
										finishReason,
										transportProvider,
										res?.status ?? 200,
									),
						streamed: true,
						canceled: canceled,
						inputCost: costs.inputCost,
						outputCost: costs.outputCost,
						cachedInputCost: costs.cachedInputCost,
						cacheWriteInputCost: costs.cacheWriteInputCost,
						requestCost: costs.requestCost,
						webSearchCost: costs.webSearchCost,
						contentFilterCost: costs.contentFilterCost ?? null,
						imageInputTokens: costs.imageInputTokens?.toString() ?? null,
						imageOutputTokens: costs.imageOutputTokens?.toString() ?? null,
						imageInputCost: costs.imageInputCost ?? null,
						imageOutputCost: costs.imageOutputCost ?? null,
						audioInputTokens: costs.audioInputTokens?.toString() ?? null,
						audioInputCost: costs.audioInputCost ?? null,
						cost: costs.totalCost,
						estimatedCost:
							costs.estimatedCost ||
							(canceled &&
								billCancelledRequests &&
								(canceledUsageEstimated ||
									calculatedReasoningTokens !== reasoningTokens ||
									// The number for an image the provider did not count.
									(costs.imageInputTokens ?? imageInputTokens) !==
										imageInputTokens ||
									(costs.imageOutputTokens ?? imageOutputTokens) !==
										imageOutputTokens)),
						discount: costs.discount,
						pricingTier: costs.pricingTier,
						pricingPeriod: costs.pricingPeriod,
						dataStorageCost: shouldIncludeTokensForBilling
							? calculateDataStorageCost(
									calculatedPromptTokens,
									cachedTokens,
									calculatedCompletionTokens,
									calculatedReasoningTokens,
									retentionLevel,
								)
							: "0",
						cached: false,
						tools,
						toolResults: streamingToolCalls,
						toolChoice: tool_choice,
					});

					if (
						promptReported &&
						promptTokens &&
						streamingError === null &&
						costs.totalCost
					) {
						rememberReportedPrompt(
							{
								promptTokens,
								cachedTokens: cachedTokens ?? 0,
								cacheWriteTokens: cacheCreationTokens ?? 0,
								cacheWrite1hTokens: cacheCreation1hTokens ?? 0,
							},
							webSearchCount,
						);
					}

					// Report key health for the selected token source
					if (envVarName !== undefined) {
						if (streamingError !== null) {
							reportKeyError(
								envVarName,
								configIndex,
								streamingErrorStatusCode,
								undefined,
								usedInternalModel,
							);
						} else {
							reportKeySuccess(envVarName, configIndex, usedInternalModel);
						}
					}
					if (trackedKeyHealthId) {
						if (streamingError !== null) {
							reportTrackedKeyError(
								trackedKeyHealthId,
								streamingErrorStatusCode,
								undefined,
								usedInternalModel,
							);
						} else {
							reportTrackedKeySuccess(trackedKeyHealthId, usedInternalModel);
						}
					}

					// Save streaming cache if enabled and not canceled and no errors
					if (
						cachingEnabled &&
						streamingCacheKey &&
						!canceled &&
						finishReason &&
						// The caller has to retry a schema failure, so never replay one.
						finishReason !== "schema_enforcement_failed" &&
						!streamingError
					) {
						try {
							const streamingCacheData = {
								chunks: streamingChunks,
								metadata: {
									model: usedInternalModel,
									provider: usedProvider,
									finishReason: finishReason,
									totalChunks: streamingChunks.length,
									duration: duration,
									completed: true,
								},
							};

							await setStreamingCache(
								streamingCacheKey,
								streamingCacheData,
								cacheDuration,
							);
						} catch (error) {
							logger.error("Error saving streaming cache", toError(error));
						}
					}
				}
			},
			async (error) => {
				if (error.name === "TimeoutError") {
					logger.warn("Streaming request timeout (escaped handler)", {
						message: error.message,
						path: c.req.path,
					});
				} else if (error.name === "AbortError") {
					logger.info("Streaming request aborted by client (escaped handler)", {
						message: error.message,
						path: c.req.path,
					});
				} else if (isUpstreamTermination(error)) {
					// An upstream-side socket close (e.g. undici "terminated: other
					// side closed" / ECONNRESET) is an expected provider/client
					// disconnect, not a gateway fault. Log at warn to avoid alerts.
					logger.warn("Upstream stream terminated (escaped handler)", {
						message: error.message,
						cause: extractErrorCause(error),
						path: c.req.path,
					});
				} else {
					logger.error("Streaming request error (escaped handler)", error);
				}
			},
		);
	}

	// Handle non-streaming response
	const controller = new AbortController();
	const onAbort = () => {
		if (requestCanBeCanceled) {
			controller.abort();
		}
	};

	// Build and persist the canceled-request log, then return the 400 "request
	// canceled" response. Shared by the in-loop fetch-cancellation path and the
	// body-read cancellation path so a client disconnect is always recorded as
	// canceled rather than surfacing as an error or a bare 499.
	const respondCanceled = async () => {
		const canceledNonStreamingPluginIds = plugins?.map((p) => p.id) ?? [];

		const billCancelled = shouldBillCancelledRequests();
		// If web search tool was enabled, count it as 1 search for billing
		const cancelledCosts = billCancelled
			? await priceCanceledPrompt(webSearchTool ? 1 : null)
			: null;

		const baseLogEntry = createLogEntry(
			requestId,
			project,
			apiKey,
			providerKey?.id,
			usedModelFormatted!,
			usedModelMapping!,
			usedProvider!,
			initialRequestedModel,
			requestedProvider,
			messages,
			temperature,
			max_tokens,
			top_p,
			frequency_penalty,
			presence_penalty,
			reasoning_effort,
			reasoning_max_tokens,
			effort,
			response_format,
			tools,
			tool_choice,
			source,
			customHeaders,
			debugMode,
			userAgent,
			image_config,
			routingMetadata,
			rawBody,
			null, // No response for canceled request
			requestBody, // The request that was prepared before cancellation
			null, // No upstream response for canceled request
			canceledNonStreamingPluginIds,
			undefined, // No plugin results for canceled request
		);

		await insertLogEntry({
			...baseLogEntry,
			id: finalLogId,
			providerKeyId: trackedKeyHealthId ?? null,
			duration: Date.now() - perAttemptStartTime,
			timeToFirstToken: null, // Not applicable for canceled request
			timeToFirstReasoningToken: null, // Not applicable for canceled request
			responseSize: 0,
			content: null,
			reasoningContent: null,
			finishReason: "canceled",
			promptTokens: cancelledCosts?.promptTokens.toString() ?? null,
			completionTokens: billCancelled ? "0" : null,
			totalTokens: cancelledCosts?.promptTokens.toString() ?? null,
			reasoningTokens: null,
			cachedTokens: cancelledCosts?.cachedTokens?.toString() ?? null,
			cacheWriteTokens: cancelledCosts?.cacheWriteTokens?.toString() ?? null,
			cacheWrite1hTokens:
				cancelledCosts?.cacheWrite1hTokens?.toString() ?? null,
			hasError: false,
			streamed: false,
			canceled: true,
			errorDetails: null,
			inputCost: cancelledCosts?.inputCost ?? null,
			outputCost: cancelledCosts?.outputCost ?? null,
			cachedInputCost: cancelledCosts?.cachedInputCost ?? null,
			cacheWriteInputCost: cancelledCosts?.cacheWriteInputCost ?? null,
			requestCost: cancelledCosts?.requestCost ?? null,
			webSearchCost: cancelledCosts?.webSearchCost ?? null,
			imageInputTokens: cancelledCosts?.imageInputTokens?.toString() ?? null,
			imageOutputTokens: cancelledCosts?.imageOutputTokens?.toString() ?? null,
			imageInputCost: cancelledCosts?.imageInputCost ?? null,
			imageOutputCost: cancelledCosts?.imageOutputCost ?? null,
			audioInputTokens: cancelledCosts?.audioInputTokens?.toString() ?? null,
			audioInputCost: cancelledCosts?.audioInputCost ?? null,
			cost: cancelledCosts?.totalCost ?? null,
			estimatedCost: cancelledCosts !== null,
			discount: cancelledCosts?.discount ?? null,
			pricingTier: cancelledCosts?.pricingTier ?? null,
			pricingPeriod: cancelledCosts?.pricingPeriod ?? null,
			dataStorageCost: billCancelled
				? calculateDataStorageCost(
						cancelledCosts?.promptTokens ?? null,
						cancelledCosts?.cachedTokens ?? null,
						0,
						null,
						retentionLevel,
					)
				: "0",
			cached: false,
			toolResults: null,
		});

		return c.json(
			{
				error: {
					message: "Request canceled by client",
					type: "canceled",
					param: null,
					code: "request_canceled",
				},
			},
			400,
		); // Using 400 status code for client closed request
	};

	// Wrap an upstream body read (res.text()/res.json()) so a client disconnect
	// settles it immediately instead of relying on the fetch AbortSignal to
	// propagate into undici's in-flight body machinery — a late abort can be
	// missed there, leaving the read blocked until the fetch timeout and the
	// request mislogged as an upstream error instead of canceled.
	// requestCanBeCanceled is read at call time: retries can switch providers,
	// flipping whether cancellation is supported.
	const readBodyWithClientAbort = <T>(bodyPromise: Promise<T>): Promise<T> =>
		raceClientAbort(
			bodyPromise,
			c.req.raw.signal,
			requestCanBeCanceled ? controller : undefined,
		);

	// --- Retry loop for provider fallback ---
	const routingAttempts: RoutingAttempt[] = modelChain?.attempts ?? [];
	const failedProviderIds = new Set<string>();
	let sameKeyRetryCount = 0;
	let lastChainAdvance = false;
	let canceled = false;
	let fetchError: Error | null = null;
	let isTimeoutFetchError = false;
	let res: Response | undefined;
	for (
		let retryAttempt = 0;
		retryAttempt <= maxProviderRetries;
		retryAttempt++
	) {
		// Type guard: narrow variables that TypeScript widens due to loop reassignment
		if (
			!usedProvider ||
			!usedToken ||
			!url ||
			!usedModelFormatted ||
			!usedModelMapping
		) {
			throw new Error("Provider context not initialized");
		}

		if (retryAttempt > 0) {
			const nextProvider = selectNextProvider(
				retryProviderScores(),
				failedProviderIds,
				iamFilteredModelProviders,
				dynamicRouteSelection?.providers,
			);
			if (!nextProvider) {
				break;
			}
			if (modelChain && chainAttemptBudgetSpent(modelChain)) {
				res = undefined;
				break;
			}

			// Check and consume a rate-limit slot for the fallback candidate.
			// Using checkProviderRateLimit (not peek) so RPM/RPD counters include
			// requests routed to a provider via fallback, not just the initial pick.
			const retryRateLimitResult = await consumeProviderRateLimit(
				nextProvider.providerId,
				nextProvider.providerId !== usedProvider,
			);
			if (retryRateLimitResult.rateLimited) {
				if (modelChain) {
					modelChain.denied = true;
				}
				failedProviderIds.add(
					providerRetryKey(nextProvider.providerId, nextProvider.region),
				);
				const scoreEntry = routingMetadata?.providerScores.find(
					(s) => s.providerId === nextProvider.providerId,
				);
				if (scoreEntry) {
					scoreEntry.rate_limited = true;
				}
				retryAttempt--;
				continue;
			}

			try {
				const ctx = await resolveProviderContextForRetry(nextProvider, stream);
				if (!routeWithinMaxPrice(ctx.usedProvider, ctx.usedRegion)) {
					throw new Error("Fallback route exceeds max_price");
				}
				await applyResolvedProviderContext(ctx);
			} catch (error) {
				if (modelChain && retryAdmissionDenied(error)) {
					modelChain.denied = true;
				}
				failedProviderIds.add(
					providerRetryKey(nextProvider.providerId, nextProvider.region),
				);
				// Don't consume a retry slot for context-resolution failures
				retryAttempt--;
				continue;
			}
		}

		// Reset per-attempt state
		canceled = false;
		fetchError = null;
		isTimeoutFetchError = false;
		res = undefined;
		// Clear any tier served by a previous attempt so a fallback that fails
		// before fetch returns (timeout/connection error) logs no served tier
		// instead of inheriting the prior provider's.
		servedServiceTier = null;
		upstreamClientRequestId = createUpstreamClientRequestId(transportProvider);
		upstreamRequestId = null;

		// Resolved outside the try so an unhonorable tier surfaces as a request
		// error instead of being caught below and retried as an upstream failure.
		// resolveProviderContext already rejects fallback candidates that cannot
		// carry the tier, so this only fires if some future routing path bypasses
		// that filter.
		const forwardedServiceTier = getForwardedServiceTier(
			usedInternalModel,
			usedProvider,
			usedRegion,
			service_tier,
			configIndex,
			envVariant,
		);
		assertServiceTierHonored({
			clientRequestedServiceTier: clientRequestedServiceTier(),
			forwardedServiceTier,
			provider: usedProvider,
			model: usedInternalModel,
			region: usedRegion,
		});

		perAttemptStartTime = Date.now();
		// Only from here, where the finally block below removes it on every way
		// out. Runs onAbort if the client left before or between attempts.
		c.req.raw.signal.addEventListener("abort", onAbort);
		if (c.req.raw.signal.aborted) {
			onAbort();
		}
		try {
			const headers = getProviderHeaders(transportProvider, usedToken, {
				requestId,
				// Same resolved token type as the endpoint so header auth and the
				// `?key=` query param never disagree.
				tokenType: resolveActiveVertexTokenType(),
				serviceTier: forwardedServiceTier,
				clientRequestId: upstreamClientRequestId,
			});
			if (!(requestBody instanceof FormData)) {
				headers["Content-Type"] = "application/json";
			}

			// Add the effort beta header whenever the outgoing body uses Anthropic's
			// effort-based reasoning fields — triggered by the explicit `effort` param
			// or by a `reasoning_effort` mapped onto an adaptive model (Opus 4.7+).
			if (anthropicRequestNeedsEffortBeta(transportProvider, requestBody)) {
				appendAnthropicBeta(headers, "effort-2025-11-24");
			}

			// Add structured outputs beta header for Anthropic if json_schema response_format is specified
			if (
				transportProvider === "anthropic" &&
				response_format?.type === "json_schema"
			) {
				appendAnthropicBeta(headers, "structured-outputs-2025-11-13");
			}
			for (const beta of [
				...anthropicToolBetas(transportProvider, requestBody),
				...anthropicThinkingBetas(transportProvider, requestBody),
			]) {
				appendAnthropicBeta(headers, beta);
			}

			applyAnthropicSafeguards(
				usedProvider,
				transportProvider,
				requestBody,
				headers,
				anthropicSafeguards,
			);

			// Create a combined signal for both timeout and cancellation
			// Non-streaming requests use a shorter timeout (default 80s).
			// When we're forcing upstream SSE for openai/azure gpt-image-* (to
			// dodge Azure's 122s sync wall), use the longer streaming timeout.
			providerCalled = false;
			const fetchSignal = forceImageStreamUpstream
				? createStreamingCombinedSignal(
						requestCanBeCanceled ? controller : undefined,
						routingCfg,
					)
				: createCombinedSignal(
						requestCanBeCanceled ? controller : undefined,
						routingCfg,
					);

			// For the Gemini Developer API the processing tier is a body field;
			// Vertex uses a header set above in getProviderHeaders.
			applyGoogleServiceTier(
				requestBody,
				transportProvider,
				forwardedServiceTier,
			);

			if (modelChain) {
				if (chainAttemptBudgetSpent(modelChain)) {
					res = undefined;
					break;
				}
				c.req.raw.signal.throwIfAborted();
				modelChain.deadline.throwIfAborted();
			}
			providerCalled = !fetchSignal.aborted;
			res = await fetchChatProvider(
				transportProvider,
				requestBody,
				url,
				{
					method: "POST",
					// SSRF: never follow redirects on an authenticated provider request
					// (see streaming path above).
					redirect: "error",
					headers,
					body:
						requestBody instanceof FormData
							? requestBody
							: JSON.stringify(requestBody),
					signal: modelChain
						? AbortSignal.any([fetchSignal, modelChain.deadline])
						: fetchSignal,
				},
				providerKey?.baseUrl ?? airsideCustomBaseUrl,
			);
			upstreamRequestId = getUpstreamRequestId(transportProvider, res?.headers);

			logServiceTierRequest(usedProvider, forwardedServiceTier, res);
			// AI Studio reports the served tier in a response header; Vertex reports
			// it later in usageMetadata.trafficType (set below). Providers that
			// report no tier at all (Fireworks) fall back to the tier the accepted
			// request was sent at.
			servedServiceTier =
				resolveServedServiceTier({
					serviceTierHeader: res?.headers.get("x-gemini-service-tier"),
				}) ??
				assumeServedServiceTier(
					usedProvider,
					forwardedServiceTier,
					res?.ok ?? false,
				);
			// A model chain can still move on if the connection drops before the
			// first body byte, so read it inside the fetch error handling.
			if (modelChain && res?.ok && res.body) {
				const reader = res.body.getReader();
				let first = await readBodyWithClientAbort(reader.read());
				while (!first.done && !first.value.byteLength) {
					first = await readBodyWithClientAbort(reader.read());
				}
				res = replayProviderResponse(
					res,
					reader,
					first.done ? [] : [first.value],
				);
			}
		} catch (error) {
			// Check for timeout error first (AbortSignal.timeout throws TimeoutError)
			if (isTimeoutError(error)) {
				// Capture timeout as a fetch error for logging
				fetchError =
					error instanceof Error ? error : new Error("Request timeout");
				isTimeoutFetchError = true;
			} else if (clientDisconnected()) {
				canceled = true;
			} else if (error instanceof Error) {
				// Capture fetch errors (connection failures, etc.)
				fetchError = error;
			} else {
				throw error;
			}
		} finally {
			// Clean up the event listener
			c.req.raw.signal.removeEventListener("abort", onAbort);
		}

		if (fetchError) {
			const perAttemptDuration = Date.now() - perAttemptStartTime;
			const errorMessage = fetchError.message;
			const nonStreamingFetchCause = extractErrorCause(fetchError);
			logger.warn("Fetch error", {
				error: errorMessage,
				cause: nonStreamingFetchCause,
				usedProvider,
				requestedProvider,
				usedInternalModel,
				initialRequestedModel,
				unifiedFinishReason: getUnifiedFinishReason(
					"upstream_error",
					usedProvider,
				),
			});

			// Log the error in the database
			// Extract plugin IDs for logging (non-streaming fetch error)
			const nonStreamingFetchErrorPluginIds = plugins?.map((p) => p.id) ?? [];

			// Check if we should retry before logging so we can mark the log as retried
			let sameProviderRetryContext: Awaited<
				ReturnType<typeof resolveProviderContext>
			> | null = null;
			if (isRetryableErrorType("network_error")) {
				rememberFailedKey(usedProvider, usedRegion, {
					envVarName,
					configIndex,
					providerKeyId: providerKey?.id ?? managedKey?.id,
				});
				sameProviderRetryContext =
					await tryResolveAlternateKeyForCurrentProvider(stream);
			}

			const willRetryFetchNonStreaming = shouldRetryRequest({
				requestedProvider: retryRequestedProvider(),
				noFallback,
				providerPinned: isProviderPinned(),
				errorType: "network_error",
				retryCount: retryAttempt,
				remainingProviders:
					retryProviderScores().length - failedProviderIds.size - 1,
				usedProvider,
				maxRetries: providerRetryLimit(),
			});
			const willRetrySameProvider = sameProviderRetryContext !== null;
			const willRetrySameKey =
				!modelChain &&
				!willRetrySameProvider &&
				!willRetryFetchNonStreaming &&
				shouldRetrySameKey({
					usedProvider,
					providerPinned: sessionStickyEnabled || isProviderPinned(),
					errorType: "network_error",
					statusCode: 0,
					envVarName,
					envKeyCount: getEnvKeyCount(envVarName),
					hasOtherProvider: (routingMetadata?.providerScores ?? []).some(
						(s) => s.providerId !== usedProvider,
					),
					retryCount: sameKeyRetryCount,
					maxRetries: getSameKeyMaxRetries(),
				}) &&
				// Same-key retries re-hit the provider, so consume a rate-limit
				// slot like fallback retries do and skip the retry when limited.
				!(await consumeProviderRateLimit(usedProvider, false)).rateLimited;
			const chainAdvance = advancesModelChain({
				type: "network_error",
				status: 0,
				fetchError,
			});
			lastChainAdvance = chainAdvance;
			const willRetryRequest =
				willRetrySameProvider ||
				willRetryFetchNonStreaming ||
				willRetrySameKey ||
				chainAdvance;

			const attemptLogId = recordFailedAttempt(
				routingAttempts,
				usedProvider,
				0,
				getErrorType(0),
				willRetryRequest,
			);

			const baseLogEntry = createLogEntry(
				requestId,
				project,
				apiKey,
				providerKey?.id,
				usedModelFormatted,
				usedModelMapping,
				usedProvider,
				initialRequestedModel,
				requestedProvider,
				messages,
				temperature,
				max_tokens,
				top_p,
				frequency_penalty,
				presence_penalty,
				reasoning_effort,
				reasoning_max_tokens,
				effort,
				response_format,
				tools,
				tool_choice,
				source,
				customHeaders,
				debugMode,
				userAgent,
				image_config,
				routingMetadata,
				rawBody,
				null, // No response for fetch error
				requestBody, // The request that resulted in error
				null, // No upstream response for fetch error
				nonStreamingFetchErrorPluginIds,
				undefined, // No plugin results for error case
			);

			await insertLogEntry({
				...baseLogEntry,
				providerKeyId: trackedKeyHealthId ?? null,
				id: attemptLogId,
				duration: perAttemptDuration,
				timeToFirstToken: null, // Not applicable for error case
				timeToFirstReasoningToken: null, // Not applicable for error case
				responseSize: 0,
				content: null,
				reasoningContent: null,
				finishReason: "upstream_error",
				promptTokens: null,
				completionTokens: null,
				totalTokens: null,
				reasoningTokens: null,
				cachedTokens: null,
				hasError: true,
				streamed: false,
				canceled: false,
				errorDetails: {
					statusCode: 0,
					statusText: fetchError.name,
					responseText: errorMessage,
					cause: nonStreamingFetchCause,
				},
				cachedInputCost: null,
				requestCost: null,
				webSearchCost: null,
				imageInputTokens: null,
				imageOutputTokens: null,
				imageInputCost: null,
				imageOutputCost: null,
				estimatedCost: false,
				discount: null,
				dataStorageCost: "0",
				cached: false,
				toolResults: null,
				retried: willRetryRequest,
				retriedByLogId: willRetryRequest ? finalLogId : null,
			});

			// Report key health for the selected token source
			if (envVarName !== undefined) {
				reportKeyError(
					envVarName,
					configIndex,
					0,
					undefined,
					usedInternalModel,
				);
			}
			if (trackedKeyHealthId) {
				reportTrackedKeyError(
					trackedKeyHealthId,
					0,
					undefined,
					usedInternalModel,
				);
			}

			if (willRetrySameProvider && sameProviderRetryContext) {
				await applyResolvedProviderContext(sameProviderRetryContext);
				retryAttempt--;
				continue;
			}

			if (willRetrySameKey) {
				sameKeyRetryCount++;
				await sameKeyRetryDelay(sameKeyRetryCount);
				retryAttempt--;
				continue;
			}

			if (willRetryFetchNonStreaming) {
				failedProviderIds.add(providerRetryKey(usedProvider, usedRegion));
				continue;
			}

			if (modelChain) {
				modelChain.advance = chainAdvance;
			}

			// Return error response - use 504 for timeouts, 502 for other connection failures
			return c.json(
				{
					error: {
						message: clientFacingUpstreamFailureMessage(
							usedProvider,
							isTimeoutFetchError
								? "Upstream provider timeout"
								: "Failed to connect to provider",
							errorMessage,
							currentCredentialSource(),
						),
						type: isTimeoutFetchError ? "upstream_timeout" : "upstream_error",
						param: null,
						code: isTimeoutFetchError ? "timeout" : "fetch_failed",
						requestedProvider,
						usedProvider,
						requestedModel: initialRequestedModel,
						usedInternalModel,
						...reroutedPinError(),
					},
				},
				isTimeoutFetchError ? 504 : 502,
			);
		}

		// If the request was canceled, log it and return a response
		if (canceled) {
			return await respondCanceled();
		}

		if (res && !res.ok) {
			const rawErrorResponseText = await readErrorBody(
				res,
				c.req.raw.signal,
				requestCanBeCanceled ? controller : undefined,
			);
			if (rawErrorResponseText === null) {
				return await respondCanceled();
			}
			const errorResponseText = usesAwsBedrockConverse()
				? extractAwsBedrockHttpError(res, rawErrorResponseText)
				: rawErrorResponseText;
			const perAttemptDuration = Date.now() - perAttemptStartTime;

			// If the upstream Google provider rejected the request because the
			// document MIME isn't supported by that specific model, re-emit as a
			// typed error so app.ts:onError returns a clean 400.
			if (hasDocuments) {
				const documentErr = parseGoogleUpstreamDocumentError(
					errorResponseText,
					usedProvider,
				);
				if (documentErr) {
					throw documentErr;
				}
			}

			// Determine the finish reason first
			const finishReason = getFinishReasonFromError(
				res.status,
				errorResponseText,
			);

			if (hasBlockedSafetyIdentifierError(errorResponseText)) {
				reportBlockedSafetyIdentifier({
					organizationId: project.organizationId,
					projectId: apiKey.projectId,
					apiKeyId: apiKey.id,
					requestId,
					usedProvider,
					usedModel: usedInternalModel,
					sentSafetyIdentifier: sentOrganizationSafetyIdentifier(),
				});
			}

			if (
				finishReason !== "client_error" &&
				finishReason !== "content_filter"
			) {
				logger.warn("Provider error", {
					status: res.status,
					...(retentionLevel === "retain" && {
						errorText: errorResponseText,
					}),
					usedProvider,
					requestedProvider,
					usedInternalModel,
					initialRequestedModel,
					organizationId: project.organizationId,
					projectId: apiKey.projectId,
					apiKeyId: apiKey.id,
					unifiedFinishReason: getUnifiedFinishReason(
						finishReason,
						usedProvider,
					),
				});
			}

			// Log the request in the database
			// Extract plugin IDs for logging
			const providerErrorPluginIds = plugins?.map((p) => p.id) ?? [];

			let sameProviderRetryContext: Awaited<
				ReturnType<typeof resolveProviderContext>
			> | null = await tryResolveStandardTierRetryContext(
				errorResponseText,
				stream,
			);
			if (
				!sameProviderRetryContext &&
				shouldRetryAlternateKey(finishReason, res.status, errorResponseText)
			) {
				rememberFailedKey(usedProvider, usedRegion, {
					envVarName,
					configIndex,
					providerKeyId: providerKey?.id ?? managedKey?.id,
				});
				sameProviderRetryContext =
					await tryResolveAlternateKeyForCurrentProvider(stream);
			}
			sameProviderRetryContext ??=
				await tryResolveRetryWithoutEncryptedReasoning(
					stream,
					errorResponseText,
				);
			sameProviderRetryContext ??=
				await tryResolveRetryWithoutAnthropicThinking(
					stream,
					errorResponseText,
				);

			// Check if we should retry before logging so we can mark the log as retried
			const willRetryHttpNonStreaming = shouldRetryRequest({
				requestedProvider: retryRequestedProvider(),
				noFallback,
				providerPinned: isProviderPinned(),
				errorType: finishReason,
				retryCount: retryAttempt,
				remainingProviders:
					retryProviderScores().length - failedProviderIds.size - 1,
				usedProvider,
				maxRetries: providerRetryLimit(),
			});
			const willRetrySameProvider = sameProviderRetryContext !== null;
			const willRetrySameKey =
				!modelChain &&
				!willRetrySameProvider &&
				!willRetryHttpNonStreaming &&
				shouldRetrySameKey({
					usedProvider,
					providerPinned: sessionStickyEnabled || isProviderPinned(),
					errorType: finishReason,
					statusCode: res.status,
					envVarName,
					envKeyCount: getEnvKeyCount(envVarName),
					hasOtherProvider: (routingMetadata?.providerScores ?? []).some(
						(s) => s.providerId !== usedProvider,
					),
					retryCount: sameKeyRetryCount,
					maxRetries: getSameKeyMaxRetries(),
				}) &&
				// Same-key retries re-hit the provider, so consume a rate-limit
				// slot like fallback retries do and skip the retry when limited.
				!(await consumeProviderRateLimit(usedProvider, false)).rateLimited;
			const chainAdvance = advancesModelChain({
				type: finishReason,
				status: res.status,
				text: errorResponseText,
			});
			lastChainAdvance = chainAdvance;
			const willRetryRequest =
				willRetrySameProvider ||
				willRetryHttpNonStreaming ||
				willRetrySameKey ||
				chainAdvance;

			const attemptLogId = recordFailedAttempt(
				routingAttempts,
				usedProvider,
				res.status,
				finishReason === "content_filter" || finishReason === "client_error"
					? finishReason
					: getErrorType(res.status),
				willRetryRequest,
			);

			const baseLogEntry = createLogEntry(
				requestId,
				project,
				apiKey,
				providerKey?.id,
				usedModelFormatted,
				usedModelMapping,
				usedProvider,
				initialRequestedModel,
				requestedProvider,
				messages,
				temperature,
				max_tokens,
				top_p,
				frequency_penalty,
				presence_penalty,
				reasoning_effort,
				reasoning_max_tokens,
				effort,
				response_format,
				tools,
				tool_choice,
				source,
				customHeaders,
				debugMode,
				userAgent,
				image_config,
				routingMetadata,
				rawBody,
				errorResponseText, // Our formatted error response
				requestBody, // The request that resulted in error
				errorResponseText, // Raw upstream error response
				providerErrorPluginIds,
				undefined, // No plugin results for error case
			);

			const nonStreamContentFilterPromptTokens =
				finishReason === "content_filter"
					? (estimateTokens(usedProvider, messages, null, null, 0)
							.calculatedPromptTokens ?? null)
					: null;
			const nonStreamContentFilterCosts =
				finishReason === "content_filter"
					? await calculateCosts(
							usedInternalModel,
							usedProvider,
							usedRegion ?? null,
							Math.max(1, Math.round(nonStreamContentFilterPromptTokens ?? 1)),
							0,
							null,
							{
								prompt: messages
									.map((m) => messageContentToString(m.content))
									.join("\n"),
								completion: "",
							},
							null,
							0,
							image_config?.image_size,
							inputImageCountFor(usedInternalModel),
							0,
							project.organizationId,
							image_config?.image_quality,
							null,
							null,
							{
								servedServiceTier,
								customPricing: customPricingMapping,
								rejectionWithoutUsage: true,
							},
							true,
						)
					: null;

			await insertLogEntry({
				...baseLogEntry,
				providerKeyId: trackedKeyHealthId ?? null,
				id: attemptLogId,
				duration: perAttemptDuration,
				timeToFirstToken: null, // Not applicable for error case
				timeToFirstReasoningToken: null, // Not applicable for error case
				responseSize: errorResponseText.length,
				content: null,
				reasoningContent: null,
				finishReason,
				promptTokens: nonStreamContentFilterPromptTokens?.toString() ?? null,
				completionTokens: null,
				totalTokens: nonStreamContentFilterPromptTokens?.toString() ?? null,
				reasoningTokens: null,
				cachedTokens: null,
				hasError: finishReason !== "content_filter", // content_filter is not an error
				streamed: false,
				canceled: false,
				errorDetails: (() => {
					// content_filter is not an error, no error details needed
					if (finishReason === "content_filter") {
						return null;
					}
					// For client errors, try to parse the original error and include the message
					if (finishReason === "client_error") {
						try {
							const originalError = JSON.parse(errorResponseText);
							return {
								statusCode: res.status,
								statusText: res.statusText,
								responseText: errorResponseText,
								message: originalError.error?.message ?? errorResponseText,
							};
						} catch {
							// If parsing fails, use default format
						}
					}
					return {
						statusCode: res.status,
						statusText: res.statusText,
						responseText: errorResponseText,
					};
				})(),
				cost: nonStreamContentFilterCosts?.totalCost ?? null,
				inputCost: nonStreamContentFilterCosts?.inputCost ?? null,
				outputCost: nonStreamContentFilterCosts?.outputCost ?? null,
				cachedInputCost: nonStreamContentFilterCosts?.cachedInputCost ?? null,
				requestCost: nonStreamContentFilterCosts?.requestCost ?? null,
				webSearchCost: nonStreamContentFilterCosts?.webSearchCost ?? null,
				contentFilterCost:
					nonStreamContentFilterCosts?.contentFilterCost ?? null,
				imageInputTokens: null,
				imageOutputTokens: null,
				imageInputCost: nonStreamContentFilterCosts?.imageInputCost ?? null,
				imageOutputCost: nonStreamContentFilterCosts?.imageOutputCost ?? null,
				estimatedCost: nonStreamContentFilterCosts?.estimatedCost ?? false,
				discount: nonStreamContentFilterCosts?.discount ?? null,
				pricingTier: nonStreamContentFilterCosts?.pricingTier ?? null,
				pricingPeriod: nonStreamContentFilterCosts?.pricingPeriod ?? null,
				dataStorageCost: "0",
				cached: false,
				toolResults: null,
				retried: willRetryRequest,
				retriedByLogId: willRetryRequest ? finalLogId : null,
			});

			// Report key health for the selected token source
			// Don't report content_filter as a key error - it's intentional provider behavior
			if (envVarName !== undefined && finishReason !== "content_filter") {
				reportKeyError(
					envVarName,
					configIndex,
					res.status,
					errorResponseText,
					usedInternalModel,
				);
			}
			if (trackedKeyHealthId && finishReason !== "content_filter") {
				reportTrackedKeyError(
					trackedKeyHealthId,
					res.status,
					errorResponseText,
					usedInternalModel,
				);
			}

			if (willRetrySameProvider && sameProviderRetryContext) {
				await applyResolvedProviderContext(sameProviderRetryContext);
				retryAttempt--;
				continue;
			}

			if (willRetrySameKey) {
				sameKeyRetryCount++;
				await sameKeyRetryDelay(sameKeyRetryCount);
				retryAttempt--;
				continue;
			}

			if (willRetryHttpNonStreaming) {
				failedProviderIds.add(providerRetryKey(usedProvider, usedRegion));
				continue;
			}

			if (modelChain) {
				modelChain.advance = chainAdvance;
			}

			// For content_filter, return a proper completion response (not an error)
			// This handles Azure ResponsibleAIPolicyViolation and similar content filtering errors
			if (finishReason === "content_filter") {
				const cfPromptTokens = Math.max(
					1,
					Math.round(nonStreamContentFilterPromptTokens ?? 1),
				);
				const contentFilterUsage: Record<string, any> = {
					prompt_tokens: cfPromptTokens,
					completion_tokens: 0,
					total_tokens: cfPromptTokens,
				};
				if (nonStreamContentFilterCosts) {
					applyExtendedUsageFields(contentFilterUsage, {
						costs: {
							inputCost: nonStreamContentFilterCosts.inputCost,
							outputCost: nonStreamContentFilterCosts.outputCost,
							cachedInputCost: nonStreamContentFilterCosts.cachedInputCost,
							requestCost: nonStreamContentFilterCosts.requestCost,
							webSearchCost: nonStreamContentFilterCosts.webSearchCost,
							contentFilterCost: nonStreamContentFilterCosts.contentFilterCost,
							imageInputCost: nonStreamContentFilterCosts.imageInputCost,
							imageOutputCost: nonStreamContentFilterCosts.imageOutputCost,
							totalCost: nonStreamContentFilterCosts.totalCost,
						},
						cachedTokens: null,
						cacheCreationTokens: null,
						reasoningTokens: null,
					});
				}
				return c.json({
					id: `chatcmpl-${Date.now()}`,
					object: "chat.completion",
					created: Math.floor(Date.now() / 1000),
					model: formatUsedModelForDisplay(
						usedProvider,
						usedInternalModel,
						customProviderName,
						usedRegion,
					),
					choices: [
						{
							index: 0,
							message: {
								role: "assistant",
								content: null,
							},
							finish_reason: "content_filter",
						},
					],
					usage: contentFilterUsage,
					metadata: {
						request_id: requestId,
						requested_model: initialRequestedModel,
						requested_provider: requestedProvider,
						used_model: usedInternalModel,
						used_provider: usedProvider,
						...(usedRegion && { used_region: usedRegion }),
						underlying_used_model: usedInternalModel,
					},
				});
			}

			// For client errors, return the provider error in the OpenAI
			// `{ error }` envelope (passing OpenAI-shaped bodies through unchanged,
			// wrapping bare shapes like Bedrock's `{ message }`).
			if (finishReason === "client_error") {
				return c.json(
					normalizeClientErrorBody(errorResponseText, {
						usedProvider,
						finishReason,
						status: res.status,
						statusText: res.statusText,
						requestedProvider,
						requestedModel: initialRequestedModel,
						usedInternalModel,
						credentialSource: currentCredentialSource(),
						request: rawBody,
					}),
					res.status as 400,
				);
			}

			// Return our wrapped error response for non-client errors
			{
				const clientPayload = buildUpstreamErrorClientPayload(
					usedProvider,
					res.status,
					res.statusText,
					errorResponseText,
				);
				const platformMessage = platformErrorMessage({
					finishReason,
					responseText: errorResponseText,
					credentialSource: currentCredentialSource(),
				});
				return c.json(
					{
						error: {
							message: platformMessage ?? clientPayload.message,
							type: finishReason,
							param: null,
							code: finishReason,
							requestedProvider,
							usedProvider,
							requestedModel: initialRequestedModel,
							usedInternalModel,
							responseText: platformMessage ?? clientPayload.responseText,
							...reroutedPinError(),
						},
					},
					500,
				);
			}
		}

		break; // Fetch succeeded, exit retry loop
	} // End of retry for loop

	// Add the final attempt (successful or last failed) to routing
	if (res && res.ok && usedProvider) {
		routingAttempts.push(
			buildRoutingAttempt(
				usedProvider,
				usedInternalModel,
				res.status,
				"none",
				true,
				{
					region: usedRegion,
					apiKeyHash: usedApiKeyHash,
					credentialSource: currentCredentialSource(),
					...currentProviderKeyIdentity(),
					logId: finalLogId,
				},
			),
		);
	}

	// Update routingMetadata with all routing attempts for DB logging
	if (routingMetadata) {
		routingMetadata = withRoutingAttempts(routingMetadata, routingAttempts);
	}

	if (!res || !res.ok) {
		if (modelChain) {
			modelChain.advance = lastChainAdvance && !modelChain.denied;
		}
		// All retries exhausted
		return c.json(
			{
				error: {
					message: "All provider attempts failed",
					type: "upstream_error",
					param: null,
					code: "all_providers_failed",
					...reroutedPinError(),
				},
			},
			502,
		);
	}

	// After successful retry loop, all provider variables are guaranteed set
	if (!usedProvider || !url) {
		throw new Error("No provider context after retry loop");
	}

	let json: any;
	let responseFormatProvider = transportProvider;
	let envelopeFailure: { type: string; text: string } | undefined;
	// Upstream body length, used as the log's response size when the provider
	// sends no Content-Length; re-serializing a multi-MB image response just to
	// measure it dominated image request CPU.
	let upstreamBodyLength = 0;
	// Keep the client-abort listener attached across the body read. The
	// per-attempt listener was removed when the fetch settled, so without this a
	// client disconnect during res.json()/res.text() would neither abort the
	// upstream read nor be recorded as canceled. Re-run onAbort if the client
	// already disconnected in the gap before we re-attached.
	c.req.raw.signal.addEventListener("abort", onAbort);
	if (c.req.raw.signal.aborted) {
		onAbort();
	}
	try {
		if (forceStream && res.body) {
			// Stream-only model: upstream returned SSE but client expects JSON.
			// Read the full stream and assemble a non-streaming response.
			const text = await readBodyWithClientAbort(res.text());
			upstreamBodyLength = text.length;
			json = collapseChatSse(text);
		} else if (forceImageStreamUpstream && res.body) {
			// Upstream is openai/azure gpt-image-* and we forced stream=true
			// to dodge the 122s sync wall. Collapse the SSE back into the
			// normal { data: [{ b64_json }], usage } shape.
			const text = await readBodyWithClientAbort(res.text());
			const collapsed = collapseImageGenSse(text);
			if ("error" in collapsed) {
				const sseErrorText = JSON.stringify(collapsed.error);
				const isContentFilter =
					getFinishReasonFromError(res.status, sseErrorText) ===
					"content_filter";
				const sseLogPluginIds = plugins?.map((p) => p.id) ?? [];
				const sseLogEntry = createLogEntry(
					requestId,
					project,
					apiKey,
					providerKey?.id,
					usedModelFormatted!,
					usedModelMapping,
					usedProvider,
					initialRequestedModel,
					requestedProvider,
					messages,
					temperature,
					max_tokens,
					top_p,
					frequency_penalty,
					presence_penalty,
					reasoning_effort,
					reasoning_max_tokens,
					effort,
					response_format,
					tools,
					tool_choice,
					source,
					customHeaders,
					debugMode,
					userAgent,
					image_config,
					routingMetadata,
					rawBody,
					sseErrorText,
					requestBody,
					sseErrorText,
					sseLogPluginIds,
					undefined,
				);

				await insertLogEntry({
					...sseLogEntry,
					id: finalLogId,
					providerKeyId: trackedKeyHealthId ?? null,
					duration: Date.now() - perAttemptStartTime,
					timeToFirstToken: null,
					timeToFirstReasoningToken: null,
					responseSize: text.length,
					content: null,
					reasoningContent: null,
					finishReason: isContentFilter ? "content_filter" : "upstream_error",
					promptTokens: null,
					completionTokens: null,
					totalTokens: null,
					reasoningTokens: null,
					cachedTokens: null,
					hasError: !isContentFilter,
					streamed: false,
					canceled: false,
					errorDetails: isContentFilter
						? null
						: {
								statusCode: res.status,
								statusText: res.statusText,
								responseText: sseErrorText,
							},
					cachedInputCost: null,
					requestCost: null,
					webSearchCost: null,
					imageInputTokens: null,
					imageOutputTokens: null,
					imageInputCost: null,
					imageOutputCost: null,
					estimatedCost: false,
					discount: null,
					dataStorageCost: "0",
					cached: false,
					toolResults: null,
				});

				if (isContentFilter) {
					// OpenAI/Azure returned a moderation rejection inside the SSE
					// stream (e.g. moderation_blocked / "Your request was rejected
					// by the safety system"). Surface it as a normal chat completion
					// with finish_reason: "content_filter" instead of a 502.
					return c.json({
						id: `chatcmpl-${Date.now()}`,
						object: "chat.completion",
						created: Math.floor(Date.now() / 1000),
						model: formatUsedModelForDisplay(
							usedProvider,
							usedInternalModel,
							customProviderName,
							usedRegion,
						),
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: null,
								},
								finish_reason: "content_filter",
							},
						],
						usage: {
							prompt_tokens: 0,
							completion_tokens: 0,
							total_tokens: 0,
						},
						metadata: {
							request_id: requestId,
							requested_model: initialRequestedModel,
							requested_provider: requestedProvider,
							used_model: usedInternalModel,
							used_provider: usedProvider,
							...(usedRegion && { used_region: usedRegion }),
							underlying_used_model: usedInternalModel,
						},
					});
				}

				logger.warn("Image generation SSE collapse failed", {
					usedProvider,
					usedInternalModel,
					code: collapsed.error.code,
					message: collapsed.error.message,
				});
				const imageError = { ...collapsed.error };
				const platformMessage = isOwnMessage(502, imageError.message)
					? null
					: platformEmbeddedErrorMessage({
							provider: usedProvider,
							error: imageError,
							responseText: sseErrorText,
							credentialSource: currentCredentialSource(),
							request: rawBody,
						});
				const kept = hiddenErrorFields({
					message: platformMessage ?? "",
					provider: usedProvider,
					error: imageError,
					request: rawBody,
				});
				return c.json(
					{
						error: {
							message: platformMessage ?? imageError.message,
							type: platformMessage
								? "upstream_error"
								: (imageError.type ?? "upstream_error"),
							param: null,
							code: platformMessage
								? (kept.code ?? "upstream_error")
								: (imageError.code ?? "upstream_error"),
							requestedProvider,
							usedProvider,
							requestedModel: initialRequestedModel,
							usedInternalModel,
						},
					},
					502,
				);
			}
			json = collapsed.json;
			upstreamBodyLength = collapsed.size;
		} else if (isImageGeneration && usedProvider === "tencent") {
			const text = await readBodyWithClientAbort(res.text());
			upstreamBodyLength = text.length;
			json = readTencentImageBody(text);
		} else {
			// res.text() + JSON.parse is what res.json() does, plus the length.
			const text = await readBodyWithClientAbort(res.text());
			upstreamBodyLength = text.length;
			json = JSON.parse(text);
		}
		if (json === null || typeof json !== "object" || Array.isArray(json)) {
			throw new TypeError("Provider response body must be a JSON object");
		}
		if (json.error && !isImageGeneration) {
			const text = JSON.stringify({ error: json.error });
			const status = inferStreamingErrorStatusCode(json.error, text);
			const type = getFinishReasonFromError(status, text);
			if (
				type === "content_filter" ||
				json.error.code === "content_filter" ||
				json.error.type === "content_filter"
			) {
				responseFormatProvider = "openai";
				json = {
					id: json.id ?? `chatcmpl-${Date.now()}`,
					object: "chat.completion",
					created: Math.floor(Date.now() / 1000),
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: null },
							finish_reason: "content_filter",
						},
					],
					usage: json.usage ?? {
						prompt_tokens: 0,
						completion_tokens: 0,
						total_tokens: 0,
					},
				};
			} else {
				envelopeFailure = { type, text };
				throw new TypeError(
					"Provider returned an error instead of a completion",
				);
			}
		}
	} catch (bodyError) {
		// Re-throw non-Error values (mirrors the fetch catch above).
		if (!(bodyError instanceof Error)) {
			throw bodyError;
		}
		// A client disconnect aborts the in-flight body read; record it as a
		// canceled request (same log shape as the fetch-cancellation path)
		// instead of misreporting it as an upstream failure or a bare 499.
		if (clientDisconnected()) {
			// The post-loop success append already recorded this provider as a
			// succeeded routing attempt. Drop it before logging the cancellation
			// so a client disconnect isn't counted as a provider success in the
			// routing trace (matching the fetch-cancellation path, which records
			// no succeeded attempt). A cancel is not a provider failure, so the
			// attempt is removed rather than flipped to failed.
			for (let i = routingAttempts.length - 1; i >= 0; i--) {
				if (
					routingAttempts[i].provider === usedProvider &&
					routingAttempts[i].succeeded
				) {
					routingAttempts.splice(i, 1);
					break;
				}
			}
			if (routingMetadata) {
				routingMetadata = {
					...routingMetadata,
					routing: routingAttempts,
				};
			}
			return await respondCanceled();
		}
		// Both a read timeout and a mid-body socket failure (e.g. undici
		// "terminated: other side closed" / ECONNRESET) surface here: the
		// upstream already returned response headers but then failed while we
		// read the body. Treat them all as upstream errors instead of letting
		// them bubble to the global handler as an unhandled 500.
		{
			const isTimeoutBody = isTimeoutError(bodyError);
			const failureReason = envelopeFailure?.type ?? "upstream_error";
			const errorMessage = bodyError.message;
			const bodyReadCause = extractErrorCause(bodyError);
			logger.warn(
				isTimeoutBody
					? "Timeout reading response body"
					: "Error reading response body",
				{
					error: errorMessage,
					usedProvider,
					usedInternalModel,
					initialRequestedModel,
					cause: bodyReadCause,
					unifiedFinishReason: getUnifiedFinishReason(
						failureReason,
						usedProvider,
					),
				},
			);

			const bodyErrorType = isTimeoutBody ? "upstream_timeout" : failureReason;
			routingAttempts.pop();
			recordFailedAttempt(
				routingAttempts,
				usedProvider,
				res.status,
				bodyErrorType,
				false,
			);
			const bodyTimeoutPluginIds = plugins?.map((p) => p.id) ?? [];
			const baseLogEntry = createLogEntry(
				requestId,
				project,
				apiKey,
				providerKey?.id,
				usedModelFormatted!,
				usedModelMapping,
				usedProvider,
				initialRequestedModel,
				requestedProvider,
				messages,
				temperature,
				max_tokens,
				top_p,
				frequency_penalty,
				presence_penalty,
				reasoning_effort,
				reasoning_max_tokens,
				effort,
				response_format,
				tools,
				tool_choice,
				source,
				customHeaders,
				debugMode,
				userAgent,
				image_config,
				routingMetadata,
				rawBody,
				null,
				requestBody,
				null,
				bodyTimeoutPluginIds,
				undefined,
			);

			await insertLogEntry({
				...baseLogEntry,
				id: finalLogId,
				providerKeyId: trackedKeyHealthId ?? null,
				duration: Date.now() - perAttemptStartTime,
				timeToFirstToken: null,
				timeToFirstReasoningToken: null,
				responseSize: 0,
				content: null,
				reasoningContent: null,
				finishReason: failureReason,
				promptTokens: null,
				completionTokens: null,
				totalTokens: null,
				reasoningTokens: null,
				cachedTokens: null,
				hasError: true,
				streamed: false,
				canceled: false,
				errorDetails: {
					statusCode: res.status,
					statusText: isTimeoutBody ? "TimeoutError" : bodyError.name,
					responseText: envelopeFailure?.text ?? errorMessage,
					cause: bodyReadCause,
				},
				cachedInputCost: null,
				requestCost: null,
				webSearchCost: null,
				imageInputTokens: null,
				imageOutputTokens: null,
				imageInputCost: null,
				imageOutputCost: null,
				estimatedCost: false,
				discount: null,
				dataStorageCost: "0",
				cached: false,
				toolResults: null,
			});

			return c.json(
				{
					error: {
						message: clientFacingUpstreamFailureMessage(
							usedProvider,
							isTimeoutBody
								? "Upstream provider timeout"
								: "Failed to read response from provider",
							errorMessage,
							currentCredentialSource(),
						),
						type: bodyErrorType,
						param: null,
						code: isTimeoutBody ? "timeout" : "fetch_failed",
						requestedProvider,
						usedProvider,
						requestedModel: initialRequestedModel,
						usedInternalModel,
						...(failureReason !== "client_error" && reroutedPinError()),
					},
				},
				isTimeoutBody ? 504 : failureReason === "client_error" ? 400 : 502,
			);
		}
	} finally {
		c.req.raw.signal.removeEventListener("abort", onAbort);
	}
	const duration = Date.now() - perAttemptStartTime;
	if (process.env.NODE_ENV !== "production" && retentionLevel === "retain") {
		logger.debug("API response", { response: json });
	}
	// Track response size - prefer Content-Length header to avoid expensive stringify on large responses
	const contentLengthHeader = res.headers.get("Content-Length");
	let responseSize = contentLengthHeader
		? parseInt(contentLengthHeader, 10)
		: 0;

	logVertexTrafficType(
		usedProvider,
		getForwardedServiceTier(
			usedInternalModel,
			usedProvider,
			usedRegion,
			service_tier,
			configIndex,
			envVariant,
		),
		json,
	);
	if (
		usedProvider === "openai" ||
		usedProvider === "azure" ||
		usedProvider === "aws-bedrock"
	) {
		const served = resolveOpenAIServiceTier(json);
		if (served !== undefined) {
			servedServiceTier = served;
		}
	}
	{
		const served = resolveServedServiceTier({
			trafficType: json?.usageMetadata?.trafficType,
			serviceTierBody: json?.usageMetadata?.serviceTier,
		});
		if (served) {
			servedServiceTier = served;
		}
	}

	// Extract content and token usage based on provider
	const parsedResponse = parseProviderResponse(
		responseFormatProvider,
		usedInternalModel,
		json,
		messages,
		supportsReasoning,
		splitTaggedReasoning,
		// A declared format leaves the count to response evidence below.
		!!webSearchTool && !usedWebSearchFormat(),
		!!webSearchTool?.forced && !usedWebSearchFormat(),
		{
			cacheThoughtSignatures: !zeroDataRetentionEnabled,
			// DeepSeek omits server_tool_use when nothing billable ran.
			serverToolUseAlwaysReported: usedProvider === "deepseek",
			thinkingProvider: thinkingProvider(),
			jsonOutputRequested:
				response_format?.type === "json_object" ||
				response_format?.type === "json_schema",
		},
	);
	let { content, totalTokens, webSearchCount } = parsedResponse;
	const {
		refusal,
		reasoningContent,
		finishReason,
		promptTokens,
		completionTokens,
		reasoningTokens,
		cachedTokens,
		cacheCreationTokens,
		cacheCreation5mTokens,
		cacheCreation1hTokens,
		imageInputTokens,
		audioInputTokens,
		cachedAudioInputTokens,
		toolResults,
		images,
		annotations: parsedAnnotations,
		searchResults,
	} = parsedResponse;
	const annotations = internalWebSearch?.search.results.length
		? [
				...webSearchAnnotations(internalWebSearch.search),
				...(parsedAnnotations ?? []),
			]
		: parsedAnnotations;
	if (webSearchTool && usedWebSearchFormat()) {
		const reported = Math.max(
			webSearchCount ?? 0,
			reportedWebSearchCount(json),
		);
		webSearchCount =
			reported > 0
				? reported
				: promptTokensShowSearchContext(promptTokens, requestBody)
					? 1
					: null;
	}

	const responseHealingEnabled = plugins?.some(
		(p) => p.id === "response-healing",
	);
	// Note: this groups both JSON modes for healing; the two-tier
	// capability gate (json_object -> jsonOutput, json_schema ->
	// jsonOutputSchema) is enforced upstream at validation/routing.
	const isJsonResponseFormat =
		response_format?.type === "json_object" ||
		response_format?.type === "json_schema";

	// Track plugin results for logging
	const pluginResults: {
		responseHealing?: {
			healed: boolean;
			healingMethod?: string;
		};
	} = {};

	const shouldHealNonStreaming =
		isJsonResponseFormat &&
		(responseHealingEnabled === true ||
			(isAnthropicMessagesProvider(transportProvider) &&
				response_format?.type === "json_object") ||
			(usesAwsBedrockConverse() && response_format?.type === "json_object") ||
			usedProvider === "novita" ||
			splitTaggedReasoning ||
			// Mappings flagged for JSON healing emit malformed JSON-mode output in
			// non-streaming responses too (e.g. AI Studio's gemini-3.5-flash
			// appends a stray closing brace), so honor the flag here as well.
			healStreamingJsonOutput);

	if (shouldHealNonStreaming && content) {
		const healingResult = healJsonResponse(content);
		pluginResults.responseHealing = {
			healed: healingResult.healed,
			healingMethod: healingResult.healingMethod,
		};
		if (healingResult.healed) {
			logger.debug("Response healing applied", {
				method: healingResult.healingMethod,
				originalLength: healingResult.originalContent.length,
				healedLength: healingResult.content.length,
			});
			content = healingResult.content;
		}
	}

	// Enhanced logging for Google models to debug missing responses
	if (isGoogleCompatibleProvider(transportProvider)) {
		logger.debug("Google model response parsed", {
			usedProvider,
			usedInternalModel,
			hasContent: !!content,
			contentLength: content?.length ?? 0,
			finishReason,
			promptTokens,
			completionTokens,
			reasoningTokens,
			hasToolResults: !!toolResults,
			toolResultsCount: toolResults?.length ?? 0,
			...(retentionLevel === "retain" && {
				rawCandidates: json.candidates,
			}),
			rawUsageMetadata: json.usageMetadata,
		});
	}

	// Debug: Log images found in response
	logger.debug(
		"Gateway - parseProviderResponse extracted images",
		retentionLevel === "retain"
			? { images }
			: { imageCount: images?.length ?? 0 },
	);
	logger.debug("Gateway - Used provider", { usedProvider });
	logger.debug("Gateway - Used model", { usedInternalModel });

	// Convert external image URLs to base64 data URLs
	// This ensures consistent response format across all providers
	// The conversion function checks if already in data: format and skips if so
	let convertedImages = images;
	if (images && images.length > 0) {
		convertedImages = await convertImagesToBase64(
			images,
			(providerKey?.baseUrl ?? airsideCustomBaseUrl)
				? MAX_BUFFER_SIZE
				: undefined,
		);
		logger.debug("Gateway - Converted images to base64", {
			provider: usedProvider,
			originalCount: images.length,
			convertedCount: convertedImages.length,
		});
	}

	const imageLimit = mostDeliveredImages(c);
	const forImages = imageLimit !== Infinity;
	// Run the Images endpoint's last attempt before billing, not after it.
	if (forImages) {
		const delivered = [];
		for (const [i, image] of convertedImages.entries()) {
			const { url } = image.image_url;
			const source = images[i].image_url.url;
			if (
				source.startsWith("data:") ||
				(url.startsWith("data:") && !url.endsWith(";base64,"))
			) {
				delivered.push(image);
				continue;
			}
			const result = await processImageUrl(source).catch(() => null);
			if (result?.data) {
				const link = `data:${result.mimeType};base64,${result.data}`;
				delivered.push({ ...image, image_url: { url: link } });
			}
		}
		convertedImages = delivered;
	}
	const failedDownloads = images.length - convertedImages.length;
	const noneDelivered = failedDownloads > 0 && !convertedImages.length;

	// Generated images are screened like inputs before they are returned. A
	// blocked or unscreenable image is withheld; the generation is still billed.
	let generatedImagesWithheld = false;
	// Billing counts what the provider generated, withheld or not, but no image
	// that the images endpoints drop because it was not asked for.
	const returnedImageCount = convertedImages?.length ?? 0;
	const generatedImageCount = Math.min(returnedImageCount, imageLimit);
	if (generatedImageCount < returnedImageCount) {
		logger.warn("Provider returned more images than requested", {
			usedProvider,
			usedModel: usedInternalModel,
			returnedImages: returnedImageCount,
			deliveredImages: generatedImageCount,
		});
	}
	if (convertedImages && convertedImages.length > 0) {
		recordImageHashes({
			messages: [{ role: "assistant", content: convertedImages }],
			direction: "output",
			endpoint: "chat",
			settings: outputImageSafetySettings ?? imageSafetySettings,
			organization,
			context: contentFilterContext,
			zeroDataRetention: zeroDataRetentionEnabled,
		});
		const outputScan = startImageSafetyScan({
			messages: [{ role: "assistant", content: convertedImages }],
			direction: "output",
			preserveMessages: [
				...(messages as BaseMessage[]),
				{ role: "assistant", content: convertedImages },
			],
			settings:
				outputImageSafetySettings ??
				imageSafetySettings ??
				(await getContentFilterSettings()),
			organization,
			context: contentFilterContext,
			origin: {
				endpoint: "chat",
				model: usedInternalModel,
				zeroDataRetention: zeroDataRetentionEnabled,
			},
			provider: usedProvider,
			signal: c.req.raw.signal,
		});
		outputImageScan = outputScan;
		const outputSafety = outputScan?.blocking ? await outputScan.outcome : null;
		if (
			outputSafety?.action === "blocked" ||
			outputSafety?.action === "failed_closed"
		) {
			generatedImagesWithheld = true;
			convertedImages = [];
			content =
				outputSafety.action === "blocked"
					? GATEWAY_CHILD_SAFETY_CONTENT_FILTER_MESSAGE
					: "The generated image could not be screened and was withheld. Please retry shortly.";
		}
	}

	// Estimate tokens if not provided by the API
	const estimatedTokens = estimateTokens(
		transportProvider,
		messages,
		withRefusal(content, refusal),
		promptTokens,
		completionTokens,
	);
	let calculatedPromptTokens = estimatedTokens.calculatedPromptTokens;
	let { calculatedCompletionTokens } = estimatedTokens;
	let { imageOutputTokens } = parsedResponse;
	if (failedDownloads && getUsedProviderMapping()?.imageOutputPrice) {
		const details =
			json.usage?.completion_tokens_details ??
			json.usage?.output_tokens_details;
		const other =
			(reasoningTokens ?? details?.reasoning_tokens ?? 0) +
			(details?.text_tokens ?? 0);
		const tokens =
			imageOutputTokens ??
			details?.image_tokens ??
			Math.max(0, (completionTokens ?? 0) - other);
		providerTokens =
			Number(totalTokens) ||
			(calculatedPromptTokens ?? 0) + (calculatedCompletionTokens ?? 0);
		const lost = Math.floor((tokens * failedDownloads) / images.length);
		imageOutputTokens = tokens - lost;
		calculatedCompletionTokens &&= Math.max(
			0,
			calculatedCompletionTokens - lost,
		);
		totalTokens &&= Math.max(0, totalTokens - lost);
	}

	// Approximate reasoning tokens when the provider returned reasoning content
	// but no count (e.g. AWS Bedrock). Display/logging only — never fed into
	// calculateCosts below, which uses the inclusive completion token count.
	const calculatedReasoningTokens = resolveReasoningTokens(
		reasoningTokens,
		reasoningContent,
	);
	// Alibaba's per-image models bill by the served resolution tier, which
	// DashScope reports in usage.output_image_type (e.g. "qima_output_2k").
	// Bill on that tier rather than the requested size: the model auto-picks
	// the final resolution when no size is given, and perImagePrice keys on
	// tier names ("1K"/"2K"), not on pixel-dimension size strings.
	const alibabaServedImageTier =
		usedProvider === "alibaba" &&
		typeof json?.usage?.output_image_type === "string"
			? json.usage.output_image_type.match(/_(\d+k)$/i)?.[1]?.toUpperCase()
			: undefined;
	const costs = await calculateCosts(
		usedInternalModel,
		usedProvider,
		usedRegion ?? null,
		calculatedPromptTokens,
		calculatedCompletionTokens,
		cachedTokens,
		{
			prompt: messages.map((m) => messageContentToString(m.content)).join("\n"),
			completion: withRefusal(content, refusal),
			toolResults: toolResults,
		},
		reasoningTokens,
		generatedImageCount,
		alibabaServedImageTier ?? image_config?.image_size,
		inputImageCountFor(usedInternalModel),
		webSearchCount,
		project.organizationId,
		image_config?.image_quality,
		imageInputTokens,
		imageOutputTokens,
		{
			cacheWriteTokens: cacheCreationTokens,
			cacheWrite1hTokens: cacheCreation1hTokens,
			audioInputTokens,
			cachedAudioInputTokens,
			explicitCacheUsed,
			servedServiceTier,
			customPricing: customPricingMapping,
			svgAuthorUsage: parsedResponse.svgAuthorUsage,
		},
		finishReason === "content_filter",
	);

	// Anthropic-family refusal that produced no output is not billed (per
	// Anthropic's policy: a refusal before any generated output is informational
	// only). A refusal that already produced content is billed normally. This is
	// applied before transformResponseToOpenai so the cost echoed back to the
	// client also reflects the zeroed charge.
	if (
		isRefusalFinishReason(finishReason, transportProvider) &&
		!hasMeaningfulAssistantOutput({
			completionTokens: calculatedCompletionTokens,
			reasoningTokens: calculatedReasoningTokens,
			content,
			refusal,
			toolResults,
			images: convertedImages,
		})
	) {
		zeroInferenceCosts(costs);
	}

	const hasEmptyNonStreamingResponse = isEmptyCompletion(
		transportProvider,
		finishReason,
		{
			completionTokens: calculatedCompletionTokens,
			reasoningTokens: calculatedReasoningTokens,
			content,
			refusal,
			reasoningContent,
			toolResults,
			images: convertedImages,
		},
	);
	// A withheld image is no completed response, so it never pins a fallback.
	const loggedFinishReason = hasEmptyNonStreamingResponse
		? "upstream_error"
		: generatedImagesWithheld
			? "content_filter"
			: finishReason;
	// The client gets the canonical value; the log row keeps the provider's raw
	// `model_length`/`sensitive` unless an override above replaced it.
	const storedFinishReason =
		hasEmptyNonStreamingResponse || generatedImagesWithheld
			? loggedFinishReason
			: finishReasonForLog(finishReason, parsedResponse.rawFinishReason);
	const unifiedFinishReason = getUnifiedFinishReason(
		loggedFinishReason,
		transportProvider,
	);
	const failedResponse =
		unifiedFinishReason === "upstream_error" ||
		unifiedFinishReason === "gateway_error";
	if (failedResponse) {
		routingAttempts.pop();
		recordFailedAttempt(
			routingAttempts,
			usedProvider,
			res.status,
			unifiedFinishReason,
			false,
		);
	}
	if (failedResponse || noneDelivered) {
		zeroInferenceCosts(costs);
	}
	costs.dataStorageCost = toDataStorageCostNumber(
		costs.promptTokens ?? calculatedPromptTokens,
		cachedTokens,
		costs.completionTokens ?? calculatedCompletionTokens,
		calculatedReasoningTokens,
		noneDelivered ? "none" : retentionLevel,
	);

	// Use costs.promptTokens as canonical value (includes image input
	// tokens for providers that exclude them from upstream usage)
	if (costs.promptTokens !== null && costs.promptTokens !== undefined) {
		const promptDelta =
			(costs.promptTokens ?? 0) - (calculatedPromptTokens ?? 0);
		if (promptDelta > 0) {
			calculatedPromptTokens = costs.promptTokens;
			totalTokens = (
				(calculatedPromptTokens ?? 0) + (calculatedCompletionTokens ?? 0)
			).toString();
		}
	}

	// OpenAI echoes the served tier in its response payload; providers that
	// report no tier of their own (Fireworks) echo the tier the gateway
	// resolved so clients still see what the request actually ran at.
	const echoedServiceTier =
		usedProvider === "openai"
			? readServiceTierValue(json)
			: (assumeServedServiceTier(usedProvider, servedServiceTier, true) ??
				undefined);

	// Transform response to OpenAI format for non-OpenAI providers
	// Include costs in response for all users
	const shouldIncludeCosts = true;
	let transformedResponse = transformResponseToOpenai(
		usedProvider,
		usedInternalModel,
		json,
		content,
		reasoningContent,
		parsedResponse.firstChoiceFinishReason,
		costs.promptTokens ?? calculatedPromptTokens,
		costs.completionTokens ?? calculatedCompletionTokens,
		(costs.promptTokens ?? calculatedPromptTokens ?? 0) +
			(costs.completionTokens ?? calculatedCompletionTokens ?? 0),
		calculatedReasoningTokens,
		cachedTokens,
		toolResults,
		convertedImages,
		modelInput,
		requestedProvider ?? null,
		usedInternalModel,
		shouldIncludeCosts
			? {
					inputCost: costs.inputCost,
					outputCost: costs.outputCost,
					cachedInputCost: costs.cachedInputCost,
					cacheWriteInputCost: costs.cacheWriteInputCost,
					requestCost: costs.requestCost,
					webSearchCost: costs.webSearchCost,
					contentFilterCost: costs.contentFilterCost,
					imageInputCost: costs.imageInputCost,
					imageOutputCost: costs.imageOutputCost,
					audioInputCost: costs.audioInputCost,
					totalCost: costs.totalCost,
					dataStorageCost: costs.dataStorageCost,
				}
			: null,
		false, // showUpgradeMessage
		annotations,
		routingAttempts.length > 0 ? routingAttempts : null,
		requestId,
		usedRegion,
		cacheCreationTokens,
		imageInputTokens ?? costs.imageInputTokens,
		imageOutputTokens,
		cacheCreation5mTokens,
		cacheCreation1hTokens,
		audioInputTokens,
		echoedServiceTier,
		{ cacheThoughtSignatures: !zeroDataRetentionEnabled, refusal },
		transportProvider,
		searchResults,
	);
	if (generatedImagesWithheld && transformedResponse.choices?.[0]) {
		// Some providers' replies pass through with their own image field.
		const choice = transformedResponse.choices[0];
		choice.finish_reason = "content_filter";
		if (choice.message) {
			delete choice.message.images;
			choice.message.content = content;
		}
	}
	// Attach opaque reasoning payloads (e.g. OpenAI encrypted reasoning) to the
	// assistant message so clients can replay them on later turns to preserve
	// reasoning across calls without stored responses.
	if (
		parsedResponse.reasoningDetails &&
		parsedResponse.reasoningDetails.length > 0 &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.reasoning_details =
			parsedResponse.reasoningDetails;
	}
	if (usedProviderEncryptsReasoning()) {
		await rememberReasoningCredential(
			project.organizationId,
			transformedResponse.choices?.[0]?.message,
			currentReasoningCredential(),
		);
	}
	// Surface the OpenAI Responses assistant-message phase so stateless clients
	// can replay it as part of complete conversation history.
	if (
		parsedResponse.messagePhase &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.phase = parsedResponse.messagePhase;
	}
	// Mark pre-tool commentary (message item before the first function_call in
	// the provider's output) so the Responses converter can rebuild the
	// original item order.
	if (
		parsedResponse.messageBeforeToolCalls === true &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.content_before_tool_calls = true;
	}
	// Mark a refusal the model sent ahead of its text, so the Responses and
	// Messages layers keep that order.
	if (
		parsedResponse.refusalBeforeContent &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.refusal_before_content = true;
	}
	// Surface separate phased assistant message items (e.g. commentary and
	// final_answer) so the Responses layer can rebuild every original item.
	if (
		parsedResponse.messageItems &&
		parsedResponse.messageItems.length > 0 &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.message_items =
			parsedResponse.messageItems;
	}
	// Surface Anthropic's server tool blocks so the client can replay them on
	// the next turn — that is what lets Claude reuse an already discovered tool
	// or see earlier search results. Chat completions clients get the tool
	// search pair only; web search results reach them as annotations.
	const visibleNativeBlocks =
		apiOrigin === "messages"
			? parsedResponse.anthropicNativeBlocks
			: parsedResponse.anthropicNativeBlocks?.filter(isToolSearchBlock);
	if (
		visibleNativeBlocks &&
		visibleNativeBlocks.length > 0 &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.anthropic_native_blocks =
			visibleNativeBlocks;
	}
	// The Anthropic content array as sent, for turns lowering loses detail of
	// (server tool blocks, citations). /v1/messages returns it unchanged; chat
	// completions clients have `content` and `annotations` instead.
	if (
		apiOrigin === "messages" &&
		parsedResponse.anthropicContent &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.anthropic_content =
			parsedResponse.anthropicContent;
	}
	// Anthropic's server-side safeguard verdicts (Claude Code auto mode). The
	// /v1/messages layer hands them back as `safeguard_results`.
	if (
		parsedResponse.anthropicSafeguardResults !== null &&
		transformedResponse.choices?.[0]?.message
	) {
		transformedResponse.choices[0].message.anthropic_safeguard_results =
			parsedResponse.anthropicSafeguardResults;
	}
	// Surface the effective reasoning context the provider applied so the
	// Responses layer reports the served mode rather than echoing the request.
	if (parsedResponse.reasoningContext) {
		(transformedResponse as Record<string, unknown>).reasoning_context =
			parsedResponse.reasoningContext;
	}
	const transformedMetadata =
		transformedResponse.metadata &&
		typeof transformedResponse.metadata === "object"
			? transformedResponse.metadata
			: {};
	transformedResponse.metadata = {
		...transformedMetadata,
		...buildFinalResponseMetadata(costs.discount ?? null),
	};
	transformedResponse = hideProviderErrorFields(transformedResponse, {
		provider: usedProvider,
		credentialSource: currentCredentialSource(),
		request: rawBody,
	});

	// Extract plugin IDs for logging
	const pluginIds = plugins?.map((p) => p.id) ?? [];

	const baseLogEntry = createLogEntry(
		requestId,
		project,
		apiKey,
		providerKey?.id,
		usedModelFormatted,
		usedModelMapping,
		usedProvider,
		initialRequestedModel,
		requestedProvider,
		messages,
		temperature,
		max_tokens,
		top_p,
		frequency_penalty,
		presence_penalty,
		reasoning_effort,
		reasoning_max_tokens,
		effort,
		response_format,
		tools,
		tool_choice,
		source,
		customHeaders,
		debugMode,
		userAgent,
		image_config,
		routingMetadata,
		rawBody,
		transformedResponse, // Our formatted response that we return to user
		requestBody, // The request sent to the provider
		json, // Raw upstream response from provider
		pluginIds,
		Object.keys(pluginResults).length > 0 ? pluginResults : undefined,
	);

	if (hasEmptyNonStreamingResponse) {
		logger.debug("Empty non-streaming response detected", {
			finishReason,
			usedProvider,
			usedInternalModel,
			calculatedCompletionTokens,
			contentLength: content?.length ?? 0,
			toolResultsLength: toolResults?.length ?? 0,
			imageCount: convertedImages?.length ?? 0,
		});
	}

	// Without Content-Length, fall back to the body length read above.
	if (!responseSize) {
		responseSize = upstreamBodyLength;
	}

	// For image generation, store the base64 data URLs in content
	// so the activity detail page can render the images
	const base64Images =
		convertedImages?.filter((img) => img.image_url.url.startsWith("data:")) ??
		[];
	const logContent =
		base64Images.length > 0
			? base64Images.map((img) => img.image_url.url).join("\n")
			: withRefusal(content, refusal) || null;

	await pinSuccessfulFallback({
		failedProviders: failedProviderIds,
		finishReason: loggedFinishReason,
		hasError: failedResponse,
	});

	await insertLogEntry({
		...baseLogEntry,
		providerKeyId: trackedKeyHealthId ?? null,
		id: finalLogId,
		duration,
		timeToFirstToken: null, // Not applicable for non-streaming requests
		timeToFirstReasoningToken: null, // Not applicable for non-streaming requests
		responseSize,
		content: logContent,
		reasoningContent: reasoningContent,
		finishReason: storedFinishReason,
		unifiedFinishReason,
		promptTokens: calculatedPromptTokens?.toString() ?? null,
		completionTokens: calculatedCompletionTokens?.toString() ?? null,
		totalTokens:
			totalTokens ??
			(
				(calculatedPromptTokens ?? 0) + (calculatedCompletionTokens ?? 0)
			).toString(),
		reasoningTokens: calculatedReasoningTokens?.toString() ?? null,
		cachedTokens: cachedTokens?.toString() ?? null,
		cacheWriteTokens: cacheCreationTokens?.toString() ?? null,
		cacheWrite5mTokens: cacheCreation5mTokens?.toString() ?? null,
		cacheWrite1hTokens: cacheCreation1hTokens?.toString() ?? null,
		hasError: failedResponse,
		streamed: false,
		canceled: false,
		errorDetails: hasEmptyNonStreamingResponse
			? {
					statusCode: 500,
					statusText: "Empty Response",
					responseText:
						"Response finished successfully but returned no content or tool calls",
				}
			: errorFinishReasonDetails(
					finishReason,
					transportProvider,
					res.status,
					parsedResponse.rawFinishReason,
				),
		inputCost: costs.inputCost,
		outputCost: costs.outputCost,
		cachedInputCost: costs.cachedInputCost,
		cacheWriteInputCost: costs.cacheWriteInputCost,
		requestCost: costs.requestCost,
		webSearchCost: costs.webSearchCost,
		contentFilterCost: costs.contentFilterCost ?? null,
		imageInputTokens: costs.imageInputTokens?.toString() ?? null,
		imageOutputTokens: costs.imageOutputTokens?.toString() ?? null,
		imageInputCost: costs.imageInputCost ?? null,
		imageOutputCost: costs.imageOutputCost ?? null,
		audioInputTokens: costs.audioInputTokens?.toString() ?? null,
		audioInputCost: costs.audioInputCost ?? null,
		cost: costs.totalCost,
		estimatedCost: costs.estimatedCost,
		discount: costs.discount,
		pricingTier: costs.pricingTier,
		pricingPeriod: costs.pricingPeriod,
		dataStorageCost: calculateDataStorageCost(
			calculatedPromptTokens,
			cachedTokens,
			calculatedCompletionTokens,
			calculatedReasoningTokens,
			noneDelivered ? "none" : retentionLevel,
		),
		cached: false,
		tools,
		toolResults,
		toolChoice: tool_choice,
	});

	if (promptTokens && !failedResponse && costs.totalCost) {
		rememberReportedPrompt(
			{
				promptTokens,
				cachedTokens: cachedTokens ?? 0,
				cacheWriteTokens: cacheCreationTokens ?? 0,
				cacheWrite1hTokens: cacheCreation1hTokens ?? 0,
			},
			webSearchCount,
		);
	}

	if (!failedResponse) {
		if (envVarName !== undefined) {
			reportKeySuccess(envVarName, configIndex, usedInternalModel);
		}
		if (trackedKeyHealthId) {
			reportTrackedKeySuccess(trackedKeyHealthId, usedInternalModel);
		}
	}

	if (
		cachingEnabled &&
		cacheKey &&
		!stream &&
		!failedResponse &&
		// The caller has to retry a schema failure, so never replay one.
		finishReason !== "schema_enforcement_failed" &&
		!generatedImagesWithheld &&
		!failedDownloads
	) {
		await setCache(
			cacheKey,
			stripRequestScopedMetadataFromOpenAiResponse(transformedResponse),
			cacheDuration,
		);
	}

	// For image generation models with streaming requested, convert to SSE format
	if (fakeStreamingForImageGen) {
		const streamChunks: string[] = [];

		// Create a streaming chunk that mimics OpenAI SSE format
		const deltaChunk = {
			id: transformedResponse.id ?? `chatcmpl-${Date.now()}`,
			object: "chat.completion.chunk",
			created: transformedResponse.created ?? Math.floor(Date.now() / 1000),
			model: transformedResponse.model,
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						content: transformedResponse.choices?.[0]?.message?.content ?? "",
						...(transformedResponse.choices?.[0]?.message?.images && {
							images: transformedResponse.choices[0].message.images,
						}),
					},
					finish_reason: null,
				},
			],
		};
		streamChunks.push(`data: ${JSON.stringify(deltaChunk)}\n\n`);

		// Send finish chunk
		const finishChunk = {
			id: transformedResponse.id ?? `chatcmpl-${Date.now()}`,
			object: "chat.completion.chunk",
			created: transformedResponse.created ?? Math.floor(Date.now() / 1000),
			model: transformedResponse.model,
			choices: [
				{
					index: 0,
					delta: {},
					finish_reason:
						transformedResponse.choices?.[0]?.finish_reason ?? "stop",
				},
			],
			...(transformedResponse.usage && { usage: transformedResponse.usage }),
			...(transformedResponse.metadata && {
				metadata: transformedResponse.metadata,
			}),
		};
		streamChunks.push(`data: ${JSON.stringify(finishChunk)}\n\n`);
		streamChunks.push("data: [DONE]\n\n");

		return new Response(streamChunks.join(""), {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				"X-Request-Id": requestId,
			},
		});
	}

	// A pass-through reply still carries the original URLs. Hand the bytes to Images only.
	const imageMessage = forImages && transformedResponse.choices?.[0]?.message;
	if (imageMessage?.images && json.choices?.[0]?.message?.images) {
		imageMessage.images = convertedImages;
		const details = transformedResponse.usage?.completion_tokens_details;
		if (failedDownloads && details && imageOutputTokens !== null) {
			details.image_tokens = imageOutputTokens;
		}
	}
	const replyBody = isInternalApiOrigin(c)
		? transformedResponse
		: stripRefusalOrderFlag(transformedResponse);
	return captureInProcessJson(c, replyBody) ?? c.json(replyBody);
});
