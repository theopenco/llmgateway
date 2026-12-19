import { format } from "date-fns";
import { Flag } from "lucide-react";
import Link from "next/link";

import { AbuseReportAccessDenied } from "@/components/abuse-report-access-denied";
import { AbuseReportTriageForm } from "@/components/abuse-report-triage-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { getAbuseReport } from "@/lib/admin-abuse-reports";

import {
	ABUSE_REPORT_CATEGORY_LABELS,
	ABUSE_REPORT_STATUS_LABELS,
} from "@llmgateway/shared/abuse-report";

function formatDate(value: string | null): string {
	return value ? format(new Date(value), "MMM d, yyyy HH:mm:ss") : "—";
}

function Field({ label, value }: { label: string; value: string | null }) {
	return (
		<div className="flex flex-col gap-1">
			<dt className="text-xs font-medium text-muted-foreground">{label}</dt>
			<dd className="break-all font-mono text-sm">{value ?? "—"}</dd>
		</div>
	);
}

export default async function AbuseReportPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const { data, status } = await getAbuseReport(id);
	if (!data) {
		return <AbuseReportAccessDenied status={status} />;
	}
	const { item } = data;

	return (
		<div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
						<Flag className="h-5 w-5" />
					</div>
					<div>
						<h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
							Abuse report
							<Badge
								variant={
									item.category === "child_safety" ? "destructive" : "secondary"
								}
							>
								{ABUSE_REPORT_CATEGORY_LABELS[item.category]}
							</Badge>
							<Badge variant="outline">
								{ABUSE_REPORT_STATUS_LABELS[item.status]}
							</Badge>
						</h1>
						<p className="font-mono text-xs text-muted-foreground">{item.id}</p>
					</div>
				</div>
				<Button asChild variant="outline" size="sm">
					<Link href="/abuse-reports">Back to list</Link>
				</Button>
			</header>

			<Card>
				<CardHeader>
					<CardTitle>Report</CardTitle>
					<CardDescription>
						Received {formatDate(item.createdAt)}.{" "}
						{item.notifiedAt
							? `Emailed to the abuse inbox ${formatDate(item.notifiedAt)}.`
							: "Not emailed: check ABUSE_REPORT_EMAIL and the API logs."}{" "}
						URLs are shown as text and never opened.
					</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-6">
					<pre className="max-h-[480px] overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">
						{item.description}
					</pre>
					<dl className="grid gap-4 sm:grid-cols-2">
						<Field label="Request ID" value={item.requestId} />
						<Field label="API key prefix" value={item.apiKeyPrefix} />
						<Field label="URL" value={item.url} />
						<Field label="Reporter email" value={item.reporterEmail} />
						<Field label="Reporter IP" value={item.ipAddress} />
						<Field label="User agent" value={item.userAgent} />
					</dl>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Triage</CardTitle>
					<CardDescription>
						{item.updatedByEmail
							? `Last updated by ${item.updatedByEmail} on ${formatDate(item.updatedAt)}.`
							: "Not triaged yet."}{" "}
						Changes are audit-logged.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<AbuseReportTriageForm
						key={`${item.status}:${item.notes ?? ""}`}
						id={item.id}
						status={item.status}
						notes={item.notes}
					/>
				</CardContent>
			</Card>
		</div>
	);
}
