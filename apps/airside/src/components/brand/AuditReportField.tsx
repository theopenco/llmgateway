"use client";

import {
	ExternalLink,
	FileCheck2,
	FileText,
	FileWarning,
	Paperclip,
	RefreshCw,
	X,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { RelativeDate } from "@/components/RelativeDate";
import { Button } from "@/components/ui/button";
import { useAppConfig } from "@/lib/config";
import { cn } from "@/lib/utils";

import {
	AUDIT_REPORT_LABELS,
	type AuditReportKind,
	MAX_AUDIT_REPORT_BYTES,
	MAX_AUDIT_REPORT_SIZE_LABEL,
} from "@llmgateway/shared/airside-audit-reports";
import { isPdfFile } from "@llmgateway/shared/knowledge-file";
import { formatBytes } from "@llmgateway/shared/number-format";

import type { AuditReport } from "./carrier-profile";

/**
 * Why a stated certification has no report on file: it is stated in this edit,
 * was stated before reports were required, or comes from our own review.
 */
export type MissingReport = "required" | "overdue" | "reviewed";

const MISSING_COPY: Record<MissingReport, string> = {
	required: "Attach it to save this certification.",
	overdue: "Not on file yet. Attach it so we can check this certification.",
	reviewed:
		"We reviewed this certification. Attaching the document is optional.",
};

export function AuditReportField({
	id,
	kind,
	claimId,
	report,
	missing,
	file,
	onChange,
	disabled,
}: {
	id: string;
	kind: AuditReportKind;
	claimId: string;
	report: AuditReport | undefined;
	missing: MissingReport;
	file: File | undefined;
	onChange: (file: File | undefined) => void;
	disabled?: boolean;
}) {
	const { apiUrl } = useAppConfig();
	const input = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	const label = AUDIT_REPORT_LABELS[kind];
	const attached = file ?? report;
	const blocking = !attached && missing === "required";

	function accept(next: File | undefined) {
		if (input.current) {
			input.current.value = "";
		}
		if (!next) {
			return;
		}
		if (!isPdfFile(next.name, next.type)) {
			toast.error(`Attach your ${label} as a PDF.`);
			return;
		}
		if (next.size > MAX_AUDIT_REPORT_BYTES) {
			toast.error(
				`${next.name} is larger than ${MAX_AUDIT_REPORT_SIZE_LABEL}. Attach a smaller PDF.`,
			);
			return;
		}
		onChange(next);
	}

	const Icon = file ? FileText : report ? FileCheck2 : FileWarning;

	return (
		<div
			role="group"
			aria-labelledby={`${id}-title`}
			data-testid={id}
			className={cn(
				"flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-lg border px-3 py-2.5 transition-colors",
				!attached && "border-dashed",
				blocking && "border-primary/60 bg-primary/5",
				!attached &&
					missing === "overdue" &&
					"border-amber-500/60 bg-amber-500/5",
				dragging && "border-primary bg-primary/10",
			)}
			onDragOver={(event) => {
				event.preventDefault();
				setDragging(true);
			}}
			onDragLeave={() => setDragging(false)}
			onDrop={(event) => {
				event.preventDefault();
				setDragging(false);
				if (!disabled) {
					accept(event.dataTransfer.files[0]);
				}
			}}
		>
			<Icon
				aria-hidden
				className={cn(
					"size-4 shrink-0",
					report && !file
						? "text-signal"
						: missing === "overdue" && !attached
							? "text-amber-600 dark:text-amber-400"
							: blocking || file
								? "text-primary"
								: "text-muted-foreground",
				)}
			/>
			<div className="min-w-0 flex-1 basis-48">
				<p id={`${id}-title`} className="text-sm font-medium">
					{label}
				</p>
				<p
					className="text-muted-foreground text-xs leading-relaxed break-words"
					aria-live="polite"
				>
					{file ? (
						<>
							<span className="text-foreground">{file.name}</span> ·{" "}
							{formatBytes(file.size)} ·{" "}
							{report ? `replaces ${report.fileName}` : "uploads"} when you save
						</>
					) : report ? (
						<>
							<a
								href={`${apiUrl}/airside/claims/${claimId}/audit-reports/${report.id}`}
								target="_blank"
								rel="noopener noreferrer"
								className="text-foreground underline-offset-4 hover:underline"
								data-testid={`${id}-open`}
							>
								{report.fileName}
								<ExternalLink
									className="mb-0.5 ml-1 inline size-3"
									aria-hidden
								/>
								<span className="sr-only"> (opens in a new tab)</span>
							</a>{" "}
							· {formatBytes(report.size)} · attached{" "}
							<RelativeDate date={report.uploadedAt} />
						</>
					) : (
						MISSING_COPY[missing]
					)}
				</p>
			</div>
			<input
				ref={input}
				id={`${id}-input`}
				type="file"
				accept="application/pdf,.pdf"
				tabIndex={-1}
				className="sr-only"
				aria-label={label}
				disabled={disabled}
				data-testid={`${id}-input`}
				onChange={(event) => accept(event.currentTarget.files?.[0])}
			/>
			<div className="flex gap-1.5">
				<Button
					type="button"
					size="sm"
					variant={blocking ? "default" : "outline"}
					disabled={disabled}
					aria-describedby={`${id}-title`}
					onClick={() => input.current?.click()}
				>
					{attached ? <RefreshCw aria-hidden /> : <Paperclip aria-hidden />}
					{attached ? "Replace" : "Attach PDF"}
				</Button>
				{file ? (
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						disabled={disabled}
						aria-label={`Remove ${file.name}`}
						onClick={() => onChange(undefined)}
					>
						<X aria-hidden />
					</Button>
				) : null}
			</div>
		</div>
	);
}
