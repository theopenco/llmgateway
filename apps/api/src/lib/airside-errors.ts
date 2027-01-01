import { HTTPException } from "hono/http-exception";

import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * Every reason the public Airside API gives for a refusal, with its status.
 * Callers branch on them: add one freely, never rename or reuse one. The docs
 * list them in features/airside-api.
 */
export const AIRSIDE_ERRORS = {
	invalid_request: 400,
	no_change: 400,
	provider_credential_missing: 400,
	invalid_api_key: 401,
	api_key_expired: 401,
	read_only_key: 403,
	key_creator_not_owner: 403,
	no_active_provider: 403,
	provider_not_active: 403,
	permission_denied: 403,
	not_found: 404,
	conflict: 409,
	filing_pending: 409,
	preflight_required: 409,
	preflight_running: 409,
	preflight_mismatch: 409,
	preflight_used: 409,
	model_exists: 409,
	model_in_catalogue: 409,
	model_kind_mismatch: 409,
	model_not_allowed: 409,
	model_not_active: 409,
	model_delisted: 409,
	model_not_delisted: 409,
	already_paused: 409,
	not_paused: 409,
	relist_pending: 409,
	no_relist_request: 409,
	no_approved_prices: 409,
	limit_set_by_catalogue: 409,
	idempotency_in_progress: 409,
	request_too_large: 413,
	idempotency_key_reused: 422,
	rate_limit_exceeded: 429,
	internal_error: 500,
	temporarily_unavailable: 503,
} as const satisfies Record<string, ContentfulStatusCode>;

export type AirsideErrorCode = keyof typeof AIRSIDE_ERRORS;

/**
 * A refusal by a rule the console and the public API share. The API answers
 * with `code` and `apiMessage`; the console shows `message`, in its own words.
 */
export class AirsideError extends HTTPException {
	public readonly code: AirsideErrorCode;
	public readonly apiMessage: string;

	public constructor(
		code: AirsideErrorCode,
		apiMessage: string,
		consoleMessage = apiMessage,
	) {
		super(AIRSIDE_ERRORS[code], { message: consoleMessage });
		this.code = code;
		this.apiMessage = apiMessage;
	}
}
