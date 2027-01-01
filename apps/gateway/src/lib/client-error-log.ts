import { createLogEntry } from "@/chat/tools/create-log-entry.js";
import { extractCustomHeaders } from "@/chat/tools/extract-custom-headers.js";
import {
	findApiKeyByToken,
	findOrganizationCachedById,
	findProjectById,
} from "@/lib/cached-queries.js";
import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import { parseApiToken } from "@/lib/extract-api-token.js";
import { insertLog } from "@/lib/logs.js";
import {
	countsAgainstOrgLimits,
	isUncountedRequest,
} from "@/lib/org-rate-limit.js";
import { getOrganizationBlockReason } from "@/lib/organization-access.js";
import { getClientSafetyIdentifierParams } from "@/lib/safety-identifier.js";

import { redisClient } from "@llmgateway/cache";
import { shortid } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { toStorableRow } from "@llmgateway/shared";

import type { ApiOrigin, LogErrorCategory } from "@llmgateway/db";
import type { Context } from "hono";

/**
 * Rate-limited (429) rejections, and rejections the org limiter does not
 * count, are logged for at most this many requests per API key per window.
 * A flooding client would otherwise write a log row, and a billing pass, for
 * every rejected request.
 */
export const RATE_LIMIT_LOG_SAMPLE_SIZE = 10;
const RATE_LIMIT_LOG_WINDOW_SECONDS = 60;

async function withinRateLimitLogSample(apiKeyId: string): Promise<boolean> {
	const key = `client_error_log:429:${apiKeyId}`;
	try {
		const results = await redisClient
			.pipeline()
			.set(key, 0, "EX", RATE_LIMIT_LOG_WINDOW_SECONDS, "NX")
			.incr(key)
			.exec();
		const [error, count] = results?.[1] ?? [];
		if (error) {
			throw error;
		}
		// Fail open: an unsampled rejection is better than a missing one.
		return typeof count !== "number" || count <= RATE_LIMIT_LOG_SAMPLE_SIZE;
	} catch (error) {
		logger.warn("Rate limit log sampling failed", { err: toError(error) });
		return true;
	}
}

interface ClientErrorLogContext {
	apiKey: NonNullable<Awaited<ReturnType<typeof findApiKeyByToken>>>;
	project: NonNullable<Awaited<ReturnType<typeof findProjectById>>>;
	retentionLevel: "retain" | "none";
	organization: Awaited<ReturnType<typeof findOrganizationCachedById>>;
}

interface ClientErrorLogOptions {
	apiOrigin: ApiOrigin;
	message: string;
	cause: string;
	statusCode?: number;
	errorCategory?: LogErrorCategory;
	modelChain?: { finalLogId: string; model: string };
}

interface LogGatewayClientErrorOptions extends ClientErrorLogOptions {
	rawBody: unknown;
}

interface LogRealtimeClientErrorOptions extends ClientErrorLogOptions {
	token: string | undefined;
	clientSafetyIdentifier?: string;
	requestId: string;
	requestedModel: string | undefined;
	source: string | null;
	userAgent: string | undefined;
	customHeaders: Record<string, string>;
}

interface ClientErrorRequest {
	requestId: string;
	requestedModel: string;
	messages: unknown[];
	source: string | undefined;
	customHeaders: Record<string, string>;
	userAgent: string | undefined;
	clientSafetyParams?: ReturnType<typeof getClientSafetyIdentifierParams>;
	/** Passed on without counting against the org's buckets. */
	uncounted?: boolean;
}

async function resolveLogContext(
	token: string | null | undefined,
): Promise<ClientErrorLogContext | null> {
	if (!token) {
		return null;
	}

	const apiKey = await findApiKeyByToken(token);
	// A deleted key, e.g. one revoked with its creator's membership, no longer
	// writes into its former project.
	if (!apiKey || apiKey.status === "deleted") {
		return null;
	}

	const project = await findProjectById(apiKey.projectId);
	if (!project) {
		return null;
	}

	const organization = await findOrganizationCachedById(project.organizationId);

	return {
		apiKey,
		project,
		retentionLevel: getEffectiveRetentionLevel(organization, apiKey),
		organization,
	};
}

function readField(raw: unknown, key: string): unknown {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return undefined;
	}
	return (raw as Record<string, unknown>)[key];
}

function readString(raw: unknown, key: string): string | undefined {
	const value = readField(raw, key);
	return typeof value === "string" ? value : undefined;
}

function readRequestedModel(
	raw: unknown,
	apiOrigin: ApiOrigin,
): string | undefined {
	if (apiOrigin !== "realtime") {
		return readString(raw, "model");
	}
	// POST /v1/realtime/client_secrets nests the model under `session`.
	const session = readField(raw, "session");
	const transcription = readField(
		readField(readField(session, "audio"), "input"),
		"transcription",
	);
	return readString(session, "model") ?? readString(transcription, "model");
}

function readMessages(raw: unknown, apiOrigin: ApiOrigin): unknown[] {
	const value = readField(
		raw,
		apiOrigin === "responses" ? "input" : "messages",
	);
	if (Array.isArray(value)) {
		return value;
	}
	if (apiOrigin === "responses" && typeof value === "string") {
		return [{ role: "user", content: value }];
	}
	return [];
}

async function writeClientErrorLog(
	logContext: ClientErrorLogContext,
	request: ClientErrorRequest,
	options: ClientErrorLogOptions,
): Promise<void> {
	const statusCode = options.statusCode ?? 400;
	const bypassesOrgLimits =
		request.uncounted === true ||
		!countsAgainstOrgLimits(logContext.apiKey, logContext.project);
	if (
		(statusCode === 429 || bypassesOrgLimits) &&
		!(await withinRateLimitLogSample(logContext.apiKey.id))
	) {
		return;
	}
	const organization = logContext.organization;
	const blocked = organization && getOrganizationBlockReason(organization);
	const accountCategory =
		blocked?.status === statusCode && blocked.message === options.message
			? organization?.status === "deleted"
				? "account_disabled"
				: "account_review"
			: undefined;

	await insertLog(
		toStorableRow({
			...createLogEntry({
				requestId: request.requestId,
				project: logContext.project,
				apiKey: logContext.apiKey,
				usedModel: options.modelChain ? "" : request.requestedModel,
				usedProvider: "llmgateway",
				requestedModel: options.modelChain?.model ?? request.requestedModel,
				// insertLog drops them otherwise; do not serialize them before.
				messages:
					logContext.retentionLevel === "retain" ? request.messages : [],
				source: request.source,
				apiOrigin: options.apiOrigin,
				customHeaders: request.customHeaders,
				debugMode: false,
				rawRequest: request.clientSafetyParams,
				userAgent: request.userAgent,
			}),
			...(options.modelChain && { id: options.modelChain.finalLogId }),
			duration: 0,
			timeToFirstToken: null,
			timeToFirstReasoningToken: null,
			responseSize: options.message.length,
			content: null,
			reasoningContent: null,
			finishReason: "client_error",
			promptTokens: null,
			completionTokens: null,
			totalTokens: null,
			reasoningTokens: null,
			cachedTokens: null,
			cacheWriteTokens: null,
			hasError: true,
			errorCategory: options.errorCategory ?? accountCategory,
			streamed: false,
			canceled: false,
			errorDetails: {
				statusCode,
				statusText: statusCode === 400 ? "Bad Request" : "Request Rejected",
				responseText: options.message,
				cause: options.cause,
			},
			inputCost: 0,
			outputCost: 0,
			cachedInputCost: 0,
			cacheWriteInputCost: 0,
			requestCost: 0,
			webSearchCost: 0,
			contentFilterCost: null,
			imageInputTokens: null,
			imageOutputTokens: null,
			imageInputCost: null,
			imageOutputCost: null,
			audioInputTokens: null,
			audioInputCost: null,
			cost: 0,
			estimatedCost: false,
			discount: null,
			pricingTier: null,
			requestedServiceTier: null,
			usedServiceTier: null,
			dataStorageCost: "0",
			cached: false,
			tools: null,
			toolResults: null,
			toolChoice: null,
		}),
		{ retentionLevel: logContext.retentionLevel },
	);
}

/**
 * Persists a zero-cost client-error row for a request rejected before the
 * normal logging flow. Logging failures never mask the original rejection.
 */
export async function logGatewayClientError(
	c: Context,
	options: LogGatewayClientErrorOptions,
): Promise<void> {
	try {
		const logContext = await resolveLogContext(parseApiToken(c));
		if (!logContext) {
			return;
		}

		const requestId =
			c.res.headers.get("x-request-id") ||
			c.req.header("x-request-id")?.trim() ||
			shortid(40);
		c.header("x-request-id", requestId);

		await writeClientErrorLog(
			logContext,
			{
				requestId,
				requestedModel:
					readRequestedModel(options.rawBody, options.apiOrigin) ?? "unknown",
				messages: readMessages(options.rawBody, options.apiOrigin),
				clientSafetyParams: getClientSafetyIdentifierParams(
					options.apiOrigin === "messages"
						? {
								user: readString(
									readField(options.rawBody, "metadata"),
									"user_id",
								),
							}
						: options.rawBody,
				),
				source: c.req.header("x-source") ?? undefined,
				customHeaders: extractCustomHeaders(c),
				userAgent: c.req.header("user-agent"),
				uncounted: isUncountedRequest(c),
			},
			options,
		);
	} catch (error) {
		logger.warn("Failed to persist gateway client error", {
			apiOrigin: options.apiOrigin,
			err: toError(error),
		});
	}
}

/**
 * {@link logGatewayClientError} for realtime rejections, which happen on the
 * raw upgrade socket or inside an open session, outside of Hono.
 */
export async function logRealtimeClientError(
	options: LogRealtimeClientErrorOptions,
): Promise<void> {
	try {
		const logContext = await resolveLogContext(options.token);
		if (!logContext) {
			return;
		}

		await writeClientErrorLog(
			logContext,
			{
				requestId: options.requestId,
				requestedModel: options.requestedModel ?? "unknown",
				messages: [],
				clientSafetyParams: getClientSafetyIdentifierParams({
					safety_identifier: options.clientSafetyIdentifier,
				}),
				source: options.source ?? undefined,
				customHeaders: options.customHeaders,
				userAgent: options.userAgent,
			},
			options,
		);
	} catch (error) {
		logger.warn("Failed to persist gateway client error", {
			apiOrigin: options.apiOrigin,
			err: toError(error),
		});
	}
}
