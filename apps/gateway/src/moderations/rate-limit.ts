import { HTTPException } from "hono/http-exception";

import {
	PINNED_PROVIDER_UNAVAILABLE,
	pinnedProviderUnavailableMessage,
} from "@/chat/tools/pinned-provider-error.js";
import { insertLog } from "@/lib/logs.js";
import {
	checkProviderRateLimit,
	describeProviderRateLimitRejection,
	getProviderRateLimitBypassReason,
	peekProviderRateLimit,
} from "@/lib/provider-rate-limit.js";

import { logger, toError } from "@llmgateway/logger";
import {
	MODERATION_MODEL_ID,
	MODERATION_PROVIDER_ID,
} from "@llmgateway/shared";

import type { createLogEntry } from "@/chat/tools/create-log-entry.js";
import type { Context } from "hono";

// Moderation has no sessions, so naming the provider is the only exemption.
function namesProvider(requestedModel: string): boolean {
	return requestedModel.startsWith(`${MODERATION_PROVIDER_ID}/`);
}

/**
 * Whether the admin caps have room for the request, without taking a slot. Only
 * then may its credential selection reserve a round-robin turn.
 */
export async function hasModerationRateLimitRoom(
	organizationId: string,
	requestedModel: string,
): Promise<boolean> {
	const peek = await peekProviderRateLimit(
		organizationId,
		MODERATION_PROVIDER_ID,
		MODERATION_MODEL_ID,
	);
	return (
		peek.allowed ||
		getProviderRateLimitBypassReason(peek, {
			explicitProvider: namesProvider(requestedModel),
		}) !== undefined
	);
}

/**
 * Apply the admin caps to a moderation request as chat does to one without a
 * fallback, and take its slot. Call once per customer request.
 */
export async function enforceModerationRateLimit(
	c: Context,
	options: {
		organizationId: string;
		requestedModel: string;
		logEntry: ReturnType<typeof createLogEntry>;
		retentionLevel: "retain" | "none";
	},
): Promise<void> {
	const explicitProvider = namesProvider(options.requestedModel);
	const result = await checkProviderRateLimit(
		options.organizationId,
		MODERATION_PROVIDER_ID,
		MODERATION_MODEL_ID,
		{ explicitProvider },
	);
	if (result.allowed) {
		return;
	}

	// As on chat, a cap of 0 switches the provider off: for a request that names
	// it, that is an outage, not a limit to wait out.
	if (
		explicitProvider &&
		result.blockedBy.some((window) => result.limits[window].limit === 0)
	) {
		const message = pinnedProviderUnavailableMessage(
			MODERATION_PROVIDER_ID,
			MODERATION_MODEL_ID,
			false,
		);
		// The rejection log middleware writes the 429 row but skips a 5xx. No key
		// was used, so the row counts against no provider or provider key.
		try {
			await insertLog(
				{
					...options.logEntry,
					providerKeyId: null,
					usedModel: "",
					usedModelMapping: null,
					usedProvider: "llmgateway",
					upstreamRequest: null,
					duration: 0,
					responseSize: 0,
					finishReason: "gateway_error",
					hasError: true,
					errorDetails: {
						statusCode: 503,
						statusText: "Service Unavailable",
						responseText: message,
						cause: PINNED_PROVIDER_UNAVAILABLE,
					},
					cost: 0,
					dataStorageCost: "0",
				},
				{ retentionLevel: options.retentionLevel },
			);
		} catch (error) {
			logger.error("Failed to log gateway rejection", {
				error: toError(error),
				cause: PINNED_PROVIDER_UNAVAILABLE,
			});
		}
		throw new HTTPException(503, { message });
	}

	throw new HTTPException(429, {
		message: describeProviderRateLimitRejection(c, result),
	});
}
