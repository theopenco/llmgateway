import { internalRequest } from "@/lib/internal-request.js";
import { streamSSE } from "@/lib/pending-work.js";
import { hasInvalidProviderCredentialError } from "@/lib/provider-auth-errors.js";
import { hasExhaustedProviderAccountError } from "@/lib/provider-funding-errors.js";
import { requestLogContext } from "@/lib/request-log-context.js";
import { getGatewayTimeoutMs, isTimeoutError } from "@/lib/timeout-config.js";

import { shortid } from "@llmgateway/db";
import { isContentFilterErrorText } from "@llmgateway/shared";

import { isUpstreamTermination } from "./normalize-streaming-error.js";
import { chatHopHeaders } from "./web-search-loop.js";

import type { RoutingAttempt } from "./retry-with-fallback.js";
import type { Context } from "hono";

const MAX_CHAIN_ATTEMPTS = 24;

// Whether a retry after the current failed attempt still fits the budget.
export function chainHasAttemptBudget(hop: ModelChainHop) {
	return hop.attempts.length + 1 < MAX_CHAIN_ATTEMPTS;
}

// Checked before every upstream dispatch of a hop: credential, provider and
// model attempts share one budget.
export function chainAttemptBudgetSpent(hop: ModelChainHop) {
	if (hop.attempts.length < MAX_CHAIN_ATTEMPTS) {
		return false;
	}
	hop.denied = true;
	return true;
}

export interface ModelChainHop {
	fallback: boolean;
	hasNext: boolean;
	advance: boolean;
	// Set when an admission check (rate limit, IAM, spend) refused a retry or
	// the attempt budget ran out; the chain then stops at this model.
	denied: boolean;
	attempts: RoutingAttempt[];
	finalLogId: string;
	deadline: AbortSignal;
	commitStream?: () => void;
	// Child-safety stats counted by any hop: the request counts once.
	childSafetyCounted: Set<string>;
}

// A caller or a provider cannot manufacture a retry by returning a particular
// status, response body or header. Only the pre-output provider loop can opt in.
const hops = new WeakMap<Request, ModelChainHop>();

export function getModelChainHop(request: Request) {
	return hops.get(request);
}

export async function runModelChain(
	c: Context,
	requestId: string,
	body: Record<string, unknown>,
	models: string[],
): Promise<Response> {
	const { models: _models, ...input } = body;
	// App attribution headers reach every hop, so each model's log names the app.
	const headers = chatHopHeaders(c, "chat-completions", requestId, undefined, [
		"X-Title",
		"X-OpenRouter-Title",
	]);
	const signal = c.req.raw.signal;
	const deadline = AbortSignal.timeout(getGatewayTimeoutMs());
	const attempts: RoutingAttempt[] = [];
	const finalLogId = shortid();
	const childSafetyCounted = new Set<string>();
	const logContext = requestLogContext.getStore();
	for (const [index, model] of models.entries()) {
		signal.throwIfAborted();
		deadline.throwIfAborted();
		const request = new Request(new URL("/v1/chat/completions", c.req.url), {
			method: "POST",
			headers,
			body: JSON.stringify({ ...input, model }),
			signal,
		});
		const hop: ModelChainHop = {
			fallback: index > 0,
			hasNext: index + 1 < models.length,
			advance: false,
			denied: false,
			attempts,
			finalLogId,
			deadline,
			childSafetyCounted,
		};
		if (logContext) {
			logContext.modelChain = { finalLogId, model };
		}
		hops.set(request, hop);
		const response = await internalRequest(request);
		if (!hop.advance) {
			return response;
		}
		await response.body?.cancel();
	}
	throw new Error("No chat model selected");
}

// Keep the response uncommitted until the provider loop finishes. No stream
// buffering, error-frame parsing or replay of downstream bytes is needed.
export async function streamModelAttempt(
	hop: ModelChainHop | undefined,
	...[c, write, onError]: Parameters<typeof streamSSE>
): Promise<Response> {
	if (!hop?.hasNext) {
		return streamSSE(c, write, onError);
	}
	const ready = new Promise<void>((resolve) => {
		hop.commitStream = () => {
			hop.hasNext = false;
			hop.commitStream = undefined;
			resolve();
		};
	});
	const response = streamSSE(
		c,
		async (stream) => {
			try {
				await write(stream);
			} finally {
				hop.commitStream?.();
			}
		},
		onError,
	);
	await ready;
	return response;
}

export interface AttemptFailure {
	type: string;
	status: number;
	text?: string;
	fetchError?: unknown;
	streamCode?: string;
}

export function canRetryChainAttempt(
	hop: ModelChainHop,
	failure: AttemptFailure,
) {
	if (hop.deadline.aborted || hop.attempts.length + 1 >= MAX_CHAIN_ATTEMPTS) {
		return false;
	}
	const { status, type, text = "", fetchError, streamCode } = failure;
	if (fetchError instanceof Error) {
		if (isTimeoutError(fetchError) || isUpstreamTermination(fetchError)) {
			return true;
		}
		const cause = fetchError.cause ?? fetchError;
		return (
			typeof cause === "object" &&
			cause !== null &&
			"code" in cause &&
			[
				"EAI_AGAIN",
				"ECONNREFUSED",
				"ECONNRESET",
				"ETIMEDOUT",
				"EPIPE",
			].includes(String(cause.code))
		);
	}
	if (
		type !== "upstream_error" ||
		![500, 502, 503, 504, 529].includes(status)
	) {
		return false;
	}
	if (
		streamCode &&
		status === 500 &&
		![
			"server_error",
			"overloaded_error",
			"internal_error",
			"internal_server_error",
		].includes(streamCode)
	) {
		return false;
	}
	return (
		!isContentFilterErrorText(text) &&
		!hasInvalidProviderCredentialError(text) &&
		!hasExhaustedProviderAccountError(text) &&
		!/policy|safety|content[_ -]?filter|moderation|blocked|authenticat|authoriz|forbidden|permission|quota|limit|billing|credits?|invalid[_ -]?request|context[_ -]?length|resource_exhausted|too many requests|"(?:choices|output|delta|usage|tool_calls)"\s*:/i.test(
			text,
		)
	);
}
