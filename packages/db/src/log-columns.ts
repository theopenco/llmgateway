import { createHash } from "node:crypto";

import type { LogInsertData } from "./types.js";

const MAX_INTEGER = 2_147_483_647;
// A B-tree entry holds about 2,700 bytes, up to three per UTF-16 unit here.
const MAX_INDEXED_LENGTH = 512;

/**
 * Fits text the caller chose into an indexed column. Longer text ends in its
 * digest, so different values stay different.
 */
export function toIndexedText(value: string): string {
	if (value.length <= MAX_INDEXED_LENGTH) {
		return value;
	}
	const suffix = `:${createHash("sha256").update(value).digest("hex")}`;
	return value.slice(0, MAX_INDEXED_LENGTH - suffix.length) + suffix;
}

function toIndexed<T>(value: T): T | string {
	return typeof value === "string" ? toIndexedText(value) : value;
}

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

/** Fits values the caller chose into their `log` columns. */
export function fitLogColumns<T extends LogInsertData>(data: T): T {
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
