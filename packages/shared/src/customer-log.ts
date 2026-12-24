import { STATUS_CODES } from "node:http";

import {
	ACCOUNT_WORDING_PATTERN,
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "./provider-errors/account.js";

interface CustomerLogRow {
	usedMode: string;
	usedProvider: string;
	finishReason: string | null;
	unifiedFinishReason: string | null;
	errorDetails: {
		statusCode: number;
		statusText: string;
		responseText: string;
		cause?: string;
		customerText?: "stored" | "rejection" | "neutral";
	} | null;
	rawResponse: unknown;
	upstreamResponse: unknown;
}

const PROVIDER_FAILURES = new Set<string | null>([
	"gateway_error",
	"upstream_error",
]);

/** Texts of an ordinary cancel, which holds no provider error. */
const CANCEL_MESSAGES = new Set([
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
	"Provider response body must be a JSON object",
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

function isOwnMessage(statusCode: number, text: string): boolean {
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
 * A `log` row as a customer may read it. EVERY reader that returns `log` rows
 * or their error fields to customers must pass them through here; admin views,
 * the provider portal and the worker read the stored row.
 *
 * On a platform credential the log says what the API said: a provider failure
 * keeps its status code and gets a neutral text, a refused request keeps its
 * reason unless it names our account. Only `api-keys` marks the customer's own
 * key; any other value counts as a platform credential.
 */
export function toCustomerLog<T extends CustomerLogRow>(log: T): T {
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
		errorDetails: errorDetails && {
			statusCode: errorDetails.statusCode,
			// The stored status text can be the provider's own reason phrase.
			statusText: STATUS_CODES[errorDetails.statusCode] ?? "Upstream Error",
			responseText: isProviderFailure
				? toFailureText(errorDetails)
				: PLATFORM_PROVIDER_REJECTION_MESSAGE,
		},
		rawResponse: null,
		upstreamResponse: null,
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
