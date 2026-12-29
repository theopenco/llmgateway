/**
 * Certifications a carrier can state only with the auditor's document on file.
 * GDPR and HIPAA have no such document, so carriers declare them themselves.
 */
export const AUDITED_CERTIFICATIONS = ["soc2", "iso27001"] as const;

export type AuditedCertification = (typeof AUDITED_CERTIFICATIONS)[number];

export const AUDIT_REPORT_KINDS = [
	"soc2_type1",
	"soc2_type2",
	"iso27001",
] as const;

export type AuditReportKind = (typeof AUDIT_REPORT_KINDS)[number];

export const AUDIT_REPORT_LABELS: Record<AuditReportKind, string> = {
	soc2_type1: "SOC 2 Type I report",
	soc2_type2: "SOC 2 Type II report",
	iso27001: "ISO 27001 certificate",
};

export const MAX_AUDIT_REPORT_BYTES = 10_000_000;

export const MAX_AUDIT_REPORT_SIZE_LABEL = `${MAX_AUDIT_REPORT_BYTES / 1_000_000} MB`;

/**
 * The document that proves what `profile` states for a certification, or null
 * when it states none. A Type I report does not prove Type II, nor the reverse.
 */
export function requiredAuditReport(
	certification: AuditedCertification,
	// The generated API clients type `soc2` as unknown.
	profile: { soc2?: unknown; iso27001?: boolean | null },
): AuditReportKind | null {
	if (certification === "iso27001") {
		return profile.iso27001 ? "iso27001" : null;
	}
	switch (profile.soc2) {
		case 1:
			return "soc2_type1";
		case 2:
			return "soc2_type2";
		default:
			return null;
	}
}
