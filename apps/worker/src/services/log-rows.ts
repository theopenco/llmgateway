import { toStorableJson } from "@llmgateway/shared";

import type { LogInsertData, QueuedLogData } from "@llmgateway/db";

/** Parses a queued log message, without the text Postgres cannot store. */
export function parseQueuedLog(message: string): QueuedLogData {
	return JSON.parse(toStorableJson(message)) as QueuedLogData;
}

export interface RefusedLogRow {
	row: LogInsertData;
	code: string;
}

// program_limit_exceeded
const ROW_SIZE_ERROR_CODE = "54000";
export const SERIALIZATION_ERROR_CODE = "serialization";

function* causes(error: unknown): Generator<Error> {
	for (let current = error; current instanceof Error; current = current.cause) {
		yield current;
	}
}

/**
 * The SQLSTATE when Postgres refused the values themselves (data exception,
 * integrity constraint or size limit). Undefined for anything else: a lost
 * connection says nothing about the rows.
 */
export function getRowDataErrorCode(error: unknown): string | undefined {
	for (const cause of causes(error)) {
		if ("code" in cause && typeof cause.code === "string") {
			// A value that needs an allocation above 1 GB has no code of its own.
			if (/^invalid memory alloc request size/.test(cause.message)) {
				return ROW_SIZE_ERROR_CODE;
			}
			return /^(?:22|23|54)[0-9A-Z]{3}$/.test(cause.code)
				? cause.code
				: undefined;
		}
	}
	return undefined;
}

/** Whether the row exceeds a size limit of Postgres or of this process. */
export function isRowSizeErrorCode(code: string): boolean {
	return code.startsWith("54") || code === SERIALIZATION_ERROR_CODE;
}

/** Whether the statement could not be built from the rows in this process. */
export function isSerializationError(error: unknown): boolean {
	for (const cause of causes(error)) {
		if (cause instanceof RangeError || cause instanceof TypeError) {
			return true;
		}
	}
	return false;
}

/**
 * The refused rows to try again instead of setting them aside, because the
 * cause is probably not their values: every row of the batch was refused, the
 * same error hit rows of different organizations, or a constraint is violated,
 * which callers cannot cause.
 */
export function getRowsToRetry(
	refused: RefusedLogRow[],
	batchSize: number,
): Set<LogInsertData> {
	if (refused.length === batchSize) {
		return new Set(refused.map(({ row }) => row));
	}
	const organizations = new Map<string, Set<string>>();
	for (const { row, code } of refused) {
		const ids = organizations.get(code) ?? new Set();
		organizations.set(code, ids.add(row.organizationId));
	}
	return new Set(
		refused
			.filter(
				({ code }) =>
					code.startsWith("23") || organizations.get(code)!.size > 1,
			)
			.map(({ row }) => row),
	);
}
