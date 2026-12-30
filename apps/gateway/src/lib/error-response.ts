// Helpers for rendering gateway-level errors (auth, rate limit, validation,
// timeouts, etc.) in a provider-compatible shape. OpenAI-compatible endpoints
// receive `{ error: { message, type, param, code } }`; the Anthropic
// `/v1/messages` endpoint receives `{ type: "error", error: { type, message } }`.

import { HTTPException } from "hono/http-exception";

import { DbCircuitOpenError } from "@llmgateway/cache";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An HTTPException rendered with a specific OpenAI `error.code`. */
export class CodedHTTPException extends HTTPException {
	readonly code: string;

	constructor(
		status: ContentfulStatusCode,
		options: { message: string; code: string },
	) {
		super(status, { message: options.message });
		this.code = options.code;
	}
}

/** Stored responses exist but could not be read; the caller can retry. */
export class StoredResponsesUnavailableError extends CodedHTTPException {
	public constructor() {
		super(503, {
			message: "Stored responses are temporarily unavailable. Please retry.",
			code: "storage_unavailable",
		});
	}
}

/** When to try again if `cause` is an unavailable database. */
export function getRetryAfter(cause: unknown): string | undefined {
	return cause instanceof DbCircuitOpenError
		? cause.retryAfterSeconds.toString()
		: undefined;
}

export function setRetryAfter(c: Context, cause: unknown): void {
	const retryAfter = getRetryAfter(cause);
	if (retryAfter) {
		c.header("Retry-After", retryAfter);
	}
}

export interface OpenAIErrorBody {
	error: {
		message: string;
		type: string;
		param: string | null;
		code: string | null;
	};
}

export interface AnthropicErrorBody {
	type: "error";
	error: {
		type: string;
		message: string;
		// Machine-readable detail Anthropic attaches to some errors, such as
		// `error_code: "auto_mode_gateway_check_retired"`.
		details?: Record<string, unknown>;
	};
}

/**
 * Field on a streamed `error` event of the internal /v1/chat/completions hop
 * that carries the upstream 4xx status. /v1/messages reads it to answer with
 * that status before its own stream starts, as Anthropic does. Only set when
 * the hop comes from /v1/messages; the Anthropic error event drops it.
 */
export const INTERNAL_STREAM_ERROR_STATUS_FIELD = "llmgateway_http_status";

/**
 * `error.details` from an Anthropic-style error body (`{ error: { details } }`),
 * when it is a plain object. Anthropic puts machine-readable codes there.
 */
export function extractAnthropicErrorDetails(
	body: unknown,
): Record<string, unknown> | undefined {
	if (!body || typeof body !== "object") {
		return undefined;
	}
	const error = (body as { error?: unknown }).error;
	if (!error || typeof error !== "object") {
		return undefined;
	}
	const details = (error as { details?: unknown }).details;
	return details && typeof details === "object" && !Array.isArray(details)
		? (details as Record<string, unknown>)
		: undefined;
}

/** `error.details` from a JSON error body string; undefined when unparseable. */
export function extractAnthropicErrorDetailsFromJson(
	text: string,
): Record<string, unknown> | undefined {
	try {
		return extractAnthropicErrorDetails(JSON.parse(text));
	} catch {
		return undefined;
	}
}

// Maps an HTTP status code to the canonical OpenAI `error.type`/`error.code`
// pair. Used as the default when a caller does not provide a more specific one.
export function getOpenAIErrorMeta(status: number): {
	type: string;
	code: string | null;
} {
	switch (status) {
		case 400:
			return { type: "invalid_request_error", code: null };
		case 401:
			return { type: "invalid_request_error", code: "invalid_api_key" };
		case 402:
			return { type: "invalid_request_error", code: "billing_error" };
		case 403:
			return { type: "invalid_request_error", code: "permission_denied" };
		case 404:
			return { type: "invalid_request_error", code: "not_found" };
		case 408:
			return { type: "timeout_error", code: "timeout" };
		case 413:
			return { type: "invalid_request_error", code: "request_too_large" };
		case 415:
			return { type: "invalid_request_error", code: "unsupported_media_type" };
		case 429:
			return { type: "rate_limit_error", code: "rate_limit_exceeded" };
		case 499:
			return { type: "invalid_request_error", code: "request_cancelled" };
		case 504:
			return { type: "timeout_error", code: "timeout" };
		case 529:
			return { type: "overloaded", code: "overloaded" };
		default:
			if (status >= 500) {
				return { type: "api_error", code: null };
			}
			return { type: "invalid_request_error", code: null };
	}
}

// Maps an HTTP status code to the canonical Anthropic `error.type`.
export function getAnthropicErrorType(status: number): string {
	switch (status) {
		case 400:
			return "invalid_request_error";
		case 401:
			return "authentication_error";
		case 402:
			return "billing_error";
		case 403:
			return "permission_error";
		case 404:
			return "not_found_error";
		case 408:
		case 504:
			return "timeout_error";
		case 413:
			return "request_too_large";
		case 429:
			return "rate_limit_error";
		case 529:
			return "overloaded_error";
		default:
			if (status >= 500) {
				return "api_error";
			}
			return "invalid_request_error";
	}
}

export function buildOpenAIErrorBody(opts: {
	message: string;
	status: number;
	type?: string;
	code?: string | null;
	param?: string | null;
}): OpenAIErrorBody {
	const meta = getOpenAIErrorMeta(opts.status);
	return {
		error: {
			message: opts.message,
			type: opts.type ?? meta.type,
			param: opts.param ?? null,
			code: opts.code !== undefined ? opts.code : meta.code,
		},
	};
}

export function buildAnthropicErrorBody(opts: {
	message: string;
	status: number;
	type?: string;
	details?: Record<string, unknown>;
}): AnthropicErrorBody {
	return {
		type: "error",
		error: {
			type: opts.type ?? getAnthropicErrorType(opts.status),
			message: opts.message,
			...(opts.details && { details: opts.details }),
		},
	};
}

// Renders a gateway-level error in a provider-compatible shape. The Anthropic
// `/v1/messages` endpoint expects Anthropic's `{ type: "error", error: {...} }`
// envelope; every other (OpenAI-compatible) endpoint expects OpenAI's
// `{ error: { message, type, param, code } }` envelope.
export function renderGatewayError(
	c: Context<ServerTypes>,
	status: number,
	message: string,
	code?: string,
) {
	const jsonStatus = status as ContentfulStatusCode;
	if (c.req.path.startsWith("/v1/messages")) {
		return c.json(
			buildAnthropicErrorBody({
				message,
				status,
				...(code && { details: { error_code: code } }),
			}),
			jsonStatus,
		);
	}
	return c.json(buildOpenAIErrorBody({ message, status, code }), jsonStatus);
}
