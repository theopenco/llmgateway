"use client";

import { ChevronLeft, ChevronRight, Download, Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { useCompany } from "@/components/dashboard/company-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { csvRow, approvalHistoryCsv } from "@/lib/approval-history-csv";
import { APPROVAL_TYPES } from "@/lib/approval-history-labels";
import { useApi, useFetchClient } from "@/lib/fetch-client";
import { formatPerMillion, formatRegionalPrices } from "@/lib/format";

import {
	AUDIT_REPORT_LABELS,
	type AuditReportKind,
} from "@llmgateway/shared/airside-audit-reports";

import type { paths } from "@/lib/api/v1";

type Filings = paths["/airside/filings"]["get"];
type Filing =
	Filings["responses"][200]["content"]["application/json"]["items"][number];
type Filters = Pick<
	NonNullable<Filings["parameters"]["query"]>,
	"type" | "status" | "from"
>;

const STATUSES = {
	pending: { label: "Pending review", variant: "pending" },
	approved: { label: "Approved", variant: "success" },
	rejected: { label: "Rejected", variant: "destructive" },
	withdrawn: { label: "Withdrawn", variant: "outline" },
	revoked: { label: "Revoked", variant: "destructive" },
	superseded: { label: "Superseded", variant: "outline" },
	uploaded: { label: "Uploaded", variant: "secondary" },
	closed: { label: "Closed · outcome unavailable", variant: "outline" },
} as const;

const UTC = new Intl.DateTimeFormat("en-GB", {
	timeZone: "UTC",
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
});

function DateTime({ value }: { value: string | null }) {
	return value ? (
		<time dateTime={value}>{UTC.format(new Date(value))} UTC</time>
	) : (
		"Not recorded"
	);
}

const VALUE_LABELS: Record<string, string> = {
	inputPrice: "Input ($/M tokens)",
	outputPrice: "Output ($/M tokens)",
	cachedInputPrice: "Cached input ($/M tokens)",
	requestPrice: "Per request (USD)",
	regionPrices: "Regional prices",
	landingFee: "Landing fee",
	trafficDiscount: "Traffic discount",
	clearsOverride: "Inherit carrier fee",
};

function formatValue(key: string, value: unknown): string {
	if (value === null || value === undefined) {
		return "Not set";
	}
	if (typeof value === "boolean") {
		return value ? "Yes" : "No";
	}
	if (typeof value === "string") {
		if (key === "reportType" && Object.hasOwn(AUDIT_REPORT_LABELS, value)) {
			return AUDIT_REPORT_LABELS[value as AuditReportKind];
		}
		if (key === "landingFee" || key === "trafficDiscount") {
			return new Intl.NumberFormat("en", {
				style: "percent",
				maximumFractionDigits: 4,
			}).format(Number(value));
		}
		if (
			key === "inputPrice" ||
			key === "outputPrice" ||
			key === "cachedInputPrice"
		) {
			return formatPerMillion(value);
		}
		return value;
	}
	if (Array.isArray(value)) {
		return value.length ? value.map(String).join(", ") : "None";
	}
	return typeof value === "number" ? String(value) : JSON.stringify(value);
}

function Values({
	label,
	value,
}: {
	label: string;
	value: Filing["oldValue"];
}) {
	return (
		<div className="min-w-0 space-y-2">
			<h3 className="text-muted-foreground text-xs font-semibold">{label}</h3>
			{value ? (
				<dl className="space-y-1 text-sm">
					{Object.entries(value).map(([key, val]) => (
						<div className="flex flex-wrap gap-x-2" key={key}>
							<dt className="text-muted-foreground capitalize">
								{VALUE_LABELS[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2")}:
							</dt>
							<dd className="min-w-0 [overflow-wrap:anywhere]">
								{key === "regionPrices" && Array.isArray(val) ? (
									<RegionalPrices entries={val} />
								) : (
									formatValue(key, val)
								)}
							</dd>
						</div>
					))}
				</dl>
			) : (
				<p className="text-muted-foreground text-sm">
					Not recorded or not applicable
				</p>
			)}
		</div>
	);
}

function ApiKeyName({ name }: { name: string | null }) {
	return name ? (
		<span className="text-muted-foreground block text-xs [overflow-wrap:anywhere]">
			With the API key “{name}”
		</span>
	) : null;
}

function HistoryEntry({ filing }: { filing: Filing }) {
	const { label, variant } = STATUSES[filing.status];
	const upload = filing.type === "audit_report";
	return (
		<li className="border-border bg-card grid min-w-0 gap-4 rounded-xl border p-4 sm:p-5">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h2 className="font-display text-lg font-bold">
						{APPROVAL_TYPES[filing.type]}
					</h2>
					{filing.providerId && (
						<p className="text-muted-foreground font-mono text-xs break-all">
							{filing.modelName
								? `${filing.providerId} / ${filing.modelName}`
								: filing.providerId}
						</p>
					)}
				</div>
				<Badge variant={variant}>
					{filing.decisionMode === "automatic" && filing.status === "approved"
						? "Automatically approved"
						: label}
				</Badge>
			</div>
			<dl className="grid gap-3 text-sm sm:grid-cols-2">
				<div>
					<dt className="text-muted-foreground text-xs font-semibold">
						{upload ? "Uploaded" : "Requested"}
					</dt>
					<dd>
						<DateTime value={filing.requestedAt} />
						{filing.requestedBy && (
							<span className="block [overflow-wrap:anywhere]">
								{filing.requestedBy}
							</span>
						)}
						<ApiKeyName name={filing.requestedApiKey} />
					</dd>
				</div>
				{upload ? (
					<div>
						<dt className="text-muted-foreground text-xs font-semibold">
							Report type
						</dt>
						<dd>{formatValue("reportType", filing.newValue?.reportType)}</dd>
					</div>
				) : (
					<div>
						<dt className="text-muted-foreground text-xs font-semibold">
							Decided
						</dt>
						<dd>
							{filing.status === "pending" ? (
								"Awaiting a decision"
							) : (
								<DateTime value={filing.decidedAt} />
							)}
							{filing.decidedBy && (
								<span className="block">{filing.decidedBy}</span>
							)}
							<ApiKeyName name={filing.decidedApiKey} />
						</dd>
					</div>
				)}
			</dl>
			{!upload && (
				<div className="border-border grid gap-4 border-t pt-3 sm:grid-cols-2">
					<Values label="Previous value" value={filing.oldValue} />
					<Values label="Requested or applied value" value={filing.newValue} />
				</div>
			)}
			{filing.requestNote && (
				<p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
					<span className="text-muted-foreground font-semibold">
						Request note:{" "}
					</span>
					{filing.requestNote}
				</p>
			)}
			{filing.note && (
				<p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
					<span className="text-muted-foreground font-semibold">
						Decision note:{" "}
					</span>
					{filing.note}
				</p>
			)}
		</li>
	);
}

export default function FilingsPage() {
	const { company, isLoading } = useCompany();
	if (isLoading) {
		return (
			<div
				className="flex h-64 items-center justify-center"
				role="status"
				aria-label="Loading company"
			>
				<Loader2 className="text-muted-foreground size-5 animate-spin" />
			</div>
		);
	}
	if (!company) {
		return (
			<p className="text-muted-foreground py-20 text-center text-sm">
				Register your company to see filings.{" "}
				<Link href="/onboarding" className="text-primary hover:underline">
					Start onboarding
				</Link>
				.
			</p>
		);
	}
	return <CompanyHistory key={company.id} companyId={company.id} />;
}

function CompanyHistory({ companyId }: { companyId: string }) {
	const api = useApi();
	const client = useFetchClient();
	const [filters, setFilters] = useState<Filters>({});
	const [period, setPeriod] = useState(0);
	const [pages, setPages] = useState<string[]>([]);
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState(false);
	const history = api.useQuery("get", "/airside/filings", {
		params: {
			query: {
				...filters,
				providerCompanyId: companyId,
				auditHistory: "true",
				limit: 20,
				cursor: pages.at(-1),
			},
		},
	});

	function apply(filter: Filters) {
		setPages([]);
		setFilters({ ...filters, ...filter });
	}

	async function download() {
		setExporting(true);
		setExportError(false);
		try {
			const rows = [
				csvRow([
					"ID",
					"Type",
					"Carrier",
					"Model",
					"Requested at (UTC)",
					"Requested by",
					"Requested with API key",
					"Request note",
					"Previous value (JSON)",
					"Requested or applied value (JSON)",
					"Decision",
					"Decision mode",
					"Decided at (UTC)",
					"Decided by",
					"Decided with API key",
					"Decision note",
				]),
			];
			let cursor: string | undefined;
			do {
				const { data } = await client.GET("/airside/filings", {
					params: {
						query: {
							...filters,
							providerCompanyId: companyId,
							auditHistory: "true",
							cursor,
							limit: 100,
						},
					},
				});
				if (!data) {
					throw new Error("Unable to read filing history");
				}
				for (const item of data.items) {
					rows.push(
						csvRow([
							item.id,
							item.type,
							item.providerId,
							item.modelName,
							item.requestedAt,
							item.requestedBy,
							item.requestedApiKey,
							item.requestNote,
							item.oldValue ? JSON.stringify(item.oldValue) : null,
							item.newValue ? JSON.stringify(item.newValue) : null,
							item.status,
							item.decisionMode,
							item.decidedAt,
							item.decidedBy,
							item.decidedApiKey,
							item.note,
						]),
					);
				}
				cursor = data.nextCursor ?? undefined;
			} while (cursor);
			const url = URL.createObjectURL(approvalHistoryCsv(rows));
			const link = document.createElement("a");
			link.href = url;
			link.download = "airside-approval-history.csv";
			link.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch {
			setExportError(true);
		} finally {
			setExporting(false);
		}
	}

	const result = history.data;
	const selectClass =
		"border-input bg-background text-foreground h-10 w-full rounded-md border px-2 text-sm";
	return (
		<div className="space-y-5" data-testid="filings-page">
			<header className="flex flex-wrap items-end justify-between gap-4">
				<div>
					<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
						Tariff office
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						Filings
					</h1>
					<p className="text-muted-foreground mt-1 text-sm">
						Approval requests and decisions for your company. All times are UTC.
					</p>
				</div>
				<Button
					variant="outline"
					onClick={download}
					disabled={exporting || !result?.items.length}
				>
					{exporting ? <Loader2 className="animate-spin" /> : <Download />}{" "}
					{exporting ? "Exporting…" : "Download CSV"}
				</Button>
			</header>
			<div className="grid gap-3 sm:grid-cols-3">
				<label className="space-y-1 text-sm font-medium">
					Type
					<select
						className={selectClass}
						value={filters.type ?? ""}
						onChange={(event) =>
							apply({
								type: (event.target.value || undefined) as Filters["type"],
							})
						}
					>
						<option value="">All types</option>
						{Object.entries(APPROVAL_TYPES).map(([value, label]) => (
							<option key={value} value={value}>
								{label}
							</option>
						))}
					</select>
				</label>
				<label className="space-y-1 text-sm font-medium">
					Status
					<select
						className={selectClass}
						value={filters.status ?? ""}
						onChange={(event) =>
							apply({
								status: (event.target.value || undefined) as Filters["status"],
							})
						}
					>
						<option value="">All statuses</option>
						{Object.entries(STATUSES).map(([value, { label }]) => (
							<option key={value} value={value}>
								{label}
							</option>
						))}
					</select>
				</label>
				<label className="space-y-1 text-sm font-medium">
					Period
					<select
						className={selectClass}
						value={period}
						onChange={(event) => {
							const days = Number(event.target.value);
							setPeriod(days);
							const periodMs = days * 86_400_000;
							apply({
								from: days
									? new Date(Date.now() - periodMs).toISOString()
									: undefined,
							});
						}}
					>
						<option value={0}>All time</option>
						{[30, 90, 365].map((days) => (
							<option key={days} value={days}>
								Last {days} days
							</option>
						))}
					</select>
				</label>
			</div>
			{result && (
				<p className="text-muted-foreground text-xs">
					{result.recordedSince && (
						<>
							Expanded history recorded since{" "}
							{UTC.format(new Date(result.recordedSince))} UTC.{" "}
						</>
					)}
					Older records may not include previous values, requesters, or both
					dates.
				</p>
			)}
			{exportError && (
				<p role="alert" className="text-destructive text-sm">
					Could not export the history. Try again.
				</p>
			)}
			{history.isPending ? (
				<div
					className="flex h-32 items-center justify-center"
					role="status"
					aria-label="Loading filings"
				>
					<Loader2 className="text-muted-foreground size-5 animate-spin" />
				</div>
			) : history.isError ? (
				<div className="border-border rounded-xl border p-5" role="alert">
					<p className="text-sm">Could not load filings.</p>
					<Button
						className="mt-2"
						variant="outline"
						onClick={() => history.refetch()}
					>
						Try again
					</Button>
				</div>
			) : result?.items.length ? (
				<ol className="space-y-3">
					{result.items.map((item) => (
						<HistoryEntry key={item.id} filing={item} />
					))}
				</ol>
			) : (
				<p className="border-border text-muted-foreground rounded-xl border p-5 text-sm">
					No filings match these filters.
				</p>
			)}
			{(pages.length > 0 || result?.nextCursor) && (
				<nav
					aria-label="Filing history pages"
					className="flex flex-wrap items-center justify-between gap-2"
				>
					<Button
						variant="outline"
						disabled={!pages.length || history.isPending}
						onClick={() => setPages(pages.slice(0, -1))}
					>
						<ChevronLeft /> Previous
					</Button>
					<span className="text-muted-foreground text-sm" aria-live="polite">
						Page {pages.length + 1}
					</span>
					<Button
						variant="outline"
						disabled={!result?.nextCursor || history.isPending}
						onClick={() => {
							if (result?.nextCursor) {
								setPages([...pages, result.nextCursor]);
							}
						}}
					>
						Next <ChevronRight />
					</Button>
				</nav>
			)}
		</div>
	);
}

function RegionalPrices({ entries }: { entries: unknown[] }) {
	const prices = formatRegionalPrices(entries);
	return prices.length ? (
		<ul className="space-y-1">
			{prices.map(({ region, details }) => (
				<li key={region}>
					{region}: {details}
				</li>
			))}
		</ul>
	) : (
		"None"
	);
}
