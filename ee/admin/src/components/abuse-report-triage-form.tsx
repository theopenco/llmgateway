"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

import {
	ABUSE_REPORT_NOTES_MAX,
	ABUSE_REPORT_STATUS_LABELS,
	ABUSE_REPORT_STATUSES,
	type AbuseReportStatus,
} from "@llmgateway/shared/abuse-report";

export function AbuseReportTriageForm({
	id,
	status: initialStatus,
	notes: initialNotes,
}: {
	id: string;
	status: AbuseReportStatus;
	notes: string | null;
}) {
	const router = useRouter();
	const $api = useApi();
	const [status, setStatus] = useState<AbuseReportStatus>(initialStatus);
	const [notes, setNotes] = useState(initialNotes ?? "");
	const mutation = $api.useMutation("patch", "/admin/abuse-reports/{id}", {
		meta: { inlineError: true },
		onSuccess: () => router.refresh(),
	});
	const error = mutation.isError
		? apiErrorMessage(mutation.error, "Failed to update the report")
		: null;
	const dirty = status !== initialStatus || notes !== (initialNotes ?? "");

	return (
		<form
			className="flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				// Only changed fields, so a stale tab cannot revert another admin's edit.
				mutation.mutate({
					params: { path: { id } },
					body: {
						...(status !== initialStatus ? { status } : {}),
						...(notes !== (initialNotes ?? "") ? { notes } : {}),
					},
				});
			}}
		>
			<div className="flex flex-col gap-2">
				<Label htmlFor="abuse-report-status">Status</Label>
				<Select
					value={status}
					onValueChange={(value) => setStatus(value as AbuseReportStatus)}
					disabled={mutation.isPending}
				>
					<SelectTrigger id="abuse-report-status" className="w-48">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{ABUSE_REPORT_STATUSES.map((value) => (
							<SelectItem key={value} value={value}>
								{ABUSE_REPORT_STATUS_LABELS[value]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<div className="flex flex-col gap-2">
				<Label htmlFor="abuse-report-notes">Internal notes</Label>
				<Textarea
					id="abuse-report-notes"
					className="min-h-32"
					maxLength={ABUSE_REPORT_NOTES_MAX}
					value={notes}
					disabled={mutation.isPending}
					onChange={(event) => setNotes(event.target.value)}
				/>
			</div>
			<div>
				<Button type="submit" disabled={mutation.isPending || !dirty}>
					Save
				</Button>
			</div>
			{error ? (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			) : null}
		</form>
	);
}
