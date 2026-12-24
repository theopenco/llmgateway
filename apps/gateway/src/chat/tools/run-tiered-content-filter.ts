import { trackPendingWork } from "@/lib/pending-work.js";

import { logger, toError } from "@llmgateway/logger";

import { reviewChildSafetyHit } from "./child-safety-review.js";
import { recordTextChildSafetyStat } from "./child-safety-stats.js";
import {
	evaluateContentFilterWithClassifiers,
	isDecidingClassifierAvailable,
	runShadowContentFilters,
	withShadowVerdicts,
} from "./content-filter-classifier.js";
import {
	lacksDecidingTextVerdict,
	ShadowTextVerdicts,
	withFallbackVerdict,
} from "./content-filter-fallback.js";
import { getContentFilterRequestState } from "./content-filter-request-state.js";
import { preserveFlaggedContentFilterPayload } from "./flagged-payload.js";
import { applyLowTrustImageGate } from "./low-trust-sexual-images.js";

import type { FlaggedPayloadOrigin } from "./flagged-payload.js";
import type { GatewayContentFilterResponse } from "@llmgateway/db";

export type TieredContentFilterOutcome = Awaited<
	ReturnType<typeof evaluateContentFilterWithClassifiers>
>;

export interface StartedTieredContentFilter {
	/**
	 * Deciding verdict, with an enforced fallback verdict attached; only set
	 * when the plan enforces or carries a low-trust image gate (awaited inline).
	 */
	outcome: TieredContentFilterOutcome;
	/**
	 * Full outcome, shadow verdicts included, when anything still runs in the
	 * background: a log-only plan, or shadows behind an enforcing one. Tracked
	 * for graceful shutdown; log it instead of `outcome` when set.
	 */
	pending: Promise<TieredContentFilterOutcome> | null;
}

/**
 * Run the tiered gateway content filter for a resolved plan. Only a verdict
 * that can block is awaited; otherwise the classifier runs in the background,
 * detached from the client's signal so a hang-up does not cancel the
 * observation (each classifier's own timeout bounds it).
 *
 * With a fallback on the plan, a deciding check that left the text without a
 * verdict takes the first shadow's: awaited briefly where it can block, else in
 * the background.
 */
export async function startTieredContentFilter(
	options: Parameters<typeof evaluateContentFilterWithClassifiers>[0] & {
		signal: AbortSignal;
		/** Recorded when a flagged payload is preserved. */
		origin: FlaggedPayloadOrigin;
	},
): Promise<StartedTieredContentFilter> {
	const { plan, context } = options;
	// Shared by the deciding classifier and the shadows, so that a request's
	// failed calls make one log line, written when the last of them has ended.
	// Its rate limits belong to the deciding classifier alone.
	const requestState = getContentFilterRequestState(context);
	const checkOptions = { ...options, context: { ...context, requestState } };
	const run = async (signal: AbortSignal | undefined) => {
		const evaluated = await evaluateContentFilterWithClassifiers({
			...checkOptions,
			signal,
		});
		const outcome =
			evaluated && plan.lowTrustImageGate
				? applyLowTrustImageGate(evaluated, plan.lowTrustImageGate)
				: evaluated;
		if (outcome?.evaluation.violation) {
			logger.debug("gateway_content_filter_tier", {
				requestId: context.requestId,
				organizationId: context.organizationId,
				provider: plan.provider,
				tier: plan.tier,
				level: plan.level,
				classifier: plan.classifier,
				action: outcome.evaluation.action,
				matchedCategories: outcome.evaluation.matchedCategories,
			});
		}
		return outcome;
	};
	// Shadows start alongside the deciding classifier but, an enforced fallback
	// aside, are never awaited before the provider call; the log row waits for
	// them instead. They are skipped when the deciding classifier cannot run:
	// there would be no evaluation to record them on.
	const shadowTexts = plan.fallback ? new ShadowTextVerdicts(plan) : null;
	const shadows =
		plan.shadowClassifiers.length > 0
			? trackPendingWork(
					isDecidingClassifierAvailable(options)
						.then(async (available) =>
							available
								? await runShadowContentFilters(
										checkOptions,
										shadowTexts?.report,
									)
								: [],
						)
						.catch((error: unknown) => {
							logger.warn("Shadow content filters failed", {
								requestId: context.requestId,
								error: toError(error),
							});
							return [];
						})
						.finally(() => shadowTexts?.close()),
				)
			: null;
	if (shadows) {
		void requestState.holdWhile(shadows);
	}
	const attachFallback = async (
		outcome: TieredContentFilterOutcome,
		signal?: AbortSignal,
	): Promise<TieredContentFilterOutcome> => {
		if (
			!plan.fallback ||
			!shadowTexts ||
			!outcome ||
			!lacksDecidingTextVerdict(plan, outcome)
		) {
			return outcome;
		}
		const decided = await withFallbackVerdict(
			plan,
			plan.fallback,
			outcome,
			shadowTexts,
			signal,
		);
		logger.debug("gateway_content_filter_fallback", {
			requestId: context.requestId,
			organizationId: context.organizationId,
			provider: plan.provider,
			fallback: decided.evaluation.fallback,
		});
		return decided;
	};
	const attachShadows = async (
		outcome: TieredContentFilterOutcome,
	): Promise<TieredContentFilterOutcome> =>
		outcome && shadows
			? withShadowVerdicts(plan, outcome, await shadows)
			: outcome;
	// A failure falls back to the deciding verdict when there is one.
	const track = (
		outcome: Promise<TieredContentFilterOutcome>,
		fallback: TieredContentFilterOutcome = null,
	) =>
		trackPendingWork(
			outcome.then(attachShadows).catch((error: unknown) => {
				logger.warn("Background gateway content filter failed", {
					requestId: context.requestId,
					error: toError(error),
				});
				return fallback;
			}),
		);

	const runInline = async (): Promise<StartedTieredContentFilter> => {
		const deciding = await run(options.signal);
		// Only a fallback verdict that can block holds the request.
		const outcome =
			plan.fallback?.mode === "enforce"
				? await attachFallback(deciding, options.signal)
				: deciding;
		return {
			outcome,
			pending:
				outcome && shadows
					? track(
							plan.fallback?.mode === "monitor"
								? attachFallback(outcome)
								: Promise.resolve(outcome),
							outcome,
						)
					: null,
		};
	};
	// The low-trust image gate blocks even where the general filter only logs.
	const started: StartedTieredContentFilter =
		plan.enforce || plan.lowTrustImageGate
			? await requestState.holdWhile(runInline())
			: {
					outcome: null,
					pending: track(
						requestState
							.holdWhile(run(undefined))
							.then(async (outcome) => await attachFallback(outcome)),
					),
				};

	// Shadow verdicts count too: a hit can need two classifiers to agree.
	void (started.pending ?? Promise.resolve(started.outcome))
		.then((outcome) => {
			if (outcome) {
				// Detached: never delays or fails the request, and a failure here
				// never skips the review check below.
				try {
					preserveFlaggedContentFilterPayload({
						plan,
						evaluation: outcome.evaluation,
						checks: outcome.results,
						messages: options.messages,
						context,
						origin: options.origin,
					});
				} catch (error) {
					logger.error(
						"Failed to preserve flagged content filter payload",
						toError(error),
						{ requestId: context.requestId },
					);
				}
				try {
					recordTextChildSafetyStat({
						evaluation: outcome.evaluation,
						messages: options.messages,
						context,
						origin: options.origin,
					});
				} catch (error) {
					logger.error(
						"Failed to count a child-safety text flag",
						toError(error),
						{ requestId: context.requestId },
					);
				}
				reviewChildSafetyHit({
					plan,
					checks: outcome.results,
					context,
					origin: options.origin,
				});
			}
		})
		.catch((error: unknown) => {
			logger.error("Child-safety review check failed", toError(error), {
				requestId: context.requestId,
			});
		});
	return started;
}

/** Raw moderation responses to store on the log, or null when there are none. */
export function getContentFilterLogResponse(
	results: NonNullable<TieredContentFilterOutcome>["results"],
): GatewayContentFilterResponse | null {
	return results.some((result) => result.responses.length > 0)
		? results.flatMap((result) => result.responses)
		: null;
}
