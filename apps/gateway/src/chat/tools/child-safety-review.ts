import { isEuGatewayMode } from "@/lib/eu-mode.js";
import { loadOrganizationLifetimeSpend } from "@/lib/org-rate-limit.js";
import { trackPendingWork } from "@/lib/pending-work.js";

import {
	and,
	db,
	eq,
	gte,
	openChildSafetyReviewCase,
	sql,
	tables,
} from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import {
	CONTENT_FILTER_CSAM_CATEGORY,
	defaultChildSafetyReviewSettings,
	getContentFilterRuleGroup,
	INTERNAL_CLASSIFIER_MODEL,
	isChildSafetyAutoSuspendEligible,
	isChildSafetyHitPattern,
} from "@llmgateway/shared";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type { FlaggedPayloadOrigin } from "./flagged-payload.js";
import type { GatewayContentFilterContext } from "./openai-content-filter.js";
import type { TieredContentFilterPlan } from "./tiered-content-filter.js";
import type { OpenChildSafetyReviewCase } from "@llmgateway/db";
import type { ChildSafetyReviewSettings } from "@llmgateway/shared";

export interface ChildSafetyHit {
	trigger: "image_sexual_and_minors" | "minors_and_csam";
	/** The score that decided: the lower of the pair. */
	score: number;
	openaiMinorsScore: number;
	openaiImageSexualScore: number | null;
	internalCsamScore: number | null;
}

function categoryScore(
	result: { category_scores?: Record<string, number> },
	category: string,
): number {
	const score = result.category_scores?.[category];
	return typeof score === "number" && Number.isFinite(score) ? score : 0;
}

/**
 * Internal classifier `csam` score of one raw verdict: its harm score when it
 * blocked on a child-safety rule, else 0. Its tags all fire together on a
 * block, so only the rules count.
 */
function internalCsamScore(verdict: Record<string, unknown>): number {
	if (verdict.block !== true || !Array.isArray(verdict.reasons)) {
		return 0;
	}
	const csam = verdict.reasons.some(
		(rule) =>
			typeof rule === "string" && getContentFilterRuleGroup(rule) === "csam",
	);
	if (!csam) {
		return 0;
	}
	return typeof verdict.score === "number" && Number.isFinite(verdict.score)
		? verdict.score
		: 1;
}

/**
 * Whether a request's classifier results, deciding and shadow, are a
 * high-confidence child-safety hit. Two signals must agree on the request:
 * an image OpenAI scores `sexual` at or above `imageSexualThreshold` while
 * OpenAI scores `sexual/minors` at or above `imageTextMinorsThreshold`, or
 * OpenAI `sexual/minors` and the internal classifier's `csam` both at or
 * above their thresholds. OpenAI scores `sexual/minors` on text only, never
 * on images. Text flagged by one classifier alone never is a hit.
 */
export function detectChildSafetyHit(
	checks: ContentFilterCheckResult[],
	settings: ChildSafetyReviewSettings,
): ChildSafetyHit | null {
	let openaiMinors = 0;
	let imageSexual: number | null = null;
	let internal: number | null = null;
	for (const check of checks) {
		for (const result of check.results) {
			// Text-only classifiers delegate images to OpenAI moderation.
			const fromOpenAI =
				check.classifier === "openai" || result.input_type === "image";
			if (!fromOpenAI) {
				continue;
			}
			openaiMinors = Math.max(
				openaiMinors,
				categoryScore(result, CONTENT_FILTER_CSAM_CATEGORY),
			);
			if (result.input_type === "image") {
				imageSexual = Math.max(
					imageSexual ?? 0,
					categoryScore(result, "sexual"),
				);
			}
		}
		if (check.classifier !== "internal") {
			continue;
		}
		for (const response of check.responses) {
			if (response.model !== INTERNAL_CLASSIFIER_MODEL) {
				continue;
			}
			for (const verdict of response.results ?? []) {
				internal = Math.max(internal ?? 0, internalCsamScore(verdict));
			}
		}
	}
	const scores = {
		openaiMinorsScore: openaiMinors,
		openaiImageSexualScore: imageSexual,
		internalCsamScore: internal,
	};
	// Only an image that was actually scored can be part of an image hit.
	if (
		imageSexual !== null &&
		imageSexual >= settings.imageSexualThreshold &&
		openaiMinors >= settings.imageTextMinorsThreshold
	) {
		return {
			trigger: "image_sexual_and_minors",
			score: Math.min(imageSexual, openaiMinors),
			...scores,
		};
	}
	if (
		internal !== null &&
		openaiMinors >= settings.openaiMinorsThreshold &&
		internal >= settings.internalCsamThreshold
	) {
		return {
			trigger: "minors_and_csam",
			score: Math.min(openaiMinors, internal),
			...scores,
		};
	}
	return null;
}

async function isAutoSuspendEligible(
	organizationId: string,
	settings: ChildSafetyReviewSettings,
): Promise<boolean> {
	if (!settings.autoSuspend) {
		return false;
	}
	const organization = await db.query.organization.findFirst({
		columns: { createdAt: true, plan: true },
		where: { id: { eq: organizationId } },
	});
	if (!organization || organization.plan === "enterprise") {
		return false;
	}
	let lifetimeSpend: number;
	try {
		lifetimeSpend = await loadOrganizationLifetimeSpend(organizationId);
	} catch (error) {
		// Unknown spend: queue for review only, never suspend on a guess.
		logger.warn("Child-safety auto-suspend skipped: spend lookup failed", {
			organizationId,
			error: toError(error),
		});
		return false;
	}
	return isChildSafetyAutoSuspendEligible(
		settings,
		organization,
		lifetimeSpend,
	);
}

const RETRY_DELAY_MS = 1_000;

/** Requests of the organization since the hour `since` falls in. */
async function countOrganizationRequests(
	organizationId: string,
	since: Date,
): Promise<number> {
	const hour = new Date(since);
	hour.setUTCMinutes(0, 0, 0);
	const [row] = await db
		.select({
			total: sql<string>`coalesce(sum(${tables.projectHourlyStats.requestCount}), 0)`,
		})
		.from(tables.projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(tables.project.id, tables.projectHourlyStats.projectId),
		)
		.where(
			and(
				eq(tables.project.organizationId, organizationId),
				gte(tables.projectHourlyStats.hourTimestamp, hour),
			),
		);
	return Number(row?.total ?? 0);
}

/** Whether the open case shows a pattern; unknown request volume never suspends. */
async function isHitPattern(
	organizationId: string,
	settings: ChildSafetyReviewSettings,
	openCase: OpenChildSafetyReviewCase,
): Promise<boolean> {
	if (openCase.hitCount >= settings.autoSuspendMinHits) {
		return true;
	}
	if (openCase.hitCount < 2) {
		return false;
	}
	let requests: number;
	try {
		requests = await countOrganizationRequests(
			organizationId,
			openCase.firstSeenAt,
		);
	} catch (error) {
		logger.warn("Child-safety auto-suspend skipped: request count failed", {
			organizationId,
			error: toError(error),
		});
		return false;
	}
	return isChildSafetyHitPattern(settings, openCase.hitCount, requests);
}

async function recordHit(
	hit: ChildSafetyHit,
	options: ReviewChildSafetyOptions,
	settings: ChildSafetyReviewSettings,
): Promise<void> {
	const { context, origin, plan } = options;
	// Young and low-spend, then a pattern of hits in the open case.
	const autoSuspend = (await isAutoSuspendEligible(
		context.organizationId,
		settings,
	))
		? (openCase: OpenChildSafetyReviewCase) =>
				isHitPattern(context.organizationId, settings, openCase)
		: false;
	const evidence = {
		organizationId: context.organizationId,
		source: "content_filter",
		trigger: hit.trigger,
		requestId: context.requestId,
		projectId: context.projectId,
		apiKeyId: context.apiKeyId,
		endpoint: origin.endpoint,
		provider: plan.provider,
		model: origin.model ?? null,
		score: hit.score,
		details: {
			openaiMinorsScore: hit.openaiMinorsScore,
			openaiImageSexualScore: hit.openaiImageSexualScore,
			internalCsamScore: hit.internalCsamScore,
			classifier: plan.classifier,
		},
	};
	let result;
	try {
		result = await openChildSafetyReviewCase(evidence, { autoSuspend });
	} catch (error) {
		// One retry: the case must not be lost to a transient database error.
		logger.warn("Retrying child-safety review case", {
			requestId: context.requestId,
			error: toError(error),
		});
		await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
		result = await openChildSafetyReviewCase(evidence, { autoSuspend });
	}
	logger.warn("child_safety_review_hit", {
		requestId: context.requestId,
		organizationId: context.organizationId,
		trigger: hit.trigger,
		score: hit.score,
		caseId: result.caseId,
		caseCreated: result.created,
		suspended: result.suspended,
	});
}

export interface ReviewChildSafetyOptions {
	plan: TieredContentFilterPlan;
	checks: ContentFilterCheckResult[];
	context: GatewayContentFilterContext;
	origin: FlaggedPayloadOrigin;
}

/**
 * Open or extend the organization's child-safety review case when the
 * request is a high-confidence hit. Detached from the request and tracked for
 * graceful shutdown; a failure is logged and never affects the response.
 */
export function reviewChildSafetyHit(options: ReviewChildSafetyOptions): void {
	// The EU gateway runs no OpenAI moderation and writes no case data.
	if (isEuGatewayMode()) {
		return;
	}
	const settings =
		options.plan.childSafetyReview ?? defaultChildSafetyReviewSettings();
	if (!settings.enabled) {
		return;
	}
	const hit = detectChildSafetyHit(options.checks, settings);
	if (!hit) {
		return;
	}
	void trackPendingWork(
		recordHit(hit, options, settings).catch((error: unknown) => {
			logger.error("Failed to open child-safety review case", toError(error), {
				requestId: options.context.requestId,
				organizationId: options.context.organizationId,
				trigger: hit.trigger,
			});
		}),
	);
}
