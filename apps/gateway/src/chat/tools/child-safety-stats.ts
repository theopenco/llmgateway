import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import { childSafetyTextKind, recordChildSafetyStats } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";

import { listRequestImages } from "./flagged-payload.js";

import type { FlaggedPayloadOrigin } from "./flagged-payload.js";
import type { ImageSafetyOutcome } from "./image-safety.js";
import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type {
	ChildSafetyStat,
	GatewayContentFilterEvaluation,
} from "@llmgateway/db";
import type { BaseMessage } from "@llmgateway/models";

/** Categories the screening service uses for known child sexual abuse. */
const CSAM_CATEGORIES = new Set(["csam", "csam_generated"]);

/**
 * One stat per screened image or video with a finding: a list match is a hash
 * tier (csam categories, or a confirmed match, apart from every other list),
 * a suspicion the classifier tier. A list hit on an image the service did not
 * act on is counted as log-only.
 */
export function mediaChildSafetyStats(
	result: ImageSafetyOutcome,
	organizationId: string,
	media: "image" | "video",
): ChildSafetyStat[] {
	const action = result.action === "blocked" ? "blocked" : "logged";
	const stats: ChildSafetyStat[] = [];
	for (const item of result.images) {
		if (item.verdict === "match") {
			const csam =
				item.confirmedCsam || CSAM_CATEGORIES.has(item.category ?? "");
			stats.push({
				organizationId,
				tier: csam ? "hash_csam" : "hash_other",
				media,
				kind: item.category ?? "",
				source:
					item.signals?.find((signal) => signal.verdict === "match")?.source ??
					"",
				matchType: item.matchType ?? "",
				confirmed: item.confirmedCsam,
				action,
			});
			continue;
		}
		if (item.verdict === "suspected") {
			stats.push({
				organizationId,
				tier: "media_classifier",
				media,
				kind: item.category ?? "",
				action,
			});
		}
		for (const signal of item.signals ?? []) {
			if (signal.verdict === "match") {
				stats.push({
					organizationId,
					tier: "hash_log_only",
					media,
					source: signal.source,
					action: "log_only",
				});
			}
		}
	}
	return stats;
}

/** Count a text-classifier flag in the csam group. Never stores content. */
export function recordTextChildSafetyStat(options: {
	evaluation: Pick<
		GatewayContentFilterEvaluation,
		"violation" | "matchedGroups" | "action" | "matchedInputTypes"
	>;
	messages: BaseMessage[];
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
}): void {
	const { evaluation } = options;
	if (!evaluation.violation || !evaluation.matchedGroups?.includes("csam")) {
		return;
	}
	const blocked = evaluation.action === "blocked";
	recordInBackground(options.context, [
		{
			organizationId: options.context.organizationId,
			tier: "text",
			media: "text",
			kind: childSafetyTextKind({
				imageCount: listRequestImages(options.messages).length,
				matchedInputTypes: evaluation.matchedInputTypes,
				blocked,
				endpoint: options.origin.endpoint,
				model: options.origin.model,
			}),
			action: blocked ? "blocked" : "logged",
		},
	]);
}

/** Count an image or video screening result. Never stores content. */
export function recordMediaChildSafetyStats(
	result: ImageSafetyOutcome,
	context: GatewayContentFilterContext,
	media: "image" | "video",
): void {
	recordInBackground(
		context,
		mediaChildSafetyStats(result, context.organizationId, media),
	);
}

function recordInBackground(
	context: GatewayContentFilterContext,
	stats: ChildSafetyStat[],
): void {
	// The EU gateway writes no child-safety data (see the EU proposal in the
	// child-safety stats PR); nothing is counted there yet.
	if (stats.length === 0 || isEuGatewayMode()) {
		return;
	}
	void trackPendingWork(
		recordChildSafetyStats(stats).catch((error: unknown) => {
			logger.error("Failed to record child-safety stats", toError(error), {
				requestId: context.requestId,
				organizationId: context.organizationId,
			});
		}),
	);
}
