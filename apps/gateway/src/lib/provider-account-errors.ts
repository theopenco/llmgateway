import { parseRetryAfterMs } from "@/chat/tools/openai-content-filter.js";
import { hasInvalidProviderCredentialError } from "@/lib/provider-auth-errors.js";
import { hasExhaustedProviderAccountError } from "@/lib/provider-funding-errors.js";
import { hasBlockedSafetyIdentifierError } from "@/lib/safety-identifier-errors.js";
import { buildUpstreamErrorClientPayload } from "@/lib/stealth-provider-errors.js";

import type { OpenAIErrorBody } from "@/lib/error-response.js";
import type { RoutingCredentialSource } from "@llmgateway/shared/routing-telemetry";

/**
 * Upstream statuses about the account behind the credential (auth, billing,
 * permission, conflict, rate limit), never about the customer's request.
 * Passed through, a customer reads them as LLM Gateway's own answer.
 */
const PROVIDER_ACCOUNT_ERROR_STATUSES: ReadonlySet<number> = new Set([
	401, 402, 403, 409, 429,
]);

const PROVIDER_ACCOUNT_ERROR_HTTP_STATUS = 502;

export const PLATFORM_PROVIDER_ERROR_MESSAGE =
	"The upstream provider could not complete this request. Please retry later.";

export const PLATFORM_PROVIDER_REJECTION_MESSAGE =
	"The upstream provider rejected this request.";

/** Matches the key health cooldown, after which a failing key is tried again. */
const DEFAULT_RETRY_AFTER_SECONDS = 30;
/** SDKs ignore a Retry-After of 60 seconds or more and retry at once. */
const MAX_RETRY_AFTER_SECONDS = 55;

/**
 * Wording about keys, billing or projects. A platform-key client error that
 * carries it keeps its status but loses the provider's text.
 */
const ACCOUNT_WORDING_PATTERN =
	/\bapi[ _-]?key\b|\bbilling\b|\bcredit balance\b|\bprojects?\/[\w-]+|\bproject (?:number|id)?\s*[:#]?\s*\d{6,}|\b(?:org|proj)[-_][A-Za-z0-9]{8,}/i;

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
 * exhausted) that describes the provider account rather than the request, or
 * null to keep the endpoint's own response (real client errors, content
 * filter blocks, a blocked safety identifier, a denied requested resource).
 *
 * - platform credential: every failure classed as ours (`gateway_error` or
 *   `upstream_error`) is a 5xx with neutral text and no provider wording.
 * - customer's own key (BYOK): their account to fix, so an account error is a
 *   502 that keeps the provider's text, attributed to their key (stealth
 *   providers stay redacted).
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

	if (opts.credentialSource === "platform") {
		if (
			opts.finishReason === "gateway_error" ||
			opts.finishReason === "upstream_error"
		) {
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

	if (
		opts.status >= 500 ||
		!(
			PROVIDER_ACCOUNT_ERROR_STATUSES.has(opts.status) ||
			exhaustedAccount ||
			hasInvalidProviderCredentialError(opts.responseText)
		)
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
