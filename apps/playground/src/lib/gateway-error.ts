import { isRecord } from "@/lib/message-metadata";

/**
 * Derive a user-facing message and HTTP status from a gateway/provider
 * failure. The AI SDK surfaces upstream failures as errors carrying the raw
 * `responseBody`, whose OpenAI-compatible envelope holds the gateway's
 * detailed message; prefer that over the SDK's generic Error message.
 */
export function describeGatewayError(
	failure: unknown,
	fallbackMessage: string,
): { message: string; status: number } {
	// Retried failures arrive wrapped ("Failed after 3 attempts..."); the last
	// attempt carries the gateway's own message.
	const error =
		isRecord(failure) && failure.lastError instanceof Error
			? failure.lastError
			: failure;
	// AI SDK call errors carry `statusCode`; image generation errors `status`.
	const status = !isRecord(error)
		? 500
		: typeof error.status === "number"
			? error.status
			: typeof error.statusCode === "number"
				? error.statusCode
				: 500;

	let message = error instanceof Error ? error.message : fallbackMessage;

	if (isRecord(error) && typeof error.responseBody === "string") {
		const detail = readErrorMessage(error.responseBody);
		if (detail) {
			message = detail;
		}
	}

	return {
		message: toLoungeErrorMessage(message.trim() || fallbackMessage),
		status,
	};
}

const OUT_OF_CREDITS_MESSAGE =
	"This organization is out of credits. Add credits or switch to another organization.";
const RECONNECT_MESSAGE =
	"Lounge lost access to this organization. Reload the page and try again.";

/**
 * Rewrites gateway errors written for API users (raw organization ids, the
 * API Keys page) into what a Lounge user can act on. Credit wording stays
 * recognizable to `isInsufficientCreditsError`.
 */
export function toLoungeErrorMessage(message: string): string {
	if (
		/^organization \S+ has insufficient credits\.?$/i.test(message) ||
		/^no api key set for provider and organization has insufficient credits/i.test(
			message,
		)
	) {
		return OUT_OF_CREDITS_MESSAGE;
	}
	if (
		/invalid llmgateway api token/i.test(message) ||
		/^missing api key$/i.test(message)
	) {
		return RECONNECT_MESSAGE;
	}
	return message;
}

// Gateway errors use OpenAI's `{ error: { message } }` envelope; some routes
// return a bare `{ message }` or `{ error: "..." }` instead.
function readErrorMessage(responseBody: string): string | undefined {
	let body: unknown;
	try {
		body = JSON.parse(responseBody);
	} catch {
		return undefined;
	}
	if (!isRecord(body)) {
		return undefined;
	}
	if (typeof body.message === "string") {
		return body.message;
	}
	if (typeof body.error === "string") {
		return body.error;
	}
	if (isRecord(body.error) && typeof body.error.message === "string") {
		return body.error.message;
	}
	return undefined;
}
