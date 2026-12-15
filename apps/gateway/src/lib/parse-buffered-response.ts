import { buildOpenAIErrorBody } from "@/lib/error-response.js";

function isResponseObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bufferedErrorStatus(body: Record<string, unknown>): number | null {
	const error = isResponseObject(body.error) ? body.error : body;
	for (const value of [
		error.status,
		error.status_code,
		error.statusCode,
		body.status,
		body.status_code,
		body.statusCode,
		error.code,
	]) {
		const status =
			typeof value === "string" && /^\d{3}$/.test(value)
				? Number(value)
				: value;
		if (
			typeof status === "number" &&
			Number.isInteger(status) &&
			status >= 400 &&
			status <= 599
		) {
			return status;
		}
	}
	for (const value of [error.type, error.code, error.status, body.type]) {
		if (
			typeof value === "string" &&
			["invalid_request_error", "invalid_request", "invalid_argument"].includes(
				value.toLowerCase(),
			)
		) {
			return 400;
		}
	}
	return body.error || body.type === "error" ? 502 : null;
}

export function parseBufferedResponse(
	response: Response,
	text: string,
	validResponse: (payload: Record<string, unknown>) => boolean,
	invalidResponseMessage: string,
) {
	let json: unknown = null;
	if (text) {
		try {
			json = JSON.parse(text);
		} catch {
			json = response.ok ? null : text;
		}
	}
	if (!response.ok) {
		return { response, json };
	}
	const payload = isResponseObject(json) ? json : null;
	const errorStatus = payload && bufferedErrorStatus(payload);
	if (payload && !errorStatus && validResponse(payload)) {
		return { response, json: payload };
	}
	const status = errorStatus ?? 502;
	const statusText = status < 500 ? "Invalid request" : invalidResponseMessage;
	return {
		response: new Response(null, {
			status,
			statusText,
			headers: response.headers,
		}),
		json:
			status < 500
				? buildOpenAIErrorBody({ status, message: statusText })
				: null,
	};
}
