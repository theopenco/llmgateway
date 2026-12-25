import { isContentFilterErrorText } from "@llmgateway/shared";

/** The HTTP status an error a provider sent without one stands for. */
export function inferStreamingErrorStatusCode(
	openAiCompatibleStreamError: Record<string, unknown>,
	errorResponseText: string,
): number {
	if (typeof openAiCompatibleStreamError.status_code === "number") {
		return openAiCompatibleStreamError.status_code;
	}
	if (typeof openAiCompatibleStreamError.status === "number") {
		return openAiCompatibleStreamError.status;
	}
	// Google-style (google.rpc) error payloads carry the HTTP status as a
	// numeric `code` (e.g. {"code": 503, "status": "UNAVAILABLE"}). Only trust
	// it in the HTTP error range: other providers use numeric `code` for
	// internal error catalogues.
	if (
		typeof openAiCompatibleStreamError.code === "number" &&
		openAiCompatibleStreamError.code >= 400 &&
		openAiCompatibleStreamError.code <= 599
	) {
		return openAiCompatibleStreamError.code;
	}

	const errorType =
		typeof openAiCompatibleStreamError.type === "string"
			? openAiCompatibleStreamError.type.toLowerCase()
			: "";
	const errorCode =
		typeof openAiCompatibleStreamError.code === "string"
			? openAiCompatibleStreamError.code.toLowerCase()
			: "";
	const errorMessage =
		typeof openAiCompatibleStreamError.message === "string"
			? openAiCompatibleStreamError.message.toLowerCase()
			: "";
	const errorText = errorResponseText.toLowerCase();
	if (errorCode === "server_error" || errorType === "server_error") {
		return 500;
	}

	if (
		errorType === "authentication_error" ||
		errorCode === "invalid_api_key" ||
		errorMessage.includes("invalid api key") ||
		errorMessage.includes("incorrect api key")
	) {
		return 401;
	}
	if (errorType === "permission_error" || errorCode === "forbidden") {
		return 403;
	}
	if (
		errorType === "rate_limit_error" ||
		errorCode === "rate_limit_exceeded" ||
		errorMessage.includes("rate limit") ||
		errorText.includes("rate limit")
	) {
		return 429;
	}
	if (
		errorCode === "model_not_found" ||
		errorMessage.includes("does not exist") ||
		errorMessage.includes("not found") ||
		errorText.includes("model_not_found")
	) {
		return 404;
	}
	if (
		errorType === "content_filter" ||
		errorCode === "content_filter" ||
		isContentFilterErrorText(errorText) ||
		errorText.includes("content violates usage guidelines")
	) {
		return 400;
	}
	if (
		errorType === "invalid_request_error" ||
		errorType === "invalid_request" ||
		errorType === "invalid_argument"
	) {
		return 400;
	}

	return 500;
}
