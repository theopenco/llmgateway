export type ContentFilterViolationsWindow = "24h" | "7d" | "30d";
// "failed" and "shadow" list the organizations the other two make look clean:
// nobody scored them, or only a shadow classifier flagged them.
export type ContentFilterViolationsSort =
	"violations" | "rate" | "failed" | "shadow";

/**
 * Sample floor applied when ranking by rate, so one flagged request cannot
 * put a one-request organization at 100%.
 */
export const MIN_SAMPLED_FOR_RATE = 20;

/** Whether the cross-tenant ranking is grouped per model or per provider. */
export type ContentFilterViolationsGroupBy = "model" | "provider";
