import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import {
	CHILD_SAFETY_CSAM_CATEGORIES,
	childSafetyTextKind,
	recordChildSafetyStats,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";

import { listRequestImages } from "./flagged-payload.js";

import type { FlaggedPayloadOrigin } from "./flagged-payload.js";
import type { ImageSafetyOutcome } from "./image-safety.js";
import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type {
	ChildSafetyStat,
	ChildSafetyStatDirection,
	GatewayContentFilterEvaluation,
} from "@llmgateway/db";
import type { BaseMessage } from "@llmgateway/models";

/**
 * One stat per screened image or video with a finding, so every tier counts
 * items, not list hits:
 * - a list match is a hash tier (a confirmed match or a csam category is
 *   known-CSAM, apart from every other list), under the first matching list
 *   the service reports;
 * - a suspicion is the classifier tier;
 * - a list hit on an item the service did not act on is log-only, once per
 *   item. A suspected item can count there too: the two are different
 *   evidence, and log-only never counts as enforcement.
 */
export function mediaChildSafetyStats(
	result: ImageSafetyOutcome,
	organizationId: string,
	media: "image" | "video",
	direction: ChildSafetyStatDirection = "input",
): ChildSafetyStat[] {
	const action = result.action === "blocked" ? "blocked" : "logged";
	const stats: ChildSafetyStat[] = [];
	// Should the service repeat an index, the item counts once: by its
	// strongest verdict, with a list signal from any of its records.
	const rank = (verdict: string) =>
		verdict === "match" ? 2 : verdict === "suspected" ? 1 : 0;
	const byIndex = new Map<
		number,
		{ item: (typeof result.images)[number]; listHit?: string }
	>();
	for (const item of result.images) {
		const source = item.signals?.find(
			(signal) => signal.verdict === "match",
		)?.source;
		const kept = byIndex.get(item.index);
		if (!kept) {
			byIndex.set(item.index, { item, listHit: source });
		} else if (rank(item.verdict) > rank(kept.item.verdict)) {
			byIndex.set(item.index, { item, listHit: source ?? kept.listHit });
		} else {
			kept.listHit ??= source;
		}
	}
	for (const { item, listHit } of byIndex.values()) {
		if (item.verdict === "match") {
			const csam =
				item.confirmedCsam ||
				CHILD_SAFETY_CSAM_CATEGORIES.has(item.category ?? "");
			stats.push({
				organizationId,
				tier: csam ? "hash_csam" : "hash_other",
				media,
				direction,
				kind: item.category ?? "",
				source: listHit ?? "",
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
				direction,
				kind: item.category ?? "",
				action,
			});
		}
		if (listHit !== undefined) {
			stats.push({
				organizationId,
				tier: "hash_log_only",
				media,
				direction,
				source: listHit,
				action: "log_only",
			});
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
	recordInBackground(options.context, "text", [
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
	direction: ChildSafetyStatDirection = "input",
): void {
	recordInBackground(
		context,
		`${media}:${direction}`,
		mediaChildSafetyStats(result, context.organizationId, media, direction),
	);
}

function recordInBackground(
	context: GatewayContentFilterContext,
	/** What is counted, e.g. "text" or "image:input": once per request. */
	scope: string,
	stats: ChildSafetyStat[],
): void {
	// The EU gateway writes no child-safety data (see the EU proposal in the
	// child-safety stats PR); nothing is counted there yet.
	if (stats.length === 0 || isEuGatewayMode()) {
		return;
	}
	// A model fallback chain screens the same request once per model; the
	// first finding is the request's.
	if (context.childSafetyCounted) {
		if (context.childSafetyCounted.has(scope)) {
			return;
		}
		context.childSafetyCounted.add(scope);
	}
	void trackPendingWork(
		recordChildSafetyStats(stats).catch((error: unknown) => {
			// Another hop may still count it.
			context.childSafetyCounted?.delete(scope);
			logger.error("Failed to record child-safety stats", toError(error), {
				requestId: context.requestId,
				organizationId: context.organizationId,
			});
		}),
	);
}
