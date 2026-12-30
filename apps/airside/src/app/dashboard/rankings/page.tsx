"use client";

import { ChevronDown, Loader2 } from "lucide-react";
import { useState } from "react";

import { useCompany } from "@/components/dashboard/company-context";
import { QueryError } from "@/components/dashboard/IncidentsTable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useApi } from "@/lib/fetch-client";
import { cn } from "@/lib/utils";

import { formatCompactNumber } from "@llmgateway/shared/number-format";
import {
	rankingCoverageNotice,
	rankingWindowLabels,
	rankingWindows,
	type RankingWindow,
} from "@llmgateway/shared/ranking-period";

import type { paths } from "@/lib/api/v1";

type RankedModel =
	paths["/airside/rankings"]["get"]["responses"][200]["content"]["application/json"]["models"][number];
const PREVIEW_SIZE = 20;

function ModelRow({
	model,
	rank,
	expanded,
	onToggle,
}: {
	model: RankedModel;
	rank: number;
	expanded: boolean;
	onToggle: () => void;
}) {
	return (
		<li className="px-4 py-4 sm:px-6">
			<button
				type="button"
				aria-expanded={expanded}
				aria-controls={`split-${model.modelId}`}
				onClick={onToggle}
				className="group flex min-h-12 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:gap-4"
			>
				<span
					className="w-6 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums"
					aria-label={`Rank ${rank}`}
				>
					{rank}
				</span>
				<span className="flex min-w-0 flex-1 flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-3">
					<span className="min-w-0 font-semibold break-words group-hover:text-primary">
						{model.name}
					</span>
					{!model.offeredByCompany && (
						<Badge variant="outline" className="shrink-0 text-xs">
							Not in your fleet
						</Badge>
					)}
				</span>
				<span className="shrink-0 text-right font-mono text-sm tabular-nums">
					{formatCompactNumber(model.totalTokens)}
					<span className="block text-[0.65rem] text-muted-foreground">
						tokens
					</span>
				</span>
				<ChevronDown
					aria-hidden
					className={cn(
						"size-4 shrink-0 text-muted-foreground transition-transform",
						expanded && "rotate-180",
					)}
				/>
			</button>
			<div
				id={`split-${model.modelId}`}
				hidden={!expanded}
				className="mt-3 rounded-lg border bg-muted/30 p-3 sm:ml-10 sm:p-4"
			>
				<p className="mb-3 text-xs font-medium text-muted-foreground">
					Share of traffic among listed providers
				</p>
				{model.providers.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						No listed provider traffic in this period.
					</p>
				) : (
					<ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
						{model.providers.map((provider) => (
							<li
								key={provider.providerId}
								className={cn(
									"min-w-0 rounded-md border bg-background px-3 py-2",
									provider.isCompanyProvider &&
										"border-primary/50 bg-primary/10",
								)}
							>
								<div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-sm">
									<span className="min-w-0 break-words font-medium">
										{provider.name}
									</span>
									<span className="ml-auto shrink-0 font-mono text-xs tabular-nums">
										{provider.sharePercent}%
									</span>
								</div>
								{provider.isCompanyProvider && (
									<span className="text-xs font-semibold text-primary">
										Your carrier
									</span>
								)}
								<div
									className="mt-2 h-1 rounded-full bg-muted"
									aria-hidden="true"
								>
									<div
										className={cn(
											"h-full rounded-full bg-muted-foreground/55",
											provider.isCompanyProvider && "bg-primary",
										)}
										style={{ width: `${provider.sharePercent}%` }}
									/>
								</div>
							</li>
						))}
					</ul>
				)}
			</div>
		</li>
	);
}

export default function AirsideRankingsPage() {
	const api = useApi();
	const { company, isLoading, isError, retry, isFetching } = useCompany();
	const [window, setWindow] = useState<RankingWindow>("7d");
	const [opportunitiesOnly, setOpportunitiesOnly] = useState(false);
	const [expanded, setExpanded] = useState<string | null>(null);
	const [showAll, setShowAll] = useState(false);
	const approved =
		company?.claims.some((claim) => claim.status === "active") ?? false;
	const rankings = api.useQuery(
		"get",
		"/airside/rankings",
		{ params: { query: { providerCompanyId: company?.id ?? "", window } } },
		{ enabled: approved },
	);
	const data = rankings.data;
	const models = (data?.models ?? [])
		.map((model, index) => ({ model, rank: index + 1 }))
		.filter(({ model }) => !opportunitiesOnly || !model.offeredByCompany);
	const visible = showAll ? models : models.slice(0, PREVIEW_SIZE);
	const notice = data ? rankingCoverageNotice(data.coverage) : null;
	const splitNotice = data?.providerCoverage?.partial
		? rankingCoverageNotice(data.providerCoverage)
		: null;
	const appliedOpen = expanded ?? visible[0]?.model.modelId;

	return (
		<div className="space-y-6">
			<header className="flex flex-wrap items-end justify-between gap-4">
				<div className="max-w-2xl space-y-2">
					<p className="font-mono text-[0.65rem] tracking-[0.3em] text-primary uppercase">
						Traffic control
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						Open-weight rankings
					</h1>
					<p className="text-sm text-muted-foreground">
						See which open-weight models are drawing traffic, where it goes, and
						which popular models aren’t in your fleet.
					</p>
				</div>
				{approved && (
					<Select
						value={window}
						onValueChange={(value) => {
							const period = rankingWindows.find((item) => item === value);
							if (period) {
								setWindow(period);
								setExpanded(null);
								setShowAll(false);
							}
						}}
					>
						<SelectTrigger
							className="min-h-10 w-36"
							aria-label="Ranking period"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{rankingWindows.map((period) => (
								<SelectItem key={period} value={period}>
									{rankingWindowLabels[period]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				)}
			</header>
			{isError ? (
				<QueryError
					message="Could not load your carrier company."
					onRetry={retry}
					retrying={isFetching}
				/>
			) : isLoading || (approved && rankings.isLoading) ? (
				<div
					className="flex h-40 items-center justify-center text-muted-foreground"
					role="status"
				>
					<Loader2
						className="size-5 animate-spin"
						aria-label="Loading rankings"
					/>
				</div>
			) : !approved ? (
				<Card>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							Rankings are available to members of carrier companies with an
							approved provider.
						</p>
					</CardContent>
				</Card>
			) : rankings.isError ? (
				<QueryError
					message="Could not load rankings."
					onRetry={() => void rankings.refetch()}
					retrying={rankings.isFetching}
				/>
			) : (
				<>
					{(notice || splitNotice) && (
						<div
							className="space-y-1 rounded-lg border bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
							role="status"
						>
							{notice && (
								<p>
									{notice === splitNotice
										? "Model totals and provider shares: "
										: "Model totals: "}
									{notice}
								</p>
							)}
							{splitNotice && splitNotice !== notice && (
								<p>Provider shares: {splitNotice}</p>
							)}
						</div>
					)}
					<Card className="gap-0 py-0">
						<div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-4 sm:px-6">
							<div>
								<h2 className="font-semibold">Model leaderboard</h2>
								<p className="text-xs text-muted-foreground">
									Public model totals · provider shares rounded to whole
									percentages
								</p>
							</div>
							<Button
								type="button"
								variant={opportunitiesOnly ? "secondary" : "outline"}
								className="min-h-10"
								aria-pressed={opportunitiesOnly}
								onClick={() => {
									setOpportunitiesOnly(!opportunitiesOnly);
									setExpanded(null);
									setShowAll(false);
								}}
							>
								Not in my fleet
							</Button>
						</div>
						{visible.length ? (
							<ol
								aria-label="Models ranked by total tokens"
								className="divide-y"
							>
								{visible.map(({ model, rank }) => (
									<ModelRow
										key={model.modelId}
										model={model}
										rank={rank}
										expanded={appliedOpen === model.modelId}
										onToggle={() =>
											setExpanded(
												appliedOpen === model.modelId ? "" : model.modelId,
											)
										}
									/>
								))}
							</ol>
						) : (
							<p className="px-4 py-12 text-center text-sm text-muted-foreground">
								{opportunitiesOnly && data?.models.length
									? "Your fleet already offers every ranked model in this period."
									: "No open-weight model traffic in this period."}
							</p>
						)}
						{models.length > PREVIEW_SIZE && (
							<div className="border-t p-4 text-center">
								<Button variant="outline" onClick={() => setShowAll(!showAll)}>
									{showAll ? "Show fewer" : `Show all ${models.length} models`}
								</Button>
							</div>
						)}
					</Card>
				</>
			)}
		</div>
	);
}
