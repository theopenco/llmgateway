"use client";

import { useMemo, useState } from "react";
import {
	Area,
	AreaChart,
	Bar,
	BarChart,
	CartesianGrid,
	Line,
	LineChart,
	XAxis,
	YAxis,
} from "recharts";

import {
	ChartContainer,
	ChartTooltip,
	ChartTooltipContent,
	type ChartConfig,
} from "@/lib/components/chart";
import {
	STATE_OF_AI_2026,
	type StateOfAi2026Key,
} from "@/lib/state-of-ai-2026";
import { cn } from "@/lib/utils";

export interface ReportSeries {
	key: StateOfAi2026Key;
	label: string;
	light: string;
	dark: string;
	dashed?: boolean;
}

export interface ReportView {
	id: string;
	label: string;
	series: ReportSeries[];
	/** Set together to give this view its own unit and axis maximum. */
	unit?: ReportUnit;
	max?: number;
}

export type ReportUnit = "percent" | "multiple" | "ratio";

interface ReportChartProps {
	id: string;
	kind: "line" | "area" | "bar";
	unit: ReportUnit;
	views: ReportView[];
	ariaLabel: string;
	stacked?: boolean;
	max?: number;
}

function formatValue(value: number, unit: ReportUnit, precise: boolean) {
	const shown = precise ? Math.round(value * 10) / 10 : Math.round(value);
	if (unit === "percent") {
		return `${shown}%`;
	}
	if (unit === "multiple") {
		return `${shown}x`;
	}
	return `${shown}:1`;
}

export function ReportChart({
	id,
	kind,
	unit,
	views,
	ariaLabel,
	stacked = false,
	max,
}: ReportChartProps) {
	const [viewId, setViewId] = useState(views[0].id);
	const [hoveredKey, setHoveredKey] = useState<StateOfAi2026Key | null>(null);
	const [pinnedKey, setPinnedKey] = useState<StateOfAi2026Key | null>(null);

	const view = views.find((entry) => entry.id === viewId) ?? views[0];
	const viewUnit = view.unit ?? unit;
	const viewMax = view.unit ? view.max : max;
	const requestedKey = hoveredKey ?? pinnedKey;
	const activeKey = view.series.some((entry) => entry.key === requestedKey)
		? requestedKey
		: null;

	const config = useMemo(() => {
		const next: ChartConfig = {};
		for (const entry of view.series) {
			next[entry.key] = {
				label: entry.label,
				theme: { light: entry.light, dark: entry.dark },
			};
		}
		return next;
	}, [view]);

	const opacityFor = (key: StateOfAi2026Key, base: number) =>
		activeKey && activeKey !== key ? base * 0.18 : base;

	const axes = [
		<CartesianGrid key="grid" vertical={false} />,
		<XAxis
			key="x"
			dataKey="month"
			tickLine={false}
			axisLine={false}
			tickMargin={10}
			minTickGap={12}
			interval="preserveStartEnd"
		/>,
		<YAxis
			key="y"
			tickLine={false}
			axisLine={false}
			width={44}
			domain={viewMax ? [0, viewMax] : [0, "auto"]}
			ticks={viewMax === 100 ? [0, 25, 50, 75, 100] : undefined}
			tickFormatter={(value: number) => formatValue(value, viewUnit, false)}
		/>,
		<ChartTooltip
			key="tooltip"
			content={
				<ChartTooltipContent
					className="min-w-36 [&_.tabular-nums]:pl-3"
					valueFormatter={(value) => formatValue(value, viewUnit, true)}
				/>
			}
		/>,
	];
	const margin = { left: 4, right: 12, top: 8 };

	return (
		<div data-chart={`chart-${id}`}>
			{views.length > 1 && (
				<div
					className="mb-4 inline-flex max-w-full flex-wrap items-center rounded-lg border border-border p-1"
					role="group"
					aria-label="Measure"
				>
					{views.map((entry) => (
						<button
							key={entry.id}
							type="button"
							aria-pressed={entry.id === view.id}
							onClick={() => {
								setViewId(entry.id);
								setHoveredKey(null);
								setPinnedKey(null);
							}}
							className={cn(
								"min-h-9 rounded-md px-3 text-sm whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
								entry.id === view.id
									? "bg-foreground font-medium text-background"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{entry.label}
						</button>
					))}
				</div>
			)}
			<ChartContainer
				id={id}
				config={config}
				role="img"
				aria-label={ariaLabel}
				className="aspect-auto h-72 w-full md:h-80"
			>
				{kind === "line" ? (
					<LineChart data={[...STATE_OF_AI_2026]} margin={margin}>
						{axes}
						{view.series.map((entry) => (
							<Line
								key={entry.key}
								dataKey={entry.key}
								type="monotone"
								stroke={`var(--color-${entry.key})`}
								strokeWidth={2.5}
								strokeDasharray={entry.dashed ? "5 5" : undefined}
								strokeOpacity={opacityFor(entry.key, 1)}
								dot={false}
								activeDot={{ r: 4 }}
							/>
						))}
					</LineChart>
				) : kind === "area" ? (
					<AreaChart data={[...STATE_OF_AI_2026]} margin={margin}>
						{axes}
						{view.series.map((entry) => (
							<Area
								key={entry.key}
								dataKey={entry.key}
								type="linear"
								stackId={stacked ? "stack" : undefined}
								stroke={`var(--color-${entry.key})`}
								strokeOpacity={opacityFor(entry.key, 1)}
								fill={`var(--color-${entry.key})`}
								fillOpacity={opacityFor(entry.key, 0.8)}
							/>
						))}
					</AreaChart>
				) : (
					<BarChart data={[...STATE_OF_AI_2026]} margin={margin}>
						{axes}
						{view.series.map((entry, index) => (
							<Bar
								key={entry.key}
								dataKey={entry.key}
								stackId={stacked ? "stack" : undefined}
								fill={`var(--color-${entry.key})`}
								fillOpacity={opacityFor(entry.key, 1)}
								radius={
									!stacked || index === view.series.length - 1
										? [3, 3, 0, 0]
										: 0
								}
							/>
						))}
					</BarChart>
				)}
			</ChartContainer>
			{view.series.length > 1 && (
				<ul className="mt-4 flex flex-wrap gap-x-1 gap-y-1">
					{view.series.map((entry) => {
						const last = STATE_OF_AI_2026[STATE_OF_AI_2026.length - 1];
						return (
							<li key={entry.key}>
								<button
									type="button"
									aria-pressed={pinnedKey === entry.key}
									onPointerEnter={() => setHoveredKey(entry.key)}
									onPointerLeave={() => setHoveredKey(null)}
									onFocus={() => setHoveredKey(entry.key)}
									onBlur={() => setHoveredKey(null)}
									onClick={() =>
										setPinnedKey((current) =>
											current === entry.key ? null : entry.key,
										)
									}
									className={cn(
										"flex min-h-9 items-center gap-2 rounded-md px-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
										activeKey === entry.key
											? "bg-muted text-foreground"
											: "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
									)}
								>
									<span
										className="h-2.5 w-2.5 shrink-0 rounded-[3px]"
										style={{ background: `var(--color-${entry.key})` }}
									/>
									{entry.label}
									<span className="font-mono tabular-nums text-foreground">
										{formatValue(last[entry.key], viewUnit, false)}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
