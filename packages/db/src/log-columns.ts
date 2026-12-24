import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { stripRetentionSensitiveLogFields } from "./log-retention.js";
import { log } from "./schema.js";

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

function toFiniteNumber(value: unknown): number | null {
	const isNumeric =
		typeof value === "number" ||
		(typeof value === "string" && value.trim() !== "");
	const number = isNumeric ? Number(value) : NaN;
	return Number.isFinite(number) ? number : null;
}

function toInteger(value: unknown): number | null {
	const number = toFiniteNumber(value);
	return number === null
		? null
		: Math.max(-MAX_INTEGER, Math.min(MAX_INTEGER, Math.ceil(number)));
}

/** Null above the range of `real`, zero below its precision. */
function toReal(value: unknown): number | null {
	const number = toFiniteNumber(value);
	if (number === null || !Number.isFinite(Math.fround(number))) {
		return null;
	}
	return Math.fround(number) === 0 ? 0 : number;
}

/** Null unless the value is a finite number. Keeps plain decimals exact. */
function toDecimal(value: unknown): string | null {
	const number = toFiniteNumber(value);
	if (number === null) {
		return null;
	}
	const isPlain = /^-?\d{1,30}(?:\.\d{1,30})?$/.test(String(value));
	return isPlain ? String(value) : String(number);
}

const DECIMAL_COLUMNS = [
	"promptTokens",
	"completionTokens",
	"totalTokens",
	"reasoningTokens",
	"cachedTokens",
	"cacheWriteTokens",
	"cacheWrite5mTokens",
	"cacheWrite1hTokens",
	"imageInputTokens",
	"imageOutputTokens",
	"audioInputTokens",
	"audioOutputTokens",
] as const satisfies (keyof LogInsertData)[];

// Failed requests can still carry fractional limits into integer columns.
const INTEGER_COLUMNS = [
	"maxTokens",
	"reasoningMaxTokens",
	"webSearchCount",
] as const satisfies (keyof LogInsertData)[];

const REAL_COLUMNS = [
	"temperature",
	"topP",
	"frequencyPenalty",
	"presencePenalty",
	"cost",
	"inputCost",
	"outputCost",
	"cachedInputCost",
	"cacheWriteInputCost",
	"requestCost",
	"webSearchCost",
	"contentFilterCost",
	"imageInputCost",
	"imageOutputCost",
	"audioInputCost",
	"audioOutputCost",
	"videoOutputCost",
	"routingBaselineCost",
] as const satisfies (keyof LogInsertData)[];

/** Applies `fit` to the columns the row sets. */
function fitColumns<T extends LogInsertData>(
	data: T,
	columns: readonly (keyof LogInsertData)[],
	fit: (value: unknown) => unknown,
): Partial<T> {
	return Object.fromEntries(
		columns
			.filter((column) => data[column] !== undefined)
			.map((column) => [column, fit(data[column])]),
	) as Partial<T>;
}

const MAX_ERROR_TEXT_LENGTH = 10_000;

function shortenErrorText(value: unknown): unknown {
	if (typeof value === "string") {
		return value.slice(0, MAX_ERROR_TEXT_LENGTH);
	}
	if (typeof value !== "object" || value === null) {
		return value;
	}
	const text = JSON.stringify(value);
	return text.length > MAX_ERROR_TEXT_LENGTH
		? text.slice(0, MAX_ERROR_TEXT_LENGTH)
		: value;
}

/** Shortens every field: some details carry more than their declared type. */
export function shortenErrorDetails<
	T extends LogInsertData["internalErrorDetails"],
>(details: T): T {
	return (
		details &&
		(Object.fromEntries(
			Object.entries(details).map(([key, value]) => [
				key,
				shortenErrorText(value),
			]),
		) as T)
	);
}

function shortenErrors<T extends LogInsertData>(data: T): T {
	return {
		...data,
		errorDetails: shortenErrorDetails(data.errorDetails),
		internalErrorDetails: shortenErrorDetails(data.internalErrorDetails),
	};
}

const MAX_LOADED_ERROR_BYTES = 32_768;

/**
 * Columns to select in place of the stored ones where many rows are loaded at
 * once: a model name and an error can each be many megabytes long.
 */
export const shortLogColumns = {
	requestedModel: sql<string>`left(${log.requestedModel}, ${sql.raw(String(MAX_INDEXED_LENGTH))})`,
	usedModelMapping: sql<
		string | null
	>`left(${log.usedModelMapping}, ${sql.raw(String(MAX_INDEXED_LENGTH))})`,
	// A long error is read as text: JSON operators fail on an escaped NUL.
	errorDetails: sql<LogInsertData["errorDetails"]>`case
		when octet_length(${log.errorDetails}::text) > ${sql.raw(String(MAX_LOADED_ERROR_BYTES))} then json_build_object(
			'statusCode', coalesce(substring(${log.errorDetails}::text from '"statusCode": ?([0-9]{1,5})')::int, 0),
			'statusText', '',
			'responseText', left(${log.errorDetails}::text, ${sql.raw(String(MAX_ERROR_TEXT_LENGTH))})
		)
		else ${log.errorDetails}
	end`.mapWith(log.errorDetails),
};

/** Shortens a model name for a log line. */
export function shortModelName<T extends string | null | undefined>(
	name: T,
): T | string {
	return typeof name === "string" ? name.slice(0, MAX_INDEXED_LENGTH) : name;
}

function shortenModels<T extends LogInsertData>(data: T): T {
	return {
		...data,
		requestedModel: toIndexed(data.requestedModel),
		requestedProvider: toIndexed(data.requestedProvider),
		usedModel: toIndexed(data.usedModel),
		usedModelMapping: toIndexed(data.usedModelMapping),
	};
}

/**
 * Shortens the error text of a rejected request, which can repeat the request,
 * and the model name when no provider took it. A model that was used keeps its
 * requested name in full.
 */
export function shortenRejectedLog<T extends LogInsertData>(data: T): T {
	if (
		data.finishReason !== "client_error" &&
		data.finishReason !== "gateway_error"
	) {
		return data;
	}
	const shortened = shortenErrors(data);
	return data.usedProvider === "llmgateway"
		? shortenModels(shortened)
		: shortened;
}

/** A row that is too large to store in full, without its payload. */
export function withoutLogPayload<T extends LogInsertData>(data: T): T {
	return {
		...shortenModels(shortenErrors(stripRetentionSensitiveLogFields(data))),
		responseFormat: null,
		dataStorageCost: "0",
	};
}

/** Fits values from the caller or a provider into their `log` columns. */
export function fitLogColumns<T extends LogInsertData>(row: T): T {
	const data = shortenRejectedLog(row);
	return {
		...data,
		requestId: toIndexed(data.requestId),
		sessionId: toIndexed(data.sessionId),
		usedModel: toIndexed(data.usedModel),
		...fitColumns(data, INTEGER_COLUMNS, toInteger),
		...fitColumns(data, REAL_COLUMNS, toReal),
		...fitColumns(data, DECIMAL_COLUMNS, toDecimal),
		...fitColumns(data, ["dataStorageCost"], (cost) => toDecimal(cost) ?? "0"),
	};
}
