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
export const PROVIDER_ACCOUNT_ERROR_STATUSES: ReadonlySet<number> = new Set([
	401, 402, 403, 409, 429,
]);

export const PROVIDER_ACCOUNT_ERROR_HTTP_STATUS = 502;

export const PLATFORM_PROVIDER_ERROR_MESSAGE =
	"The upstream provider could not complete this request. Please retry later.";

/**
 * A 403 about a resource the customer named, which only they can change.
 * ElevenLabs answers this for a voice id the key cannot use.
 */
const REQUEST_RESOURCE_DENIED_PATTERN = /"voice_access_denied"/;

export interface ProviderAccountErrorResponse {
	status: typeof PROVIDER_ACCOUNT_ERROR_HTTP_STATUS;
	body: OpenAIErrorBody;
}

/**
 * Client response for a terminal upstream error (retries and alternate keys
 * exhausted) that describes the provider account rather than the request, or
 * null to keep the endpoint's own response (real client errors, content
 * filter blocks, a blocked safety identifier, a denied requested resource).
 *
 * Either way the answer is a 5xx, never the provider's 401/402/403/409/429:
 * - platform credential: our account, so neutral text and no provider wording.
 *   Also covers credential or funding text on another 4xx (e.g. Anthropic's
 *   400 "credit balance is too low").
 * - customer's own key (BYOK): their account to fix, so the provider's text is
 *   kept, attributed to their key (stealth providers stay redacted).
 *
 * Logs keep the real upstream status and text.
 */
export function providerAccountErrorResponse(opts: {
	provider: string;
	status: number;
	statusText: string;
	responseText: string;
	finishReason: string;
	credentialSource: RoutingCredentialSource;
}): ProviderAccountErrorResponse | null {
	if (
		opts.finishReason === "content_filter" ||
		REQUEST_RESOURCE_DENIED_PATTERN.test(opts.responseText) ||
		hasBlockedSafetyIdentifierError(opts.responseText)
	) {
		return null;
	}
	const isPlatform = opts.credentialSource === "platform";
	const accountStatus = PROVIDER_ACCOUNT_ERROR_STATUSES.has(opts.status);
	const accountText =
		isPlatform &&
		opts.status >= 400 &&
		opts.status < 500 &&
		(hasInvalidProviderCredentialError(opts.responseText) ||
			hasExhaustedProviderAccountError(opts.responseText));
	if (!accountStatus && !accountText) {
		return null;
	}

	if (isPlatform) {
		return {
			status: PROVIDER_ACCOUNT_ERROR_HTTP_STATUS,
			body: {
				error: {
					message: PLATFORM_PROVIDER_ERROR_MESSAGE,
					type: "upstream_error",
					param: null,
					code: "upstream_error",
				},
			},
		};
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
	};
}
