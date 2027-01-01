"use client";

import { useMemo, useState } from "react";
import {
	Bar,
	CartesianGrid,
	ComposedChart,
	Line,
	XAxis,
	YAxis,
} from "recharts";

import {
	currencyFormatter,
	modelKey,
} from "@/components/analytics/chart-helpers";
import {
	ChartStyleSelector,
	useChartStyle,
} from "@/components/analytics/chart-style";
import {
	addTokenUsage,
	EMPTY_TOKEN_USAGE,
	modelTokenBreakdown,
	tokenBreakdown,
	type TokenUsage,
} from "@/components/analytics/token-usage";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	ChartContainer,
	ChartTooltip,
	ChartTooltipContent,
} from "@/lib/components/chart";

import { getModelFamily } from "@llmgateway/models";
import { formatBucketLabel } from "@llmgateway/shared";
import {
	getModelFamilyIcon,
	getProviderIcon,
	SearchableSelect,
} from "@llmgateway/shared/components";
import { useModelView } from "@llmgateway/shared/model-view-client";
import {
	formatCompactNumber,
	formatNumber,
} from "@llmgateway/shared/number-format";

import type { DailyActivity } from "@/types/activity";
import type { ModelView } from "@llmgateway/shared/model-view";

const config = {
	input: { label: "Input", color: "hsl(221 83% 53%)" },
	cacheWrites: { label: "Cache writes", color: "hsl(330 81% 60%)" },
	cache: { label: "Cache reads", color: "hsl(142 71% 45%)" },
	output: { label: "Output", color: "hsl(262 83% 58%)" },
};

type Series = keyof typeof config;

const COST_KEY: Record<Series, keyof TokenUsage> = {
	input: "inputCost",
	cacheWrites: "cacheWriteCost",
	cache: "cacheCost",
	output: "outputCost",
};

const SERIES = Object.keys(config) as Series[];

function formatCost(value: number): string {
	return currencyFormatter.format(value);
}

const ALL_MODELS = "__all__";

function ModelIcon({ model, view }: { model: string; view: ModelView }) {
	const Icon =
		view === "mapping"
			? getProviderIcon(model.split("/")[0] ?? "")
			: getModelFamilyIcon(getModelFamily(model) ?? "");
	return <Icon className="h-4 w-4 shrink-0" />;
}

/**
 * Pass the unfiltered activity: tokens and their per-type spend are only
 * tracked blended across billing modes, so the card always covers all traffic.
 */
export function TokenUsageCard({
	activity,
	loading,
}: {
	activity: DailyActivity[];
	loading: boolean;
}) {
	const { style } = useChartStyle();
	const { view } = useModelView();
	const [requestedModel, setRequestedModel] = useState(ALL_MODELS);

	// Only populated when the page asks /activity for the model breakdown, so the
	// selector stays out of the way on the API-key and member groupings.
	const models = useMemo(() => {
		const totals = new Map<string, number>();
		for (const day of activity) {
			for (const entry of day.modelBreakdown) {
				const key = modelKey(entry, view);
				totals.set(key, (totals.get(key) ?? 0) + entry.totalTokens);
			}
		}
		return Array.from(totals.entries())
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([key]) => key);
	}, [activity, view]);

	// A model drops out of the range whenever the dates move, so the selection
	// falls back to all traffic instead of charting an empty series.
	const selectedModel = models.includes(requestedModel)
		? requestedModel
		: ALL_MODELS;

	const data = activity.map((day) => ({
		date: day.date,
		...(selectedModel === ALL_MODELS
			? tokenBreakdown(day)
			: modelTokenBreakdown(day, selectedModel, view)),
	}));
	const totals = data.reduce(addTokenUsage, EMPTY_TOKEN_USAGE);
	const tokenCost = SERIES.reduce((sum, key) => sum + totals[COST_KEY[key]], 0);
	const totalCost = tokenCost + totals.otherCost + totals.storageCost;
	return (
		<Card>
			<CardHeader className="gap-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<CardTitle className="text-base">Tokens over time</CardTitle>
						<CardDescription>
							{selectedModel === ALL_MODELS
								? "Tokens and spend by type across all traffic"
								: `Tokens and spend by type for ${selectedModel}`}
						</CardDescription>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{models.length > 0 && (
							<SearchableSelect
								value={selectedModel}
								onValueChange={setRequestedModel}
								options={[
									{ value: ALL_MODELS, label: "All models" },
									...models.map((model) => ({
										value: model,
										label: model,
										icon: <ModelIcon model={model} view={view} />,
									})),
								]}
								searchPlaceholder="Search models..."
								emptyMessage="No models in this range."
								aria-label="Filter tokens by model"
								className="h-8 w-full text-xs sm:w-[220px]"
							/>
						)}
						<ChartStyleSelector />
					</div>
				</div>
				<div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
					{SERIES.map((key) => (
						<div key={key}>
							<p className="text-xs text-muted-foreground">
								<span
									className="mr-1.5 inline-block h-2 w-2 rounded-full"
									style={{ background: config[key].color }}
								/>
								{config[key].label}
							</p>
							<p
								className="mt-1 text-xl font-semibold tabular-nums"
								title={formatNumber(totals[key])}
							>
								{loading ? "—" : formatCompactNumber(totals[key])}
							</p>
							<p className="text-xs tabular-nums text-muted-foreground">
								{loading ? "—" : formatCost(totals[COST_KEY[key]])}
							</p>
						</div>
					))}
				</div>
			</CardHeader>
			<CardContent>
				{loading ? (
					<div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">
						Loading tokens…
					</div>
				) : !data.length ||
				  !data.some(
						(row) => row.input + row.cacheWrites + row.cache + row.output > 0,
				  ) ? (
					<div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">
						{selectedModel === ALL_MODELS
							? "No token usage for this time period"
							: `No token usage for ${selectedModel} in this time period`}
					</div>
				) : (
					<ChartContainer
						config={config}
						className="h-[220px] w-full aspect-auto"
					>
						<ComposedChart
							data={data}
							margin={{ left: 0, right: 8, top: 4, bottom: 0 }}
						>
							<CartesianGrid vertical={false} strokeDasharray="3 3" />
							<XAxis
								dataKey="date"
								tickFormatter={(value: string) =>
									formatBucketLabel(
										value,
										value.includes("T") ? "monthDayHourMinute" : "monthDay",
									)
								}
								tickLine={false}
								axisLine={false}
								minTickGap={40}
							/>
							<YAxis
								tickFormatter={(value: number) => formatCompactNumber(value)}
								tickLine={false}
								axisLine={false}
								width={60}
							/>
							<ChartTooltip
								content={
									<ChartTooltipContent
										formatter={(value, name, item) => {
											const key = name as Series;
											const row = item?.payload as TokenUsage | undefined;
											return (
												<div className="flex w-full items-center gap-2">
													<span
														className="h-2 w-2 shrink-0 rounded-[2px]"
														style={{ background: config[key]?.color }}
													/>
													<span className="text-muted-foreground">
														{config[key]?.label ?? name}
													</span>
													<span className="ml-auto font-mono font-medium tabular-nums">
														{formatNumber(Number(value))}
													</span>
													<span className="w-16 text-right font-mono tabular-nums text-muted-foreground">
														{formatCost(row?.[COST_KEY[key]] ?? 0)}
													</span>
												</div>
											);
										}}
										labelFormatter={(value: string) =>
											formatBucketLabel(
												value,
												value.includes("T")
													? "monthDayHourMinute"
													: "monthDayYear",
											)
										}
									/>
								}
							/>
							{SERIES.map((key) =>
								style === "bar" ? (
									<Bar
										key={key}
										dataKey={key}
										stackId="tokens"
										fill={`var(--color-${key})`}
										isAnimationActive={false}
									/>
								) : (
									<Line
										key={key}
										dataKey={key}
										type="linear"
										stroke={`var(--color-${key})`}
										strokeWidth={2}
										dot={false}
										isAnimationActive={false}
									/>
								),
							)}
						</ComposedChart>
					</ChartContainer>
				)}
				<p className="mt-3 text-xs text-muted-foreground">
					{loading
						? null
						: `${formatCost(totalCost)} total spend: ${formatCost(tokenCost)} on tokens${
								totals.otherCost > 0
									? `, ${formatCost(totals.otherCost)} other fees (request, image, audio, web search)`
									: ""
							}${
								totals.storageCost > 0
									? `, ${formatCost(totals.storageCost)} storage`
									: ""
							}. `}
					Input excludes cache reads and writes. Token counts include both
					credits and BYOK requests.
				</p>
			</CardContent>
		</Card>
	);
}
