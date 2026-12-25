import { inferStreamingErrorStatusCode } from "@/chat/tools/infer-streaming-error-status-code.js";
import { parseRetryAfterMs } from "@/chat/tools/openai-content-filter.js";
import {
	buildUpstreamErrorClientPayload,
	redactedProviderErrorText,
	shouldRedactProviderError,
} from "@/lib/stealth-provider-errors.js";

import { isOwnMessage } from "@llmgateway/shared/customer-log";
import {
	ACCOUNT_WORDING_PATTERN,
	getFinishReasonFromError,
	hasBlockedSafetyIdentifierError,
	hasExhaustedProviderAccountError,
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";

import type { OpenAIErrorBody } from "@/lib/error-response.js";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";

export { PLATFORM_PROVIDER_ERROR_MESSAGE, PLATFORM_PROVIDER_REJECTION_MESSAGE };

const PROVIDER_ACCOUNT_ERROR_HTTP_STATUS = 502;

/** Matches the key health cooldown, after which a failing key is tried again. */
const DEFAULT_RETRY_AFTER_SECONDS = 30;
/** SDKs ignore a Retry-After of 60 seconds or more and retry at once. */
const MAX_RETRY_AFTER_SECONDS = 55;

export interface ProviderAccountErrorResponse {
	status: 400 | 401 | 403 | 404 | 410 | 429 | 500 | 502 | 503 | 504;
	body: OpenAIErrorBody;
	headers: Record<string, string>;
}

function retryHeaders(opts: {
	status: number;
	finishReason: string;
	exhaustedAccount: boolean;
	upstreamHeaders: Headers;
}): Record<string, string> {
	const headers: Record<string, string> = {};
	if (opts.status === 429 || opts.status === 402 || opts.exhaustedAccount) {
		const upstreamMs = parseRetryAfterMs(opts.upstreamHeaders);
		const seconds = upstreamMs
			? Math.ceil(upstreamMs / 1000)
			: DEFAULT_RETRY_AFTER_SECONDS;
		headers["Retry-After"] = String(Math.min(seconds, MAX_RETRY_AFTER_SECONDS));
	}
	// The same keys would refuse an immediate retry again.
	if (
		opts.status !== 429 &&
		(opts.finishReason === "gateway_error" || opts.status === 404)
	) {
		headers["x-should-retry"] = "false";
	}
	return headers;
}

/**
 * Codes and types that name a fault of the request. Inside a stream they come
 * without a status, so `getFinishReasonFromError` takes them for an upstream
 * failure.
 */
const REQUEST_ERROR_CODE_PATTERN =
	/^(?:InvalidParameter|DataInspection)|^(?:context_length_exceeded|string_above_max_length|invalid_(?:prompt|value|input_image|base64_image|image(?:_format|_mode|_url)?)|image_(?:generation_user_error|too_large|too_small|parse_error|file_too_large|file_not_found|content_policy_violation)|unsupported_image_media_type|empty_image_file|failed_to_download_image)$/;

function isRequestErrorCode(code: unknown): boolean {
	return typeof code === "string" && REQUEST_ERROR_CODE_PATTERN.test(code);
}

/**
 * What a customer reads instead of the provider's text, or null when that text
 * may stay: on their own key, for a content filter block or a blocked safety
 * identifier, and for a refused request that does not name our account.
 */
export function platformErrorMessage(opts: {
	finishReason: string;
	responseText: string;
	credentialSource: RoutingCredentialSource;
	/** The provider's code and type of an error inside a stream. */
	codes?: unknown[];
}): string | null {
	if (
		opts.credentialSource === "byok" ||
		opts.finishReason === "content_filter" ||
		hasBlockedSafetyIdentifierError(opts.responseText)
	) {
		return null;
	}
	const isRequestError =
		opts.finishReason === "client_error" ||
		opts.codes?.some(isRequestErrorCode);
	if (!isRequestError) {
		return PLATFORM_PROVIDER_ERROR_MESSAGE;
	}
	return ACCOUNT_WORDING_PATTERN.test(opts.responseText)
		? PLATFORM_PROVIDER_REJECTION_MESSAGE
		: null;
}

/** `platformErrorMessage` for an error object that came without an HTTP status. */
export function platformEmbeddedErrorMessage(opts: {
	error: Record<string, unknown>;
	responseText: string;
	credentialSource: RoutingCredentialSource;
}): string | null {
	const { error, responseText, credentialSource } = opts;
	return platformErrorMessage({
		finishReason: getFinishReasonFromError(
			inferStreamingErrorStatusCode(error, responseText),
			responseText,
		),
		responseText,
		credentialSource,
		codes: [error.code, error.type],
	});
}

/**
 * The `error` chat sends when the provider reports a failure inside a stream.
 * `responseText` is empty for a failure the gateway noticed itself, whose code
 * is then its own.
 */
export function streamErrorBody(opts: {
	provider: string;
	credentialSource: RoutingCredentialSource;
	statusCode: number;
	errorType: string;
	message: string;
	code: string;
	/** The provider's own `type`, which can name a request error too. */
	providerType?: unknown;
	param?: unknown;
	responseText: string;
	/** Anthropic's machine-readable detail, e.g. `error_code`. */
	details?: Record<string, unknown>;
}) {
	const { message, code, responseText, errorType: type } = opts;
	const platformMessage = platformErrorMessage({
		finishReason: type,
		responseText,
		credentialSource: opts.credentialSource,
		codes: [code, opts.providerType],
	});
	if (platformMessage && (responseText || !isOwnMessage(502, message))) {
		// Clients act on a known request code, e.g. by shortening the input.
		const keepsCode =
			!responseText ||
			(platformMessage === PLATFORM_PROVIDER_REJECTION_MESSAGE &&
				isRequestErrorCode(code) &&
				!ACCOUNT_WORDING_PATTERN.test(code) &&
				!shouldRedactProviderError(opts.provider));
		return {
			message: platformMessage,
			type,
			code: keepsCode ? code : type,
			param: null,
			responseText: responseText && platformMessage,
		};
	}
	if (shouldRedactProviderError(opts.provider)) {
		const redacted = redactedProviderErrorText(opts.statusCode);
		// The provider's code can carry its name.
		return {
			message: redacted,
			type,
			code: type,
			param: null,
			responseText: redacted,
		};
	}
	return {
		message,
		type,
		code,
		param: opts.param ?? null,
		responseText,
		...(opts.details && { details: opts.details }),
	};
}

/**
 * Client response for a terminal upstream error (retries and alternate keys
 * exhausted) that is not about the request, or null to keep the endpoint's own
 * response (real client errors, content filter blocks, a blocked safety
 * identifier, a denied requested resource). `getFinishReasonFromError` decides:
 * `gateway_error` and `upstream_error` are never the customer's request.
 *
 * - platform credential: a 5xx with neutral text and no provider wording.
 * - customer's own key (BYOK): theirs to fix, so a 502 that keeps the
 *   provider's text, attributed to their key (stealth providers stay redacted).
 *
 * `Retry-After` marks a rate limit or an account out of funds. The batch
 * worker requeues a 502 that carries it without counting the attempt.
 * `x-should-retry: false` stops SDK retries the same keys would refuse again.
 *
 * Logs keep the real upstream status and text.
 */
export function providerAccountErrorResponse(opts: {
	provider: string;
	status: number;
	statusText: string;
	responseText: string;
	upstreamHeaders: Headers;
	finishReason: string;
	credentialSource: RoutingCredentialSource;
	/** The upstream denied a resource the customer named, e.g. a raw voice id. */
	requestedResourceDenied?: boolean;
}): ProviderAccountErrorResponse | null {
	if (
		opts.finishReason === "content_filter" ||
		opts.requestedResourceDenied ||
		hasBlockedSafetyIdentifierError(opts.responseText)
	) {
		return null;
	}
	const exhaustedAccount = hasExhaustedProviderAccountError(opts.responseText);
	const headers = retryHeaders({ ...opts, exhaustedAccount });
	const isProviderFailure =
		opts.finishReason === "gateway_error" ||
		opts.finishReason === "upstream_error";

	if (opts.credentialSource === "platform") {
		const message = platformErrorMessage(opts);
		if (!message) {
			return null;
		}
		if (isProviderFailure) {
			return {
				status: (opts.status >= 500
					? opts.status
					: PROVIDER_ACCOUNT_ERROR_HTTP_STATUS) as ProviderAccountErrorResponse["status"],
				body: {
					error: {
						message,
						type: "upstream_error",
						param: null,
						code: "upstream_error",
					},
				},
				headers,
			};
		}
		return {
			status: opts.status as ProviderAccountErrorResponse["status"],
			body: {
				error: {
					message,
					type: "invalid_request_error",
					param: null,
					code: null,
				},
			},
			headers: {},
		};
	}

	// A 404 or 405 tells the customer which model their own account lacks.
	if (
		!isProviderFailure ||
		opts.status >= 500 ||
		opts.status === 404 ||
		opts.status === 405
	) {
		return null;
	}

	const { message } = buildUpstreamErrorClientPayload(
		opts.provider,
		opts.status,
		opts.statusText,
		opts.responseText,
	);
	return {
		status: PROVIDER_ACCOUNT_ERROR_HTTP_STATUS,
		body: {
			error: {
				message: `The request failed on your own ${opts.provider} provider key. ${message}`,
				type: "upstream_error",
				param: null,
				code: "provider_key_error",
			},
		},
		headers,
	};
}
