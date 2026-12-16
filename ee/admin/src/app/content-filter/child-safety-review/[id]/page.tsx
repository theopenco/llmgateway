import { format } from "date-fns";
import Link from "next/link";

import { ChildSafetyReviewDecisionForm } from "@/components/child-safety-review-decision-form";
import { FlaggedPayloadAccessDenied } from "@/components/flagged-payload-access-denied";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { getChildSafetyReviewCase } from "@/lib/admin-content-filter";

import type { ReactNode } from "react";

function formatDate(value: string | null): string {
	return value ? format(new Date(value), "MMM d, yyyy HH:mm") : "—";
}

function formatScore(value: number | null): string {
	return value === null ? "—" : value.toFixed(3);
}

const STATUS_VARIANT = {
	open: "destructive",
	suspended: "secondary",
	dismissed: "outline",
	restored: "outline",
} as const;

const TRIGGER_LABELS: Record<string, string> = {
	image_minors: "Image: OpenAI sexual/minors",
	image_sexual_and_minors: "Image: OpenAI sexual + text sexual/minors",
	minors_and_csam: "OpenAI sexual/minors + internal csam",
};

function Field({ label, value }: { label: string; value: ReactNode }) {
	return (
		<div className="flex flex-col gap-0.5">
			<span className="text-xs text-muted-foreground">{label}</span>
			<span className="text-sm">{value}</span>
		</div>
	);
}

export default async function ChildSafetyReviewCasePage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const { data, status } = await getChildSafetyReviewCase(id);
	if (!data) {
		return <FlaggedPayloadAccessDenied status={status} />;
	}
	const { item, hits } = data;

	return (
		<div className="flex w-full flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h1 className="text-2xl font-semibold tracking-tight">
						Child-safety review case
					</h1>
					<p className="font-mono text-sm text-muted-foreground">{item.id}</p>
				</div>
				<Button asChild variant="outline" size="sm">
					<Link href="/content-filter/child-safety-review">Back to queue</Link>
				</Button>
			</header>

			<Card>
				<CardHeader>
					<CardTitle className="flex flex-wrap items-center gap-2">
						<Link
							href={`/organizations/${encodeURIComponent(item.organizationId)}`}
							className="underline"
						>
							{item.organizationName ?? item.organizationId}
						</Link>
						<Badge variant={STATUS_VARIANT[item.status]}>{item.status}</Badge>
						{item.autoSuspended ? (
							<Badge variant="secondary">auto-suspended</Badge>
						) : null}
					</CardTitle>
					<CardDescription>
						Organization status: {item.organizationStatus ?? "unknown"}
					</CardDescription>
				</CardHeader>
				<CardContent className="grid grid-cols-2 gap-4 md:grid-cols-4">
					<Field label="Hits" value={item.hitCount.toLocaleString()} />
					<Field label="Top score" value={formatScore(item.maxScore)} />
					<Field label="First hit" value={formatDate(item.firstSeenAt)} />
					<Field label="Last hit" value={formatDate(item.lastSeenAt)} />
					<Field
						label="Organization created"
						value={formatDate(item.organizationCreatedAt)}
					/>
					<Field label="Suspended" value={formatDate(item.suspendedAt)} />
					<Field
						label="Reviewers alerted"
						value={formatDate(item.reviewersAlertedAt)}
					/>
					<Field
						label="Owners notified"
						value={formatDate(item.ownersNotifiedAt)}
					/>
					{item.resolvedAt ? (
						<>
							<Field label="Resolved" value={formatDate(item.resolvedAt)} />
							<Field label="Note" value={item.resolutionNote ?? "—"} />
						</>
					) : null}
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Decision</CardTitle>
				</CardHeader>
				<CardContent>
					<ChildSafetyReviewDecisionForm
						id={item.id}
						status={item.status}
						autoSuspended={item.autoSuspended}
					/>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Hits</CardTitle>
					<CardDescription>
						Newest first. Preserved payloads open in the audit-logged flagged
						payload viewer.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>When</TableHead>
								<TableHead>Trigger</TableHead>
								<TableHead className="text-right">Score</TableHead>
								<TableHead>Endpoint</TableHead>
								<TableHead>Mapping</TableHead>
								<TableHead>Request</TableHead>
								<TableHead>Payload</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{hits.map((hit) => (
								<TableRow
									key={hit.id}
									className={
										hit.requestId === item.topRequestId ? "bg-muted/50" : ""
									}
								>
									<TableCell className="whitespace-nowrap">
										{formatDate(hit.createdAt)}
									</TableCell>
									<TableCell>
										{TRIGGER_LABELS[hit.trigger] ?? hit.trigger}
										{hit.source !== "content_filter" ? (
											<span className="block text-xs text-muted-foreground">
												{hit.source}
											</span>
										) : null}
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{formatScore(hit.score)}
									</TableCell>
									<TableCell>{hit.endpoint ?? "—"}</TableCell>
									<TableCell className="font-mono text-xs">
										{hit.provider ?? "—"}/{hit.model ?? "—"}
									</TableCell>
									<TableCell className="font-mono text-xs">
										{hit.requestId}
									</TableCell>
									<TableCell>
										{hit.flaggedPayloadIds.length === 0 ? (
											<span className="text-muted-foreground">none</span>
										) : (
											<div className="flex flex-col gap-1">
												{hit.flaggedPayloadIds.map((payloadId) => (
													<Link
														key={payloadId}
														href={`/content-filter/flagged-payloads/${encodeURIComponent(payloadId)}`}
														className="underline"
													>
														View
													</Link>
												))}
											</div>
										)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</CardContent>
			</Card>
		</div>
	);
}
