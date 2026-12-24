import { classifierLabel } from "@/lib/content-filter-classifiers";
import { ERROR_KIND_LABELS } from "@/lib/content-filter-errors";
import { MIN_SAMPLED_FOR_RATE } from "@/lib/content-filter-ranking";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { ContentFilterErrorKind } from "@/lib/admin-content-filter";
import type { paths } from "@/lib/api/v1";

type ActivityTotals =
	paths["/admin/organizations/{orgId}/content-filter"]["get"]["responses"]["200"]["content"]["application/json"]["totals"];

export type Coverage = ActivityTotals["coverage"];
export type MainFailure = ActivityTotals["mainFailure"];

export interface RateFigures {
	sampledCount: number;
	violationRate: number;
	/** Unknown per API key: that rollup does not count failed checks. */
	coverage?: Coverage;
}

const percentFormatter = new Intl.NumberFormat("en-US", {
	style: "percent",
	maximumFractionDigits: 1,
});

/** "scored n of m": checks with a verdict out of the requests checked. */
export function scoredLabel(
	sampledCount: number,
	coverage?: Coverage,
	/** A provider sums its models, so a retry on another one counts again. */
	perModelTried = false,
): string {
	const scored = `scored ${formatNumber(sampledCount)}`;
	return coverage
		? `${scored} of ${coverage.checkedCountExact ? "" : "at least "}${formatNumber(coverage.checkedCount)}${perModelTried ? ", per model tried" : ""}`
		: `${scored}, failures unknown`;
}

/** A violation rate, replaced or flagged when too little was scored. */
export function rateLabel({
	sampledCount,
	violationRate,
	coverage,
}: RateFigures): { text: string; warning: string | null } {
	const status =
		coverage?.rateStatus ??
		(sampledCount < MIN_SAMPLED_FOR_RATE ? "not_enough_scored" : "ok");
	return {
		text:
			status === "not_enough_scored"
				? "Not enough scored"
				: percentFormatter.format(violationRate),
		warning: status === "mostly_failed" ? "most checks failed" : null,
	};
}

/**
 * The most frequent error where checks failed. Its count is of errors, not of
 * failed checks, and the rollup does not tie an error to a check.
 */
export function mainFailureLabel(failure: NonNullable<MainFailure>): string {
	const reason =
		failure.status > 0
			? String(failure.status)
			: (
					ERROR_KIND_LABELS[failure.kind as ContentFilterErrorKind] ??
					failure.kind
				).toLowerCase();
	return `most errors in hours with failed checks: ${reason} from ${classifierLabel({ classifier: failure.source, internalScope: "" })} (${formatNumber(failure.errorCount)})`;
}
