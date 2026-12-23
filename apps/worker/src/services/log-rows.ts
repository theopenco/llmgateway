import { toStorableJson } from "@llmgateway/shared";

import type { LogInsertData, QueuedLogData } from "@llmgateway/db";

const MAX_INTEGER = 2_147_483_647;
// A B-tree entry holds about 2,700 bytes, up to three per UTF-16 unit here.
const MAX_INDEXED_LENGTH = 512;

function toInteger<T>(value: T): T | number {
	return typeof value === "number"
		? Math.max(-MAX_INTEGER, Math.min(MAX_INTEGER, Math.ceil(value)))
		: value;
}

/** Null above the range of `real`, zero below its precision. */
function toReal<T>(value: T): T | number | null {
	if (typeof value !== "number") {
		return value;
	}
	const single = Math.fround(value);
	if (!Number.isFinite(single)) {
		return null;
	}
	return single === 0 ? 0 : value;
}

function toIndexed<T>(value: T): T | string {
	return typeof value === "string" && value.length > MAX_INDEXED_LENGTH
		? value.slice(0, MAX_INDEXED_LENGTH)
		: value;
}

/** Parses a queued log message, without the text Postgres cannot store. */
export function parseQueuedLog(message: string): QueuedLogData {
	return JSON.parse(toStorableJson(message)) as QueuedLogData;
}

/**
 * Fits values the caller chose into their columns, so that a finished request
 * is always stored and billed.
 */
export function fitLogColumns(data: LogInsertData): LogInsertData {
	return {
		...data,
		requestId: toIndexed(data.requestId),
		sessionId: toIndexed(data.sessionId),
		usedModel: toIndexed(data.usedModel),
		// Failed requests can still carry fractional limits into integer columns.
		maxTokens: toInteger(data.maxTokens),
		reasoningMaxTokens: toInteger(data.reasoningMaxTokens),
		temperature: toReal(data.temperature),
		topP: toReal(data.topP),
		frequencyPenalty: toReal(data.frequencyPenalty),
		presencePenalty: toReal(data.presencePenalty),
	};
}

/**
 * The SQLSTATE when Postgres refused the values themselves (data exception,
 * integrity constraint or size limit), which no retry changes. Undefined for
 * anything else: a lost connection says nothing about the rows.
 */
export function getRowDataErrorCode(error: unknown): string | undefined {
	for (let current = error; current instanceof Error; current = current.cause) {
		if ("code" in current && typeof current.code === "string") {
			return /^(?:22|23|54)[0-9A-Z]{3}$/.test(current.code)
				? current.code
				: undefined;
		}
	}
	return undefined;
}
