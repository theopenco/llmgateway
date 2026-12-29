"use client";

import { ExternalLink, FileText, FileWarning } from "lucide-react";

import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { useAppConfig } from "@/lib/config";
import { cn } from "@/lib/utils";

import {
	AUDIT_REPORT_LABELS,
	type AuditReportKind,
} from "@llmgateway/shared/airside-audit-reports";
import { formatBytes } from "@llmgateway/shared/number-format";

import type { paths } from "@/lib/api/v1";

type AuditReport =
	paths["/admin/airside/certifications"]["get"]["responses"]["200"]["content"]["application/json"]["carriers"][number]["auditReports"][number];

function formatDate(iso: string) {
	return new Date(iso).toLocaleDateString("en-US", {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
}

/**
 * A document a carrier attached to its SOC 2 or ISO 27001 claim. Only
 * full-access admins can open it; other roles see that it is on file.
 */
export function AuditReportEntry({
	report,
	certifiedAt,
}: {
	report: AuditReport;
	/** Issue date of the certificate in force, to point out a newer report. */
	certifiedAt?: string;
}) {
	const { apiUrl } = useAppConfig();
	const canOpen = canWrite(useAdminRole());
	const label = AUDIT_REPORT_LABELS[report.kind];
	return (
		<div
			className="flex items-start gap-1.5 text-xs whitespace-normal"
			data-testid={`audit-report-${report.kind}`}
		>
			<FileText
				className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
				aria-hidden="true"
			/>
			<div className="min-w-0">
				{canOpen ? (
					<a
						href={`${apiUrl}/admin/airside/audit-reports/${report.id}`}
						target="_blank"
						rel="noopener noreferrer"
						className="font-medium underline-offset-4 hover:underline"
					>
						{label}
						<ExternalLink
							className="mb-0.5 ml-1 inline size-3"
							aria-hidden="true"
						/>
						<span className="sr-only"> (opens in a new tab)</span>
					</a>
				) : (
					<span
						className="font-medium"
						title="Only full-access admins can open audit reports."
					>
						{label}
					</span>
				)}
				{certifiedAt && report.uploadedAt > certifiedAt ? (
					<span className="ml-1.5 font-medium text-amber-700 dark:text-amber-400">
						newer than the certificate
					</span>
				) : null}
				<div className="text-muted-foreground break-words">
					{report.fileName} ·{" "}
					<span className="whitespace-nowrap">{formatBytes(report.size)}</span>{" "}
					·{" "}
					<span className="whitespace-nowrap">
						{formatDate(report.uploadedAt)}
					</span>
					{report.uploadedByEmail ? (
						<>
							{" "}
							·{" "}
							<span className="inline-block max-w-full">
								{report.uploadedByEmail}
							</span>
						</>
					) : null}
				</div>
			</div>
		</div>
	);
}

/** A document missing behind a certification the carrier states itself. */
export function MissingAuditReport({ kind }: { kind: AuditReportKind }) {
	return (
		<div
			className="flex items-start gap-1.5 text-xs whitespace-normal text-amber-700 dark:text-amber-400"
			data-testid={`audit-report-missing-${kind}`}
		>
			<FileWarning className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
			<span>
				<span className="font-medium">{AUDIT_REPORT_LABELS[kind]}</span> not on
				file
			</span>
		</div>
	);
}

/**
 * A carrier's documents, attached and missing. Both lists are absent in answers
 * of the previous API release, which a rollout can still serve.
 */
export function AuditReports({
	reports = [],
	missing = [],
	certifiedAt,
	className,
}: {
	reports?: AuditReport[];
	missing?: AuditReportKind[];
	certifiedAt?: string;
	className?: string;
}) {
	if (reports.length + missing.length === 0) {
		return null;
	}
	return (
		<div className={cn("space-y-1.5", className)}>
			{reports.map((report) => (
				<AuditReportEntry
					key={report.id}
					report={report}
					certifiedAt={certifiedAt}
				/>
			))}
			{missing.map((kind) => (
				<MissingAuditReport key={kind} kind={kind} />
			))}
		</div>
	);
}
