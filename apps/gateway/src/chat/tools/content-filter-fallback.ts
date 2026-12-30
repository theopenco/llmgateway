import {
	evaluateTieredContentFilter,
	getFallbackBlockGroups,
	type TieredContentFilterEvaluation,
	type TieredContentFilterPlan,
} from "./tiered-content-filter.js";

import type { ContentFilterOutcome } from "./content-filter-classifier.js";
import type { ContentFilterTextCheck } from "./openai-content-filter.js";
import type { ContentFilterFallbackVerdict } from "@llmgateway/db";
import type { ContentFilterClassifier } from "@llmgateway/shared";

/**
 * How long a request waits for a shadow verdict once the deciding check has
 * ended without one. The shadow started alongside the deciding check, so it
 * has usually answered by then and nothing is waited for.
 */
export const CONTENT_FILTER_FALLBACK_TIMEOUT_MS = 2_000;

/**
 * The verdict of a text check, or null when it has none: some of the text went
 * unscored and what was scored is clean. A violation in a scored chunk is a
 * verdict whatever happened to the others.
 */
function getTextVerdict(
	plan: TieredContentFilterPlan,
	check: ContentFilterTextCheck | null,
): TieredContentFilterEvaluation | null {
	if (!check) {
		return null;
	}
	const evaluation = evaluateTieredContentFilter(
		check.results,
		plan.level,
		plan.csamScoreThreshold,
		plan.csamBlockScoreThreshold,
	);
	const complete = check.expected > 0 && check.scored >= check.expected;
	return complete || evaluation.violation ? evaluation : null;
}

/**
 * Whether the deciding classifier left the request's text without a verdict.
 * A failed image call alone does not count, nor does a request without text or
 * one the deciding outcome already blocks. A text violation that the outcome
 * lost, because images kept the check running into its timeout, does.
 */
export function lacksDecidingTextVerdict(
	plan: TieredContentFilterPlan,
	outcome: ContentFilterOutcome,
): boolean {
	const check = outcome.results[0]?.textCheck;
	if (!check || outcome.evaluation.action === "blocked") {
		return false;
	}
	const verdict = getTextVerdict(plan, check);
	return (
		verdict === null || (verdict.violation && !outcome.evaluation.violation)
	);
}

interface ShadowTextVerdict {
	classifier: ContentFilterClassifier;
	evaluation: TieredContentFilterEvaluation;
}

/**
 * Text verdicts of the running shadow classifiers, as they come in. Only the
 * first report per classifier counts.
 */
export class ShadowTextVerdicts {
	private readonly reported = new Map<
		ContentFilterClassifier,
		TieredContentFilterEvaluation | null
	>();
	private wake: () => void = () => {};

	public constructor(private readonly plan: TieredContentFilterPlan) {}

	public readonly report = (
		classifier: ContentFilterClassifier,
		check: ContentFilterTextCheck | null,
	): void => {
		if (!this.reported.has(classifier)) {
			this.reported.set(classifier, getTextVerdict(this.plan, check));
			this.wake();
		}
	};

	/** The shadows have ended: one that reported nothing never will. */
	public close(): void {
		for (const classifier of this.plan.shadowClassifiers) {
			this.report(classifier, null);
		}
	}

	/**
	 * The first configured shadow's verdict, waiting at most `timeoutMs` for a
	 * shadow ahead of one that already answered. Null when none has a verdict.
	 * Rejects when the client hangs up, like the deciding check.
	 */
	public async first(
		timeoutMs: number,
		signal: AbortSignal | undefined,
	): Promise<ShadowTextVerdict | null> {
		let expired = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => this.wake();
		signal?.addEventListener("abort", onAbort);
		try {
			for (;;) {
				signal?.throwIfAborted();
				const found = this.pick(expired);
				if (found !== undefined) {
					return found;
				}
				await new Promise<void>((resolve) => {
					this.wake = resolve;
					timer ??= setTimeout(() => {
						expired = true;
						this.wake();
					}, timeoutMs);
				});
			}
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/** Undefined while an earlier shadow may still answer. */
	private pick(expired: boolean): ShadowTextVerdict | null | undefined {
		for (const classifier of this.plan.shadowClassifiers) {
			const evaluation = this.reported.get(classifier);
			if (evaluation) {
				return { classifier, evaluation };
			}
			if (evaluation === undefined && !expired) {
				return undefined;
			}
		}
		return null;
	}
}

function buildFallbackVerdict(
	plan: TieredContentFilterPlan,
	mode: ContentFilterFallbackVerdict["mode"],
	verdict: ShadowTextVerdict | null,
	waitMs: number,
): ContentFilterFallbackVerdict {
	if (!verdict) {
		return {
			mode,
			moderationFailed: true,
			violation: false,
			action: "passed",
			matchedCategories: [],
			matchedGroups: [],
			categoryScores: {},
			waitMs,
		};
	}
	const { classifier, evaluation } = verdict;
	const blockGroups = getFallbackBlockGroups(plan);
	const blocked =
		mode === "enforce" &&
		evaluation.violation &&
		!evaluation.belowCsamBlockBar &&
		evaluation.matchedGroups.some((group) => blockGroups.includes(group));
	return {
		mode,
		moderationFailed: false,
		classifier,
		violation: evaluation.violation,
		action: blocked ? "blocked" : evaluation.violation ? "logged" : "passed",
		matchedCategories: evaluation.matchedCategories,
		matchedGroups: evaluation.matchedGroups,
		categoryScores: evaluation.categoryScores,
		...(classifier === "internal" ? { internalScope: plan.internalScope } : {}),
		waitMs,
	};
}

/**
 * Attach the fallback verdict to an outcome whose deciding check left the text
 * without one. The evaluation's own fields stay the deciding classifier's.
 */
export async function withFallbackVerdict(
	plan: TieredContentFilterPlan,
	fallback: NonNullable<TieredContentFilterPlan["fallback"]>,
	outcome: ContentFilterOutcome,
	shadows: ShadowTextVerdicts,
	signal: AbortSignal | undefined,
): Promise<ContentFilterOutcome> {
	const startTime = performance.now();
	const verdict = await shadows.first(
		CONTENT_FILTER_FALLBACK_TIMEOUT_MS,
		signal,
	);
	return {
		...outcome,
		evaluation: {
			...outcome.evaluation,
			fallback: buildFallbackVerdict(
				plan,
				fallback.mode,
				verdict,
				Math.round(performance.now() - startTime),
			),
		},
	};
}
