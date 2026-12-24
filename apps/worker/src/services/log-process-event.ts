import { Decimal } from "decimal.js";

import { shortenErrorDetails, shortModelName } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { LogInsertData } from "@llmgateway/db";

export interface LogProcessEvent {
	logId: string;
	createdAt: Date | string | null | undefined;
	requestId: string;
	organizationId: string;
	projectId: string;
	cost: number | null | undefined;
	inputCost: number | null | undefined;
	outputCost: number | null | undefined;
	cachedInputCost: number | null | undefined;
	cacheWriteInputCost: number | null | undefined;
	estimatedCost: boolean | null | undefined;
	hasError: boolean | null | undefined;
	cached: boolean | null | undefined;
	apiKeyId: string;
	endUserSessionId: string | null | undefined;
	projectMode?: string | null;
	usedMode: string | null | undefined;
	duration: number | null | undefined;
	requestedModel: string | null | undefined;
	requestedProvider: string | null | undefined;
	usedModel: string | null | undefined;
	usedModelMapping: string | null | undefined;
	usedProvider: string | null | undefined;
	responseSize: number | null | undefined;
	promptTokens: number | string | null | undefined;
	completionTokens: number | string | null | undefined;
	totalTokens: number | string | null | undefined;
	reasoningTokens: number | string | null | undefined;
	cachedTokens: number | string | null | undefined;
	cacheWriteTokens: number | string | null | undefined;
	errorDetails: LogInsertData["errorDetails"];
	traceId: string | null | undefined;
	unifiedFinishReason: string | null | undefined;
}

/**
 * Emits the `kind: "log-process"` line once per log row. Log-based metrics
 * (request counts, model and provider failures) and their alerts count these
 * lines, so every row must produce exactly one, billed or not. Long model names
 * and error texts are cut.
 */
export function logProcessEvent(event: LogProcessEvent): void {
	const { hasError, ...fields } = event;
	logger.info("processing log", {
		kind: "log-process",
		status: hasError ? "error" : event.cached ? "cached" : "success",
		...fields,
		requestedModel: shortModelName(fields.requestedModel),
		usedModel: shortModelName(fields.usedModel),
		usedModelMapping: shortModelName(fields.usedModelMapping),
		errorDetails: shortenErrorDetails(fields.errorDetails),
		error: !!hasError,
	});
}

type BillableFields = Pick<
	LogInsertData,
	| "cost"
	| "billingCost"
	| "dataStorageCost"
	| "webSearchCost"
	| "realtimeSessionId"
>;

/**
 * Whether the billing pass has nothing to charge for a row: no inference,
 * storage or search cost. Such rows are inserted already processed, so a flood
 * of rejected requests never queues for billing. Realtime rows always go
 * through the pass, since the realtime spend gate reads unprocessed rows.
 */
export function isNonBillableLog(data: BillableFields): boolean {
	if (data.realtimeSessionId) {
		return false;
	}
	return [
		data.cost,
		data.billingCost,
		data.dataStorageCost,
		data.webSearchCost,
	].every(isZeroOrUnset);
}
function isZeroOrUnset(value: number | string | null | undefined): boolean {
	if (value === null || value === undefined) {
		return true;
	}
	try {
		// NaN compares false, so an unparseable amount stays billable.
		return new Decimal(value).lessThanOrEqualTo(0);
	} catch {
		return false;
	}
}
