import { format } from "date-fns";
import { Flag } from "lucide-react";
import Link from "next/link";

import { AbuseReportAccessDenied } from "@/components/abuse-report-access-denied";
import {
	FilterNavigationProvider,
	FilterNavigationResults,
} from "@/components/filter-navigation";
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
import {
	getAbuseReports,
	type AbuseReportStatusFilter,
} from "@/lib/admin-abuse-reports";

import {
	ABUSE_REPORT_CATEGORIES,
	ABUSE_REPORT_CATEGORY_LABELS,
	ABUSE_REPORT_STATUS_LABELS,
	ABUSE_REPORT_STATUSES,
	type AbuseReportCategory,
} from "@llmgateway/shared/abuse-report";

const PAGE_SIZE = 50;

const STATUS_FILTERS: AbuseReportStatusFilter[] = [
	"open",
	...ABUSE_REPORT_STATUSES,
	"all",
];

const STATUS_OPTIONS = STATUS_FILTERS.map((value) => ({
	value,
	label:
		value === "open"
			? "Open"
			: value === "all"
				? "All"
				: ABUSE_REPORT_STATUS_LABELS[value],
}));

const CATEGORY_OPTIONS = [
	{ value: "all", label: "All categories" },
	...ABUSE_REPORT_CATEGORIES.map((value) => ({
		value,
		label: ABUSE_REPORT_CATEGORY_LABELS[value],
	})),
];

interface Filters {
	status: AbuseReportStatusFilter;
	category?: AbuseReportCategory;
}

function parseStatus(value: string | undefined): AbuseReportStatusFilter {
	return STATUS_FILTERS.find((status) => status === value) ?? "open";
}

function parseCategory(
	value: string | undefined,
): AbuseReportCategory | undefined {
	return ABUSE_REPORT_CATEGORIES.find((category) => category === value);
}

function parsePage(value: string | undefined): number {
	const page = Number(value);
	return Number.isInteger(page) && page > 0 ? page : 1;
}

function pageHref(filters: Filters, page: number): string {
	const params = new URLSearchParams();
	if (filters.status !== "open") {
		params.set("status", filters.status);
	}
	if (filters.category) {
		params.set("category", filters.category);
	}
	if (page > 1) {
		params.set("page", String(page));
	}
	const query = params.toString();
	return `/abuse-reports${query ? `?${query}` : ""}`;
}

export default async function AbuseReportsPage({
	searchParams,
}: {
	searchParams?: Promise<{ status?: string; category?: string; page?: string }>;
}) {
	const params = await searchParams;
	const filters: Filters = {
		status: parseStatus(params?.status),
		category: parseCategory(params?.category),
	};
	const page = parsePage(params?.page);
	const { data, status } = await getAbuseReports({
		...filters,
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	});

	if (!data) {
		return <AbuseReportAccessDenied status={status} />;
	}

	const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));

	return (
		<FilterNavigationProvider>
			<div className="flex w-full flex-col gap-6 px-4 py-8 md:px-8">
				<header className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
						<Flag className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-2xl font-semibold tracking-tight">
							Abuse reports
						</h1>
						<p className="text-sm text-muted-foreground">
							Reports from the public /report-abuse page. Child safety first,
							then newest first. Every access is audit-logged.
						</p>
					</div>
				</header>

				<Card>
					<CardHeader className="gap-3">
						<div>
							<CardTitle>
								{data.total.toLocaleString()}{" "}
								{data.total === 1 ? "report" : "reports"}
							</CardTitle>
							<CardDescription>
								Open reports are new or triaged.
							</CardDescription>
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<SegmentedUrlSelector
								param="status"
								value={filters.status}
								defaultValue="open"
								options={STATUS_OPTIONS}
								extraParams={{ page: null }}
								compact
							/>
							<SegmentedUrlSelector
								param="category"
								value={filters.category ?? "all"}
								defaultValue="all"
								options={CATEGORY_OPTIONS}
								extraParams={{ page: null }}
								compact
							/>
						</div>
					</CardHeader>
					<CardContent>
						<FilterNavigationResults>
							{data.items.length === 0 ? (
								<p className="text-sm text-muted-foreground">
									Nothing to show.
								</p>
							) : (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>Received</TableHead>
											<TableHead>Category</TableHead>
											<TableHead>Status</TableHead>
											<TableHead>Description</TableHead>
											<TableHead>Request ID</TableHead>
											<TableHead>Key prefix</TableHead>
											<TableHead>Emailed</TableHead>
											<TableHead className="sticky right-0 bg-card" />
										</TableRow>
									</TableHeader>
									<TableBody>
										{data.items.map((item) => (
											<TableRow key={item.id}>
												<TableCell className="whitespace-nowrap text-xs">
													{format(
														new Date(item.createdAt),
														"MMM d, yyyy HH:mm",
													)}
												</TableCell>
												<TableCell>
													<Badge
														variant={
															item.category === "child_safety"
																? "destructive"
																: "secondary"
														}
													>
														{ABUSE_REPORT_CATEGORY_LABELS[item.category]}
													</Badge>
												</TableCell>
												<TableCell>
													<Badge variant="outline">
														{ABUSE_REPORT_STATUS_LABELS[item.status]}
													</Badge>
												</TableCell>
												<TableCell className="max-w-md truncate text-xs">
													{item.descriptionPreview}
												</TableCell>
												<TableCell className="font-mono text-xs">
													{item.requestId ?? "—"}
												</TableCell>
												<TableCell className="font-mono text-xs">
													{item.apiKeyPrefix ?? "—"}
												</TableCell>
												<TableCell className="text-xs">
													{item.notifiedAt ? "Yes" : "No"}
												</TableCell>
												<TableCell className="sticky right-0 bg-card shadow-[-8px_0_8px_-8px_rgb(0_0_0/0.15)]">
													<Button asChild size="sm" variant="outline">
														{/* No prefetch: opening it audit-logs a view. */}
														<Link
															href={`/abuse-reports/${item.id}`}
															prefetch={false}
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
							{lastPage > 1 || page > 1 ? (
								<div className="mt-4 flex items-center justify-between text-sm">
									<span className="text-muted-foreground">
										Page {page} of {lastPage}
									</span>
									<div className="flex gap-2">
										{page > 1 ? (
											<Button asChild size="sm" variant="outline">
												<Link
													href={pageHref(filters, Math.min(page - 1, lastPage))}
												>
													Previous
												</Link>
											</Button>
										) : null}
										{page < lastPage ? (
											<Button asChild size="sm" variant="outline">
												<Link href={pageHref(filters, page + 1)}>Next</Link>
											</Button>
										) : null}
									</div>
								</div>
							) : null}
						</FilterNavigationResults>
					</CardContent>
				</Card>
			</div>
		</FilterNavigationProvider>
	);
}
