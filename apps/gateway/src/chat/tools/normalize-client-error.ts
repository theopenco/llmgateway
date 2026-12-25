import {
	hiddenErrorFields,
	parseProviderError,
	platformErrorMessage,
} from "@/lib/provider-account-errors.js";
import {
	blockedSafetyIdentifierErrorBody,
	hasBlockedSafetyIdentifierError,
} from "@/lib/safety-identifier-errors.js";
import {
	canonicalStatusText,
	redactedProviderErrorText,
	shouldRedactProviderError,
} from "@/lib/stealth-provider-errors.js";

import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";

interface ClientErrorContext {
	usedProvider: string;
	finishReason: string;
	status: number;
	statusText: string;
	requestedProvider?: string;
	requestedModel?: string;
	usedInternalModel?: string;
	credentialSource: RoutingCredentialSource;
	/** The customer's own body, whose names the provider may quote. */
	request?: unknown;
}

/**
 * Ensure a provider's client-error (4xx) body is returned in the OpenAI
 * `{ error: { ... } }` envelope.
 *
 * OpenAI-compatible providers already return that shape, so their body is passed
 * through unchanged. Providers like AWS Bedrock return a bare `{ "message": ... }`
 * (or other non-OpenAI shapes), which breaks OpenAI-compatible clients that
 * validate the response against `{ choices } | { error }` — those are wrapped
 * into the standard envelope instead of leaking raw.
 */
export function normalizeClientErrorBody(
	errorResponseText: string,
	context: ClientErrorContext,
): Record<string, unknown> {
	// Gateway-authored, so it carries no upstream text and is safe for stealth
	// providers too.
	if (hasBlockedSafetyIdentifierError(errorResponseText)) {
		return blockedSafetyIdentifierErrorBody(context);
	}

	// Stealth providers: never pass the raw upstream body (or its message)
	// through to the client — only the upstream status code may be surfaced.
	// On a platform key the same holds for text that names our account.
	const platformMessage = platformErrorMessage({
		...context,
		responseText: errorResponseText,
	});
	if (platformMessage || shouldRedactProviderError(context.usedProvider)) {
		const kept = platformMessage
			? hiddenErrorFields({
					message: platformMessage,
					provider: context.usedProvider,
					error: parseProviderError(errorResponseText),
					request: context.request,
				})
			: null;
		return {
			error: {
				message:
					platformMessage ??
					`Error from provider ${context.usedProvider}: ${context.status} ${canonicalStatusText(context.status)}`,
				type: context.finishReason,
				param: kept?.param ?? null,
				code: kept?.code ?? context.finishReason,
				...(kept?.details && { details: kept.details }),
				requestedProvider: context.requestedProvider,
				usedProvider: context.usedProvider,
				requestedModel: context.requestedModel,
				usedInternalModel: context.usedInternalModel,
				responseText:
					platformMessage ?? redactedProviderErrorText(context.status),
			},
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(errorResponseText);
	} catch {
		parsed = undefined;
	}

	// Already OpenAI-shaped (`error` is an object): pass through unchanged.
	if (
		parsed &&
		typeof parsed === "object" &&
		typeof (parsed as Record<string, unknown>).error === "object" &&
		(parsed as Record<string, unknown>).error !== null
	) {
		return parsed as Record<string, unknown>;
	}

	const record =
		parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: undefined;
	const candidate =
		record?.message ?? record?.Message ?? record?.error ?? errorResponseText;
	const message =
		typeof candidate === "string" && candidate.length > 0
			? candidate
			: typeof candidate === "string"
				? `Error from provider ${context.usedProvider}: ${context.status} ${context.statusText}`
				: JSON.stringify(candidate);

	// Bare bodies can still carry a provider error type (e.g. Bedrock's
	// `{ message, type: "ValidationException" }` derived from x-amzn headers).
	const bareType =
		record && typeof record.type === "string" && record.type.length > 0
			? record.type
			: undefined;

	return {
		error: {
			message,
			type: bareType ?? context.finishReason,
			param: null,
			code: context.finishReason,
			requestedProvider: context.requestedProvider,
			usedProvider: context.usedProvider,
			requestedModel: context.requestedModel,
			usedInternalModel: context.usedInternalModel,
			responseText: errorResponseText,
		},
	};
}
