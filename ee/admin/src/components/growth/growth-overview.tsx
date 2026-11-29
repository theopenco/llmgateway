"use client";

import { useQueryClient } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import {
	ArrowDownRight,
	ArrowUpRight,
	Lock,
	Target,
	TrendingUp,
} from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import {
	Bar,
	BarChart,
	CartesianGrid,
	Line,
	LineChart,
	XAxis,
	YAxis,
} from "recharts";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	ChartContainer,
	ChartLegend,
	ChartLegendContent,
	ChartTooltip,
	ChartTooltipContent,
} from "@/components/ui/chart";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useApi } from "@/lib/fetch-client";
import {
	channelLabel,
	formatMetric,
	isForbidden,
	type GrowthMetric,
	type GrowthOverview,
	type GrowthTraffic,
	METRICS,
	pctChange,
} from "@/lib/growth";
import { cn } from "@/lib/utils";

import { GrowthLoadError, GrowthShell } from "./growth-shell";

import type { ChartConfig } from "@/components/ui/chart";

const WEEK_OPTIONS = [8, 12, 26, 52] as const;

function Delta({ current, previous }: { current: number; previous: number }) {
	const pct = pctChange(current, previous);
	if (pct === 0) {
		return <span className="text-[11px] text-muted-foreground">flat</span>;
	}
	if (pct === null) {
		return <span className="text-[11px] text-emerald-600">new</span>;
	}
	const up = pct > 0;
	return (
		<span
			className={cn(
				"inline-flex items-center text-[11px] font-medium tabular-nums",
				up
					? "text-emerald-600 dark:text-emerald-400"
					: "text-rose-600 dark:text-rose-400",
			)}
		>
			{up ? (
				<ArrowUpRight className="h-3 w-3" />
			) : (
				<ArrowDownRight className="h-3 w-3" />
			)}
			{Math.abs(pct)}%
		</span>
	);
}

function MetricCard({
	item,
	active,
	onSelect,
}: {
	item: GrowthOverview["metrics"][number];
	active: boolean;
	onSelect: () => void;
}) {
	const meta = METRICS.find((m) => m.value === item.metric)!;
	const progress = Math.min(item.progressPct, 100);
	return (
		<button
			type="button"
			onClick={onSelect}
			className={cn(
				"flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-4 text-left transition-colors",
				active
					? "border-foreground/60 ring-1 ring-foreground/20"
					: "border-border/60 hover:border-foreground/30",
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<span className="truncate text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
					{meta.label}
				</span>
				<Delta current={item.last7d} previous={item.previous7d} />
			</div>
			<span className="font-display text-2xl font-semibold tabular-nums tracking-tight">
				{formatMetric(item.metric, item.last7d)}
			</span>
			<div className="flex flex-col gap-1">
				<div className="h-1.5 overflow-hidden rounded-full bg-muted">
					<div
						className={cn(
							"h-full rounded-full transition-all",
							item.progressPct >= 100 ? "bg-emerald-500" : "bg-foreground/70",
						)}
						style={{ width: `${progress}%` }}
					/>
				</div>
				<span className="truncate text-[11px] text-muted-foreground">
					{item.targetWeekly > 0
						? `${item.progressPct}% of ${formatMetric(item.metric, item.targetWeekly)}/wk target`
						: "No baseline yet"}
				</span>
			</div>
		</button>
	);
}

function GoalDialog({
	open,
	onOpenChange,
	goal,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	goal: GrowthOverview["goal"];
}) {
	const $api = useApi();
	const queryClient = useQueryClient();
	const [multiplier, setMultiplier] = useState(String(goal.multiplier));
	const [deadline, setDeadline] = useState(goal.deadline?.slice(0, 10) ?? "");
	const [resetBaseline, setResetBaseline] = useState(false);
	const save = $api.useMutation("put", "/admin/growth/goal", {
		meta: { errorMessage: "Could not save the goal" },
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: ["get", "/admin/growth/overview"],
			});
			toast.success("Goal saved");
			onOpenChange(false);
		},
	});
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Growth goal</DialogTitle>
					<DialogDescription>
						Each weekly target is the baseline week times the multiplier. The
						baseline is the average week in the 28 days before it was locked.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-4">
					<div className="grid gap-1.5">
						<Label htmlFor="growth-multiplier">Multiplier</Label>
						<Input
							id="growth-multiplier"
							type="number"
							min={1}
							step={0.5}
							value={multiplier}
							onChange={(event) => setMultiplier(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="growth-deadline">Deadline</Label>
						<Input
							id="growth-deadline"
							type="date"
							value={deadline}
							onChange={(event) => setDeadline(event.target.value)}
						/>
					</div>
					<label className="flex items-center justify-between gap-3 text-sm">
						<span>
							Re-measure the baseline from the last 28 days
							<span className="block text-xs text-muted-foreground">
								Currently locked on{" "}
								{format(parseISO(goal.baselineEnd), "MMM d, yyyy")}
							</span>
						</span>
						<Switch
							checked={resetBaseline}
							onCheckedChange={setResetBaseline}
						/>
					</label>
				</div>
				<DialogFooter>
					<Button
						disabled={save.isPending || !(Number(multiplier) >= 1)}
						onClick={() =>
							save.mutate({
								body: {
									multiplier: Number(multiplier),
									deadline: deadline || null,
									resetBaseline,
								},
							})
						}
					>
						Save goal
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function WeeklyChart({
	weekly,
	metric,
	target,
}: {
	weekly: GrowthOverview["weekly"];
	metric: GrowthMetric;
	target: number;
}) {
	const meta = METRICS.find((m) => m.value === metric)!;
	const config = {
		value: { label: meta.label, color: "hsl(221 83% 53%)" },
		target: { label: "Weekly target", color: "hsl(142 71% 45%)" },
	} satisfies ChartConfig;
	const data = weekly.map((row) => ({
		week: row.weekStart,
		value: row[metric],
		target: target > 0 ? target : null,
	}));
	return (
		<ChartContainer
			id="growth-weekly"
			config={config}
			className="h-[260px] w-full"
		>
			<LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 4 }}>
				<CartesianGrid vertical={false} strokeDasharray="3 3" />
				<XAxis
					dataKey="week"
					tickLine={false}
					axisLine={false}
					tickFormatter={(value: string) => format(parseISO(value), "MMM d")}
				/>
				<YAxis
					tickLine={false}
					axisLine={false}
					width={48}
					tickFormatter={(value: number) => formatMetric(metric, value)}
				/>
				<ChartTooltip
					content={
						<ChartTooltipContent
							labelFormatter={(value) =>
								`Week of ${format(parseISO(String(value)), "MMM d")}`
							}
							valueFormatter={(value) => formatMetric(metric, Number(value))}
						/>
					}
				/>
				<Line
					dataKey="value"
					type="monotone"
					stroke="var(--color-value)"
					strokeWidth={2}
					dot={false}
				/>
				<Line
					dataKey="target"
					type="stepAfter"
					stroke="var(--color-target)"
					strokeDasharray="6 4"
					strokeWidth={1.5}
					dot={false}
				/>
			</LineChart>
		</ChartContainer>
	);
}

function TrafficPanel({
	data,
	isLoading,
	error,
	retrying,
	onRetry,
	goal,
}: {
	data?: GrowthTraffic;
	isLoading: boolean;
	error: unknown;
	retrying: boolean;
	onRetry: () => void;
	goal?: GrowthOverview["goal"];
}) {
	const { rows, hosts, config } = useMemo(() => {
		const totals = new Map<string, number>();
		for (const row of data?.weekly ?? []) {
			totals.set(row.host, (totals.get(row.host) ?? 0) + row.visitors);
		}
		const top = Array.from(totals.entries())
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([host]) => host);
		const keyOf = (host: string) => {
			const index = top.indexOf(host);
			return index === -1 ? "other" : `site${index}`;
		};
		const byWeek = new Map<string, Record<string, number | string>>();
		for (const row of data?.weekly ?? []) {
			const key = keyOf(row.host);
			const entry = byWeek.get(row.weekStart) ?? { week: row.weekStart };
			entry[key] = Number(entry[key] ?? 0) + row.visitors;
			byWeek.set(row.weekStart, entry);
		}
		const palette = [
			"221 83% 53%",
			"142 71% 45%",
			"32 95% 44%",
			"258 90% 66%",
			"188 86% 40%",
			"0 0% 60%",
		];
		const keys = [...top.map((_, index) => `site${index}`), "other"];
		const labels = [...top, "Other sites"];
		return {
			rows: Array.from(byWeek.values()),
			hosts: keys,
			config: Object.fromEntries(
				keys.map((key, index) => [
					key,
					{ label: labels[index], color: `hsl(${palette[index]})` },
				]),
			) as ChartConfig,
		};
	}, [data]);

	if (isLoading) {
		return <Skeleton className="h-[320px] w-full" />;
	}
	// A failed request is an error, not a missing PostHog setup.
	if (!data) {
		return (
			<GrowthLoadError
				title="Traffic failed to load"
				error={error}
				retrying={retrying}
				onRetry={onRetry}
			/>
		);
	}
	if (!data.configured) {
		return (
			<div className="flex flex-col gap-3 rounded-lg border border-dashed border-border p-6">
				<div className="flex items-center gap-2 font-medium">
					<Lock className="h-4 w-4" /> Connect PostHog to track traffic
				</div>
				<p className="max-w-2xl text-sm text-muted-foreground">
					Visitors, referrers and UTM campaigns come from PostHog. Set these on
					the API to turn this panel on:
				</p>
				<pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
					{`POSTHOG_PERSONAL_API_KEY=phx_…   # personal key with query:read
POSTHOG_PROJECT_ID=12345
POSTHOG_API_HOST=https://us.posthog.com   # or https://eu.posthog.com`}
				</pre>
			</div>
		);
	}
	if (data.error) {
		return (
			<GrowthLoadError
				title="Traffic failed to load"
				error={data.error}
				retrying={retrying}
				onRetry={onRetry}
			/>
		);
	}
	const latest = rows.at(-1);
	const previous = rows.at(-2);
	const sum = (row?: Record<string, number | string>) =>
		row ? hosts.reduce((total, host) => total + Number(row[host] ?? 0), 0) : 0;
	const baselineEnd = goal ? parseISO(goal.baselineEnd).getTime() : 0;
	const baselineRows = rows.filter((row) => {
		const start = parseISO(String(row.week)).getTime();
		const week = 7 * 86_400_000;
		const fourWeeks = 4 * week;
		// Whole weeks inside the 28 days before the baseline was locked.
		return start + week <= baselineEnd && start >= baselineEnd - fourWeeks;
	});
	const baselineWeekly = baselineRows.length
		? baselineRows.reduce((total, row) => total + sum(row), 0) /
			baselineRows.length
		: 0;
	const targetWeekly = goal ? baselineWeekly * goal.multiplier : 0;
	const lastFull = sum(previous);
	return (
		<div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
			<div className="rounded-lg border border-border/60 bg-card p-4">
				<div className="mb-3 flex items-baseline justify-between gap-2">
					<span className="text-sm font-medium">
						Weekly unique visitors by site
					</span>
					<span className="flex flex-col items-end gap-0.5 text-right text-sm tabular-nums">
						<span className="flex items-center gap-2">
							{lastFull.toLocaleString()} last full week
							<Delta current={lastFull} previous={sum(rows.at(-3))} />
						</span>
						<span className="text-xs text-muted-foreground">
							{sum(latest).toLocaleString()} so far this week
							{targetWeekly > 0
								? ` · ${goal?.multiplier}x target ${Math.round(targetWeekly).toLocaleString()}/wk (${Math.round((lastFull / targetWeekly) * 100)}%)`
								: ""}
						</span>
					</span>
				</div>
				<ChartContainer
					id="growth-traffic"
					config={config}
					className="h-[300px] w-full"
				>
					<BarChart data={rows}>
						<CartesianGrid vertical={false} strokeDasharray="3 3" />
						<XAxis
							dataKey="week"
							tickLine={false}
							axisLine={false}
							tickFormatter={(value: string) =>
								format(parseISO(value), "MMM d")
							}
						/>
						<ChartTooltip content={<ChartTooltipContent />} />
						<ChartLegend
							content={
								<ChartLegendContent className="flex-wrap gap-x-4 gap-y-1" />
							}
						/>
						{hosts.map((host) => (
							<Bar
								key={host}
								dataKey={host}
								stackId="a"
								fill={`var(--color-${host})`}
							/>
						))}
					</BarChart>
				</ChartContainer>
			</div>
			<div className="flex flex-col gap-4">
				<RankList
					title="Top referrers (30d)"
					rows={data.referrers.map((row) => ({
						label: row.domain,
						value: row.visitors,
					}))}
				/>
				<RankList
					title="UTM campaigns (30d)"
					rows={data.campaigns.map((row) => ({
						label: `${row.source} / ${row.campaign}`,
						value: row.visitors,
						extra: `${row.signups} signups`,
					}))}
				/>
			</div>
		</div>
	);
}

function RankList({
	title,
	rows,
}: {
	title: string;
	rows: { label: string; value: number; extra?: string }[];
}) {
	const max = Math.max(1, ...rows.map((row) => row.value));
	return (
		<div className="rounded-lg border border-border/60 bg-card p-4">
			<p className="mb-2 text-sm font-medium">{title}</p>
			{rows.length === 0 ? (
				<p className="text-xs text-muted-foreground">No data yet</p>
			) : (
				<ul className="flex flex-col gap-1.5">
					{rows.slice(0, 8).map((row) => (
						<li
							key={row.label}
							className="relative overflow-hidden rounded px-2 py-1 text-xs"
						>
							<span
								className="absolute inset-y-0 left-0 bg-foreground/[0.06]"
								style={{ width: `${(row.value / max) * 100}%` }}
							/>
							<span className="relative flex justify-between gap-2">
								<span className="truncate">{row.label}</span>
								<span className="shrink-0 tabular-nums text-muted-foreground">
									{row.value.toLocaleString()}
									{row.extra ? ` · ${row.extra}` : ""}
								</span>
							</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

const KIND_LABEL: Record<string, string> = {
	default: "LLM Gateway",
	devpass: "DevPass",
	chat: "Lounge",
};

export function GrowthOverviewView() {
	const $api = useApi();
	const [weeks, setWeeks] = useState<number>(12);
	const [metric, setMetric] = useState<GrowthMetric>("signups");
	const [goalOpen, setGoalOpen] = useState(false);
	const overview = $api.useQuery("get", "/admin/growth/overview", {
		params: { query: { weeks } },
	});
	const traffic = $api.useQuery("get", "/admin/growth/traffic", {
		params: { query: { weeks } },
	});
	const data = overview.data;
	const selected = data?.metrics.find((m) => m.metric === metric);
	const totalMix =
		data?.signupMix.reduce((sum, row) => sum + row.count, 0) ?? 0;

	return (
		<GrowthShell
			title="Growth overview"
			description="Signups, activation, paying customers and enterprise pipeline, week by week against the 10x goal."
			actions={
				<>
					<div className="flex rounded-md border border-border p-0.5">
						{WEEK_OPTIONS.map((option) => (
							<button
								key={option}
								type="button"
								onClick={() => setWeeks(option)}
								className={cn(
									"rounded px-2.5 py-1 text-xs",
									weeks === option
										? "bg-foreground text-background"
										: "text-muted-foreground",
								)}
							>
								{option}w
							</button>
						))}
					</div>
					{data ? (
						<Button
							variant="outline"
							size="sm"
							onClick={() => setGoalOpen(true)}
						>
							<Target className="mr-1.5 h-4 w-4" />
							{data.goal.multiplier}x goal
						</Button>
					) : null}
				</>
			}
		>
			{overview.isError ? (
				isForbidden(overview.error) ? (
					<div className="rounded-lg border border-border/60 bg-card p-6 text-sm">
						Your role cannot see revenue metrics.{" "}
						<Link href="/growth/outreach" className="underline">
							Open outreach
						</Link>
					</div>
				) : (
					<GrowthLoadError
						title="Growth metrics failed to load"
						error={overview.error}
						retrying={overview.isFetching}
						onRetry={() => void overview.refetch()}
					/>
				)
			) : !data ? (
				<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
					{Array.from({ length: 8 }).map((_, index) => (
						<Skeleton key={index} className="h-[124px]" />
					))}
				</div>
			) : (
				<>
					{!data.goalSaved ? (
						<div className="flex flex-col items-start justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 sm:flex-row sm:items-center">
							<div className="text-sm">
								<p className="font-medium">Lock today as the baseline</p>
								<p className="text-muted-foreground">
									Targets currently move with the last 28 days. Saving the goal
									fixes the baseline so 10x stays 10x.
								</p>
							</div>
							<Button size="sm" onClick={() => setGoalOpen(true)}>
								Set goal
							</Button>
						</div>
					) : null}
					<section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
						{data.metrics.map((item) => (
							<MetricCard
								key={item.metric}
								item={item}
								active={item.metric === metric}
								onSelect={() => setMetric(item.metric)}
							/>
						))}
					</section>
					<section className="rounded-lg border border-border/60 bg-card p-4">
						<div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
							<div>
								<p className="text-sm font-medium">
									{METRICS.find((m) => m.value === metric)?.label} per week
								</p>
								<p className="text-xs text-muted-foreground">
									{METRICS.find((m) => m.value === metric)?.hint}. Baseline{" "}
									{formatMetric(metric, selected?.baselineWeekly ?? 0)}/wk,
									target {formatMetric(metric, selected?.targetWeekly ?? 0)}/wk
									{data.goal.deadline
										? ` by ${format(parseISO(data.goal.deadline), "MMM d, yyyy")}`
										: ""}
									.
								</p>
							</div>
							<span className="text-xs text-muted-foreground">
								Weeks start Monday (UTC)
							</span>
						</div>
						<WeeklyChart
							weekly={data.weekly}
							metric={metric}
							target={selected?.targetWeekly ?? 0}
						/>
					</section>
					<section className="flex flex-col gap-3">
						<h2 className="flex items-center gap-2 text-lg font-semibold">
							<TrendingUp className="h-4 w-4" /> Traffic
						</h2>
						<TrafficPanel
							data={traffic.data}
							isLoading={traffic.isLoading}
							error={traffic.error}
							retrying={traffic.isFetching}
							onRetry={() => void traffic.refetch()}
							goal={data.goal}
						/>
					</section>
					<section className="grid gap-4 lg:grid-cols-[2fr_1fr]">
						<div className="rounded-lg border border-border/60 bg-card">
							<div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
								<p className="text-sm font-medium">Outreach by channel</p>
								<Link href="/growth/outreach" className="text-xs underline">
									Open outreach
								</Link>
							</div>
							<div className="overflow-x-auto">
								<table className="w-full text-sm">
									<thead className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
										<tr>
											<th className="px-4 py-2 font-medium">Channel</th>
											<th className="px-4 py-2 text-right font-medium">
												Targets
											</th>
											<th className="px-4 py-2 text-right font-medium">
												Contacted
											</th>
											<th className="px-4 py-2 text-right font-medium">
												Reply rate
											</th>
											<th className="px-4 py-2 text-right font-medium">Won</th>
											<th className="px-4 py-2 text-right font-medium">
												Spend
											</th>
										</tr>
									</thead>
									<tbody>
										{data.channels.map((row) => (
											<tr
												key={row.channel}
												className="border-t border-border/40"
											>
												<td className="px-4 py-2">
													<Link
														href={`/growth/outreach?channel=${row.channel}`}
														className="hover:underline"
													>
														{channelLabel(row.channel)}
													</Link>
												</td>
												<td className="px-4 py-2 text-right tabular-nums">
													{row.prospects}
												</td>
												<td className="px-4 py-2 text-right tabular-nums">
													{row.contacted}
												</td>
												<td className="px-4 py-2 text-right tabular-nums">
													{row.contacted > 0
														? `${Math.round((row.replied / row.contacted) * 100)}%`
														: "—"}
												</td>
												<td className="px-4 py-2 text-right tabular-nums">
													{row.won}
												</td>
												<td className="px-4 py-2 text-right tabular-nums">
													{row.spend > 0
														? formatMetric("revenue", row.spend)
														: "—"}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</div>
						<div className="rounded-lg border border-border/60 bg-card p-4">
							<p className="text-sm font-medium">
								New organizations by product (30d)
							</p>
							<ul className="mt-3 flex flex-col gap-3">
								{data.signupMix
									.slice()
									.sort((a, b) => b.count - a.count)
									.map((row) => (
										<li key={row.kind} className="flex flex-col gap-1 text-sm">
											<span className="flex justify-between">
												<span>{KIND_LABEL[row.kind] ?? row.kind}</span>
												<span className="tabular-nums text-muted-foreground">
													{row.count.toLocaleString()}
												</span>
											</span>
											<span className="h-1.5 overflow-hidden rounded-full bg-muted">
												<span
													className="block h-full rounded-full bg-foreground/70"
													style={{
														width: `${totalMix ? (row.count / totalMix) * 100 : 0}%`,
													}}
												/>
											</span>
										</li>
									))}
							</ul>
						</div>
					</section>
					<GoalDialog
						key={String(goalOpen)}
						open={goalOpen}
						onOpenChange={setGoalOpen}
						goal={data.goal}
					/>
				</>
			)}
		</GrowthShell>
	);
}
