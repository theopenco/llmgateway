import { STATUS_CODES } from "node:http";

import { PLATFORM_PROVIDER_ERROR_MESSAGE } from "./provider-errors/account.js";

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
	} | null;
	rawResponse: unknown;
	upstreamResponse: unknown;
}

const PROVIDER_FAILURES = new Set<string | null>([
	"gateway_error",
	"upstream_error",
]);

// Texts the gateway and worker write themselves on a provider's row. Matched in
// full: a text missing here reads as the neutral message.
const OWN_MESSAGES = [
	/^Response finished successfully but returned no content or tool calls$/,
	/^Stream ended before a terminal finish reason or \[DONE\] event$/,
	/^Malformed data in provider stream$/,
	/^Upstream sent a malformed AWS EventStream frame$/,
	/^Internal inference upstream failed$/,
	/^The operation was aborted due to timeout$/,
	/^Video generation timed out after \d+ seconds without reaching a terminal state$/,
	/^(?:The provider answered \d+ but ended the response early with|Upstream provider terminated the stream with) finish_reason "(?:abort|error|network_error|timeout|upstream_error|gateway_error)"\.?$/,
	/^\{"message":"Streaming buffer exceeded \d+MB limit","type":"buffer_overflow","code":"buffer_overflow","details":\{"bufferSize":\d+,"maxBufferSize":\d+,"provider":"[^"]*","model":"[^"]*"\}\}$/,
];

function isOwnMessage(statusCode: number, text: string): boolean {
	const status = `${statusCode} ${STATUS_CODES[statusCode] ?? ""}`.trim();
	return (
		text === `Upstream provider error (${status})` ||
		OWN_MESSAGES.some((pattern) => pattern.test(text))
	);
}

/**
 * A `log` row as a customer may read it. EVERY reader that returns `log` rows
 * or their error fields to customers must pass them through here; admin views,
 * the provider portal and the worker read the stored row.
 *
 * What a provider answers on a platform credential is about our account, so a
 * failed row keeps its status code and gets a neutral text. Only `api-keys`
 * marks the customer's own key; any other value counts as a platform credential.
 */
export function toCustomerLog<T extends CustomerLogRow>(log: T): T {
	if (
		log.usedMode === "api-keys" ||
		log.usedProvider === "llmgateway" ||
		!(
			PROVIDER_FAILURES.has(log.finishReason) ||
			PROVIDER_FAILURES.has(log.unifiedFinishReason)
		)
	) {
		return log;
	}
	return {
		...log,
		errorDetails: log.errorDetails && toCustomerErrorDetails(log.errorDetails),
		rawResponse: null,
		upstreamResponse: null,
	};
}

function toCustomerErrorDetails({
	statusCode,
	statusText,
	responseText,
}: NonNullable<CustomerLogRow["errorDetails"]>) {
	return isOwnMessage(statusCode, responseText)
		? { statusCode, statusText, responseText }
		: {
				statusCode,
				statusText: STATUS_CODES[statusCode] ?? "Upstream Error",
				responseText: PLATFORM_PROVIDER_ERROR_MESSAGE,
			};
}
