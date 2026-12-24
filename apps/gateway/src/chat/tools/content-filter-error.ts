import { isTimeoutError } from "@/lib/timeout-config.js";

import { logger } from "@llmgateway/logger";

import { extractErrorCause } from "./extract-error-cause.js";

import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { OpenAIRateLimitSnapshot } from "@/lib/openai-rate-limit-headers.js";
import type {
	ContentFilterClassifier,
	ContentFilterModerationError,
	ContentFilterModerationErrorKind,
} from "@llmgateway/db";

/** Longest message or upstream body kept on a log line or stored evaluation. */
export const CONTENT_FILTER_ERROR_MESSAGE_MAX_LENGTH = 200;

interface ErrorWithCode extends Error {
	code?: unknown;
	cause?: unknown;
}

interface UpstreamErrorBody {
	error?: { code?: unknown; message?: unknown; type?: unknown };
	message?: unknown;
}

export interface ContentFilterErrorInput {
	source: ContentFilterClassifier;
	inputType?: "text" | "image";
	/** HTTP status of a response that came back; unset when the call threw. */
	status?: number;
	/** Parsed JSON body, or the raw text when it was not JSON. */
	response?: unknown;
	/** The thrown value, when the call threw. */
	error?: unknown;
	/** The check ran out of its time budget without a thrown TimeoutError. */
	timeout?: boolean;
	/** A 2xx body that was not a moderation response. */
	badResponse?: boolean;
	/** Message to use when nothing better can be derived. */
	message?: string;
}

function truncate(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized.length > CONTENT_FILTER_ERROR_MESSAGE_MAX_LENGTH
		? `${normalized.slice(0, CONTENT_FILTER_ERROR_MESSAGE_MAX_LENGTH - 1)}…`
		: normalized;
}

/**
 * A loggable version of an upstream body. Error pages from a CDN run to
 * several kilobytes of HTML; only their title says anything.
 */
export function summarizeUpstreamBody(body: unknown): unknown {
	if (typeof body !== "string") {
		return body;
	}
	const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1];
	if (title) {
		return truncate(title);
	}
	return truncate(body);
}

function getErrorCode(error: unknown): string | undefined {
	const visited = new Set<unknown>();
	let current: unknown = error;
	for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
		if (visited.has(current)) {
			return undefined;
		}
		visited.add(current);
		const code = (current as ErrorWithCode).code;
		if (typeof code === "string" && code.length > 0) {
			return code;
		}
		current = (current as ErrorWithCode).cause;
	}
	return undefined;
}

function upstreamMessage(response: unknown): string | undefined {
	if (typeof response === "string") {
		const summary = summarizeUpstreamBody(response);
		return typeof summary === "string" && summary.length > 0
			? summary
			: undefined;
	}
	if (typeof response !== "object" || response === null) {
		return undefined;
	}
	const body = response as UpstreamErrorBody;
	const message = body.error?.message ?? body.message;
	return typeof message === "string" && message.length > 0
		? truncate(message)
		: undefined;
}

function upstreamCode(response: unknown): string | undefined {
	if (typeof response !== "object" || response === null) {
		return undefined;
	}
	const code = (response as UpstreamErrorBody).error?.code;
	return typeof code === "string" && code.length > 0 ? code : undefined;
}

/**
 * Reduce a failed moderation call to a kind the dashboard can count and a
 * message short enough to store.
 */
export function classifyContentFilterError(
	input: ContentFilterErrorInput,
): ContentFilterModerationError {
	const { source, inputType, status, response, error } = input;
	let kind: ContentFilterModerationErrorKind;
	let code: string | undefined;
	let message: string | undefined = input.message;

	if (input.timeout || isTimeoutError(error)) {
		kind = "timeout";
		message ??= "moderation call timed out";
	} else if (error !== undefined) {
		kind = error instanceof TypeError ? "network" : "unexpected";
		code = getErrorCode(error);
		if (error instanceof Error) {
			const cause = extractErrorCause(error);
			message ??= cause ? `${error.message}: ${cause}` : error.message;
		} else {
			message ??= String(error);
		}
	} else if (status !== undefined && status >= 500) {
		kind = "upstream_5xx";
		code = upstreamCode(response);
		message ??= upstreamMessage(response) ?? `HTTP ${status}`;
	} else if (status !== undefined && status >= 400) {
		kind = "upstream_4xx";
		code = upstreamCode(response);
		message ??= upstreamMessage(response) ?? `HTTP ${status}`;
	} else if (input.badResponse || status !== undefined) {
		kind = "bad_response";
		message ??= upstreamMessage(response) ?? "unexpected moderation response";
	} else {
		kind = "unexpected";
		message ??= "moderation failed";
	}

	return {
		source,
		kind,
		...(inputType ? { inputType } : {}),
		...(status !== undefined ? { status } : {}),
		...(code ? { code } : {}),
		message: truncate(message),
	};
}

/**
 * A 4xx is usually the request's fault (an image format the classifier does
 * not take, a corrupt upload) and expected at some rate. A 401/403 rejects the
 * credential and fails every call, so it alerts like the classifier or the
 * network failing. An attempt that is retried and recovers only warns, see
 * {@link ContentFilterErrorSummary}.
 */
export function contentFilterErrorLogLevel(
	error: Pick<ContentFilterModerationError, "kind" | "status">,
): "warn" | "error" {
	if (error.kind !== "upstream_4xx") {
		return "error";
	}
	return error.status === 401 || error.status === 403 ? "error" : "warn";
}

/** The provider name each classifier logs under. */
const CLASSIFIER_LOG_PROVIDERS: Record<ContentFilterClassifier, string> = {
	openai: "openai",
	jev: "typesafe",
	internal: "internal",
};

export interface ContentFilterFailure {
	context: GatewayContentFilterContext;
	error: ContentFilterModerationError;
	/** Call-specific fields; the upstream body in it is summarized. */
	payload: Record<string, unknown>;
	thrown?: unknown;
}

/** What became of a classifier's calls in one request. */
type ContentFilterCheckOutcome =
	"recovered" | "partial" | "failed" | "canceled";

function buildFailureLogPayload(failure: ContentFilterFailure) {
	const { context, error, payload, thrown } = failure;
	const errorCause =
		thrown instanceof Error ? extractErrorCause(thrown) : undefined;
	return {
		provider: CLASSIFIER_LOG_PROVIDERS[error.source],
		mode: error.source,
		requestId: context.requestId,
		organizationId: context.organizationId,
		projectId: context.projectId,
		apiKeyId: context.apiKeyId,
		...payload,
		...("response" in payload
			? { response: summarizeUpstreamBody(payload.response) }
			: {}),
		errorKind: error.kind,
		...(error.code ? { errorCode: error.code } : {}),
		...(thrown instanceof Error
			? {
					error: thrown.message,
					errorName: thrown.name,
					...(errorCause ? { errorCause } : {}),
				}
			: {
					error: error.message,
					...(thrown !== undefined ? { errorName: typeof thrown } : {}),
				}),
	};
}

/**
 * Collects the failed classifier calls of one request and logs them as one
 * `gateway_content_filter_error` line. A failure that was retried and recovered
 * only warns; the line is an error once one final failure is. Its own fields
 * describe the last final failure at that level, or the last attempt when all
 * recovered.
 */
export class ContentFilterErrorSummary {
	private described:
		{ rank: number; failure: ContentFilterFailure } | undefined;
	private firstErrorAt: Date | undefined;
	private lastUpstreamRequestId: string | undefined;
	private failedAttempts = 0;
	private stoppedCalls = 0;
	private readonly errorCounts: Record<string, number> = {};
	private readonly keysTried = new Set<string>();
	private readonly rateLimits: Record<string, OpenAIRateLimitSnapshot> = {};
	private readonly calls = new Map<
		ContentFilterClassifier,
		{ failedAttempts: number; failed: number; verdicts: number }
	>();

	/** A provider key was sent a call. Takes the key's id, never the key. */
	public keyTried(keyId: string): void {
		this.keysTried.add(keyId);
	}

	/** OpenAI's rate-limit headers of a 429, kept once per key. */
	public keyRateLimited(
		keyId: string,
		rateLimit: OpenAIRateLimitSnapshot | undefined,
	): void {
		if (rateLimit) {
			this.rateLimits[keyId] = rateLimit;
		}
	}

	/** One attempt failed; it may still be retried. */
	public attemptFailed(failure: ContentFilterFailure): void {
		const { kind, status, source } = failure.error;
		const type = status === undefined ? kind : `${kind}:${status}`;
		this.errorCounts[type] = (this.errorCounts[type] ?? 0) + 1;
		this.failedAttempts++;
		this.firstErrorAt ??= new Date();
		const { upstreamRequestId } = failure.payload;
		if (typeof upstreamRequestId === "string" && upstreamRequestId) {
			this.lastUpstreamRequestId = upstreamRequestId;
		}
		this.callsOf(source).failedAttempts++;
		this.describe(0, failure);
	}

	/**
	 * A call ended without a verdict. `level` overrides the kind's default (a
	 * partial timeout is only a warning).
	 */
	public callFailed(
		failure: ContentFilterFailure,
		level: "warn" | "error" = contentFilterErrorLogLevel(failure.error),
	): void {
		this.callsOf(failure.error.source).failed++;
		this.describe(level === "error" ? 2 : 1, failure);
	}

	/** A call ended on the shared rate-limit decision, not on its own answer. */
	public callStopped(failure: ContentFilterFailure): void {
		this.stoppedCalls++;
		this.callFailed(failure);
	}

	/** Calls of a finished check that returned a verdict. */
	public verdicts(source: ContentFilterClassifier, count: number): void {
		this.callsOf(source).verdicts += count;
	}

	/** Write the line, if anything failed. Call once. */
	public flush(): void {
		if (!this.described) {
			return;
		}
		const { rank, failure } = this.described;
		const outcome: Partial<
			Record<ContentFilterClassifier, ContentFilterCheckOutcome>
		> = {};
		let failedCalls = 0;
		for (const [source, calls] of this.calls) {
			failedCalls += calls.failed;
			if (calls.failed > 0) {
				outcome[source] = calls.verdicts > 0 ? "partial" : "failed";
			} else if (calls.failedAttempts > 0) {
				outcome[source] = calls.verdicts > 0 ? "recovered" : "canceled";
			}
		}
		const logPayload = {
			...buildFailureLogPayload(failure),
			outcome,
			failedCalls,
			failedAttempts: this.failedAttempts,
			...(this.stoppedCalls > 0 ? { stoppedCalls: this.stoppedCalls } : {}),
			errorCounts: this.errorCounts,
			keysTried: [...this.keysTried],
			...(Object.keys(this.rateLimits).length > 0
				? { rateLimits: this.rateLimits }
				: {}),
			firstErrorAt: this.firstErrorAt?.toISOString(),
			// Of another attempt than the one described above.
			...(this.lastUpstreamRequestId &&
			this.lastUpstreamRequestId !== failure.payload.upstreamRequestId
				? { lastUpstreamRequestId: this.lastUpstreamRequestId }
				: {}),
		};
		const level = rank === 2 ? "error" : "warn";
		if (failure.thrown instanceof Error) {
			logger[level]("gateway_content_filter_error", logPayload, failure.thrown);
			return;
		}
		logger[level]("gateway_content_filter_error", logPayload);
	}

	private callsOf(source: ContentFilterClassifier) {
		let calls = this.calls.get(source);
		if (!calls) {
			calls = { failedAttempts: 0, failed: 0, verdicts: 0 };
			this.calls.set(source, calls);
		}
		return calls;
	}

	private describe(rank: number, failure: ContentFilterFailure): void {
		if (!this.described || rank >= this.described.rank) {
			this.described = { rank, failure };
		}
	}
}
