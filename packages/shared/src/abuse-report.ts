// Public abuse reports (`/report-abuse`). Browser-safe: the form, the API and
// the admin queue read the same options.
export const ABUSE_REPORT_CATEGORIES = [
	"child_safety",
	"illegal_content",
	"fraud",
	"cyber_abuse",
	"other",
] as const;

export type AbuseReportCategory = (typeof ABUSE_REPORT_CATEGORIES)[number];

export const ABUSE_REPORT_CATEGORY_LABELS: Record<AbuseReportCategory, string> =
	{
		child_safety: "Child safety",
		illegal_content: "Other illegal content",
		fraud: "Fraud",
		cyber_abuse: "Cyber abuse",
		other: "Other",
	};

export const ABUSE_REPORT_STATUSES = ["new", "triaged", "closed"] as const;

export type AbuseReportStatus = (typeof ABUSE_REPORT_STATUSES)[number];

export const ABUSE_REPORT_STATUS_LABELS: Record<AbuseReportStatus, string> = {
	new: "New",
	triaged: "Triaged",
	closed: "Closed",
};

export const ABUSE_REPORT_DESCRIPTION_MAX = 5000;
export const ABUSE_REPORT_NOTES_MAX = 10000;
export const ABUSE_REPORT_REQUEST_ID_MAX = 200;
export const ABUSE_REPORT_URL_MAX = 2000;

// Enough to identify a key (`llmgtwy_` plus a few characters) while keeping a
// full secret key out of the report.
export const ABUSE_REPORT_API_KEY_PREFIX_MAX = 16;
