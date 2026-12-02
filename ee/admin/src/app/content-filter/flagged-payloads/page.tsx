import { format } from "date-fns";
import { ShieldAlert } from "lucide-react";
import Link from "next/link";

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
import { getFlaggedPayloads } from "@/lib/admin-content-filter";
import {
	describeFlagSource,
	describeImageCount,
} from "@/lib/flagged-payload-source";

import type { ReactNode } from "react";

const PAGE_SIZE = 50;
// Mapping chips shown before the rest collapse behind "Show all".
const VISIBLE_MAPPINGS = 24;

type ReportedFilter = "true" | "false" | undefined;
type GroupFilter = "csam" | "sexual" | "cyber" | undefined;

const GROUP_LABELS = [
	[undefined, "All categories"],
	["csam", "Child safety"],
	["sexual", "Sexual"],
	["cyber", "Cyber abuse"],
] as const;

const REPORTED_LABELS = [
	[undefined, "All"],
	["false", "Not reported"],
	["true", "Reported"],
] as const;

interface Filters {
	orgId?: string;
	reported: ReportedFilter;
	group: GroupFilter;
	provider?: string;
	model?: string;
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
	if (page > 1) {
		params.set("page", String(page));
	}
	const query = params.toString();
	return `/content-filter/flagged-payloads${query ? `?${query}` : ""}`;
}

function formatDate(value: string | null): string {
	return value ? format(new Date(value), "MMM d, yyyy HH:mm") : "—";
}

function FilterChip({
	href,
	active,
	label,
	count,
}: {
	// Omitted for a breakdown entry that cannot be filtered on.
	href?: string;
	active: boolean;
	label: string;
	count?: number;
}) {
	const content = (
		<>
			<span className={label.includes("/") ? "font-mono text-xs" : undefined}>
				{label}
			</span>
			{count !== undefined ? (
				<span
					className={
						active
							? "tabular-nums opacity-80"
							: "tabular-nums text-muted-foreground"
					}
				>
					{count.toLocaleString()}
				</span>
			) : null}
		</>
	);
	if (!href) {
		return (
			<Button size="sm" variant="outline" disabled>
				{content}
			</Button>
		);
	}
	return (
		<Button asChild size="sm" variant={active ? "default" : "outline"}>
			<Link href={href}>{content}</Link>
		</Button>
	);
}

function FilterRow({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1.5 md:flex-row md:items-start md:gap-3">
			<div className="w-24 shrink-0 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{label}
			</div>
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
				{children}
			</div>
		</div>
	);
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
		page?: string;
	}>;
}) {
	const params = await searchParams;
	const provider = params?.provider?.trim() || undefined;
	const filters: Filters = {
		orgId: params?.orgId?.trim() || undefined,
		reported: parseReported(params?.reported),
		group: parseGroup(params?.group),
		provider,
		// A model only narrows within its provider.
		model: provider ? params?.model?.trim() || undefined : undefined,
	};
	const page = parsePage(params?.page);
	const { data, status } = await getFlaggedPayloads({
		organizationId: filters.orgId,
		reported: filters.reported,
		group: filters.group,
		provider: filters.provider,
		model: filters.model,
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	});

	if (!data) {
		return <FlaggedPayloadAccessDenied status={status} />;
	}

	const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
	const facetTotal = data.facets.providers.reduce(
		(sum, entry) => sum + entry.count,
		0,
	);
	const mappings = data.facets.mappings.filter(
		(mapping) => !filters.provider || mapping.provider === filters.provider,
	);
	const mappingTotal = mappings.reduce((sum, entry) => sum + entry.count, 0);
	const mappingChip = (mapping: (typeof mappings)[number]) => {
		const active =
			filters.provider === mapping.provider &&
			mapping.model !== null &&
			filters.model === mapping.model;
		return (
			<FilterChip
				key={`${mapping.provider}/${mapping.model ?? ""}`}
				// Rows without a model have no model filter to select.
				href={
					mapping.model === null
						? undefined
						: pageHref({
								...filters,
								provider: mapping.provider,
								model: active ? undefined : mapping.model,
							})
				}
				active={active}
				label={`${mapping.provider}/${mapping.model ?? "—"}`}
				count={mapping.count}
			/>
		);
	};

	return (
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
							Requests the content filter flagged in a preserved category, kept
							encrypted for 90 days, or one year after an NCMEC report. Every
							access is audit-logged.
						</p>
					</div>
				</div>
				<Button asChild variant="outline" size="sm">
					<Link href="/content-filter">Back to content filter</Link>
				</Button>
			</header>

			<Card>
				<CardHeader>
					<CardTitle>Filters</CardTitle>
					<CardDescription>
						{filters.orgId ? (
							<>
								Organization <span className="font-mono">{filters.orgId}</span>{" "}
								<Link
									href={pageHref({ ...filters, orgId: undefined })}
									className="underline"
								>
									(show all)
								</Link>
								.{" "}
							</>
						) : null}
						Provider and mapping counts reflect the other filters.
					</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					<FilterRow label="Status">
						{REPORTED_LABELS.map(([value, label]) => (
							<FilterChip
								key={label}
								href={pageHref({ ...filters, reported: value })}
								active={filters.reported === value}
								label={label}
							/>
						))}
					</FilterRow>
					<FilterRow label="Category">
						{GROUP_LABELS.map(([value, label]) => (
							<FilterChip
								key={label}
								href={pageHref({ ...filters, group: value })}
								active={filters.group === value}
								label={label}
							/>
						))}
					</FilterRow>
					<FilterRow label="Provider">
						<FilterChip
							href={pageHref({
								...filters,
								provider: undefined,
								model: undefined,
							})}
							active={!filters.provider}
							label="All providers"
							count={facetTotal}
						/>
						{data.facets.providers.map((entry) => (
							<FilterChip
								key={entry.provider}
								href={pageHref({
									...filters,
									provider: entry.provider,
									model: undefined,
								})}
								active={filters.provider === entry.provider && !filters.model}
								label={entry.provider}
								count={entry.count}
							/>
						))}
					</FilterRow>
					<FilterRow label="Mapping">
						<FilterChip
							href={pageHref({ ...filters, model: undefined })}
							active={!filters.model}
							label={
								filters.provider
									? `All ${filters.provider} mappings`
									: "All mappings"
							}
							count={mappingTotal}
						/>
						{mappings.slice(0, VISIBLE_MAPPINGS).map(mappingChip)}
						{mappings.length > VISIBLE_MAPPINGS ? (
							<details className="w-full">
								<summary className="cursor-pointer py-1 text-xs text-muted-foreground">
									Show all {mappings.length} mappings
								</summary>
								<div className="mt-1 flex flex-wrap gap-1">
									{mappings.slice(VISIBLE_MAPPINGS).map(mappingChip)}
								</div>
							</details>
						) : null}
					</FilterRow>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>
						{data.total.toLocaleString()} flagged{" "}
						{data.total === 1 ? "request" : "requests"}
					</CardTitle>
					<CardDescription>Newest first.</CardDescription>
				</CardHeader>
				<CardContent>
					{data.items.length === 0 ? (
						<p className="text-sm text-muted-foreground">Nothing to show.</p>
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
											{describeFlagSource(item.matchedInputTypes)}
											<div className="text-muted-foreground">
												{describeImageCount(item.imageCount)}
											</div>
										</TableCell>
										<TableCell>{item.action}</TableCell>
										<TableCell className="text-xs">{item.endpoint}</TableCell>
										<TableCell className="font-mono text-xs">
											{item.provider}/{item.model ?? "—"}
										</TableCell>
										<TableCell className="text-xs">{item.classifier}</TableCell>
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
				</CardContent>
			</Card>
		</div>
	);
}
