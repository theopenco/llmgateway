"use client";

import { currencyFormatter } from "@/components/analytics/chart-helpers";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

import { formatNumber } from "@llmgateway/shared/number-format";

const labels = ["overpowered", "appropriate", "underpowered"] as const;

export function ModelFitCard({ projectId }: { projectId: string }) {
	const api = useApi();
	const analysis = api.useMutation("post", "/projects/{id}/model-fit", {
		gcTime: 0,
		retry: false,
		networkMode: "always",
	});
	const report = analysis.data;

	return (
		<Card className="ph-no-capture min-w-0">
			<CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
				<div className="space-y-2">
					<CardTitle className="text-base">Model fit</CardTitle>
					<CardDescription className="max-w-2xl">
						Compare task difficulty with model price for this project’s last 50
						requests in the past 24 hours, across billing modes. Each run checks
						retained messages locally. No message text leaves the platform or
						appears in the report.
					</CardDescription>
				</div>
				<div className="flex flex-wrap gap-2">
					{report && (
						<Button
							type="button"
							variant="ghost"
							onClick={() => analysis.reset()}
						>
							Clear report
						</Button>
					)}
					<Button
						type="button"
						variant="outline"
						disabled={analysis.isPending}
						onClick={() =>
							analysis.mutate({
								params: { path: { id: projectId } },
								body: { analyzeRetainedMessages: true, hours: 24, limit: 50 },
							})
						}
					>
						{analysis.isPending ? "Analyzing…" : "Analyze retained messages"}
					</Button>
				</div>
			</CardHeader>
			{analysis.isError && (
				<CardContent role="alert" className="text-sm text-destructive">
					Could not analyze this sample. Check project access and retention
					settings before trying again.
				</CardContent>
			)}
			{report && (
				<CardContent className="space-y-4 text-sm">
					<p role="status" className="text-muted-foreground">
						{formatNumber(report.totals.requestCount)} of{" "}
						{formatNumber(report.sample.scanned)} requests scored.{" "}
						{formatNumber(report.totals.explicitCount)} used an explicit model.{" "}
						{formatNumber(report.sample.skipped)} skipped.
						{report.sample.truncated && " Older requests were not sampled."}
					</p>
					{report.totals.requestCount ? (
						<>
							<dl className="grid grid-cols-2 gap-4 tabular-nums sm:grid-cols-4">
								{labels.map((label) => (
									<div key={label}>
										<dt className="text-xs capitalize text-muted-foreground">
											{label}
										</dt>
										<dd className="text-2xl font-semibold">
											{formatNumber(report.totals[label])}
										</dd>
									</div>
								))}
								<div>
									<dt className="text-xs text-muted-foreground">Logged cost</dt>
									<dd className="text-2xl font-semibold">
										{currencyFormatter.format(Number(report.totals.costUsd))}
									</dd>
								</div>
							</dl>
							<Table
								aria-label="Model fit by task"
								className="tabular-nums max-md:block"
							>
								<TableHeader className="max-md:sr-only">
									<TableRow>
										<TableHead>Model / task</TableHead>
										{labels.map((label) => (
											<TableHead key={label} className="text-right capitalize">
												{label}
											</TableHead>
										))}
										<TableHead className="text-right">Logged cost</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody className="max-md:block">
									{report.byModelAndTask.map((group) => (
										<TableRow
											key={`${group.model}:${group.task}`}
											className="max-md:grid max-md:grid-cols-3 max-md:gap-y-2 max-md:py-3"
										>
											<TableCell className="max-md:col-span-2 max-md:whitespace-normal max-md:break-all max-md:p-0">
												{group.model}
												<div className="text-xs capitalize text-muted-foreground">
													{group.task}
												</div>
											</TableCell>
											{labels.map((label) => (
												<TableCell
													key={label}
													className="text-right max-md:p-0 max-md:text-left"
												>
													<span
														aria-hidden="true"
														className="block whitespace-normal text-xs capitalize text-muted-foreground md:hidden"
													>
														{label}
													</span>
													{formatNumber(group[label])}
												</TableCell>
											))}
											<TableCell className="text-right max-md:col-start-3 max-md:row-start-1 max-md:p-0">
												{currencyFormatter.format(Number(group.costUsd))}
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</>
					) : (
						<p>
							No eligible text requests matched the task rules. Only successful,
							uncached calls with retained messages and recorded usage can be
							scored.
						</p>
					)}
					<details className="space-y-2">
						<summary className="cursor-pointer font-medium">
							How model fit is estimated
						</summary>
						{Object.values(report.criteria).map((rule) => (
							<p className="text-muted-foreground" key={rule}>
								{rule}
							</p>
						))}
					</details>
				</CardContent>
			)}
		</Card>
	);
}
