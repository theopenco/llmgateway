import { openChildSafetyReviewCase } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";

import { isEuGatewayMode } from "./eu-mode.js";
import { trackPendingWork } from "./pending-work.js";
import { SAFETY_IDENTIFIER_BLOCKED_CODE } from "./safety-identifier-errors.js";

export interface BlockedSafetyIdentifierContext {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	requestId: string;
	usedProvider: string;
	usedModel: string;
}

// A blocked organization fails every request, so record a review hit at most
// once per organization per window instead of one transaction per request.
const REVIEW_CASE_INTERVAL_MS = 5 * 60 * 1000;
const lastReviewCaseAt = new Map<string, number>();

export function resetBlockedSafetyIdentifierReports(): void {
	lastReviewCaseAt.clear();
}

/**
 * Surfaces the block for human review; the request itself is already failed.
 * Opens or extends the organization's child-safety review case (review only,
 * never a suspension), detached from the request.
 */
export function reportBlockedSafetyIdentifier(
	context: BlockedSafetyIdentifierContext,
): void {
	logger.warn("Upstream provider blocked the organization safety identifier", {
		...context,
	});
	// The EU gateway writes no review case data.
	if (isEuGatewayMode()) {
		return;
	}
	const now = Date.now();
	const last = lastReviewCaseAt.get(context.organizationId);
	if (last !== undefined && now - last < REVIEW_CASE_INTERVAL_MS) {
		return;
	}
	lastReviewCaseAt.set(context.organizationId, now);
	void trackPendingWork(
		openChildSafetyReviewCase({
			organizationId: context.organizationId,
			source: "provider_safety_identifier",
			trigger: SAFETY_IDENTIFIER_BLOCKED_CODE,
			requestId: context.requestId,
			projectId: context.projectId,
			apiKeyId: context.apiKeyId,
			provider: context.usedProvider,
			model: context.usedModel,
		}).catch((error: unknown) => {
			// Let the next blocked request try again, unless a newer write
			// already opened another window.
			if (lastReviewCaseAt.get(context.organizationId) === now) {
				lastReviewCaseAt.delete(context.organizationId);
			}
			logger.error("Failed to open a blocked safety identifier review case", {
				organizationId: context.organizationId,
				requestId: context.requestId,
				error: toError(error),
			});
		}),
	);
}
