import { format } from "date-fns";
import { ShieldAlert } from "lucide-react";
import Link from "next/link";

import { FlaggedPayloadAccessDenied } from "@/components/flagged-payload-access-denied";
import { SegmentedUrlSelector } from "@/components/segmented-url-selector";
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
import { getChildSafetyReviewCases } from "@/lib/admin-content-filter";

import type { ChildSafetyReviewStatus } from "@/lib/admin-content-filter";

const PAGE_SIZE = 50;

const STATUS_OPTIONS = [
	{ value: "open", label: "Pending review" },
	{ value: "suspended", label: "Suspended" },
	{ value: "dismissed", label: "Dismissed" },
	{ value: "restored", label: "Restored" },
	{ value: "all", label: "All" },
];

function parseStatus(value: string | undefined): ChildSafetyReviewStatus {
	return value === "suspended" ||
		value === "dismissed" ||
		value === "restored" ||
		value === "all"
		? value
		: "open";
}

function parsePage(value: string | undefined): number {
	const page = Number(value);
	return Number.isInteger(page) && page > 0 ? page : 1;
}

function pageHref(status: ChildSafetyReviewStatus, page: number): string {
	const params = new URLSearchParams();
	if (status !== "open") {
		params.set("status", status);
	}
	if (page > 1) {
		params.set("page", String(page));
	}
	const query = params.toString();
	return `/content-filter/child-safety-review${query ? `?${query}` : ""}`;
}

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

export default async function ChildSafetyReviewPage({
	searchParams,
}: {
	searchParams?: Promise<{ status?: string; page?: string }>;
}) {
	const params = await searchParams;
	const status = parseStatus(params?.status);
	const page = parsePage(params?.page);
	const { data, status: httpStatus } = await getChildSafetyReviewCases({
		status,
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	});

	if (!data) {
		return <FlaggedPayloadAccessDenied status={httpStatus} />;
	}

	const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));

	return (
		<div className="flex w-full flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
						<ShieldAlert className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-2xl font-semibold tracking-tight">
							Child-safety review
						</h1>
						<p className="text-sm text-muted-foreground">
							Organizations with high-confidence child-safety hits, one case per
							organization. Confirm to suspend, or dismiss with a note.
						</p>
					</div>
				</div>
				<Button asChild variant="outline" size="sm">
					<Link href="/content-filter">Back to content filter</Link>
				</Button>
			</header>

			<Card>
				<CardHeader className="gap-3">
					<div>
						<CardTitle>
							{data.total.toLocaleString()}{" "}
							{data.total === 1 ? "case" : "cases"}
						</CardTitle>
						<CardDescription>Most recent hit first.</CardDescription>
					</div>
					<SegmentedUrlSelector
						param="status"
						value={status}
						defaultValue="open"
						options={STATUS_OPTIONS}
						extraParams={{ page: null }}
						compact
					/>
				</CardHeader>
				<CardContent>
					{data.items.length === 0 ? (
						<p className="text-sm text-muted-foreground">Nothing to review.</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Last hit</TableHead>
									<TableHead>First hit</TableHead>
									<TableHead>Organization</TableHead>
									<TableHead className="text-right">Hits</TableHead>
									<TableHead className="text-right">Top score</TableHead>
									<TableHead>Status</TableHead>
									<TableHead />
								</TableRow>
							</TableHeader>
							<TableBody>
								{data.items.map((item) => (
									<TableRow key={item.id}>
										<TableCell className="whitespace-nowrap">
											{formatDate(item.lastSeenAt)}
										</TableCell>
										<TableCell className="whitespace-nowrap">
											{formatDate(item.firstSeenAt)}
										</TableCell>
										<TableCell>
											<Link
												href={`/organizations/${encodeURIComponent(item.organizationId)}`}
												className="underline"
											>
												{item.organizationName ?? item.organizationId}
											</Link>
										</TableCell>
										<TableCell className="text-right tabular-nums">
											{item.hitCount.toLocaleString()}
										</TableCell>
										<TableCell className="text-right tabular-nums">
											{formatScore(item.maxScore)}
										</TableCell>
										<TableCell>
											<div className="flex flex-wrap gap-1">
												<Badge variant={STATUS_VARIANT[item.status]}>
													{item.status}
												</Badge>
												{item.autoSuspended ? (
													<Badge variant="secondary">auto-suspended</Badge>
												) : null}
											</div>
										</TableCell>
										<TableCell>
											<Button asChild size="sm" variant="outline">
												<Link
													href={`/content-filter/child-safety-review/${encodeURIComponent(item.id)}`}
												>
													Review
												</Link>
											</Button>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
					{lastPage > 1 ? (
						<div className="mt-4 flex items-center justify-between text-sm">
							<span className="text-muted-foreground">
								Page {page} of {lastPage}
							</span>
							<div className="flex gap-2">
								{page > 1 ? (
									<Button asChild size="sm" variant="outline">
										<Link href={pageHref(status, page - 1)}>Previous</Link>
									</Button>
								) : null}
								{page < lastPage ? (
									<Button asChild size="sm" variant="outline">
										<Link href={pageHref(status, page + 1)}>Next</Link>
									</Button>
								) : null}
							</div>
						</div>
					) : null}
				</CardContent>
			</Card>
		</div>
	);
}
