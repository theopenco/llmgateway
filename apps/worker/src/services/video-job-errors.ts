import {
	ACCOUNT_WORDING_PATTERN,
	getFinishReasonFromError,
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "@llmgateway/shared/provider-errors";

import type { InferSelectModel, tables } from "@llmgateway/db";

export type VideoJobError = NonNullable<
	InferSelectModel<typeof tables.videoJob>["error"]
>;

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

/** Fields that echo the customer's input, whose wording proves nothing. */
const ECHOED_INPUT_KEYS = new Set([
	"input",
	"prompt",
	"negative_prompt",
	"orig_prompt",
	"actual_prompt",
]);

// A failed job arrives in an HTTP 200, so its codes stand in for the status.
// Order matters: Alibaba reports a bad parameter as
// "InternalError.Algo.InvalidParameter".
const CODE_STATUSES: Array<[pattern: RegExp, status: number]> = [
	[
		/invalid(?:parameter|argument|request|input|image|video|audio|url|value)|badrequest|datainspection|missingparameter|failedprecondition|outofrange/,
		400,
	],
	[
		/ratelimit|toomanyrequests|throttl|burst|quota|resourceexhausted|overload|overdue|arrear|setlimitexceeded/,
		429,
	],
	[
		/apikey|unauthori[sz]ed|unauthenticated|authentication|permissiondenied|accessdenied|forbidden|modelnotopen|operationdenied/,
		401,
	],
	[
		/^internal|internal(?:server|service)?error|servererror|serviceerror|systemerror|unavailable|^unknown(?:error)?$|deadlineexceeded|^(?:generation|task|request)?timeout$/,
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
	9: 400,
	11: 400,
	13: 500,
	14: 503,
	16: 401,
};

// Submissions carry an HTTP status that settles these; a job failure may not.
// Tested with underscores as spaces, so codes inside a text match too.
const ACCOUNT_LIMIT_PATTERN =
	/\baccounts?\b|\bquotas?\b|\b(?:rate|usage)[ -]?limit|\btoo many requests\b|\bresource exhausted\b|\b(?:insufficient|exhausted|not enough) (?:credits?|funds|balance)\b|\bbalance (?:is )?(?:insufficient|exhausted|not enough|too low)\b|\bapi secret\b|\bgs:\/\//i;
/** Without a code, wording that blames a credential or the provider itself. */
const PROVIDER_FAILURE_PATTERNS = [
	/\bunauthori[sz]ed\b|\bnot authori[sz]ed\b|\bauthentication\b|\bforbidden\b|\b(?:permission|access) denied\b|\binvalid (?:token|credentials?)\b/i,
	/\b(?:internal|system|server|service|gateway|unknown|unexpected) (?:server |service |system )?error\b|\boverloaded\b|\bbad gateway\b/i,
	/\b(?:service|server|system) (?:is )?(?:currently |temporarily )?(?:unavailable|busy)\b/i,
	/\b(?:gateway|request|generation|upstream) (?:time-?out|timed out)\b/i,
	/\b(?:status(?: code)?|returned|http|error)[ :=]+(?:40[1235-9]|429|5\d\d)\b/i,
];

function hasAccountWording(text: string): boolean {
	return (
		ACCOUNT_WORDING_PATTERN.test(text) ||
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

function codeStatus(value: unknown): number | undefined {
	if (typeof value !== "string" && typeof value !== "number") {
		return undefined;
	}
	const numeric = Number(value);
	if (numeric >= 400 && numeric <= 599) {
		return numeric;
	}
	if (numeric in GRPC_STATUSES) {
		return GRPC_STATUSES[numeric];
	}
	const normalized = String(value)
		.toLowerCase()
		.replace(/[^a-z]/g, "");
	return CODE_STATUSES.find(([pattern]) => pattern.test(normalized))?.[1];
}

/** HTTP status equivalent of the first telling code the provider reported. */
function reportedStatus(error: VideoJobError): number | undefined {
	const details = asRecord(error.details);
	const firstDetail = Array.isArray(details?.detail)
		? details.detail[0]
		: undefined;
	for (const source of [
		error,
		details,
		asRecord(details?.error),
		asRecord(details?.details),
		asRecord(firstDetail),
	]) {
		const { code, status, type } = (source ?? {}) as Record<string, unknown>;
		for (const value of [code, status, type]) {
			const reported = codeStatus(value);
			if (reported !== undefined) {
				return reported;
			}
		}
	}
	return undefined;
}

/**
 * What the customer reads when a provider reports a job on our own credential
 * as failed. A reason about the request survives without the provider's
 * object; account, rate limit and provider failures become neutral.
 */
export function platformVideoJobError(error: VideoJobError): VideoJobError {
	const body = JSON.stringify(error, (key, value: unknown) =>
		ECHOED_INPUT_KEYS.has(key) ? undefined : value,
	);
	const text = collectText(error);
	const { code, message } = error;
	const kept = code === undefined ? { message } : { code, message };
	const reason = hasAccountWording(`${code ?? ""} ${message}`)
		? PLATFORM_VIDEO_JOB_REJECTION
		: kept;

	// A moderation block wins over the code: some arrive as an internal error.
	if (getFinishReasonFromError(400, body) === "content_filter") {
		return reason;
	}
	const status = reportedStatus(error);
	// The text also has errors that arrive as JSON inside a string.
	if ([body, text].some((value) => isProviderFailure(status ?? 400, value))) {
		return PLATFORM_VIDEO_JOB_ERROR;
	}
	if (status !== undefined) {
		return reason;
	}
	// Without a code the wording decides, details included.
	const words = text.replaceAll("_", " ");
	return hasAccountWording(text) ||
		PROVIDER_FAILURE_PATTERNS.some((pattern) => pattern.test(words))
		? PLATFORM_VIDEO_JOB_ERROR
		: kept;
}
