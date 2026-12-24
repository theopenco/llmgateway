import { parseRetryAfterMs } from "@/chat/tools/openai-content-filter.js";
import { buildUpstreamErrorClientPayload } from "@/lib/stealth-provider-errors.js";

import {
	ACCOUNT_WORDING_PATTERN,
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
		if (isProviderFailure) {
			return {
				status: (opts.status >= 500
					? opts.status
					: PROVIDER_ACCOUNT_ERROR_HTTP_STATUS) as ProviderAccountErrorResponse["status"],
				body: {
					error: {
						message: PLATFORM_PROVIDER_ERROR_MESSAGE,
						type: "upstream_error",
						param: null,
						code: "upstream_error",
					},
				},
				headers,
			};
		}
		if (ACCOUNT_WORDING_PATTERN.test(opts.responseText)) {
			return {
				status: opts.status as ProviderAccountErrorResponse["status"],
				body: {
					error: {
						message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
						type: "invalid_request_error",
						param: null,
						code: null,
					},
				},
				headers: {},
			};
		}
		return null;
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
