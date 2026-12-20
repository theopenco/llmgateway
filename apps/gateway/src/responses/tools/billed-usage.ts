import { and, db, eq, log } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { toResponsesInputTokensDetails } from "./input-tokens-details.js";

import type { ResponsesApiUsage } from "./convert-chat-to-responses.js";
import type { HopLogWatcher } from "@/lib/hop-log.js";
import type { LogInsertData } from "@llmgateway/db";

/** The log columns a background response's billed usage is built from. */
type BilledLogRow = Partial<
	Pick<
		LogInsertData,
		| "promptTokens"
		| "completionTokens"
		| "totalTokens"
		| "reasoningTokens"
		| "cachedTokens"
		| "cacheWriteTokens"
		| "cacheWrite5mTokens"
		| "cacheWrite1hTokens"
		| "audioInputTokens"
		| "cost"
		| "inputCost"
		| "outputCost"
		| "cachedInputCost"
		| "cacheWriteInputCost"
		| "requestCost"
		| "webSearchCost"
		| "contentFilterCost"
		| "imageInputCost"
		| "imageOutputCost"
		| "audioInputCost"
		| "dataStorageCost"
		| "cached"
	>
>;

function amount(value: unknown): number {
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
}

function amountOrNull(value: unknown): number | null {
	return value === null || value === undefined ? null : amount(value);
}

/**
 * Responses usage for a logged chat request, in the shape a completed
 * response's usage has (token counts, `cost` and `cost_details` as the chat
 * completion reports them; see applyExtendedUsageFields), so every terminal
 * status reports usage the same way.
 */
export function usageFromLogRow(row: BilledLogRow): Record<string, unknown> {
	// A cache hit is not charged for inference (zeroCostsOnCachedResponseUsage).
	const charged = (value: unknown) => (row.cached ? 0 : amount(value));
	const chargedOrNull = (value: unknown) =>
		row.cached
			? value === null || value === undefined
				? null
				: 0
			: amountOrNull(value);

	const inputTokens = amount(row.promptTokens);
	const outputTokens = amount(row.completionTokens);
	const promptCost =
		charged(row.inputCost) +
		charged(row.cachedInputCost) +
		charged(row.cacheWriteInputCost);
	const completionsCost = charged(row.outputCost);
	const contentFilterCost = charged(row.contentFilterCost);
	const cost = charged(row.cost);
	return {
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		total_tokens:
			row.totalTokens === null || row.totalTokens === undefined
				? inputTokens + outputTokens
				: amount(row.totalTokens),
		// The same input breakdown a completed reply reports
		// (toResponsesInputTokensDetails): cache writes, their TTL split and
		// audio, where the hop logged them.
		input_tokens_details: toResponsesInputTokensDetails({
			cached_tokens: amount(row.cachedTokens),
			cache_write_tokens: amount(row.cacheWriteTokens),
			...((amount(row.cacheWrite5mTokens) > 0 ||
				amount(row.cacheWrite1hTokens) > 0) && {
				cache_creation: {
					ephemeral_5m_input_tokens: amount(row.cacheWrite5mTokens),
					ephemeral_1h_input_tokens: amount(row.cacheWrite1hTokens),
				},
			}),
			audio_tokens: amount(row.audioInputTokens),
		}),
		output_tokens_details: { reasoning_tokens: amount(row.reasoningTokens) },
		cost,
		cost_details: {
			upstream_inference_cost: promptCost + completionsCost,
			upstream_inference_prompt_cost: promptCost,
			upstream_inference_completions_cost: completionsCost,
			total_cost: cost,
			input_cost: chargedOrNull(row.inputCost),
			output_cost: chargedOrNull(row.outputCost),
			cached_input_cost: chargedOrNull(row.cachedInputCost),
			cache_write_input_cost: chargedOrNull(row.cacheWriteInputCost),
			request_cost: chargedOrNull(row.requestCost),
			web_search_cost: chargedOrNull(row.webSearchCost),
			image_input_cost: chargedOrNull(row.imageInputCost),
			image_output_cost: chargedOrNull(row.imageOutputCost),
			audio_input_cost: chargedOrNull(row.audioInputCost),
			...(contentFilterCost > 0 && { content_filter_cost: contentFilterCost }),
			data_storage_cost: amount(row.dataStorageCost),
		},
	};
}

/**
 * The usage of a background response whose chat call never started: nothing
 * ran, so nothing was billed. Explicit, so a reader can tell it apart from
 * usage that is not known (null).
 */
export const ZERO_BILLED_USAGE: Readonly<Record<string, unknown>> =
	Object.freeze(
		usageFromLogRow({
			cost: 0,
			inputCost: 0,
			outputCost: 0,
			cachedInputCost: 0,
			cacheWriteInputCost: 0,
			requestCost: 0,
			webSearchCost: 0,
			imageInputCost: 0,
			imageOutputCost: 0,
			audioInputCost: 0,
			dataStorageCost: "0",
		}),
	);

/**
 * How long a run waits for its hop's row when the chat handler publishes it
 * after returning (a background content filter still evaluating).
 */
const DEFERRED_LOG_WAIT_MS = 30_000;

/**
 * What a background run's chat hop was billed, as Responses usage, or null
 * when that cannot be determined.
 *
 * - A completed reply carries the usage and cost the chat handler billed.
 * - Otherwise (a failure, a cancel, a deadline or shutdown abort) the reply
 *   carries none, so it comes from the hop's own log row, which the chat
 *   handler published under the response id before it answered.
 * - A row whose publish failed may still have reached the queue, so the
 *   usage is unknown.
 * - No row under that id means the chat handler never accepted the hop (a
 *   rejection before it ran, which is logged at no cost), so it billed
 *   nothing.
 */
export async function billedHopUsage(
	watcher: HopLogWatcher,
	reply: { usage?: Record<string, unknown> } | null,
): Promise<Record<string, unknown> | null> {
	if (reply && typeof reply.usage?.cost === "number") {
		return reply.usage;
	}
	const settled = await watcher.settled(DEFERRED_LOG_WAIT_MS);
	if (watcher.row) {
		return usageFromLogRow(watcher.row);
	}
	if (reply) {
		return reply.usage ?? null;
	}
	if (watcher.unpublished) {
		// Left unknown, so a later read recovers it from the log table if the
		// queue took the row after all.
		logger.error("Background response billed usage is unknown", {
			responseId: watcher.logId,
			reason: "publishing its log row failed",
		});
		return null;
	}
	if (!settled) {
		logger.error("Background response billed usage is unknown", {
			responseId: watcher.logId,
			reason: "its log row was still being written",
		});
		return null;
	}
	return { ...ZERO_BILLED_USAGE };
}

/**
 * Usage from a background response's log row, for a run that stopped (its pod
 * died) before it recorded the usage itself. Null while the row is not
 * written: the worker writes rows from the log queue, so it can lag.
 */
export async function readBilledUsageFromLog(
	responseId: string,
	projectId: string,
): Promise<Record<string, unknown> | null> {
	const rows = await db
		.select({
			promptTokens: log.promptTokens,
			completionTokens: log.completionTokens,
			totalTokens: log.totalTokens,
			reasoningTokens: log.reasoningTokens,
			cachedTokens: log.cachedTokens,
			cacheWriteTokens: log.cacheWriteTokens,
			cacheWrite5mTokens: log.cacheWrite5mTokens,
			cacheWrite1hTokens: log.cacheWrite1hTokens,
			audioInputTokens: log.audioInputTokens,
			cost: log.cost,
			inputCost: log.inputCost,
			outputCost: log.outputCost,
			cachedInputCost: log.cachedInputCost,
			cacheWriteInputCost: log.cacheWriteInputCost,
			requestCost: log.requestCost,
			webSearchCost: log.webSearchCost,
			contentFilterCost: log.contentFilterCost,
			imageInputCost: log.imageInputCost,
			imageOutputCost: log.imageOutputCost,
			audioInputCost: log.audioInputCost,
			dataStorageCost: log.dataStorageCost,
			cached: log.cached,
		})
		.from(log)
		.where(and(eq(log.id, responseId), eq(log.projectId, projectId)))
		.limit(1);
	return rows[0] ? usageFromLogRow(rows[0]) : null;
}

/**
 * The usage a stored response is read back with (GET /v1/responses/{id},
 * cancel): its token counts, the full input breakdown it was created with
 * (cache writes, their TTL split, audio; toResponsesInputTokensDetails), and
 * the cost it was billed. A background response reports usage once it is
 * terminal: what its chat call was billed (zero when it never started).
 * Usage that is not known yet, or a pending response's, is null.
 */
export function storedResponseUsage(
	storedUsage: Record<string, unknown> | undefined,
	finished: boolean,
): ResponsesApiUsage | null {
	if (storedUsage === undefined && !finished) {
		return null;
	}
	return {
		input_tokens: (storedUsage?.input_tokens as number) ?? 0,
		output_tokens: (storedUsage?.output_tokens as number) ?? 0,
		total_tokens: (storedUsage?.total_tokens as number) ?? 0,
		input_tokens_details: toResponsesInputTokensDetails(
			storedUsage?.input_tokens_details,
		),
		output_tokens_details: {
			reasoning_tokens:
				((storedUsage?.output_tokens_details as Record<string, unknown>)
					?.reasoning_tokens as number) ?? 0,
		},
		...(typeof storedUsage?.cost === "number" && {
			cost: storedUsage.cost,
		}),
		...(storedUsage?.cost_details !== undefined && {
			cost_details:
				storedUsage.cost_details as ResponsesApiUsage["cost_details"],
		}),
	};
}
