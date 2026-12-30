import { Badge } from "@/components/ui/badge";
import {
	classifierLabel,
	classifierSeriesKey,
} from "@/lib/content-filter-classifiers";
import {
	mainFailureLabel,
	rateLabel,
	scoredLabel,
	type Coverage,
	type MainFailure,
	type RateFigures,
} from "@/lib/content-filter-coverage";
import { cn } from "@/lib/utils";

import { formatNumber } from "@llmgateway/shared/number-format";

const WARNING = "text-amber-700 dark:text-amber-400";

/** A violation rate with "scored n of m", never a bare 0% nobody scored. */
export function ContentFilterRate({
	figures,
	perModelTried,
	className,
}: {
	figures: RateFigures;
	perModelTried?: boolean;
	className?: string;
}) {
	const { text, warning } = rateLabel(figures);
	const { coverage } = figures;
	// Little traffic is not a problem in itself; failed checks are.
	const alarming =
		coverage && coverage.failedCount > 0 && coverage.rateStatus !== "ok";
	return (
		<div className="whitespace-nowrap">
			<p className={cn("tabular-nums", className, alarming && WARNING)}>
				{text}
			</p>
			{warning ? (
				<p className={cn("text-xs font-medium", WARNING)}>{warning}</p>
			) : null}
			<p className="text-xs font-normal text-muted-foreground tabular-nums">
				{scoredLabel(figures.sampledCount, coverage, perModelTried)}
			</p>
		</div>
	);
}

/** Checks without a full verdict, with the most frequent error behind them. */
export function ContentFilterFailedChecks({
	coverage,
	mainFailure,
	className,
}: {
	coverage: Coverage;
	mainFailure?: MainFailure;
	className?: string;
}) {
	const { failedCount, checkedCountExact } = coverage;
	return (
		<div className="min-w-32 whitespace-normal">
			<p className={cn("tabular-nums", className)}>
				{checkedCountExact ? "" : "at least "}
				{formatNumber(failedCount)}
			</p>
			{mainFailure ? (
				<p className="text-xs font-normal text-muted-foreground">
					{mainFailureLabel(mainFailure)}
				</p>
			) : null}
		</div>
	);
}

interface ShadowFigures extends RateFigures {
	classifier: string;
	internalScope: string;
	violationCount: number;
	coverage: Coverage;
	topCategories: { category: string; violationCount: number }[];
}

/** One block per shadow classifier; their figures are never added up. */
export function ContentFilterShadows({
	shadows,
	perModelTried,
}: {
	shadows: ShadowFigures[];
	perModelTried?: boolean;
}) {
	if (shadows.length === 0) {
		return <span className="text-xs text-muted-foreground">—</span>;
	}
	return (
		<div className="flex flex-col gap-3">
			{shadows.map((shadow) => (
				<div key={classifierSeriesKey(shadow)} className="space-y-1 text-sm">
					<p className="text-xs font-medium">{classifierLabel(shadow)}</p>
					<div className="flex items-start gap-4">
						<div className="whitespace-nowrap">
							<p className="tabular-nums">
								{formatNumber(shadow.violationCount)}
							</p>
							<p className="text-xs text-muted-foreground">violations</p>
						</div>
						<ContentFilterRate figures={shadow} perModelTried={perModelTried} />
					</div>
					{shadow.topCategories.length > 0 ? (
						<div className="flex flex-wrap gap-1">
							{shadow.topCategories.map((entry) => (
								<Badge key={entry.category} variant="outline">
									{entry.category} ({formatNumber(entry.violationCount)})
								</Badge>
							))}
						</div>
					) : null}
				</div>
			))}
		</div>
	);
}
