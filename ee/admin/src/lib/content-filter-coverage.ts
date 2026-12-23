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
	{
		checkedCount,
		checkedCountExact,
	}: Pick<Coverage, "checkedCount" | "checkedCountExact">,
): string {
	return `scored ${formatNumber(sampledCount)} of ${checkedCountExact ? "" : "at least "}${formatNumber(checkedCount)}`;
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

/** Why most failed checks failed, such as "429 from OpenAI moderation". */
export function mainFailureLabel(failure: NonNullable<MainFailure>): string {
	const reason =
		failure.status > 0
			? String(failure.status)
			: (
					ERROR_KIND_LABELS[failure.kind as ContentFilterErrorKind] ??
					failure.kind
				).toLowerCase();
	return `${reason} from ${classifierLabel({ classifier: failure.source, internalScope: "" })}`;
}
