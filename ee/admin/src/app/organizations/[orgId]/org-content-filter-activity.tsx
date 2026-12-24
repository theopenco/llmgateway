"use client";

import { format } from "date-fns";
import { ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import {
	ContentFilterFailedChecks,
	ContentFilterRate,
	ContentFilterShadows,
} from "@/components/content-filter-coverage";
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
	ChartContainer,
	ChartLegend,
	ChartLegendContent,
	ChartTooltip,
	ChartTooltipContent,
} from "@/components/ui/chart";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { contentFilterModelLabel } from "@/lib/content-filter-model";
import { useApi } from "@/lib/fetch-client";
import { parseTokenWindow } from "@/lib/token-window";

import {
	formatCompactNumber,
	formatNumber,
} from "@llmgateway/shared/number-format";

import type { ChartConfig } from "@/components/ui/chart";
import type { paths } from "@/lib/api/v1";

const chartConfig = {
	sampledCount: { label: "Sampled", color: "hsl(221 83% 53%)" },
	violationCount: { label: "Violations", color: "hsl(32 95% 44%)" },
	blockedCount: { label: "Blocked", color: "hsl(0 84% 60%)" },
	failedCount: { label: "Failed checks", color: "hsl(262 60% 60%)" },
} satisfies ChartConfig;

const MODELS_PAGE_SIZE = 10;

type ModelBreakdown =
	paths["/admin/organizations/{orgId}/content-filter"]["get"]["responses"]["200"]["content"]["application/json"]["topModels"][number];

function ModelsTable({ models }: { models: ModelBreakdown[] }) {
	const [page, setPage] = useState(1);
	const totalPages = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
	// A refetch can return fewer models than the page being viewed needs.
	const currentPage = Math.min(page, totalPages);
	const start = (currentPage - 1) * MODELS_PAGE_SIZE;
	const pagedModels = models.slice(start, start + MODELS_PAGE_SIZE);

	return (
		<div className="mt-4">
			<p className="mb-2 text-sm font-medium">
				Models ({formatNumber(models.length)})
			</p>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Model</TableHead>
						<TableHead className="text-right">Sampled</TableHead>
						<TableHead className="text-right">Violations</TableHead>
						<TableHead className="text-right">Rate</TableHead>
						<TableHead className="text-right">Blocked</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{pagedModels.map((model) => (
						<TableRow key={`${model.usedProvider}/${model.usedModel}`}>
							<TableCell className="font-medium">
								{contentFilterModelLabel(model.usedModel)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(model.sampledCount)}
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(model.violationCount)}
							</TableCell>
							<TableCell className="text-right">
								<ContentFilterRate figures={model} />
							</TableCell>
							<TableCell className="text-right tabular-nums">
								{formatNumber(model.blockedCount)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			{totalPages > 1 ? (
				<div className="mt-4 flex flex-wrap items-center justify-between gap-3">
					<p className="text-sm text-muted-foreground">
						Showing {formatNumber(start + 1)} to{" "}
						{formatNumber(start + pagedModels.length)} of{" "}
						{formatNumber(models.length)}
					</p>
					<div className="flex items-center gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={currentPage <= 1}
							onClick={() => setPage(currentPage - 1)}
						>
							Previous
						</Button>
						<span className="text-sm text-muted-foreground">
							Page {formatNumber(currentPage)} of {formatNumber(totalPages)}
						</span>
						<Button
							variant="outline"
							size="sm"
							disabled={currentPage >= totalPages}
							onClick={() => setPage(currentPage + 1)}
						>
							Next
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}

export function OrgContentFilterActivity({ orgId }: { orgId: string }) {
	const searchParams = useSearchParams();
	const window = parseTokenWindow(searchParams.get("window"));
	const $api = useApi();
	const {
		data,
		isPending: loading,
		isError,
		refetch,
	} = $api.useQuery(
		"get",
		"/admin/organizations/{orgId}/content-filter",
		{ params: { path: { orgId }, query: { window } } },
		{ staleTime: 0 },
	);

	const bucket = data?.bucket ?? "day";
	const formatTimestamp = (ts: string) =>
		format(new Date(ts), bucket === "hour" ? "MMM d HH:mm" : "MMM d");
	// Not sampledCount: when every check failed, that is what the card shows.
	const hasActivity = (data?.totals.coverage.checkedCount ?? 0) > 0;

	return (
		<Card id="content-filter" className="scroll-mt-20">
			<CardHeader className="pb-2">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div>
						<CardTitle className="flex items-center gap-2 text-base">
							<ShieldCheck className="h-4 w-4 text-muted-foreground" />
							Content Filter Activity
						</CardTitle>
						<CardDescription>
							Requests the gateway content filter sampled for this organization
							over the selected window, and how many crossed their tier&apos;s
							thresholds, broken down by category, by the model the request was
							routed to and by the API key that sent it. Sampled counts checks
							with a result; failed checks have no full result; blocked is the
							subset rejected before reaching the model.
						</CardDescription>
					</div>
					<div className="flex flex-col items-end gap-1">
						<Link
							href="/content-filter"
							className="text-xs text-muted-foreground underline-offset-2 hover:underline"
						>
							All organizations
						</Link>
						<Link
							href={`/content-filter/flagged-payloads?orgId=${encodeURIComponent(orgId)}`}
							className="text-xs text-muted-foreground underline-offset-2 hover:underline"
						>
							Flagged payloads
						</Link>
					</div>
				</div>
			</CardHeader>
			<CardContent className="px-2 pb-4 sm:px-6">
				{loading ? (
					<div className="flex h-[300px] items-center justify-center text-sm text-muted-foreground">
						Loading...
					</div>
				) : isError && !data ? (
					<div
						role="alert"
						className="flex h-[300px] items-center justify-center gap-2 text-sm text-muted-foreground"
					>
						Unable to load content filter activity.
						<button
							type="button"
							className="underline"
							onClick={() => void refetch()}
						>
							Try again
						</button>
					</div>
				) : !data || !hasActivity ? (
					<div className="flex h-[300px] items-center justify-center text-sm text-muted-foreground">
						No checked requests in this time window
					</div>
				) : (
					<>
						<div className="mb-4 flex flex-wrap items-start gap-x-6 gap-y-2 text-sm">
							<div>
								<span className="text-muted-foreground">Sampled</span>
								<p className="text-xl font-semibold tabular-nums">
									{formatNumber(data.totals.sampledCount)}
								</p>
							</div>
							<div>
								<span className="text-muted-foreground">Violations</span>
								<p className="text-xl font-semibold tabular-nums">
									{formatNumber(data.totals.violationCount)}
								</p>
							</div>
							<div>
								<span className="text-muted-foreground">Rate</span>
								<ContentFilterRate
									figures={data.totals}
									className="text-xl font-semibold"
								/>
							</div>
							<div>
								<span className="text-muted-foreground">Blocked</span>
								<p className="text-xl font-semibold tabular-nums">
									{formatNumber(data.totals.blockedCount)}
								</p>
							</div>
							<div>
								<span className="text-muted-foreground">Failed checks</span>
								<ContentFilterFailedChecks
									coverage={data.totals.coverage}
									mainFailure={data.totals.mainFailure}
									className="text-xl font-semibold"
								/>
							</div>
							{data.topCategories.length > 0 ? (
								<div className="flex flex-wrap items-center gap-1.5">
									<span className="text-muted-foreground">Top categories</span>
									{data.topCategories.map((entry) => (
										<Badge key={entry.category} variant="outline">
											{entry.category} ({entry.violationCount})
										</Badge>
									))}
								</div>
							) : null}
						</div>
						{data.shadows.length > 0 ? (
							<div className="mb-4 rounded-md border border-dashed p-3">
								<p className="text-sm font-medium">
									Shadow classifiers (not in Blocked)
								</p>
								<p className="mb-3 text-xs text-muted-foreground">
									Scored the same requests in the background, apart from the
									other figures. With the fallback on Enforce they can block;
									Blocked leaves those blocks out.
								</p>
								<ContentFilterShadows shadows={data.shadows} />
							</div>
						) : null}
						<ChartContainer
							config={chartConfig}
							className="aspect-auto h-[260px] w-full"
						>
							<BarChart
								data={data.data}
								accessibilityLayer
								margin={{ left: 0, right: 8, top: 4, bottom: 0 }}
							>
								<CartesianGrid vertical={false} strokeDasharray="3 3" />
								<XAxis
									dataKey="timestamp"
									tickLine={false}
									axisLine={false}
									tickMargin={8}
									minTickGap={40}
									tickFormatter={formatTimestamp}
								/>
								<YAxis
									tickFormatter={formatCompactNumber}
									tickLine={false}
									axisLine={false}
									tickMargin={4}
									width={60}
									allowDecimals={false}
								/>
								<ChartTooltip
									content={
										<ChartTooltipContent
											labelFormatter={(value: string) => formatTimestamp(value)}
										/>
									}
								/>
								<ChartLegend content={<ChartLegendContent />} />
								<Bar
									dataKey="sampledCount"
									fill="var(--color-sampledCount)"
									radius={2}
								/>
								<Bar
									dataKey="violationCount"
									fill="var(--color-violationCount)"
									radius={2}
								/>
								<Bar
									dataKey="blockedCount"
									fill="var(--color-blockedCount)"
									radius={2}
								/>
								<Bar
									dataKey="failedCount"
									fill="var(--color-failedCount)"
									radius={2}
								/>
							</BarChart>
						</ChartContainer>
						{data.topModels.length > 0 ? (
							<ModelsTable key={`${orgId}:${window}`} models={data.topModels} />
						) : null}
						{data.topApiKeys.length > 0 ? (
							<div className="mt-4">
								<p className="text-sm font-medium">API keys</p>
								<p className="mb-2 text-xs text-muted-foreground">
									Failed checks are not recorded per API key.
								</p>
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>API key</TableHead>
											<TableHead>Project</TableHead>
											<TableHead className="text-right">Sampled</TableHead>
											<TableHead className="text-right">Violations</TableHead>
											<TableHead className="text-right">Rate</TableHead>
											<TableHead className="text-right">Blocked</TableHead>
											<TableHead>Top categories</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{data.topApiKeys.map((key) => (
											<TableRow key={key.apiKeyId}>
												<TableCell>
													<div className="flex items-center gap-2">
														<span className="font-medium">
															{key.description ?? "Unknown key"}
														</span>
														{key.status && key.status !== "active" ? (
															<Badge variant="outline">{key.status}</Badge>
														) : null}
													</div>
													<span className="font-mono text-xs text-muted-foreground">
														{key.apiKeyId}
													</span>
												</TableCell>
												<TableCell className="text-sm">
													{key.projectName ?? key.projectId}
												</TableCell>
												<TableCell className="text-right tabular-nums">
													{formatNumber(key.sampledCount)}
												</TableCell>
												<TableCell className="text-right tabular-nums">
													{formatNumber(key.violationCount)}
												</TableCell>
												<TableCell className="text-right">
													<ContentFilterRate figures={key} />
												</TableCell>
												<TableCell className="text-right tabular-nums">
													{formatNumber(key.blockedCount)}
												</TableCell>
												<TableCell className="text-xs text-muted-foreground">
													{key.topCategories
														.map(
															(c) =>
																`${c.category} (${formatNumber(c.violationCount)})`,
														)
														.join(", ") || "—"}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						) : null}
					</>
				)}
			</CardContent>
		</Card>
	);
}
