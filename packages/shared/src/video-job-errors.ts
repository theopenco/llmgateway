import { isStealthProvider } from "@llmgateway/models";

import { isContentFilterErrorText } from "./content-filter.js";
import {
	ACCOUNT_WORDING_PATTERN,
	classifyMinimaxError,
	getFinishReasonFromError,
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "./provider-errors/index.js";

import type { ProviderId } from "@llmgateway/models";

/** The `error` column of a video job. */
export interface VideoJobError {
	code?: string;
	message: string;
	details?: unknown;
}

// A failed video job is reported by an upstream status poll that itself
// returned 200, so there is no real upstream status code to surface. 502 is a
// stand-in that matches the status this path has always stamped on the log
// row's errorDetails — do not "fix" it to the poll's actual status.
export const VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE = 502;
export const VIDEO_JOB_PUBLIC_ERROR_STATUS_TEXT = "Bad Gateway";
export const VIDEO_JOB_PUBLIC_ERROR_TEXT = `Upstream provider error (${VIDEO_JOB_PUBLIC_ERROR_STATUS_CODE} ${VIDEO_JOB_PUBLIC_ERROR_STATUS_TEXT})`;

export const TERMINAL_VIDEO_STATUS_VALUES: Array<
	"completed" | "failed" | "canceled" | "expired"
> = ["completed", "failed", "canceled", "expired"];
export const TERMINAL_VIDEO_STATUSES: ReadonlySet<string> = new Set(
	TERMINAL_VIDEO_STATUS_VALUES,
);

/**
 * Failure of a job on our own credential that is not about the request: no
 * provider text, status or details, matching a failed submission.
 */
export const PLATFORM_VIDEO_JOB_ERROR: VideoJobError = {
	code: "upstream_error",
	message: PLATFORM_PROVIDER_ERROR_MESSAGE,
};

const PLATFORM_VIDEO_JOB_REJECTION: VideoJobError = {
	code: "invalid_request_error",
	message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
};

/**
 * Tells the log's customer reader which text the API gives for this job, so
 * that the log row can keep the provider's own.
 */
export function videoLogCustomerText(
	storedText: string,
	jobError: VideoJobError | null,
): "stored" | "rejection" | "neutral" {
	switch (jobError?.message) {
		case storedText:
			return "stored";
		case PLATFORM_PROVIDER_REJECTION_MESSAGE:
			return "rejection";
		default:
			return "neutral";
	}
}

/** Fields that echo the customer's input, whose wording proves nothing. */
const ECHOED_INPUT_KEYS = new Set([
	"input",
	"prompt",
	"negative_prompt",
	"orig_prompt",
	"actual_prompt",
]);

// A failed job arrives in an HTTP 200, so its codes stand in for the status.
// The first match wins: a code that blames the account is never a bad request,
// but Alibaba reports a bad parameter as "InternalError.Algo.InvalidParameter".
const CODE_STATUSES: Array<[pattern: RegExp, status: number]> = [
	[
		/ratelimit|toomanyrequests|throttl|burst|quota|resourceexhausted|overload|overdue|arrear|setlimitexceeded/,
		429,
	],
	[/apikey|unauthori[sz]ed|unauthenticated|authentication/, 401],
	[/permissiondenied|accessdenied|forbidden|modelnotopen|operationdenied/, 403],
	[
		/invalid(?:parameter|argument|request|input|image|video|audio|url|value)|badrequest|datainspection|moderationblocked|riskdetection|infringement|missingparameter|outofrange/,
		400,
	],
	[
		// Google answers a project without billing with a failed precondition.
		/^internal|internal(?:server|service)?error|servererror|serviceerror|systemerror|unavailable|failedprecondition|^unknown(?:error)?$|deadlineexceeded|^(?:generation|task|request)?timeout$/,
		500,
	],
];

/** gRPC codes, which Google's long-running operations report. */
const GRPC_STATUSES: Record<number, number> = {
	2: 500,
	3: 400,
	4: 504,
	5: 404,
	7: 403,
	8: 429,
	9: 500,
	11: 400,
	13: 500,
	14: 503,
	16: 401,
};

/** Statuses that say the request itself was refused. */
const REQUEST_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);

// Submissions carry an HTTP status that settles these; a job failure may not.
// Tested with underscores as spaces, so codes inside a text match too.
const ACCOUNT_LIMIT_PATTERN =
	/\baccounts?\b|\bquotas?\b|\b(?:rate|usage)[ -]?limit|\btoo many requests\b|\bconcurren(?:t|cy)\b|\bresource exhausted\b|\bcredits\b|\b(?:insufficient|exhausted|not enough) (?:credit|funds|balance)\b|\bbalance (?:is )?(?:insufficient|exhausted|not enough|too low)\b|\brecharge\b|\bsubscription\b|\b(?:your|current|token) plan\b|\bapi secret\b/i;
/** Our cloud identity and storage, and the provider's network. */
const INFRASTRUCTURE_PATTERN =
	/\bgs:\/\/|gserviceaccount|\bservice agent\b|\bstorage\.(?:objects|buckets)\b|\bE(?:CONN|HOST|NET|AI_)[A-Z_]+\b|\bETIMEDOUT\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i;

function hasAccountWording(text: string): boolean {
	return (
		ACCOUNT_WORDING_PATTERN.test(text) ||
		INFRASTRUCTURE_PATTERN.test(text) ||
		ACCOUNT_LIMIT_PATTERN.test(text.replaceAll("_", " "))
	);
}

/** Every text the provider sent, without the customer's own input. */
function collectText(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return value === undefined ? "" : String(value);
	}
	return Object.entries(value)
		.filter(([key]) => !ECHOED_INPUT_KEYS.has(key))
		.map(([, entry]) => collectText(entry))
		.join("\n");
}

function isProviderFailure(status: number, text: string): boolean {
	const finishReason = getFinishReasonFromError(status, text);
	return finishReason === "gateway_error" || finishReason === "upstream_error";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function codeStatus(value: unknown, provider?: string): number | undefined {
	if (typeof value !== "string" && typeof value !== "number") {
		return undefined;
	}
	const numeric = Number(value);
	if (numeric >= 400 && numeric <= 599) {
		return numeric;
	}
	if (provider === "minimax" && numeric > 0) {
		const { status, aboutRequest } = classifyMinimaxError(numeric);
		return aboutRequest ? 400 : status;
	}
	if (provider?.startsWith("google-") && numeric in GRPC_STATUSES) {
		return GRPC_STATUSES[numeric];
	}
	const normalized = String(value)
		.toLowerCase()
		.replace(/[^a-z]/g, "");
	return CODE_STATUSES.find(([pattern]) => pattern.test(normalized))?.[1];
}

/** HTTP status equivalents of every code in the answer that has one. */
function reportedStatuses(
	error: VideoJobError,
	provider?: string,
	upstream?: Record<string, unknown>,
): number[] {
	// `details` is the error as the worker's status reader built it; its own
	// `details` is the provider's answer.
	const details = asRecord(error.details);
	const answer = asRecord(details?.details);
	const statuses = [
		error,
		details,
		asRecord(details?.error),
		answer,
		asRecord(asRecord(answer?.data)?.error),
		// Older MiniMax models report the code next to the job, not in the error.
		{ code: asRecord(upstream?.base_resp)?.status_code },
	]
		.flatMap((source) => {
			const { code, status, type } = (source ?? {}) as Record<string, unknown>;
			return [code, status, type];
		})
		.map((value) => codeStatus(value, provider));
	const validationErrors = Array.isArray(answer?.detail) ? answer.detail : [];
	for (const entry of validationErrors.map(asRecord)) {
		// `loc` is ["body", "duration"] for a field, ["body"] for the whole job.
		const pointsAtField = Array.isArray(entry?.loc) && entry.loc.length > 1;
		statuses.push(
			codeStatus(entry?.type, provider) ?? (pointsAtField ? 422 : undefined),
		);
	}
	return statuses.filter((status) => status !== undefined);
}

/**
 * What the customer reads when a provider reports a job on our own credential
 * as failed. The provider's text survives, without its object, only when a
 * code or a moderation block says the request was refused; anything else could
 * be about our account or the provider and becomes neutral.
 */
export function platformVideoJobError(
	error: VideoJobError,
	provider?: string,
	upstream?: Record<string, unknown>,
): VideoJobError {
	const body = JSON.stringify(error, (key, value: unknown) =>
		ECHOED_INPUT_KEYS.has(key) ? undefined : value,
	);
	const statuses = reportedStatuses(error, provider, upstream);
	// Some moderation blocks arrive as an internal error.
	const isModerationBlock = (statuses.length ? statuses : [400]).every(
		(status) =>
			status >= 500
				? isContentFilterErrorText(body)
				: getFinishReasonFromError(status, body) === "content_filter",
	);
	const isRequestError =
		statuses.length > 0 &&
		statuses.every((status) => REQUEST_STATUSES.has(status)) &&
		// The text also has errors that arrive as JSON inside a string.
		![body, collectText(error)].some((text) => isProviderFailure(400, text));
	if (!isModerationBlock && !isRequestError) {
		return PLATFORM_VIDEO_JOB_ERROR;
	}
	const { code, message } = error;
	if (hasAccountWording(`${code ?? ""} ${message}`)) {
		return PLATFORM_VIDEO_JOB_REJECTION;
	}
	return code === undefined ? { message } : { code, message };
}

export function extractVideoJobError(
	body: Record<string, unknown>,
): VideoJobError | null {
	const candidate =
		body.error && typeof body.error === "object"
			? (body.error as Record<string, unknown>)
			: undefined;

	if (!candidate) {
		return null;
	}

	return {
		code: typeof candidate.code === "string" ? candidate.code : undefined,
		message:
			typeof candidate.message === "string"
				? candidate.message
				: "Video generation failed",
		details: candidate,
	};
}

/**
 * The error a provider's answer reports, whatever its status says. Some
 * providers send an empty error with every status, which is none.
 */
export function getReportedVideoError(
	answer: Record<string, unknown>,
): Record<string, unknown> | null {
	const reported: unknown =
		(Array.isArray(answer.errors) && answer.errors[0]) || answer.error;
	const error =
		typeof reported === "string" ? { message: reported } : asRecord(reported);
	return error?.code || error?.message ? error : null;
}

type VideoJobFailureCause = "provider" | "poll_error_limit" | "timeout";

/**
 * The error the customer reads from the API and in callbacks, for the
 * provider's answer to the submission or to a status poll. That answer stays
 * in `upstreamStatusResponse` and on the log row.
 */
export function clientFacingVideoJobError(
	job: { usedProvider: string; usedMode: string },
	status: string,
	upstream: Record<string, unknown>,
	cause: VideoJobFailureCause,
): VideoJobError | null {
	const error = extractVideoJobError(upstream);
	if (!error) {
		return error;
	}
	if (isStealthProvider(job.usedProvider as ProviderId)) {
		return {
			message: VIDEO_JOB_PUBLIC_ERROR_TEXT,
		};
	}
	if (job.usedMode === "api-keys" || cause === "timeout") {
		return error;
	}
	if (cause === "poll_error_limit") {
		return PLATFORM_VIDEO_JOB_ERROR;
	}
	// Some providers send an error object with every status: nothing failed yet.
	if (status === "completed" || !TERMINAL_VIDEO_STATUSES.has(status)) {
		return null;
	}
	return platformVideoJobError(error, job.usedProvider, upstream);
}
