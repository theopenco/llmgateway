import { STATUS_CODES } from "node:http";

import {
	ACCOUNT_WORDING_PATTERN,
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "./provider-errors/account.js";

interface CustomerLogRow {
	id: string;
	usedMode: string;
	providerKeyId: string | null;
	usedProvider: string;
	finishReason: string | null;
	unifiedFinishReason: string | null;
	hasError: boolean | null;
	errorDetails: {
		statusCode: number;
		statusText: string;
		responseText: string;
		cause?: string;
		customerText?: "stored" | "rejection" | "neutral";
	} | null;
	rawResponse: unknown;
	upstreamResponse: unknown;
	routingMetadata: {
		providerScores?: {
			providerId: string;
			status_code?: number;
			error_type?: string;
		}[];
		routing?: {
			provider: string;
			status_code: number;
			error_type: string;
			credentialSource?: "byok" | "platform";
			logId?: string;
		}[];
	} | null;
}

/** Provider answers about our account, which customers read as a 502. */
const ACCOUNT_STATUSES = new Set([401, 402, 403, 429]);
const ACCOUNT_STATUS_PATTERN = /\b(?:401|402|403|429)\b/;
const BAD_GATEWAY = { status_code: 502, error_type: "upstream_error" };
/** What the gateway calls such an attempt; its own errors have other types. */
const ACCOUNT_ERROR_TYPES = new Set([
	"gateway_error",
	"rate_limited",
	"upstream_error",
]);

const PROVIDER_FAILURES = new Set<string | null>([
	"gateway_error",
	"upstream_error",
]);

/**
 * Texts of an ordinary cancel, which holds no provider error. The log cleanup
 * keeps them on expired rows and builds a pattern from them: letters and spaces
 * only.
 */
export const CANCEL_MESSAGES = new Set([
	"This operation was aborted",
	"The operation was aborted due to timeout",
	"Speech request canceled",
	"Speech response exceeded the downstream buffer limit",
]);

// Texts the gateway and worker write themselves on a provider's row. Matched in
// full: a text missing here reads as the neutral message.
const OWN_MESSAGES = new Set([
	"Response finished successfully but returned no content or tool calls",
	"Stream ended before a terminal finish reason or [DONE] event",
	"Upstream sent a malformed AWS EventStream frame",
	"No response body from provider",
	"URL redirects are not allowed for security reasons. Use the final URL directly.",
	"Provider response body must be a JSON object",
	"Tencent image response contained no JSON frames",
	"Provider returned an error instead of a completion",
	"Upstream image stream ended without a completed event",
	"Upstream completed event missing b64_json field",
	"The operation was aborted due to timeout",
	"Internal inference upstream failed",
	"Speech event exceeded size limit",
	"Invalid speech event JSON",
	"Invalid speech event",
	"Invalid speech audio encoding",
	"Speech stream error",
	"Speech audio received after completion",
	"Speech stream ended before completion",
	"Speech response exceeded the downstream buffer limit",
	"The model did not return any audio.",
	"The model did not return any audio. The content may have been filtered.",
	"Expected audio from provider",
	"fal result did not include a video",
	"Google AI Studio returned no video output",
]);
const OWN_MESSAGE_PATTERNS = [
	/^(?:(?:Alibaba|ByteDance|Google AI Studio|MiniMax) v|V)ideo generation failed$/,
	/^Video generation timed out after \d+ seconds without reaching a terminal state$/,
	/^Audio download failed with status \d+$/,
	/^Streaming buffer exceeded \d+MB limit$/,
	/^Response body is larger than \d+ MB$/,
	/^(?:The provider answered \d+ but ended the response early with|Upstream provider terminated the stream with) finish_reason "(?:abort|error|network_error|timeout|upstream_error|gateway_error)"\.?$/,
];

/** Some stream errors are stored as JSON around the message. */
function unwrapMessage(text: string): string {
	if (!text.startsWith("{")) {
		return text;
	}
	try {
		const { message } = JSON.parse(text) as { message?: unknown };
		return typeof message === "string" ? message : text;
	} catch {
		// Provider text that only looks like JSON.
		return text;
	}
}

/** Whether the gateway or worker wrote this text, so customers may read it. */
export function isOwnMessage(statusCode: number, text: string): boolean {
	if (ACCOUNT_STATUS_PATTERN.test(text)) {
		return false;
	}
	const status = `${statusCode} ${STATUS_CODES[statusCode] ?? ""}`.trim();
	return (
		OWN_MESSAGES.has(text) ||
		// The gateway's text for stealth providers.
		text === `Upstream provider error (${status})` ||
		OWN_MESSAGE_PATTERNS.some((pattern) => pattern.test(text))
	);
}

function holdsProviderFailure(log: CustomerLogRow): boolean {
	if (log.finishReason === "canceled") {
		return (
			!!log.errorDetails && !CANCEL_MESSAGES.has(log.errorDetails.responseText)
		);
	}
	return (
		PROVIDER_FAILURES.has(log.finishReason) ||
		PROVIDER_FAILURES.has(log.unifiedFinishReason)
	);
}

/**
 * Attempts on a platform credential that failed with an account status. Whose
 * key an attempt used can differ from the row; older ones follow the row.
 */
function toCustomerRouting<T extends CustomerLogRow>(log: T): T {
	const { routingMetadata } = log;
	const rowSource = log.usedMode === "api-keys" ? "byok" : "platform";
	const hidden = routingMetadata?.routing?.filter(
		(attempt) =>
			(attempt.credentialSource ?? rowSource) === "platform" &&
			ACCOUNT_STATUSES.has(attempt.status_code) &&
			ACCOUNT_ERROR_TYPES.has(attempt.error_type) &&
			// A refused request keeps its status, on the row and its attempt.
			(holdsProviderFailure(log) ||
				attempt.logId !== log.id ||
				attempt.provider !== log.usedProvider ||
				attempt.status_code !== log.errorDetails?.statusCode),
	);
	if (!hidden?.length) {
		return log;
	}
	return {
		...log,
		routingMetadata: {
			...routingMetadata,
			routing: routingMetadata?.routing?.map((attempt) =>
				hidden.includes(attempt) ? { ...attempt, ...BAD_GATEWAY } : attempt,
			),
			providerScores: routingMetadata?.providerScores?.map((score) => {
				// A score copies its provider's last failed attempt. Older video rows
				// copied the first, which code and type then find.
				const source = routingMetadata.routing?.findLast(
					(attempt) =>
						attempt.provider === score.providerId &&
						attempt.status_code === score.status_code &&
						attempt.error_type === score.error_type,
				);
				return source && hidden.includes(source)
					? { ...score, ...BAD_GATEWAY }
					: score;
			}),
		},
	};
}

interface VideoJobPayload {
	object: "video";
	error: unknown;
}

/** `rawResponse` of a video row: the job as our API returns it, at any age. */
function isVideoJobPayload(value: unknown): value is VideoJobPayload {
	return (
		typeof value === "object" &&
		value !== null &&
		"object" in value &&
		value.object === "video"
	);
}

function holdsText(value: unknown): boolean {
	return value !== null && typeof value === "object"
		? Object.values(value).some(holdsText)
		: !!value;
}

/** Whether an error field at any depth says something; some are always sent. */
function holdsErrorText(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		Object.entries(value).some(
			([key, child]) =>
				(/error$/i.test(key) && holdsText(child)) || holdsErrorText(child),
		)
	);
}

function hasCompleted(log: CustomerLogRow): boolean {
	return log.finishReason === "completed" && !log.hasError;
}

/**
 * A video job on our key without an error for the customer: it completed, or
 * it failed and the provider gave no reason. The job itself stays, with the
 * empty `error` the API returns; older rows can hold the provider's text there.
 */
function toVideoLogWithoutError<T extends CustomerLogRow>(log: T): T {
	const { rawResponse, upstreamResponse } = log;
	const keepsUpstream =
		hasCompleted(log) &&
		!holdsErrorText(upstreamResponse) &&
		!ACCOUNT_WORDING_PATTERN.test(JSON.stringify(upstreamResponse));
	return {
		...log,
		errorDetails: null,
		rawResponse: isVideoJobPayload(rawResponse)
			? { ...rawResponse, error: null }
			: null,
		upstreamResponse: keepsUpstream ? upstreamResponse : null,
	};
}

/**
 * A `log` row as a customer may read it. EVERY reader that returns `log` rows
 * or their error fields to customers must pass them through here; admin views,
 * the provider portal and the worker read the stored row.
 *
 * On a platform credential a provider failure gets a neutral text, and a 401,
 * 402, 403 or 429 reads as 502, also on failed attempts: the problem is on our
 * side, and a customer would take the code for their own key, balance or limit.
 * Other codes stay. A refused request keeps its code, and its reason unless it
 * names our account. A completed video job shows no error. `providerKeyId` is
 * null: it names a key only we can look up. Only `api-keys` marks the customer's
 * own key; any other value counts as a platform credential.
 */
export function toCustomerLog<T extends CustomerLogRow>(row: T): T {
	const routed = toCustomerRouting(row);
	const log =
		routed.usedMode === "api-keys"
			? routed
			: { ...routed, providerKeyId: null };
	const { errorDetails } = log;
	if (log.usedMode === "api-keys" || log.usedProvider === "llmgateway") {
		return log;
	}
	if (errorDetails?.customerText) {
		const { statusCode, statusText, responseText, customerText } = errorDetails;
		return {
			...log,
			errorDetails: {
				statusCode,
				statusText,
				responseText: {
					stored: responseText,
					rejection: PLATFORM_PROVIDER_REJECTION_MESSAGE,
					neutral: PLATFORM_PROVIDER_ERROR_MESSAGE,
				}[customerText],
			},
			// `rawResponse` is the job as the API returns it.
			upstreamResponse: null,
		};
	}
	const isVideoJob = isVideoJobPayload(log.rawResponse);
	// Only video jobs succeed with error details, so this also finds those
	// without a stored payload.
	if (
		hasCompleted(log) ? isVideoJob || errorDetails : isVideoJob && !errorDetails
	) {
		return toVideoLogWithoutError(log);
	}
	const isProviderFailure = holdsProviderFailure(log);
	const namesAccount =
		!!errorDetails &&
		[errorDetails.responseText, errorDetails.cause ?? ""].some((text) =>
			ACCOUNT_WORDING_PATTERN.test(text),
		);
	if (!isProviderFailure && !namesAccount) {
		return log;
	}
	return {
		...log,
		errorDetails:
			errorDetails && toNeutralDetails(errorDetails, isProviderFailure),
		rawResponse: null,
		upstreamResponse: null,
	};
}

function toNeutralDetails(
	details: NonNullable<CustomerLogRow["errorDetails"]>,
	isProviderFailure: boolean,
) {
	const statusCode =
		isProviderFailure && ACCOUNT_STATUSES.has(details.statusCode)
			? BAD_GATEWAY.status_code
			: details.statusCode;
	return {
		statusCode,
		// The stored status text can be the provider's own reason phrase.
		statusText: STATUS_CODES[statusCode] ?? "Upstream Error",
		responseText: isProviderFailure
			? toFailureText(details)
			: PLATFORM_PROVIDER_REJECTION_MESSAGE,
	};
}

function toFailureText({
	statusCode,
	responseText,
}: NonNullable<CustomerLogRow["errorDetails"]>): string {
	const message = unwrapMessage(responseText);
	return isOwnMessage(statusCode, message)
		? message
		: PLATFORM_PROVIDER_ERROR_MESSAGE;
}
