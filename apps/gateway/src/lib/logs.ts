import { Decimal } from "decimal.js";

import { holdUnbilledCost } from "@llmgateway/actions";
import { publishToQueue, LOG_QUEUE } from "@llmgateway/cache";
import {
	shortenRejectedLog,
	stripRetentionSensitiveLogFields,
	withoutLogPayload,
	UnifiedFinishReason,
	type LogInsertData,
	type QueuedLogData,
	shortid,
} from "@llmgateway/db";
import { recordChatCompletionMetrics } from "@llmgateway/instrumentation";
import { logger } from "@llmgateway/logger";

import { getAirsideRoutingSnapshot } from "./airside-routing-snapshot.js";
import { findProviderKeyRateLimits } from "./cached-queries.js";
import {
	getLogGatewayRegion,
	getLogInferenceLocation,
	isEuGatewayMode,
} from "./eu-mode.js";
import { recordHopLog, recordUnpublishedHopLog } from "./hop-log.js";
import { getCurrentInflightScope } from "./inflight-scope.js";
import { getLogErrorCategory } from "./log-error-category.js";
import { recordProviderKeyUsage } from "./provider-key-rate-limit.js";
import { recordProviderTokenUsage } from "./provider-rate-limit.js";
import { markRequestLogged } from "./request-log-context.js";
import { recordSpend } from "./spend-limit.js";
import { HOLD_TIMEOUT_MS, withTimeout } from "./spend-reservation.js";
import {
	redactErrorDetails,
	shouldRedactProviderError,
} from "./stealth-provider-errors.js";
import { isUpstreamFailure } from "./upstream-finish-reason.js";

import type { InferInsertModel, log } from "@llmgateway/db";

const MAX_FINISH_REASON_LENGTH = 512;

/** The finish reason to store: a custom provider can send any value. */
export function toStoredFinishReason(
	finishReason: unknown,
): string | null | undefined {
	if (finishReason === null || finishReason === undefined) {
		return finishReason;
	}
	const text =
		typeof finishReason === "string"
			? finishReason
			: JSON.stringify(finishReason);
	return text.slice(0, MAX_FINISH_REASON_LENGTH);
}

/**
 * Check if a finish reason is expected to map to UNKNOWN
 * (i.e., it's a known finish reason that intentionally maps to unknown)
 */
export function isExpectedUnknownFinishReason(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	if (!finishReason) {
		return false;
	}
	// Google's "OTHER", "IMAGE_OTHER", "NO_IMAGE" and "MALFORMED_RESPONSE" finish
	// reasons are expected and map to UNKNOWN
	if (
		(provider === "google-ai-studio" ||
			provider === "google-vertex" ||
			provider === "quartz") &&
		(finishReason === "OTHER" ||
			finishReason === "IMAGE_OTHER" ||
			finishReason === "NO_IMAGE" ||
			finishReason === "MALFORMED_RESPONSE")
	) {
		return true;
	}
	return false;
}

/**
 * Maps provider-specific finish reasons to unified finish reasons
 */
export function getUnifiedFinishReason(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
): UnifiedFinishReason {
	if (!finishReason) {
		return UnifiedFinishReason.UNKNOWN;
	}

	if (finishReason === "canceled") {
		return UnifiedFinishReason.CANCELED;
	}

	if (isUpstreamFailure(finishReason)) {
		return UnifiedFinishReason.UPSTREAM_ERROR;
	}
	if (finishReason === "gateway_error") {
		return UnifiedFinishReason.GATEWAY_ERROR;
	}
	if (finishReason === "client_error") {
		return UnifiedFinishReason.CLIENT_ERROR;
	}
	if (finishReason === "llmgateway_content_filter") {
		return UnifiedFinishReason.CONTENT_FILTER;
	}
	// Anthropic-family safety-classifier refusals surface as `stop_reason:
	// "refusal"` across the direct API, Vertex, and Bedrock. Map it uniformly
	// here so providers handled by the default branch below (e.g. aws-bedrock)
	// classify refusals as content filtering rather than UNKNOWN.
	if (finishReason === "refusal") {
		return UnifiedFinishReason.CONTENT_FILTER;
	}
	// Anthropic models stop with `model_context_window_exceeded` when generation
	// hits the model's context window before `max_tokens`. Like `refusal`, it
	// surfaces across the direct API, Vertex, and Bedrock, so map it uniformly
	// here as a length limit.
	if (finishReason === "model_context_window_exceeded") {
		return UnifiedFinishReason.LENGTH_LIMIT;
	}
	// Claude models after 5.5 end a billed 200 this way, possibly with no
	// content, when structured output never matched its schema. Clients see
	// "length", so classify it the same and don't retry it as an empty response.
	if (finishReason === "schema_enforcement_failed") {
		return UnifiedFinishReason.LENGTH_LIMIT;
	}

	switch (provider) {
		case "anthropic":
		case "vertex-anthropic":
		case "azure-anthropic":
			// Cache entries and OpenAI-compatible transports can carry normalized reasons.
			if (finishReason === "stop" || finishReason === "stop_sequence") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "max_tokens" || finishReason === "length") {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (finishReason === "end_turn") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "tool_use" || finishReason === "tool_calls") {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			if (finishReason === "content_filter") {
				return UnifiedFinishReason.CONTENT_FILTER;
			}
			break;
		case "aws-bedrock":
			// Claude on Bedrock's Messages API reports Anthropic's raw stop
			// reasons; Converse and OpenAI-compatible responses are OpenAI-shaped.
			if (finishReason === "end_turn" || finishReason === "stop_sequence") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "max_tokens") {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (finishReason === "tool_use") {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			return getUnifiedFinishReason(finishReason, null);
		case "google-ai-studio":
		case "google-vertex":
		case "quartz":
			// Google finish reasons (original format, not mapped to OpenAI)
			if (finishReason === "STOP" || finishReason === "stop") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "MAX_TOKENS" || finishReason === "length") {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (
				finishReason === "MALFORMED_FUNCTION_CALL" ||
				finishReason === "UNEXPECTED_TOOL_CALL" ||
				finishReason === "tool_calls"
			) {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			if (
				finishReason === "SAFETY" ||
				finishReason === "PROHIBITED_CONTENT" ||
				finishReason === "RECITATION" ||
				finishReason === "BLOCKLIST" ||
				finishReason === "SPII" ||
				finishReason === "LANGUAGE" ||
				finishReason === "IMAGE_SAFETY" ||
				finishReason === "IMAGE_PROHIBITED_CONTENT" ||
				finishReason === "IMAGE_RECITATION" ||
				finishReason === "content_filter" // OpenAI format sometimes returned by Google
			) {
				return UnifiedFinishReason.CONTENT_FILTER;
			}
			// NO_IMAGE and IMAGE_OTHER are not policy blocks, so they belong with
			// OTHER rather than inflating the content_filter counts.
			if (
				finishReason === "OTHER" ||
				finishReason === "IMAGE_OTHER" ||
				finishReason === "NO_IMAGE" ||
				finishReason === "MALFORMED_RESPONSE"
			) {
				return UnifiedFinishReason.UNKNOWN;
			}
			break;
		case "mistral":
			if (finishReason === "stop") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (
				finishReason === "length" ||
				finishReason === "model_length" ||
				finishReason === "incomplete"
			) {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (finishReason === "content_filter") {
				return UnifiedFinishReason.CONTENT_FILTER;
			}
			if (finishReason === "tool_calls") {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			break;
		case "zai":
		case "novita":
			if (finishReason === "stop") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "length" || finishReason === "incomplete") {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (finishReason === "tool_calls") {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			if (finishReason === "sensitive" || finishReason === "content_filter") {
				return UnifiedFinishReason.CONTENT_FILTER;
			}
			break;
		default: // OpenAI format (also used by inference.net and other providers)
			if (finishReason === "stop") {
				return UnifiedFinishReason.COMPLETED;
			}
			if (finishReason === "length" || finishReason === "incomplete") {
				return UnifiedFinishReason.LENGTH_LIMIT;
			}
			if (finishReason === "content_filter") {
				return UnifiedFinishReason.CONTENT_FILTER;
			}
			if (finishReason === "tool_calls") {
				return UnifiedFinishReason.TOOL_CALLS;
			}
			break;
	}

	return UnifiedFinishReason.UNKNOWN;
}

export function isContentFilterFinishReason(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	return (
		getUnifiedFinishReason(finishReason, provider) ===
		UnifiedFinishReason.CONTENT_FILTER
	);
}

/**
 * Whether the finish reason indicates the model stopped because it reached the
 * token limit (e.g. a small `max_tokens`). With a tiny limit (such as
 * `max_tokens: 1`) providers like Google can legitimately return no content at
 * all, so an empty response with this finish reason is expected behavior, not an
 * upstream error.
 */
export function isLengthLimitFinishReason(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	return (
		getUnifiedFinishReason(finishReason, provider) ===
		UnifiedFinishReason.LENGTH_LIMIT
	);
}

/**
 * Whether the finish reason means the provider ended a normal 200 without
 * producing an image. Google's `NO_IMAGE` is an ordinary outcome (the model
 * answered in text or withheld the image), not a policy block and not an
 * upstream error: the response is served as a 200 with prompt tokens billed.
 */
export function isNoImageFinishReason(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	return (
		finishReason === "NO_IMAGE" &&
		(provider === "google-ai-studio" ||
			provider === "google-vertex" ||
			provider === "quartz")
	);
}

/**
 * Map unified finish reason to an error type for metrics (if applicable)
 */
function getErrorTypeFromUnifiedFinishReason(
	unifiedReason: string | null | undefined,
): string | undefined {
	switch (unifiedReason) {
		case UnifiedFinishReason.CLIENT_ERROR:
			return "client_error";
		case UnifiedFinishReason.GATEWAY_ERROR:
			return "gateway_error";
		case UnifiedFinishReason.UPSTREAM_ERROR:
			return "upstream_error";
		case UnifiedFinishReason.CONTENT_FILTER:
			return "content_filter";
		case UnifiedFinishReason.CANCELED:
			return "canceled";
		default:
			return undefined;
	}
}

/**
 * Calculate data storage cost based on token usage
 * $0.01 per 1M tokens (total tokens = input + output)
 * promptTokens is the canonical total input count and already includes cached
 * input tokens for providers that report them separately. completionTokens is
 * the canonical total output count and already includes reasoning tokens.
 * Returns "0" if retention level is "none" since no data is stored
 */
export function calculateDataStorageCost(
	promptTokens: number | string | null | undefined,
	cachedTokens: number | string | null | undefined,
	completionTokens: number | string | null | undefined,
	reasoningTokens: number | string | null | undefined,
	retentionLevel?: "retain" | "none" | null,
): string {
	// No storage cost when data retention is disabled
	if (retentionLevel === "none") {
		return "0";
	}

	const prompt = Number(promptTokens) || 0;
	const completion = Number(completionTokens) || 0;

	// $0.01 per 1M tokens
	return new Decimal(prompt)
		.plus(completion)
		.div(1_000_000)
		.mul("0.01")
		.toFixed();
}

/**
 * Insert a log entry into the database.
 * This function is extracted to prepare for future implementation using a message queue.
 */

export type LogData = InferInsertModel<typeof log>;

const ERROR_FINISH_REASONS = new Set<string | null | undefined>([
	UnifiedFinishReason.CLIENT_ERROR,
	UnifiedFinishReason.GATEWAY_ERROR,
	UnifiedFinishReason.UPSTREAM_ERROR,
]);

/**
 * Error details for a response the upstream accepted (e.g. HTTP 200) but ended
 * with an error finish reason such as `abort`, which carries no error body.
 * Null when `finishReason` is not an error. `rawFinishReason` is the provider's
 * value before canonicalization (e.g. `abort` rather than `upstream_error`).
 */
export function errorFinishReasonDetails(
	finishReason: string | null | undefined,
	provider: string | null | undefined,
	statusCode: number,
	rawFinishReason: string | null | undefined = finishReason,
): LogInsertData["errorDetails"] {
	if (
		!finishReason ||
		!ERROR_FINISH_REASONS.has(getUnifiedFinishReason(finishReason, provider))
	) {
		return null;
	}
	const reason = rawFinishReason ?? finishReason;
	return {
		statusCode,
		statusText: `finish_reason: ${reason}`,
		responseText: `The provider answered ${statusCode} but ended the response early with finish_reason "${reason}".`,
	};
}

function toDecimalOrZero(value: number | string | null | undefined): Decimal {
	return new Decimal(Number(value ?? 0) || 0);
}

/**
 * The portion of a log's cost that actually drains `organization.credits`, which
 * is what the per-org spend caps are meant to bound. Mirrors the worker's debit
 * rules in `batchProcessLogs`, except for wallet shortfalls — blended `log.cost`
 * would overstate it:
 *
 * - end-user wallet rows debit `wallet.balance` for inference, so only their
 *   data-storage cost counts here. The part a wallet cannot cover is known only
 *   when the worker bills the row, which counts it then (`settleWalletSpend`);
 * - BYOK (`usedMode: "api-keys"`) rows pay the provider directly, so again only
 *   data storage hits the org;
 * - cached rows are not charged for inference;
 * - credits rows are charged `billingCost ?? cost`, plus data storage.
 *
 * Keeping this aligned with the worker is what stops BYOK or wallet traffic from
 * filling a cap it can never be blocked by.
 */
export function organizationBilledCost(logData: LogInsertData): number {
	const storage = toDecimalOrZero(logData.dataStorageCost);

	const chargesOrgForInference =
		!logData.endCustomerWalletId &&
		logData.usedMode === "credits" &&
		!logData.cached;

	if (!chargesOrgForInference) {
		return storage.toNumber();
	}

	return toDecimalOrZero(logData.billingCost ?? logData.cost)
		.plus(storage)
		.toNumber();
}

/**
 * Until the worker bills a wallet's row, its cost stays held, if the request
 * held any (see spend-reservation.ts). Mirrors the worker's wallet debit. Once
 * Redis has confirmed a row, a second call for it changes nothing; until then
 * it tries again.
 */
export async function holdWalletCost(
	logData: LogInsertData,
	logId: string,
): Promise<void> {
	const hold = getCurrentInflightScope()?.spendHold;
	const walletId = logData.endCustomerWalletId;
	if (
		!walletId ||
		hold?.wallet?.walletId !== walletId ||
		!hold.judged ||
		hold.heldLogIds.has(logId) ||
		logData.cached
	) {
		return;
	}
	const cost = toDecimalOrZero(logData.billingCost ?? logData.cost).toNumber();
	if (
		cost > 0 &&
		(await holdUnbilledCost(hold.wallet, logId, cost, hold.field))
	) {
		hold.heldLogIds.add(logId);
	}
}

/**
 * `holdWalletCost` for a row that is written after the response, when the hold
 * of the request has ended. The response waits for it, but not for a Redis that
 * does not answer.
 */
export async function holdWalletCostEarly(
	logData: LogInsertData,
	logId: string,
): Promise<void> {
	try {
		await withTimeout(
			holdWalletCost(logData, logId),
			HOLD_TIMEOUT_MS,
			"early cost",
		);
	} catch (error) {
		logger.warn("Wallet cost not held before the response", {
			organizationId: logData.organizationId,
			reason: String(error),
		});
	}
}

/**
 * Catalogue model id of a `usedModel` value (`provider/model[:region]`; model
 * ids may contain slashes). Mirrors `rootModelIdSql`.
 */
export function rootModelIdFromUsedModel(usedModel: string): string {
	const slash = usedModel.indexOf("/");
	const withoutProvider = slash === -1 ? usedModel : usedModel.slice(slash + 1);
	return withoutProvider.split(":")[0];
}

export async function recordProviderKeyUsageById(
	id: string,
	tokens: number,
	model?: string,
) {
	try {
		const limits = await findProviderKeyRateLimits(id);
		if (limits) {
			await recordProviderKeyUsage(limits, tokens, model);
		}
	} catch (error) {
		logger.error("Error loading provider key rate limits:", error as Error);
	}
}

/**
 * Count a logged request against the token windows of its provider/model caps
 * and against its provider key's own caps. Cached responses never reached the
 * provider, so they count against neither.
 */
async function recordRateLimitUsage(logData: LogInsertData): Promise<void> {
	if (logData.cached) {
		return;
	}
	const tokens =
		Number(logData.totalTokens ?? 0) ||
		Number(logData.promptTokens ?? 0) + Number(logData.completionTokens ?? 0);

	if (logData.usedProvider && logData.usedModel) {
		await recordProviderTokenUsage(
			logData.organizationId,
			logData.usedProvider,
			rootModelIdFromUsedModel(logData.usedModel),
			tokens,
		);
	}

	if (logData.providerKeyId) {
		await recordProviderKeyUsageById(
			logData.providerKeyId,
			tokens,
			logData.usedModel
				? rootModelIdFromUsedModel(logData.usedModel)
				: undefined,
		);
	}
}

/**
 * Inference location of the deployment in `usedModel`
 * (`provider/model[:region]`), or null without a catalogue provider.
 * `api-keys` requests ran on the organization's own key.
 */
export function inferenceLocationOfUsedModel(
	usedProvider: string | null | undefined,
	usedModel: string | null | undefined,
	usedMode: LogInsertData["usedMode"],
): string | null {
	const source = usedMode === "api-keys" ? "byok" : "platform";
	if (!usedProvider || !usedModel?.startsWith(`${usedProvider}/`)) {
		return getLogInferenceLocation(usedProvider, undefined, source);
	}
	const rest = usedModel.slice(usedProvider.length + 1);
	const colon = rest.indexOf(":");
	return getLogInferenceLocation(
		usedProvider,
		colon === -1 ? undefined : rest.slice(colon + 1),
		source,
	);
}

export async function insertLog(
	logData: LogInsertData,
	options?: { retentionLevel?: "retain" | "none" | null },
): Promise<unknown> {
	// Fail closed on retention: unless the organization is explicitly known to
	// retain data, strip the request/response payload fields here — before the
	// row is ever published to the log queue — so large prompts, completions, and
	// tool payloads never travel through Redis. Any omitted, null, or unresolved
	// retention level is treated as non-retaining, since the worker no longer
	// performs a fallback strip and this is the last chance to withhold payloads.
	// EU mode never stores content, whatever the organization's setting.
	const euMode = isEuGatewayMode();
	if (euMode || options?.retentionLevel !== "retain") {
		logData = stripRetentionSensitiveLogFields(logData);
	}
	if (euMode) {
		logData.dataStorageCost = "0";
	}
	logData.gatewayRegion ??= getLogGatewayRegion();
	logData.inferenceLocation ??= inferenceLocationOfUsedModel(
		logData.usedProvider,
		logData.usedModel,
		logData.usedMode,
	);

	// Stealth providers: the raw upstream error may reveal the underlying
	// platform, so it survives only in internalErrorDetails — a column excluded
	// from public API routes and the UI — while the public errorDetails keeps
	// just the upstream status code.
	if (logData.errorDetails && shouldRedactProviderError(logData.usedProvider)) {
		logData.internalErrorDetails = logData.errorDetails;
		logData.errorDetails = redactErrorDetails(logData.errorDetails);
	}
	// EU mode: an upstream error body can echo the prompt, so both error
	// fields keep only the status code.
	if (euMode) {
		if (logData.errorDetails) {
			logData.errorDetails = redactErrorDetails(logData.errorDetails);
		}
		if (logData.internalErrorDetails) {
			logData.internalErrorDetails = redactErrorDetails(
				logData.internalErrorDetails,
			);
		}
	}

	logData.finishReason = toStoredFinishReason(logData.finishReason);
	if (logData.unifiedFinishReason === undefined) {
		if (logData.canceled) {
			logData.unifiedFinishReason = UnifiedFinishReason.CANCELED;
		} else {
			logData.unifiedFinishReason = getUnifiedFinishReason(
				logData.finishReason,
				logData.usedProvider,
			);

			if (
				logData.unifiedFinishReason === UnifiedFinishReason.UNKNOWN &&
				logData.finishReason &&
				!isExpectedUnknownFinishReason(
					logData.finishReason,
					logData.usedProvider,
				)
			) {
				logger.error("Unknown finish reason encountered", {
					requestId: logData.requestId,
					finishReason: logData.finishReason,
					provider: logData.usedProvider,
					model: logData.usedModel,
				});
			}
		}
	}

	// An error finish reason is a failed request even when the upstream
	// answered 200 and failed mid-response (an aborted stream, a socket close).
	if (ERROR_FINISH_REASONS.has(logData.unifiedFinishReason)) {
		logData.hasError = true;
	}
	logData.errorCategory ??= getLogErrorCategory(logData);
	logData = shortenRejectedLog(logData);

	// Record Prometheus metrics for chat completion requests
	const errorType = getErrorTypeFromUnifiedFinishReason(
		logData.unifiedFinishReason,
	);

	recordChatCompletionMetrics({
		model: logData.usedModel || "unknown",
		provider: logData.usedProvider || "unknown",
		finishReason: logData.finishReason ?? null,
		streaming: logData.streamed ?? false,
		// A content filter block never reached the provider: no latency sample.
		durationMs:
			logData.finishReason === "llmgateway_content_filter"
				? undefined
				: logData.duration || 0,
		// Reasoning models stream thinking before any content, so the first
		// reasoning token is the real first-token latency when present.
		ttftMs:
			logData.timeToFirstReasoningToken ??
			logData.timeToFirstToken ??
			undefined,
		inputTokens: logData.promptTokens
			? Number(logData.promptTokens)
			: undefined,
		outputTokens: logData.completionTokens
			? Number(logData.completionTokens)
			: undefined,
		reasoningTokens: logData.reasoningTokens
			? Number(logData.reasoningTokens)
			: undefined,
		cachedTokens: logData.cachedTokens
			? Number(logData.cachedTokens)
			: undefined,
		errorType,
	});

	// Snapshot the used provider's Airside routing settings so margin revenue
	// stays reconstructable after a carrier changes them. SWR-cached, and never
	// allowed to block logging.
	if (logData.usedProvider && logData.providerMarginPercent === undefined) {
		const routingModel = logData.usedModel?.startsWith(
			`${logData.usedProvider}/`,
		)
			? logData.usedModel.slice(logData.usedProvider.length + 1)
			: logData.usedModel;
		Object.assign(
			logData,
			await getAirsideRoutingSnapshot(logData.usedProvider, routingModel),
		);
	}

	// Maintain per-org daily/monthly spend-cap counters. Single DRY chokepoint
	// for every request path; swallows its own Redis errors so logging is never
	// blocked.
	const id = logData.id ?? shortid();
	await Promise.all([
		recordSpend(logData.organizationId, organizationBilledCost(logData)),
		holdWalletCost(logData, id),
	]);
	await recordRateLimitUsage(logData);

	// A stable id makes the worker's insert idempotent: a retried or redelivered
	// message hits ON CONFLICT (id) DO NOTHING instead of billing twice.
	const queued: QueuedLogData = {
		...logData,
		id,
		enqueuedAt: Date.now(),
	};
	try {
		await publishToQueue(LOG_QUEUE, queued, () => withoutLogPayload(queued));
	} catch (error) {
		// The queue may have taken the row before the reply was lost, so a
		// background response treats its hop's billed usage as unknown.
		recordUnpublishedHopLog(queued);
		throw error;
	}
	markRequestLogged(queued.id);
	// Published, so the worker bills it: a background response records its
	// hop's billed usage from this row (see hop-log.ts).
	recordHopLog(queued);
	return 1; // Return 1 to match test expectations
}
