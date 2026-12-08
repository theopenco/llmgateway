"use client";

import { format } from "date-fns";
import { useEffect, useState } from "react";
import {
	Area,
	AreaChart,
	Bar,
	BarChart,
	CartesianGrid,
	XAxis,
	YAxis,
} from "recharts";

import {
	ChartTypeToggle,
	type ChartType,
} from "@/components/chart-type-toggle";
import { TokenBreakdown } from "@/components/token-breakdown";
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
	ChartTooltip,
	ChartTooltipContent,
} from "@/components/ui/chart";
import {
	formatProviderCacheRate,
	providerCacheRate,
} from "@/lib/provider-cache-rate";
import { cn } from "@/lib/utils";

import { deriveStabilityMetrics } from "@llmgateway/shared";
import {
	formatCompactNumber,
	formatNumber,
} from "@llmgateway/shared/number-format";

import type { ChartConfig } from "@/components/ui/chart";

export type HistoryWindow =
	| "1m"
	| "2m"
	| "5m"
	| "15m"
	| "1h"
	| "2h"
	| "4h"
	| "12h"
	| "24h"
	| "2d"
	| "3d"
	| "7d"
	| "30d"
	| "90d";

export interface HistoryDataPoint {
	timestamp: string;
	logsCount: number;
	errorsCount: number;
	clientErrorsCount?: number;
	gatewayErrorsCount?: number;
	upstreamErrorsCount?: number;
	cachedCount: number;
	avgTtft: number | null;
	avgDuration: number | null;
	totalTokens: number;
	totalCost: number;
	inputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	inputCost: number;
	cachedInputCost: number;
	cacheWriteInputCost: number;
	outputCost: number;
}

// Which cost field explains each token series, so the Tokens tooltip can put a
// dollar figure next to the count it is showing.
const TOKEN_COST_KEY: Record<string, keyof HistoryDataPoint> = {
	inputTokens: "inputCost",
	cachedTokens: "cachedInputCost",
	cacheWriteTokens: "cacheWriteInputCost",
	outputTokens: "outputCost",
};

type ActiveMetric =
	"requests" | "errors" | "latency" | "tokens" | "cost" | "providerCacheRate";

const chartConfigs: Record<ActiveMetric, ChartConfig> = {
	requests: {
		logsCount: { label: "Requests", color: "hsl(221 83% 53%)" },
		cachedCount: { label: "Gateway cached", color: "hsl(142 71% 45%)" },
	},
	errors: {
		clientErrorsCount: { label: "Client", color: "hsl(38 92% 50%)" },
		gatewayErrorsCount: { label: "Gateway", color: "hsl(262 83% 58%)" },
		upstreamErrorsCount: { label: "Upstream", color: "hsl(0 84% 60%)" },
	},
	latency: {
		avgTtft: { label: "Avg TTFT (ms)", color: "hsl(262 83% 58%)" },
		avgDuration: { label: "Avg Duration (ms)", color: "hsl(221 83% 53%)" },
	},
	tokens: {
		inputTokens: { label: "Input", color: "hsl(221 83% 53%)" },
		cachedTokens: { label: "Cached", color: "hsl(142 71% 45%)" },
		cacheWriteTokens: { label: "Cache write", color: "hsl(330 81% 60%)" },
		outputTokens: { label: "Output", color: "hsl(32 95% 44%)" },
	},
	providerCacheRate: {
		providerCacheRate: {
			label: "Provider cache rate",
			color: "hsl(142 71% 45%)",
		},
	},
	cost: {
		totalCost: { label: "Cost ($)", color: "hsl(142 71% 45%)" },
	},
};

export const windowOptions: { value: HistoryWindow; label: string }[] = [
	{ value: "1m", label: "1m" },
	{ value: "2m", label: "2m" },
	{ value: "5m", label: "5m" },
	{ value: "15m", label: "15m" },
	{ value: "1h", label: "1h" },
	{ value: "2h", label: "2h" },
	{ value: "4h", label: "4h" },
	{ value: "12h", label: "12h" },
	{ value: "24h", label: "24h" },
	{ value: "2d", label: "2d" },
	{ value: "3d", label: "3d" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "90d", label: "90d" },
];

const metricTabs: { key: ActiveMetric; label: string }[] = [
	{ key: "requests", label: "Requests" },
	{ key: "errors", label: "Errors" },
	{ key: "latency", label: "Latency" },
	{ key: "tokens", label: "Tokens" },
	{ key: "providerCacheRate", label: "Provider cache rate" },
	{ key: "cost", label: "Cost" },
];

// Windows longer than 24h are served from the hourly rollup tables; 24h and
// below come from the per-minute history tables. Mirrors the API's
// isHourlyWindow threshold.
const HOURLY_WINDOWS = new Set<HistoryWindow>(["2d", "3d", "7d", "30d", "90d"]);

export function historyBucketSource(
	window: HistoryWindow,
): "hourly" | "minute" {
	return HOURLY_WINDOWS.has(window) ? "hourly" : "minute";
}

function formatTimestamp(ts: string, window: HistoryWindow): string {
	const date = new Date(ts);
	// Long ranges are day-bucketed visually — drop the time-of-day noise.
	const longWindows = new Set(["30d", "90d"]);
	if (longWindows.has(window)) {
		return format(date, "MMM d");
	}
	const dayWindows = new Set(["2d", "3d", "7d"]);
	if (dayWindows.has(window)) {
		return format(date, "MMM d HH:mm");
	}
	return format(date, "HH:mm");
}

export function HistoryChart({
	title,
	description,
	fetchData,
	externalWindow,
}: {
	title: string;
	description?: string;
	fetchData: (window: HistoryWindow) => Promise<HistoryDataPoint[] | null>;
	externalWindow?: HistoryWindow;
}) {
	const [data, setData] = useState<HistoryDataPoint[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [reloadKey, setReloadKey] = useState(0);
	const [internalWindow, setInternalWindow] = useState<HistoryWindow>("4h");
	const window = externalWindow ?? internalWindow;
	const [activeMetric, setActiveMetric] = useState<ActiveMetric>("requests");
	const [chartType, setChartType] = useState<ChartType>("line");
	const ChartRoot = chartType === "line" ? AreaChart : BarChart;

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		fetchData(window)
			.then((result) => {
				if (!cancelled) {
					setData(result ?? []);
				}
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setData([]);
					setError(
						err instanceof Error ? err.message : "Failed to load history data",
					);
				}
			})
			.finally(() => {
				if (!cancelled) {
					setLoading(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [fetchData, window, reloadKey]);

	const config = chartConfigs[activeMetric];
	const dataKeys = Object.keys(config);
	const chartData = data.map((point) => ({
		...point,
		providerCacheRate: providerCacheRate(point),
	}));

	const ttftPoints = data.filter((d) => d.avgTtft !== null);
	const durationPoints = data.filter((d) => d.avgDuration !== null);
	const throughputPoints = data.filter(
		(d) =>
			d.avgDuration !== null &&
			(d.avgDuration ?? 0) > 0 &&
			d.logsCount > 0 &&
			d.totalTokens > 0,
	);
	const throughputTotalMs = throughputPoints.reduce((sum, d) => {
		const durationMs = (d.avgDuration ?? 0) * d.logsCount;
		return sum + durationMs;
	}, 0);
	const throughputTotalTokens = throughputPoints.reduce(
		(sum, d) => sum + d.totalTokens,
		0,
	);
	const totalRequests = data.reduce((sum, d) => sum + d.logsCount, 0);
	const totalClientErrors = data.reduce(
		(sum, d) => sum + (d.clientErrorsCount ?? 0),
		0,
	);
	const totalGatewayErrors = data.reduce(
		(sum, d) => sum + (d.gatewayErrorsCount ?? 0),
		0,
	);
	const totalUpstreamErrors = data.reduce(
		(sum, d) => sum + (d.upstreamErrorsCount ?? 0),
		0,
	);
	const stability = deriveStabilityMetrics({
		logsCount: totalRequests,
		clientErrorsCount: totalClientErrors,
		gatewayErrorsCount: totalGatewayErrors,
		upstreamErrorsCount: totalUpstreamErrors,
	});
	const summaryStats = {
		totalRequests,
		totalErrors: stability.errorsCount,
		totalClientErrors,
		totalGatewayErrors,
		totalUpstreamErrors,
		totalTokens: data.reduce((sum, d) => sum + d.totalTokens, 0),
		totalCost: data.reduce((sum, d) => sum + d.totalCost, 0),
		breakdown: {
			inputTokens: data.reduce((sum, d) => sum + (d.inputTokens ?? 0), 0),
			cachedTokens: data.reduce((sum, d) => sum + (d.cachedTokens ?? 0), 0),
			cacheWriteTokens: data.reduce(
				(sum, d) => sum + (d.cacheWriteTokens ?? 0),
				0,
			),
			outputTokens: data.reduce((sum, d) => sum + (d.outputTokens ?? 0), 0),
			inputCost: data.reduce((sum, d) => sum + (d.inputCost ?? 0), 0),
			cachedInputCost: data.reduce(
				(sum, d) => sum + (d.cachedInputCost ?? 0),
				0,
			),
			cacheWriteInputCost: data.reduce(
				(sum, d) => sum + (d.cacheWriteInputCost ?? 0),
				0,
			),
			outputCost: data.reduce((sum, d) => sum + (d.outputCost ?? 0), 0),
		},
		avgTtft:
			ttftPoints.length > 0
				? Math.round(
						ttftPoints.reduce((sum, d) => sum + (d.avgTtft ?? 0), 0) /
							ttftPoints.length,
					)
				: null,
		avgDuration:
			durationPoints.length > 0
				? Math.round(
						durationPoints.reduce((sum, d) => sum + (d.avgDuration ?? 0), 0) /
							durationPoints.length,
					)
				: null,
		tokensPerSecond:
			throughputTotalMs > 0
				? Math.round(throughputTotalTokens / (throughputTotalMs / 1000))
				: null,
		errorRate: (stability.errorRate ?? 0).toFixed(1),
	};

	return (
		<Card>
			<CardHeader className="space-y-4 pb-2">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div>
						<div className="flex flex-wrap items-center gap-2">
							<CardTitle className="text-base">{title}</CardTitle>
							<span
								className="rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
								title={
									historyBucketSource(window) === "hourly"
										? "Aggregated from the hourly rollup tables (windows > 24h)"
										: "Aggregated from the per-minute history tables (windows ≤ 24h)"
								}
							>
								{historyBucketSource(window)} buckets
							</span>
						</div>
						{description && <CardDescription>{description}</CardDescription>}
					</div>
					{!externalWindow && (
						<div className="flex flex-wrap items-center gap-1">
							{windowOptions.map((opt) => (
								<Button
									key={opt.value}
									variant={window === opt.value ? "default" : "outline"}
									size="sm"
									className="h-7 px-2 text-xs"
									onClick={() => setInternalWindow(opt.value)}
								>
									{opt.label}
								</Button>
							))}
						</div>
					)}
				</div>
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
					<span>
						Reqs:{" "}
						<strong className="text-foreground">
							{formatNumber(summaryStats.totalRequests)}
						</strong>
					</span>
					<span>
						Errors:{" "}
						<strong className="text-foreground">
							{formatNumber(summaryStats.totalErrors)}
						</strong>{" "}
						({summaryStats.errorRate}%) — client:{" "}
						<strong className="text-foreground">
							{formatNumber(summaryStats.totalClientErrors)}
						</strong>
						, gateway:{" "}
						<strong className="text-foreground">
							{formatNumber(summaryStats.totalGatewayErrors)}
						</strong>
						, upstream:{" "}
						<strong className="text-foreground">
							{formatNumber(summaryStats.totalUpstreamErrors)}
						</strong>
					</span>
					<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
						Tokens:{" "}
						<strong className="text-foreground">
							{formatCompactNumber(summaryStats.totalTokens)}
						</strong>
						<TokenBreakdown breakdown={summaryStats.breakdown} short />
					</span>
					<span>
						Cost:{" "}
						<strong className="text-foreground">
							${summaryStats.totalCost.toFixed(4)}
						</strong>
					</span>
					{summaryStats.avgTtft !== null && (
						<span>
							Avg TTFT:{" "}
							<strong className="text-foreground">
								{summaryStats.avgTtft}ms
							</strong>
						</span>
					)}
					{summaryStats.avgDuration !== null && (
						<span>
							Avg Duration:{" "}
							<strong className="text-foreground">
								{summaryStats.avgDuration}ms
							</strong>
						</span>
					)}
					{summaryStats.tokensPerSecond !== null && (
						<span>
							t/s:{" "}
							<strong className="text-foreground">
								{formatNumber(summaryStats.tokensPerSecond)}
							</strong>
						</span>
					)}
				</div>
				<div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
					<div
						className="flex flex-wrap items-center gap-1"
						role="group"
						aria-label="Metric"
					>
						{metricTabs.map((tab) => (
							<button
								key={tab.key}
								type="button"
								aria-pressed={activeMetric === tab.key}
								className={cn(
									"rounded-md px-3 py-1 text-xs font-medium transition-colors",
									activeMetric === tab.key
										? "bg-primary text-primary-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
								onClick={() => setActiveMetric(tab.key)}
							>
								{tab.label}
							</button>
						))}
					</div>
					<ChartTypeToggle value={chartType} onValueChange={setChartType} />
				</div>
			</CardHeader>
			<CardContent className="px-2 pb-4 sm:px-6">
				{loading ? (
					<div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
						Loading...
					</div>
				) : error ? (
					<div className="flex h-[200px] flex-col items-center justify-center gap-2 text-sm text-destructive">
						<span>Failed to load history</span>
						<span className="max-w-md text-center text-xs text-muted-foreground">
							{error}
						</span>
						<Button
							variant="outline"
							size="sm"
							className="h-7 px-2 text-xs"
							onClick={() => setReloadKey((key) => key + 1)}
						>
							Retry
						</Button>
					</div>
				) : data.length === 0 ? (
					<div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
						No data for this time window
					</div>
				) : (
					<ChartContainer
						config={config}
						className="aspect-auto h-[200px] w-full"
					>
						<ChartRoot
							data={chartData}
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
								tickFormatter={(value: string) =>
									formatTimestamp(value, window)
								}
							/>
							<YAxis
								tickLine={false}
								axisLine={false}
								tickMargin={4}
								width={60}
								domain={
									activeMetric === "providerCacheRate" ? [0, 100] : undefined
								}
								tickFormatter={(value: number) => {
									if (activeMetric === "providerCacheRate") {
										return `${value}%`;
									}
									if (activeMetric === "cost") {
										return `$${value >= 0.01 ? value.toFixed(2) : value.toFixed(4)}`;
									}
									return formatCompactNumber(value);
								}}
							/>
							<ChartTooltip
								content={
									<ChartTooltipContent
										labelFormatter={(value: string) =>
											format(new Date(value), "MMM d, HH:mm")
										}
										formatter={(value, name, item) => {
											const label = config[name as string]?.label ?? name;
											let formatted: string;
											if (activeMetric === "latency") {
												formatted = `${Math.round(Number(value))}ms`;
											} else if (activeMetric === "providerCacheRate") {
												formatted = formatProviderCacheRate(Number(value));
											} else if (activeMetric === "cost") {
												formatted = `$${Number(value).toFixed(4)}`;
											} else {
												formatted = formatNumber(Number(value));
											}
											// Token series carry the spend they account for, so the
											// tooltip answers "what did these tokens cost?" directly.
											const costKey = TOKEN_COST_KEY[name as string];
											const point = item?.payload as
												HistoryDataPoint | undefined;
											const cost =
												activeMetric === "tokens" && costKey
													? Number(point?.[costKey] ?? 0)
													: null;
											return (
												<span>
													{label}: <strong>{formatted}</strong>
													{cost !== null && (
														<span className="text-muted-foreground">
															{" "}
															(${cost.toFixed(4)})
														</span>
													)}
												</span>
											);
										}}
									/>
								}
							/>
							{dataKeys.map((key, i) =>
								chartType === "line" ? (
									<Area
										key={key}
										dataKey={key}
										type="monotone"
										stackId={activeMetric === "tokens" ? "tokens" : undefined}
										stroke={`var(--color-${key})`}
										fill={`var(--color-${key})`}
										fillOpacity={
											activeMetric === "tokens" ? 0.3 : i === 0 ? 0.1 : 0.05
										}
										strokeWidth={2}
									/>
								) : (
									<Bar
										key={key}
										dataKey={key}
										stackId={activeMetric === "tokens" ? "tokens" : undefined}
										fill={`var(--color-${key})`}
										maxBarSize={34}
									/>
								),
							)}
						</ChartRoot>
					</ChartContainer>
				)}
			</CardContent>
		</Card>
	);
}
