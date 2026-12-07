import { BarChart3 } from "lucide-react";
import Link from "next/link";

import { SignInPrompt } from "@/components/sign-in-prompt";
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
import { getContentFilterScores } from "@/lib/admin-content-filter";
import {
	classifierLabel,
	classifierSeriesKey,
} from "@/lib/content-filter-classifiers";
import {
	bucketLabels,
	countAbove,
	sumBuckets,
	TIER_THRESHOLD_CANDIDATES,
} from "@/lib/content-filter-scores";
import { cn } from "@/lib/utils";

import {
	CONTENT_FILTER_CSAM_CATEGORY as CSAM_CATEGORY,
	DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS,
} from "@llmgateway/shared";
import { formatNumber } from "@llmgateway/shared/number-format";

import type { ContentFilterViolationsWindow } from "@/lib/content-filter-ranking";

const WINDOWS: { value: ContentFilterViolationsWindow; label: string }[] = [
	{ value: "24h", label: "24 hours" },
	{ value: "7d", label: "7 days" },
	{ value: "30d", label: "30 days" },
];

const DEFAULT_TIER_THRESHOLDS: Record<string, number> =
	DEFAULT_CONTENT_FILTER_TIER_THRESHOLDS;
const LEVEL_ORDER = Object.keys(DEFAULT_TIER_THRESHOLDS);

function levelRank(level: string): number {
	const index = LEVEL_ORDER.indexOf(level);
	return index === -1 ? LEVEL_ORDER.length : index;
}

const percentFormatter = new Intl.NumberFormat("en-US", {
	style: "percent",
	maximumFractionDigits: 2,
});

function parseWindow(value: string | undefined): ContentFilterViolationsWindow {
	return WINDOWS.some((w) => w.value === value)
		? (value as ContentFilterViolationsWindow)
		: "7d";
}

function share(count: number, total: number): string {
	return total > 0 ? percentFormatter.format(count / total) : "—";
}

function signed(value: number): string {
	if (value === 0) {
		return "±0";
	}
	return value > 0 ? `+${formatNumber(value)}` : `−${formatNumber(-value)}`;
}

function HeatCell({ count, max }: { count: number; max: number }) {
	const intensity = max > 0 ? Math.log1p(count) / Math.log1p(max) : 0;
	return (
		<TableCell className="relative text-right tabular-nums">
			<span
				aria-hidden
				className="absolute inset-0.5 rounded-sm bg-primary"
				style={{ opacity: intensity * 0.35 }}
			/>
			<span className={cn("relative", count === 0 && "text-muted-foreground")}>
				{formatNumber(count)}
			</span>
		</TableCell>
	);
}

export default async function ContentFilterScoresPage({
	searchParams,
}: {
	searchParams?: Promise<{ window?: string; classifier?: string }>;
}) {
	const params = await searchParams;
	const window = parseWindow(params?.window);
	const data = await getContentFilterScores(window);

	if (data === null) {
		return <SignInPrompt />;
	}

	const edges = data.bucketEdges;
	const labels = bucketLabels(edges);
	const classifiers = Array.from(
		new Map(
			data.histograms.map((row) => [
				classifierSeriesKey(row),
				{ classifier: row.classifier, internalScope: row.internalScope },
			]),
		).entries(),
	);
	const selectedKey =
		classifiers.find(([key]) => key === params?.classifier)?.[0] ??
		classifiers.find(([, value]) => value.classifier === "openai")?.[0] ??
		classifiers[0]?.[0];
	const selected = data.histograms.filter(
		(row) => classifierSeriesKey(row) === selectedKey,
	);

	const categories = Array.from(new Set(selected.map((row) => row.category)));
	const levels = Array.from(new Set(selected.map((row) => row.level))).sort(
		(a, b) => levelRank(a) - levelRank(b),
	);
	const byCategory = categories
		.map((category) => {
			const rows = selected.filter((row) => row.category === category);
			const buckets = sumBuckets(rows);
			return {
				category,
				buckets,
				total: buckets.reduce((sum, count) => sum + count, 0),
				max: Math.max(...buckets),
			};
		})
		.sort((a, b) => a.category.localeCompare(b.category));

	const csam = byCategory.find((row) => row.category === CSAM_CATEGORY);
	const csamThreshold = data.csamScoreThreshold;
	const csamCandidates = edges.filter((edge) => edge <= 0.5);
	const csamCurrent = csam
		? countAbove(csam.buckets, edges, csamThreshold)
		: null;

	const href = (query: { window?: string; classifier?: string }) => {
		const search = new URLSearchParams({ window: query.window ?? window });
		const classifier = query.classifier ?? selectedKey;
		if (classifier) {
			search.set("classifier", classifier);
		}
		return `/content-filter/scores?${search.toString()}`;
	};

	return (
		<div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
						<BarChart3 className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-2xl font-semibold tracking-tight">
							Score Distribution
						</h1>
						<p className="text-sm text-muted-foreground">
							Highest moderation score per request and category, flagged or not,
							from the hourly rollup
							{data.earliestHour &&
								` · data since ${data.earliestHour.slice(0, 16).replace("T", " ")} UTC`}
						</p>
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Button asChild variant="outline" size="sm">
						<Link href={`/content-filter/classifiers?window=${window}`}>
							Classifier comparison
						</Link>
					</Button>
					<Button asChild variant="outline" size="sm">
						<Link href={`/content-filter?window=${window}`}>
							Back to content filter
						</Link>
					</Button>
				</div>
			</header>

			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex flex-wrap items-center gap-1">
					{classifiers.map(([key, value]) => (
						<Button
							key={key}
							asChild
							variant={key === selectedKey ? "default" : "outline"}
							size="sm"
						>
							<Link href={href({ classifier: key })}>
								{classifierLabel(value)}
							</Link>
						</Button>
					))}
				</div>
				<div className="flex flex-wrap items-center gap-1">
					{WINDOWS.map((option) => (
						<Button
							key={option.value}
							asChild
							variant={window === option.value ? "default" : "outline"}
							size="sm"
						>
							<Link href={href({ window: option.value })}>{option.label}</Link>
						</Button>
					))}
				</div>
			</div>

			{byCategory.length === 0 ? (
				<Card>
					<CardContent className="pt-6">
						<p className="text-sm text-muted-foreground">
							No scored requests in this window.
						</p>
					</CardContent>
				</Card>
			) : (
				<>
					{csam && (
						<Card>
							<CardHeader>
								<CardTitle>CSAM threshold</CardTitle>
								<CardDescription>
									Requests whose <code>{CSAM_CATEGORY}</code> score exceeds each
									candidate, both tier levels. The current setting is{" "}
									{csamThreshold}
									{csamCurrent === null && " (not a bucket edge)"}.
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>Threshold</TableHead>
											<TableHead className="text-right">Above</TableHead>
											<TableHead className="text-right">
												Share of scored
											</TableHead>
											<TableHead className="text-right">vs current</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{csamCandidates.map((threshold) => {
											const above =
												countAbove(csam.buckets, edges, threshold) ?? 0;
											const current = threshold === csamThreshold;
											return (
												<TableRow
													key={threshold}
													className={cn(current && "bg-muted/60 font-medium")}
												>
													<TableCell className="tabular-nums">
														{threshold}
														{current && (
															<span className="ml-2 text-xs text-muted-foreground">
																current
															</span>
														)}
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{formatNumber(above)}
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{share(above, csam.total)}
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{csamCurrent === null
															? "—"
															: signed(above - csamCurrent)}
													</TableCell>
												</TableRow>
											);
										})}
									</TableBody>
								</Table>
							</CardContent>
						</Card>
					)}

					<Card>
						<CardHeader>
							<CardTitle>Tier thresholds</CardTitle>
							<CardDescription>
								Requests per category scoring above each candidate, per tier
								level. Highlighted: the gateway default (strict{" "}
								{DEFAULT_TIER_THRESHOLDS.strict}, lenient{" "}
								{DEFAULT_TIER_THRESHOLDS.lenient}); env overrides are not shown.
								Strict also flags on OpenAI&apos;s own flagged bit.
							</CardDescription>
						</CardHeader>
						<CardContent className="flex flex-col gap-6">
							{levels.map((level) => {
								const rows = selected
									.filter((row) => row.level === level)
									.sort((a, b) => a.category.localeCompare(b.category));
								if (rows.length === 0) {
									return null;
								}
								return (
									<div key={level} className="flex flex-col gap-2">
										<h3 className="text-sm font-medium capitalize">
											{level || "Unknown level"}
										</h3>
										<Table>
											<TableHeader>
												<TableRow>
													<TableHead>Category</TableHead>
													<TableHead className="text-right">Scored</TableHead>
													{TIER_THRESHOLD_CANDIDATES.map((threshold) => (
														<TableHead
															key={threshold}
															className={cn(
																"text-right",
																threshold === DEFAULT_TIER_THRESHOLDS[level] &&
																	"text-foreground",
															)}
														>
															&gt; {threshold}
														</TableHead>
													))}
												</TableRow>
											</TableHeader>
											<TableBody>
												{rows.map((row) => (
													<TableRow key={row.category}>
														<TableCell className="font-mono text-xs">
															{row.category}
														</TableCell>
														<TableCell className="text-right tabular-nums">
															{formatNumber(row.scoredCount)}
														</TableCell>
														{TIER_THRESHOLD_CANDIDATES.map((threshold) => (
															<TableCell
																key={threshold}
																className={cn(
																	"text-right tabular-nums",
																	threshold ===
																		DEFAULT_TIER_THRESHOLDS[level] &&
																		"bg-muted/60 font-medium",
																)}
															>
																{formatNumber(
																	countAbove(row.buckets, edges, threshold) ??
																		0,
																)}
															</TableCell>
														))}
													</TableRow>
												))}
											</TableBody>
										</Table>
									</div>
								);
							})}
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle>Score histogram</CardTitle>
							<CardDescription>
								Scored requests per category and score range, both tier levels.
								Ranges include their upper bound, matching the gateway&apos;s{" "}
								<code>score &gt; threshold</code> check. Shading is logarithmic
								per row.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Category</TableHead>
										{labels.map((label) => (
											<TableHead
												key={label}
												className="whitespace-nowrap text-right"
											>
												{label}
											</TableHead>
										))}
										<TableHead className="text-right">Total</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{byCategory.map((row) => (
										<TableRow key={row.category}>
											<TableCell className="font-mono text-xs">
												{row.category}
											</TableCell>
											{row.buckets.map((count, i) => (
												<HeatCell key={labels[i]} count={count} max={row.max} />
											))}
											<TableCell className="text-right font-medium tabular-nums">
												{formatNumber(row.total)}
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</CardContent>
					</Card>
				</>
			)}
		</div>
	);
}
