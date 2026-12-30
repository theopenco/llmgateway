// A closed hour is rolled up again after late logs have arrived.
export const HOURLY_USAGE_SETTLE_MS = 5 * 60_000;

export const rankingWindows = [
	"24h",
	"7d",
	"30d",
	"60d",
	"90d",
	"this-year",
	"last-year",
] as const;
export type RankingWindow = (typeof rankingWindows)[number];

export const rankingWindowLabels: Record<RankingWindow, string> = {
	"24h": "24 hours",
	"7d": "7 days",
	"30d": "30 days",
	"60d": "60 days",
	"90d": "90 days",
	"this-year": "This year",
	"last-year": "Last year",
};

export function rankingBucket(window: RankingWindow) {
	switch (window) {
		case "24h":
		case "7d":
			return "hour";
		case "this-year":
		case "last-year":
			return "month";
		default:
			return "day";
	}
}

const utcDate = new Intl.DateTimeFormat("en-US", {
	dateStyle: "medium",
	timeZone: "UTC",
});

export function rankingCoverageNotice(coverage: {
	startsAt: string | null;
	startsLate: boolean;
	partial: boolean;
}) {
	if (!coverage.startsAt) {
		return "No hourly history is available yet.";
	}
	if (coverage.startsLate) {
		return `Available hourly history starts on ${utcDate.format(new Date(coverage.startsAt))} (UTC), after this period began.`;
	}
	return coverage.partial
		? "Some hours of data are missing in this period."
		: null;
}
