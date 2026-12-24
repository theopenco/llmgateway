import { format } from "date-fns";
import { ShieldAlert } from "lucide-react";
import Link from "next/link";

import {
	FilterNavigationProvider,
	FilterNavigationResults,
} from "@/components/filter-navigation";
import { FlaggedPayloadAccessDenied } from "@/components/flagged-payload-access-denied";
import { FlaggedPayloadModelFilter } from "@/components/flagged-payload-model-filter";
import { ProviderSelector } from "@/components/provider-selector";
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
import { getFlaggedPayloads } from "@/lib/admin-content-filter";
import {
	describeFlagSource,
	describeImageCount,
	FLAG_SOURCE_OPTIONS,
	parseFlagSource,
	type FlagSourceFilter,
} from "@/lib/flagged-payload-source";

const PAGE_SIZE = 50;

type ReportedFilter = "true" | "false" | undefined;
type GroupFilter = "csam" | "sexual" | "cyber" | undefined;

const REPORTED_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "false", label: "Not reported" },
	{ value: "true", label: "Reported" },
];

const GROUP_OPTIONS = [
	{ value: "all", label: "All categories" },
	{ value: "csam", label: "Child safety" },
	{ value: "sexual", label: "Sexual" },
	{ value: "cyber", label: "Cyber abuse" },
];

interface Filters {
	orgId?: string;
	reported: ReportedFilter;
	group: GroupFilter;
	provider?: string;
	model?: string;
	source?: FlagSourceFilter;
}

function parseGroup(value: string | undefined): GroupFilter {
	return value === "csam" || value === "sexual" || value === "cyber"
		? value
		: undefined;
}

function parseReported(value: string | undefined): ReportedFilter {
	return value === "true" || value === "false" ? value : undefined;
}

function parsePage(value: string | undefined): number {
	const page = Number(value);
	return Number.isInteger(page) && page > 0 ? page : 1;
}

function pageHref(filters: Filters, page = 1): string {
	const params = new URLSearchParams();
	if (filters.orgId) {
		params.set("orgId", filters.orgId);
	}
	if (filters.reported) {
		params.set("reported", filters.reported);
	}
	if (filters.group) {
		params.set("group", filters.group);
	}
	if (filters.provider) {
		params.set("provider", filters.provider);
	}
	if (filters.model) {
		params.set("model", filters.model);
	}
	if (filters.source) {
		params.set("source", filters.source);
	}
	if (page > 1) {
		params.set("page", String(page));
	}
	const query = params.toString();
	return `/content-filter/flagged-payloads${query ? `?${query}` : ""}`;
}

function formatDate(value: string | null): string {
	return value ? format(new Date(value), "MMM d, yyyy HH:mm") : "—";
}

export default async function FlaggedPayloadsPage({
	searchParams,
}: {
	searchParams?: Promise<{
		orgId?: string;
		reported?: string;
		group?: string;
		provider?: string;
		model?: string;
		source?: string;
		page?: string;
	}>;
}) {
	const params = await searchParams;
	const filters: Filters = {
		orgId: params?.orgId?.trim() || undefined,
		reported: parseReported(params?.reported),
		group: parseGroup(params?.group),
		provider: params?.provider?.trim() || undefined,
		model: params?.model?.trim() || undefined,
		source: parseFlagSource(params?.source),
	};
	const page = parsePage(params?.page);
	const { data, status } = await getFlaggedPayloads({
		organizationId: filters.orgId,
		reported: filters.reported,
		group: filters.group,
		provider: filters.provider,
		model: filters.model,
		source: filters.source,
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	});

	if (!data) {
		return <FlaggedPayloadAccessDenied status={status} />;
	}

	const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));

	return (
		<FilterNavigationProvider>
			<div className="flex w-full flex-col gap-6 px-4 py-8 md:px-8">
				<header className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex items-center gap-3">
						<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
							<ShieldAlert className="h-5 w-5" />
						</div>
						<div>
							<h1 className="text-2xl font-semibold tracking-tight">
								Flagged payloads
							</h1>
							<p className="text-sm text-muted-foreground">
								Requests the content filter flagged in a preserved category,
								kept encrypted for 90 days, or one year after an NCMEC report.
								Every access is audit-logged.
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
								{data.total.toLocaleString()} flagged{" "}
								{data.total === 1 ? "request" : "requests"}
							</CardTitle>
							<CardDescription>
								{filters.orgId ? (
									<>
										Organization{" "}
										<span className="font-mono">{filters.orgId}</span>{" "}
										<Link
											href={pageHref({ ...filters, orgId: undefined })}
											className="underline"
										>
											(show all)
										</Link>
										, newest first.
									</>
								) : (
									"All organizations, newest first."
								)}
							</CardDescription>
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<SegmentedUrlSelector
								param="reported"
								value={filters.reported ?? "all"}
								defaultValue="all"
								options={REPORTED_OPTIONS}
								extraParams={{ page: null }}
								compact
							/>
							<SegmentedUrlSelector
								param="group"
								value={filters.group ?? "all"}
								defaultValue="all"
								options={GROUP_OPTIONS}
								extraParams={{ page: null }}
								compact
							/>
							<SegmentedUrlSelector
								param="source"
								value={filters.source ?? "all"}
								defaultValue="all"
								options={FLAG_SOURCE_OPTIONS}
								extraParams={{ page: null }}
								compact
							/>
							<ProviderSelector />
							<FlaggedPayloadModelFilter />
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
											<TableHead>Flagged</TableHead>
											<TableHead>Organization</TableHead>
											<TableHead>Groups</TableHead>
											<TableHead>Source</TableHead>
											<TableHead>Action</TableHead>
											<TableHead>Endpoint</TableHead>
											<TableHead>Mapping</TableHead>
											<TableHead>Classifier</TableHead>
											<TableHead>Expires</TableHead>
											<TableHead>Reported</TableHead>
											<TableHead className="sticky right-0 bg-card" />
										</TableRow>
									</TableHeader>
									<TableBody>
										{data.items.map((item) => (
											<TableRow key={item.id}>
												<TableCell className="whitespace-nowrap text-xs">
													{formatDate(item.createdAt)}
												</TableCell>
												<TableCell>
													<Link
														href={`/organizations/${item.organizationId}`}
														className="hover:underline"
													>
														{item.organizationName ?? item.organizationId}
													</Link>
													{item.organizationBillingEmail ? (
														<div className="text-xs text-muted-foreground">
															{item.organizationBillingEmail}
														</div>
													) : null}
												</TableCell>
												<TableCell>
													<div className="flex flex-wrap gap-1">
														{item.matchedGroups.map((group) => (
															<Badge
																key={group}
																variant={
																	group === "csam" ? "destructive" : "secondary"
																}
															>
																{group}
															</Badge>
														))}
													</div>
												</TableCell>
												<TableCell className="whitespace-nowrap text-xs">
													{describeFlagSource(
														item.matchedInputTypes,
														item.imageCount,
													)}
													<div className="text-muted-foreground">
														{describeImageCount(item.imageCount)}
													</div>
												</TableCell>
												<TableCell>{item.action}</TableCell>
												<TableCell className="text-xs">
													{item.endpoint}
												</TableCell>
												<TableCell className="font-mono text-xs">
													{item.provider}/{item.model ?? "—"}
												</TableCell>
												<TableCell className="text-xs">
													{item.classifier}
													{item.decidedByFallback && (
														<div className="text-muted-foreground">
															fallback
														</div>
													)}
												</TableCell>
												<TableCell className="whitespace-nowrap text-xs">
													{formatDate(item.expiresAt)}
												</TableCell>
												<TableCell className="whitespace-nowrap text-xs">
													{item.reportedAt ? formatDate(item.reportedAt) : "—"}
												</TableCell>
												<TableCell className="sticky right-0 bg-card shadow-[-8px_0_8px_-8px_rgb(0_0_0/0.15)]">
													<Button asChild size="sm" variant="outline">
														{/* No prefetch: opening it decrypts and audit-logs a view. */}
														<Link
															href={`/content-filter/flagged-payloads/${item.id}`}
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
							{lastPage > 1 ? (
								<div className="mt-4 flex items-center justify-between text-sm">
									<span className="text-muted-foreground">
										Page {page} of {lastPage}
									</span>
									<div className="flex gap-2">
										{page > 1 ? (
											<Button asChild size="sm" variant="outline">
												<Link href={pageHref(filters, page - 1)}>Previous</Link>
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
