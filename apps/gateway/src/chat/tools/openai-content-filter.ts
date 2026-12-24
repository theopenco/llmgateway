import { setTimeout as sleep } from "node:timers/promises";

import { isEuGatewayMode } from "@/lib/eu-mode.js";
import {
	getRateLimitedModerationKeyIds,
	markModerationKeyRateLimited,
} from "@/lib/moderation-key-spread.js";
import { readModerationSettings } from "@/lib/moderation-settings.js";
import { readOpenAIRateLimitHeaders } from "@/lib/openai-rate-limit-headers.js";
import { isCancellationError, isTimeoutError } from "@/lib/timeout-config.js";

import { getProviderHeaders } from "@llmgateway/actions";
import { logger } from "@llmgateway/logger";
import { randomFloatBetween } from "@llmgateway/shared/random";

import {
	hasContentFilterCredential,
	markContentFilterCredentialRateLimited,
	reportContentFilterCredentialResult,
	resolveContentFilterCredential,
	type ContentFilterCredential,
} from "./content-filter-credential.js";
import {
	classifyContentFilterError,
	type ContentFilterFailure,
} from "./content-filter-error.js";
import {
	getContentFilterRequestState,
	type ContentFilterRequestState,
	type ModerationRateLimits,
} from "./content-filter-request-state.js";
import {
	moderationCacheKey,
	readModerationCache,
	writeModerationCache,
	type CachedModerationResult,
} from "./moderation-cache.js";

import type {
	ModerationApiPayload,
	ContentFilterModerationError,
} from "@llmgateway/db";
import type { BaseMessage, MessageContent } from "@llmgateway/models";
import type { ContentFilterInternalScope } from "@llmgateway/shared";

export interface GatewayContentFilterContext {
	requestId: string;
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	/**
	 * Child-safety stats already counted for this request, shared by the hops
	 * of a model fallback chain.
	 */
	childSafetyCounted?: Set<string>;
	/** See {@link getContentFilterRequestState}. */
	requestState?: ContentFilterRequestState;
	/** Rate limits this check keeps apart from the request's: a shadow's. */
	rateLimits?: ModerationRateLimits;
}

interface OpenAIModerationImagePart {
	type: "image_url";
	image_url: {
		url: string;
	};
}

interface OpenAIModerationTextPart {
	type: "text";
	text: string;
}

type OpenAIModerationInputPart =
	OpenAIModerationImagePart | OpenAIModerationTextPart;

type OpenAIModerationInput = string | string[] | OpenAIModerationInputPart[];

type OpenAIModerationRequest =
	| { kind: "text"; input: string[] }
	| { kind: "image"; input: OpenAIModerationInput };

export interface OpenAIModerationResult {
	flagged?: boolean;
	categories?: Record<string, boolean>;
	category_scores?: Record<string, number>;
	category_applied_input_types?: Record<string, string[]>;
	/** Set by the gateway: the input this result scored; absent means text. */
	input_type?: "text" | "image";
	/** Internal classifier only: the rules that made it block. */
	rules?: string[];
}

/**
 * A classifier's text scoring on its own, without any image result: how many of
 * its text chunks it scored, and the scores.
 */
export interface ContentFilterTextCheck {
	expected: number;
	scored: number;
	results: OpenAIModerationResult[];
}

export interface OpenAIContentFilterCheckResult {
	/**
	 * Absent when the request had no text to read. Kept when the check as a
	 * whole ran out of time and `results` is empty.
	 */
	textCheck?: ContentFilterTextCheck;
	flagged: boolean;
	model: string;
	upstreamRequestId: string | null;
	results: OpenAIModerationResult[];
	responses: ModerationApiPayload[];
	/** Moderation calls that failed, in call order. */
	errors: ContentFilterModerationError[];
}

interface OpenAIContentFilterRequestResult {
	success: boolean;
	response: OpenAIContentFilterCheckResult;
}

type OpenAIModerationAttempt =
	| { success: true; response: OpenAIContentFilterCheckResult }
	| {
			success: false;
			failure: ContentFilterFailure;
			upstreamRequestId: string | null;
			/** From a 429's `retry-after-ms` / `retry-after` headers. */
			retryAfterMs?: number;
	  };

const OPENAI_MODERATION_MODEL = "omni-moderation-latest";
const OPENAI_MODERATION_PATH = "/v1/moderations";
const OPENAI_MODERATION_TIMEOUT_MS = 60_000;
/** Attempts per moderation call, retries of every kind included. */
const OPENAI_MODERATION_MAX_ATTEMPTS = 3;
const OPENAI_MODERATION_RETRY_DELAY_MS = 100;
/** Jitter ceiling before retrying a 429 on another credential. */
const OPENAI_MODERATION_SWITCH_CREDENTIAL_DELAY_MS = 50;
/** Backoff base for a 429 retried on the same credential, doubled per attempt. */
const OPENAI_MODERATION_RATE_LIMIT_BACKOFF_MS = 250;
/**
 * Longest pause before a retry. The chat request may be waiting on the
 * verdict, so a longer `retry-after` fails open instead.
 */
const OPENAI_MODERATION_MAX_RETRY_DELAY_MS = 2_000;
const DEFAULT_OPENAI_MODERATION_SCORE_THRESHOLD = 0.75;
/**
 * Bytes per text input. omni-moderation scores input past 4,096 tokens as all
 * zeros, without an error, so text goes in as an array of chunks, each scored
 * on its own. Base64 and minified JSON run up to ~0.75 tokens per byte, so
 * 4 KiB stays under the limit for any text.
 */
const OPENAI_MODERATION_CHUNK_BYTES = 4_096;
/** Byte budget of the latest turn, the same as the internal classifier's. */
const OPENAI_MODERATION_LATEST_TURN_MAX_BYTES = 65_536;
/** Chunk cap when reading the whole conversation: the newest 256 KiB. */
const OPENAI_MODERATION_MAX_TEXT_CHUNKS = 64;

function getOpenAIModerationScoreThreshold(): number {
	const envValue = process.env.LLM_CONTENT_FILTER_OPENAI_SCORE_THRESHOLD;

	if (!envValue || envValue.trim() === "") {
		return DEFAULT_OPENAI_MODERATION_SCORE_THRESHOLD;
	}

	const parsedThreshold = Number(envValue);
	if (
		!Number.isFinite(parsedThreshold) ||
		parsedThreshold < 0 ||
		parsedThreshold > 1
	) {
		return DEFAULT_OPENAI_MODERATION_SCORE_THRESHOLD;
	}

	return parsedThreshold;
}

function buildTextSummary(message: BaseMessage): string | null {
	const segments: string[] = [];

	if (typeof message.content === "string") {
		if (message.content.trim().length > 0) {
			segments.push(message.content.trim());
		}
	} else if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (part.type === "text" && part.text.trim().length > 0) {
				segments.push(part.text.trim());
				continue;
			}

			if (part.type === "tool_use") {
				segments.push(
					`tool_use ${part.name}: ${JSON.stringify(part.input ?? {})}`,
				);
				continue;
			}

			if (part.type === "tool_result") {
				// The content is a block array when a client-side tool search
				// answered with tool_reference blocks; there is no user text in
				// those, so only the string form is worth screening.
				const text =
					typeof part.content === "string" ? part.content.trim() : "";
				if (text.length > 0) {
					segments.push(`tool_result: ${text}`);
				}
			}
		}
	}

	if (message.tool_calls && message.tool_calls.length > 0) {
		segments.push(`tool_calls: ${JSON.stringify(message.tool_calls)}`);
	}

	if (message.tool_call_id) {
		segments.push(`tool_call_id: ${message.tool_call_id}`);
	}

	if (segments.length === 0) {
		return null;
	}

	return `${message.role}: ${segments.join("\n")}`;
}

function toModerationImagePart(
	part: MessageContent,
): OpenAIModerationImagePart | null {
	if (part.type === "image_url") {
		return {
			type: "image_url",
			image_url: {
				url: part.image_url.url,
			},
		};
	}

	if (part.type === "image") {
		return {
			type: "image_url",
			image_url: {
				url: `data:${part.source.media_type};base64,${part.source.data}`,
			},
		};
	}

	return null;
}

export function buildOpenAIContentFilterTextInput(
	messages: BaseMessage[],
): string {
	return messages.map(buildTextSummary).filter(Boolean).join("\n\n");
}

export function buildOpenAIContentFilterImageInputs(
	messages: BaseMessage[],
): OpenAIModerationInput[] {
	const inputs: OpenAIModerationInput[] = [];
	for (const message of messages) {
		if (!Array.isArray(message.content)) {
			continue;
		}

		for (const part of message.content) {
			const imagePart = toModerationImagePart(part);
			if (imagePart) {
				inputs.push([imagePart]);
			}
		}
	}

	return inputs;
}

/**
 * Split text into pieces of at most `maxBytes` UTF-8 bytes, for a classifier
 * that refuses or silently misreads longer input. Splits never cut through a
 * multi-byte character.
 */
export function chunkModerationText(text: string, maxBytes: number): string[] {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= maxBytes) {
		return text.length > 0 ? [text] : [];
	}

	const chunks: string[] = [];
	let start = 0;
	while (start < bytes.length) {
		const end = Math.min(start + maxBytes, bytes.length);
		const chunk = utf8Slice(bytes, start, end);
		if (chunk.length === 0) {
			break;
		}
		chunks.push(chunk);
		start += new TextEncoder().encode(chunk).length;
	}
	return chunks;
}

function utf8Slice(bytes: Uint8Array, start: number, end: number): string {
	// Move both edges off UTF-8 continuation bytes (0b10xxxxxx) so no
	// character is cut in half.
	while (start < end && (bytes[start]! & 0xc0) === 0x80) {
		start++;
	}
	while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) {
		end--;
	}
	// `ignoreBOM`: a U+FEFF at a chunk start is text, not a byte order mark.
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
		bytes.subarray(start, end),
	);
}

/**
 * Fit text into `maxBytes`, keeping its start and its end: an instruction can
 * sit on either side of a pasted document or tool output.
 */
export function truncateMiddle(text: string, maxBytes: number): string {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= maxBytes) {
		return text;
	}
	if (maxBytes <= 0) {
		return "";
	}
	const head = Math.floor(maxBytes / 4);
	const tail = maxBytes - head - 1;
	return `${utf8Slice(bytes, 0, head)}\n${utf8Slice(bytes, bytes.length - tail, bytes.length)}`;
}

/**
 * The system prompt plus the latest turn (everything after the last assistant
 * message), within `maxBytes`. Earlier turns were already screened when they
 * were the latest one, and re-sending a long agent history on every request is
 * slow — it also dilutes the verdict, since benign padding can suppress a
 * block. The latest turn gets the byte budget first.
 */
export function buildLatestTurnModerationText(
	messages: BaseMessage[],
	maxBytes: number,
): string {
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]!.role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	const latest = buildOpenAIContentFilterTextInput(
		messages.slice(lastAssistant + 1).filter((m) => m.role !== "system"),
	);
	const system = buildOpenAIContentFilterTextInput(
		messages.filter((m) => m.role === "system"),
	);
	const separator = "\n\n";
	const latestText = truncateMiddle(latest, maxBytes);
	const remaining =
		maxBytes -
		new TextEncoder().encode(latestText).length -
		new TextEncoder().encode(separator).length;
	const systemText = truncateMiddle(system, remaining);
	return [systemText, latestText].filter(Boolean).join(separator);
}

/**
 * The text chunks one moderation call scores. `latest_turn` reads what the
 * internal classifier reads; `full` reads the whole conversation, keeping the
 * newest chunks when it runs past the cap.
 */
export function buildOpenAIContentFilterTextChunks(
	messages: BaseMessage[],
	scope: ContentFilterInternalScope,
): string[] {
	if (scope === "latest_turn") {
		return chunkModerationText(
			buildLatestTurnModerationText(
				messages,
				OPENAI_MODERATION_LATEST_TURN_MAX_BYTES,
			),
			OPENAI_MODERATION_CHUNK_BYTES,
		);
	}
	const maxBytes =
		OPENAI_MODERATION_CHUNK_BYTES * OPENAI_MODERATION_MAX_TEXT_CHUNKS;
	const text = buildOpenAIContentFilterTextInput(messages);
	const bytes = new TextEncoder().encode(text);
	const newest =
		bytes.length > maxBytes
			? utf8Slice(bytes, bytes.length - maxBytes, bytes.length)
			: text;
	// Splits that back off a multi-byte character can add one chunk.
	return chunkModerationText(newest, OPENAI_MODERATION_CHUNK_BYTES).slice(
		-OPENAI_MODERATION_MAX_TEXT_CHUNKS,
	);
}

function buildOpenAIContentFilterRequests(
	messages: BaseMessage[],
	scope: ContentFilterInternalScope,
): OpenAIModerationRequest[] {
	const requests: OpenAIModerationRequest[] = [];
	const textChunks = buildOpenAIContentFilterTextChunks(messages, scope);
	const imageInputs = buildOpenAIContentFilterImageInputs(messages);

	if (textChunks.length > 0) {
		requests.push({
			kind: "text",
			input: textChunks,
		});
	}

	for (const imageInput of imageInputs) {
		requests.push({
			kind: "image",
			input: imageInput,
		});
	}

	return requests;
}

function parseModerationResponse(
	responseJson: unknown,
): ModerationApiPayload | null {
	if (typeof responseJson !== "object" || responseJson === null) {
		return null;
	}

	const candidate = responseJson as { results?: unknown };
	if (!Array.isArray(candidate.results)) {
		return null;
	}

	return responseJson as ModerationApiPayload;
}

function getMatchedCategoryScores(result: OpenAIModerationResult): string[] {
	return Object.entries(result.category_scores ?? {})
		.filter(([, score]) => score > getOpenAIModerationScoreThreshold())
		.map(([category]) => category);
}

function isOpenAIModerationResultFlagged(
	result: OpenAIModerationResult,
): boolean {
	return getMatchedCategoryScores(result).length > 0;
}

function getFlaggedCategories(results: OpenAIModerationResult[]): string[] {
	const categories = new Set<string>();

	for (const result of results) {
		for (const category of getMatchedCategoryScores(result)) {
			categories.add(category);
		}
	}

	return [...categories];
}

function logModerationResult(
	context: GatewayContentFilterContext,
	payload: Record<string, unknown>,
) {
	logger.debug("gateway_content_filter", {
		provider: "openai",
		mode: "openai",
		requestId: context.requestId,
		organizationId: context.organizationId,
		projectId: context.projectId,
		apiKeyId: context.apiKeyId,
		...payload,
	});
}

function isRateLimitedModerationError(
	error: ContentFilterModerationError,
): boolean {
	return error.kind === "upstream_4xx" && error.status === 429;
}

/**
 * A connection reset or 5xx is usually gone on the next try, and a 429 on
 * another credential or after a short backoff. A timeout has spent the budget,
 * and any other 4xx or a malformed body would fail again.
 */
function isTransientModerationError(
	error: ContentFilterModerationError,
): boolean {
	return error.kind === "network" || error.kind === "upstream_5xx";
}

/**
 * An internal-only credential the provider refuses to serve. The call moves to
 * another credential; a shared one is left as is, customer traffic reports it.
 */
function isRejectedInternalCredential(
	credential: ContentFilterCredential,
	error: ContentFilterModerationError,
): boolean {
	return (
		credential.internalOnly === true &&
		error.kind === "upstream_4xx" &&
		(error.status === 401 || error.status === 402 || error.status === 403)
	);
}

/** Milliseconds a 429 asks to wait, from `retry-after-ms` or `retry-after`. */
export function parseRetryAfterMs(
	headers: Headers,
	now = Date.now(),
): number | undefined {
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs !== null && retryAfterMs.trim() !== "") {
		const ms = Number(retryAfterMs);
		if (Number.isFinite(ms) && ms >= 0) {
			return ms;
		}
	}
	const retryAfter = headers.get("retry-after");
	if (retryAfter === null || retryAfter.trim() === "") {
		return undefined;
	}
	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return seconds * 1000;
	}
	const date = Date.parse(retryAfter);
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * The pause before the next attempt, or null to give up. A 429 moves to
 * another credential after a short jittered pause. On the same credential it
 * backs off exponentially with jitter, waiting out `retry-after` only when
 * that fits both the cap and the remaining budget.
 */
export function getModerationRetryDelayMs(
	error: ContentFilterModerationError,
	attempt: number,
	options: {
		sameCredential: boolean;
		remainingMs: number;
		retryAfterMs?: number;
	},
): number | null {
	if (!isRateLimitedModerationError(error)) {
		return OPENAI_MODERATION_RETRY_DELAY_MS;
	}
	let delayMs: number;
	if (options.sameCredential) {
		const growth = 2 ** (attempt - 1);
		const half = (OPENAI_MODERATION_RATE_LIMIT_BACKOFF_MS * growth) / 2;
		const backoff = randomFloatBetween(half, half * 2);
		delayMs = Math.max(backoff, options.retryAfterMs ?? 0);
	} else {
		delayMs = randomFloatBetween(
			0,
			OPENAI_MODERATION_SWITCH_CREDENTIAL_DELAY_MS,
		);
	}
	return delayMs < maxModerationRetryPauseMs(options.remainingMs)
		? delayMs
		: null;
}

function createFailedOpenAIContentFilterResult(
	upstreamRequestId: string | null = null,
	errors: ContentFilterModerationError[] = [],
): OpenAIContentFilterCheckResult {
	return {
		flagged: false,
		model: OPENAI_MODERATION_MODEL,
		upstreamRequestId,
		results: [],
		responses: [],
		errors,
	};
}

/**
 * Whether a moderation call could be made at all. Lets deployments without an
 * OpenAI credential skip the tiered filter instead of failing open per request.
 */
export async function hasOpenAIContentFilterCredential(): Promise<boolean> {
	// EU mode: OpenAI moderation runs outside the EU.
	if (isEuGatewayMode()) {
		return false;
	}
	return await hasContentFilterCredential("openai");
}

/** The longest pause a retry may take now. */
function maxModerationRetryPauseMs(remainingMs: number): number {
	return Math.min(OPENAI_MODERATION_MAX_RETRY_DELAY_MS, remainingMs);
}

/**
 * The rate-limited credentials, when each one this call could use has answered
 * the request with a 429 and cannot be used again within the longest retry
 * pause. The lookup takes time, so ask `areRateLimited` before acting on it.
 */
async function findRateLimitedCredentials(
	rateLimits: ModerationRateLimits,
	rejectedIds: ReadonlySet<string>,
	context: GatewayContentFilterContext,
	signal: AbortSignal,
	deadline: number,
): Promise<ReadonlySet<string> | undefined> {
	const blockedIds = rateLimits.blockedFor(
		maxModerationRetryPauseMs(deadline - Date.now()),
	);
	if (blockedIds.size === 0) {
		return undefined;
	}
	const unusableIds = new Set([...blockedIds, ...rejectedIds]);
	// The lookup returns an avoided credential only when no other is left.
	// Which one goes first does not matter here, so key spreading is left out.
	const available = await resolveRetryCredential(
		false,
		unusableIds,
		context,
		signal,
		{ advanceRoundRobin: false },
	);
	return available && unusableIds.has(available.id) ? blockedIds : undefined;
}

/**
 * One moderation call, each attempt on a credential picked for it. A network
 * error or 5xx retries once on the same credential; a 429 retries up to twice,
 * on another credential when one exists; at most three attempts in all. A
 * rejected internal-only credential is replaced by another one.
 * With the `stopRateLimitedModeration` setting, no attempt starts, the first
 * included, while every credential is rate limited for this request: the call
 * then ends with its own last failure, or with the request's last 429 when it
 * made no attempt.
 */
async function runOpenAIContentFilterRequest(
	request: OpenAIModerationRequest,
	context: GatewayContentFilterContext,
	signal: AbortSignal,
	deadline: number,
	state: ContentFilterRequestState,
): Promise<OpenAIContentFilterRequestResult> {
	const fail = (
		failure: ContentFilterFailure,
		upstreamRequestId: string | null,
	): OpenAIContentFilterRequestResult => ({
		success: false,
		response: createFailedOpenAIContentFilterResult(upstreamRequestId, [
			failure.error,
		]),
	});
	/** Credentials that answered 429 in this call, by when they may retry. */
	const retryAt = new Map<string, number>();
	/** Internal-only credentials the provider refused in this call. */
	const rejectedIds = new Set<string>();
	const retriesLeft = { rateLimit: 2, transient: 1 };
	const { spreadKeys, stopWhenRateLimited } = await readModerationSettings();
	const rateLimits = context.rateLimits ?? state.rateLimits;
	const findRateLimited = async () =>
		stopWhenRateLimited
			? await findRateLimitedCredentials(
					rateLimits,
					rejectedIds,
					context,
					signal,
					deadline,
				)
			: undefined;
	/** Whether none of them came free since. */
	const areRateLimited = (ids: ReadonlySet<string>) => {
		const blockedIds = rateLimits.blockedFor(
			maxModerationRetryPauseMs(deadline - Date.now()),
		);
		return [...ids].every((id) => blockedIds.has(id) || rejectedIds.has(id));
	};
	let credential: ContentFilterCredential | undefined;
	let previous: ContentFilterFailure | undefined;
	let upstreamRequestId: string | null = null;
	for (let attempt = 1; ; attempt++) {
		const limitedIds = await findRateLimited();
		// Nothing may be awaited from this check to the end of the call: the
		// verdict of another call could free a key in between.
		if (limitedIds && areRateLimited(limitedIds)) {
			const last = previous ?? rateLimits.last;
			if (last) {
				const failure = {
					...last,
					context,
					error: { ...last.error, inputType: request.kind },
					payload: { ...last.payload, inputType: request.kind },
				};
				state.errors.callStopped(failure);
				return fail(failure, upstreamRequestId);
			}
		}
		credential ??= await resolveOpenAIModerationCredential(
			spreadKeys,
			new Set(),
		);
		state.errors.keyTried(credential.id);
		const callEnded = rateLimits.callSent(credential.id);
		let gotVerdict = false;
		let result: Awaited<ReturnType<typeof attemptOpenAIContentFilterRequest>>;
		try {
			result = await attemptOpenAIContentFilterRequest(
				request,
				context,
				credential,
				signal,
				state,
			);
			gotVerdict = result.success;
		} finally {
			callEnded(gotVerdict);
		}
		if (result.success) {
			return result;
		}

		const { failure } = result;
		previous = failure;
		upstreamRequestId = result.upstreamRequestId;
		state.errors.attemptFailed(failure);
		const rateLimited = isRateLimitedModerationError(failure.error);
		const rejected = isRejectedInternalCredential(credential, failure.error);
		if (rejected) {
			rejectedIds.add(credential.id);
		}
		const retryKind = rateLimited
			? "rateLimit"
			: rejected || isTransientModerationError(failure.error)
				? "transient"
				: null;
		if (rateLimited) {
			markContentFilterCredentialRateLimited(
				credential.id,
				result.retryAfterMs,
			);
			markModerationKeyRateLimited(credential.id, result.retryAfterMs);
			retryAt.set(credential.id, Date.now() + (result.retryAfterMs ?? 0));
			rateLimits.record(credential.id, result.retryAfterMs, failure);
		}
		let next: ContentFilterCredential | undefined;
		let delayMs: number | null = null;
		if (
			retryKind &&
			retriesLeft[retryKind] > 0 &&
			attempt < OPENAI_MODERATION_MAX_ATTEMPTS
		) {
			next =
				rateLimited || rejected
					? await resolveRetryCredential(
							spreadKeys,
							new Set([...retryAt.keys(), ...rejectedIds]),
							context,
							signal,
							// No turn for a retry that is about to be stopped.
							{ advanceRoundRobin: !(await findRateLimited()) },
						)
					: credential;
			if (next && rejectedIds.has(next.id)) {
				next = undefined;
			}
			if (next) {
				// A credential that already answered 429 keeps its own retry-after.
				const nextRetryAt = retryAt.get(next.id);
				delayMs = getModerationRetryDelayMs(failure.error, attempt, {
					sameCredential: nextRetryAt !== undefined,
					remainingMs: deadline - Date.now(),
					retryAfterMs:
						nextRetryAt === undefined
							? undefined
							: Math.max(0, nextRetryAt - Date.now()),
				});
			}
		}
		if (!retryKind || !next || delayMs === null) {
			state.errors.callFailed(failure);
			return fail(failure, upstreamRequestId);
		}
		retriesLeft[retryKind]--;
		// No abort signal: the delay fits the budget, and the next fetch rejects
		// at once if the request was cancelled meanwhile.
		await sleep(delayMs);
		credential = next;
	}
}

/**
 * The credential to retry a 429 on, or undefined when the lookup fails: the
 * call then ends with its 429 instead of failing its sibling calls.
 */
async function resolveRetryCredential(
	spreadKeys: boolean,
	avoidIds: ReadonlySet<string>,
	context: GatewayContentFilterContext,
	signal: AbortSignal,
	options?: { advanceRoundRobin?: boolean },
): Promise<ContentFilterCredential | undefined> {
	try {
		return await resolveOpenAIModerationCredential(
			spreadKeys,
			avoidIds,
			options,
		);
	} catch (error) {
		if (signal.aborted || isCancellationError(error)) {
			throw error;
		}
		logger.warn("Moderation retry credential lookup failed", {
			requestId: context.requestId,
			error,
		});
		return undefined;
	}
}

/**
 * Gateway-internal safety filter: always the base credential, never the
 * enterprise-plan env override. Managed credentials replace the env vars for
 * their provider, so once OpenAI has one the moderation call uses it and never
 * reads `LLM_OPENAI_API_KEY`; when none can serve it, this throws and the
 * filter fails open.
 */
async function resolveOpenAIModerationCredential(
	spreadKeys: boolean,
	avoidIds: ReadonlySet<string>,
	options?: { advanceRoundRobin?: boolean },
): Promise<ContentFilterCredential> {
	return await resolveContentFilterCredential(
		"openai",
		OPENAI_MODERATION_PATH,
		OPENAI_MODERATION_MODEL,
		avoidIds,
		spreadKeys
			? { ...options, spreadPastIds: getRateLimitedModerationKeyIds() }
			: options,
	);
}

/**
 * The text check, served from the per-chunk cache where it can be: only the
 * chunks that miss go upstream, in one call, and the verdicts come back in
 * chunk order. Fresh verdicts are cached; failures never are.
 */
async function runCachedTextModeration(
	chunks: string[],
	context: GatewayContentFilterContext,
	signal: AbortSignal,
	requestSignal: AbortSignal | undefined,
	deadline: number,
	state: ContentFilterRequestState,
): Promise<
	OpenAIContentFilterRequestResult & { cacheHits: number; cacheMisses: number }
> {
	const keys = chunks.map((chunk) =>
		moderationCacheKey(context.organizationId, OPENAI_MODERATION_MODEL, chunk),
	);
	const cached = await readModerationCache(keys);
	const missIndexes = chunks.flatMap((_, index) =>
		cached?.[index] ? [] : [index],
	);
	const hitResults = (cached ?? []).filter(
		(result): result is CachedModerationResult => result !== undefined,
	);
	const upstream =
		missIndexes.length > 0
			? await runOpenAIContentFilterRequest(
					{ kind: "text", input: missIndexes.map((index) => chunks[index]!) },
					context,
					signal,
					deadline,
					state,
				).catch((error: unknown) => {
					// Out of budget with cached verdicts in hand: keep them, a
					// cached violation still blocks. A caller abort propagates.
					if (
						hitResults.length === 0 ||
						requestSignal?.aborted ||
						!isTimeoutError(error)
					) {
						throw error;
					}
					const moderationError = classifyContentFilterError({
						source: "openai",
						inputType: "text",
						error,
					});
					const failure = {
						context,
						error: moderationError,
						payload: {
							inputType: "text",
							timeout: true,
							cacheHits: hitResults.length,
						},
						thrown: error,
					};
					state.errors.attemptFailed(failure);
					state.errors.callFailed(failure);
					return {
						success: false,
						response: createFailedOpenAIContentFilterResult(null, [
							moderationError,
						]),
					};
				})
			: null;
	const cacheStats = {
		cacheHits: hitResults.length,
		cacheMisses: missIndexes.length,
	};
	const upstreamResults = upstream?.success ? upstream.response.results : [];
	const aligned = upstreamResults.length === missIndexes.length;
	// Skip the write when the read failed: the cache is likely down.
	if (cached && upstream?.success && aligned) {
		writeModerationCache(
			missIndexes.map((index, position) => ({
				key: keys[index]!,
				result: upstreamResults[position]!,
			})),
		);
	}
	if (upstream && hitResults.length === 0) {
		return { ...upstream, ...cacheStats };
	}

	let nextUpstream = 0;
	const results: OpenAIModerationResult[] = chunks.flatMap((_, index) => {
		const hit = cached?.[index];
		if (hit) {
			return [hit];
		}
		const fresh = aligned ? upstreamResults[nextUpstream++] : undefined;
		return fresh ? [fresh] : [];
	});
	if (!aligned) {
		results.push(...upstreamResults);
	}
	const cachedResponse: ModerationApiPayload = {
		model: OPENAI_MODERATION_MODEL,
		cached: true,
		results: hitResults.map((result) => ({ ...result })),
	};
	return {
		// Any verdict at all counts: a flagged cached chunk still blocks when
		// the call for the rest failed, whose error is reported alongside.
		success: true,
		response: {
			flagged: results.some((result) =>
				isOpenAIModerationResultFlagged(result),
			),
			model: upstream?.success
				? upstream.response.model
				: OPENAI_MODERATION_MODEL,
			upstreamRequestId: upstream?.response.upstreamRequestId ?? null,
			results,
			responses: [
				...(upstream?.success ? upstream.response.responses : []),
				cachedResponse,
			],
			errors: upstream?.response.errors ?? [],
		},
		...cacheStats,
	};
}

async function attemptOpenAIContentFilterRequest(
	request: OpenAIModerationRequest,
	context: GatewayContentFilterContext,
	credential: ContentFilterCredential,
	signal: AbortSignal,
	state: ContentFilterRequestState,
): Promise<OpenAIModerationAttempt> {
	const startTime = Date.now();
	let upstreamResponse: Response;
	let upstreamText: string;

	try {
		upstreamResponse = await fetch(credential.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Client-Request-Id": context.requestId,
				...getProviderHeaders("openai", credential.providerToken, {
					requestId: context.requestId,
				}),
			},
			body: JSON.stringify({
				model: OPENAI_MODERATION_MODEL,
				input: request.input,
			}),
			signal,
		});
		upstreamText = await upstreamResponse.text();
	} catch (error) {
		if (!isCancellationError(error)) {
			reportContentFilterCredentialResult(
				credential,
				OPENAI_MODERATION_MODEL,
				0,
			);
		}
		if (signal.aborted || isCancellationError(error)) {
			throw error;
		}

		return {
			success: false,
			failure: {
				context,
				error: classifyContentFilterError({
					source: "openai",
					inputType: request.kind,
					error,
				}),
				payload: {
					durationMs: Date.now() - startTime,
					inputType: request.kind,
					timeout: isTimeoutError(error),
				},
				thrown: error,
			},
			upstreamRequestId: null,
		};
	}

	reportContentFilterCredentialResult(
		credential,
		OPENAI_MODERATION_MODEL,
		upstreamResponse.status,
		upstreamText,
	);

	let responseJson: unknown = null;
	if (upstreamText.length > 0) {
		try {
			responseJson = JSON.parse(upstreamText);
		} catch {
			responseJson = upstreamText;
		}
	}

	if (upstreamResponse.status === 429) {
		state.errors.keyRateLimited(
			credential.id,
			readOpenAIRateLimitHeaders(upstreamResponse.headers),
		);
	}

	const upstreamRequestId = upstreamResponse.headers.get("x-request-id");
	const moderationResponse = upstreamResponse.ok
		? parseModerationResponse(responseJson)
		: null;
	if (!moderationResponse) {
		return {
			success: false,
			failure: {
				context,
				error: classifyContentFilterError({
					source: "openai",
					inputType: request.kind,
					status: upstreamResponse.status,
					response: responseJson,
					badResponse: upstreamResponse.ok,
				}),
				payload: {
					durationMs: Date.now() - startTime,
					inputType: request.kind,
					status: upstreamResponse.status,
					statusText: upstreamResponse.statusText,
					upstreamRequestId,
					response: responseJson,
				},
			},
			upstreamRequestId,
			retryAfterMs: parseRetryAfterMs(upstreamResponse.headers),
		};
	}

	return {
		success: true,
		response: {
			flagged: (moderationResponse.results ?? []).some((result) =>
				isOpenAIModerationResultFlagged(result),
			),
			model: moderationResponse.model ?? OPENAI_MODERATION_MODEL,
			upstreamRequestId,
			results: moderationResponse.results ?? [],
			responses: [moderationResponse],
			errors: [],
		},
	};
}

/** Results that carry a score; an entry without one judged nothing. */
function countScoredResults(results: OpenAIModerationResult[]): number {
	return results.filter((result) =>
		Object.values(result.category_scores ?? {}).some(Number.isFinite),
	).length;
}

export async function checkOpenAIContentFilter(
	messages: BaseMessage[],
	context: GatewayContentFilterContext,
	requestSignal?: AbortSignal,
	options?: {
		/**
		 * Input kinds to moderate. Defaults to both. The Jev classifier is text
		 * only, so it delegates just the image parts here.
		 */
		kinds?: ("text" | "image")[];
		/** What the text check reads. Images are always read whole. */
		scope?: ContentFilterInternalScope;
		/**
		 * Called with the text scoring as soon as it is in, images or not; null
		 * when there is no text to read.
		 */
		onTextCheck?: (check: ContentFilterTextCheck | null) => void;
	},
): Promise<OpenAIContentFilterCheckResult> {
	// Last line of defence: request content never leaves the EU.
	if (isEuGatewayMode()) {
		logger.error("OpenAI content filter refused in EU mode", {
			requestId: context.requestId,
		});
		return createFailedOpenAIContentFilterResult();
	}
	const startTime = Date.now();
	const kinds = options?.kinds ?? ["text", "image"];
	const scope = options?.scope ?? "latest_turn";
	const moderationRequests = buildOpenAIContentFilterRequests(
		messages,
		scope,
	).filter((request) => kinds.includes(request.kind));
	const imageInputs = kinds.includes("image")
		? buildOpenAIContentFilterImageInputs(messages)
		: [];

	if (moderationRequests.length === 0) {
		logModerationResult(context, {
			durationMs: Date.now() - startTime,
			flagged: false,
			model: OPENAI_MODERATION_MODEL,
			upstreamRequestId: null,
			hasImages: false,
			requestCount: 0,
			imageRequestCount: 0,
			flaggedCategories: [],
			results: [],
		});

		return createFailedOpenAIContentFilterResult();
	}

	const expectedText =
		moderationRequests.find((request) => request.kind === "text")?.input
			.length ?? 0;
	const signal = requestSignal
		? AbortSignal.any([
				AbortSignal.timeout(OPENAI_MODERATION_TIMEOUT_MS),
				requestSignal,
			])
		: AbortSignal.timeout(OPENAI_MODERATION_TIMEOUT_MS);

	const deadline = startTime + OPENAI_MODERATION_TIMEOUT_MS;
	const state = getContentFilterRequestState(context);
	const release = state.hold();
	let cacheHits = 0;
	let cacheMisses = 0;
	let textCheck: ContentFilterTextCheck | undefined;
	if (expectedText === 0) {
		options?.onTextCheck?.(null);
	}

	try {
		const moderationResults = await Promise.all(
			moderationRequests.map(async (request) => {
				if (request.kind === "image") {
					// Held on its own: it can outlive a check that threw.
					return await state.holdWhile(
						runOpenAIContentFilterRequest(
							request,
							context,
							signal,
							deadline,
							state,
						),
					);
				}
				const result = await state.holdWhile(
					runCachedTextModeration(
						request.input,
						context,
						signal,
						requestSignal,
						deadline,
						state,
					),
				);
				cacheHits = result.cacheHits;
				cacheMisses = result.cacheMisses;
				textCheck = {
					expected: expectedText,
					scored: countScoredResults(result.response.results),
					results: result.response.results,
				};
				options?.onTextCheck?.(textCheck);
				return result;
			}),
		);

		// A verdict served entirely from the cache never touched the signal.
		requestSignal?.throwIfAborted();
		const errors = moderationResults.flatMap(
			(result) => result.response.errors,
		);
		const successfulResults = moderationResults
			.filter((result) => result.success)
			.map((result) => result.response);
		state.errors.verdicts("openai", successfulResults.length);
		const results = moderationResults.flatMap((result, index) => {
			if (!result.success) {
				return [];
			}
			const inputType = moderationRequests[index]?.kind ?? "text";
			return result.response.results.map((moderation) => ({
				...moderation,
				input_type: inputType,
			}));
		});
		const responses = successfulResults.flatMap((result) => result.responses);
		const flagged = successfulResults.some((result) => result.flagged);
		const model = successfulResults[0]?.model ?? OPENAI_MODERATION_MODEL;
		const upstreamRequestId =
			successfulResults.find(
				(result) => result.flagged && result.upstreamRequestId !== null,
			)?.upstreamRequestId ??
			successfulResults.find((result) => result.upstreamRequestId !== null)
				?.upstreamRequestId ??
			null;

		logModerationResult(context, {
			durationMs: Date.now() - startTime,
			flagged,
			model,
			upstreamRequestId,
			hasImages: imageInputs.length > 0,
			requestCount: moderationRequests.length,
			imageRequestCount: imageInputs.length,
			scope,
			textChunkCount: expectedText || undefined,
			cacheHits,
			cacheMisses,
			flaggedCategories: getFlaggedCategories(results),
			results,
		});

		return {
			flagged,
			model,
			upstreamRequestId,
			results,
			responses,
			errors,
			...(textCheck ? { textCheck } : {}),
		};
	} catch (error) {
		if (requestSignal?.aborted || isCancellationError(error)) {
			throw error;
		}

		// Fail open for moderation outages so upstream OpenAI moderation issues do
		// not fail customer requests at the gateway layer.
		const moderationError = classifyContentFilterError({
			source: "openai",
			error,
		});
		const failure = {
			context,
			error: moderationError,
			payload: {
				durationMs: Date.now() - startTime,
				timeout: isTimeoutError(error),
			},
			thrown: error,
		};
		state.errors.attemptFailed(failure);
		state.errors.callFailed(failure);

		// Out of budget: the check's results are dropped, the text's included.
		// `textCheck` still tells a text that was scored from one that was not.
		return {
			...createFailedOpenAIContentFilterResult(null, [moderationError]),
			...(expectedText > 0
				? {
						textCheck: textCheck ?? {
							expected: expectedText,
							scored: 0,
							results: [],
						},
					}
				: {}),
		};
	} finally {
		release();
	}
}
