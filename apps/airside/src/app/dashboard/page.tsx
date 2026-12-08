"use client";

import {
	ArrowUpRight,
	Loader2,
	Palette,
	PlaneTakeoff,
	Radar,
	Stamp,
} from "lucide-react";
import Link from "next/link";

import { CrewChannelCard } from "@/components/CrewChannelCard";
import { brandHref } from "@/components/dashboard/CarrierProfileReminder";
import { useCompany } from "@/components/dashboard/company-context";
import { TrafficChart } from "@/components/dashboard/TrafficChart";
import { RelativeDate } from "@/components/RelativeDate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { useUser } from "@/hooks/useUser";
import { useApi } from "@/lib/fetch-client";
import { formatCompact, formatUsd } from "@/lib/format";

import { CarrierMark } from "@llmgateway/shared/carrier-mark";

function StatCard({
	label,
	value,
	hint,
}: {
	label: string;
	value: string;
	hint?: string;
}) {
	return (
		<Card className="gap-2 py-4">
			<CardHeader className="gap-0">
				<CardDescription className="font-mono text-[0.65rem] tracking-[0.2em] uppercase">
					{label}
				</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="font-display text-2xl font-black tracking-tight">
					{value}
				</div>
				{hint ? (
					<div className="text-muted-foreground mt-0.5 text-xs">{hint}</div>
				) : null}
			</CardContent>
		</Card>
	);
}

export default function OperationsPage() {
	const api = useApi();
	const { user } = useUser();
	const { company, isLoading: companyLoading } = useCompany();

	const statsQuery = api.useQuery(
		"get",
		"/airside/stats",
		{
			params: {
				query: { providerCompanyId: company?.id ?? "", days: 30 },
			},
		},
		{ enabled: !!company },
	);
	const filingsQuery = api.useQuery(
		"get",
		"/airside/filings",
		{
			params: {
				query: { providerCompanyId: company?.id ?? "", status: "pending" },
			},
		},
		{ enabled: !!company },
	);

	if (companyLoading) {
		return (
			<div className="flex h-64 items-center justify-center">
				<Loader2 className="text-muted-foreground size-5 animate-spin" />
			</div>
		);
	}

	if (!company) {
		return (
			<div className="mx-auto max-w-md py-20 text-center">
				<Radar className="text-primary mx-auto mb-4 size-8" />
				<h1 className="font-display text-2xl font-black">
					No carrier registered yet
				</h1>
				<p className="text-muted-foreground mt-2 text-sm">
					Register your company and claim your carrier code to enter operations.
				</p>
				<Button asChild className="mt-6 font-semibold">
					<Link href="/onboarding">Start onboarding</Link>
				</Button>
			</div>
		);
	}

	const stats = statsQuery.data;
	const pendingFilings = [
		...(filingsQuery.data?.filings ?? []).map((filing) => ({
			id: filing.id,
			name: filing.modelName,
			createdAt: filing.createdAt,
			label:
				filing.kind === "initial"
					? "New listing"
					: filing.kind === "metadata"
						? "Metadata change"
						: "Fare change",
		})),
		...(filingsQuery.data?.routingFilings ?? []).map((filing) => ({
			id: filing.id,
			name: filing.modelId ?? `${filing.providerId} · all models`,
			createdAt: filing.createdAt,
			label: "Routing fare change",
		})),
	].sort(
		(a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
	);

	return (
		<div className="space-y-6" data-testid="operations-page">
			<div className="flex flex-wrap items-end justify-between gap-3">
				<div>
					<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
						Operations · last 30 days
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						{company.displayName}
					</h1>
				</div>
			</div>

			{company.claims.length > 0 ? (
				<ul
					className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3"
					aria-label="Your carriers"
				>
					{company.claims.map((claim) => {
						const editable =
							claim.status === "active" || claim.status === "pending";
						const mark = claim.iconUrl ?? claim.logoUrl;
						return (
							<li
								key={claim.id}
								className="border-border bg-card flex items-center gap-3 rounded-xl border px-4 py-3"
								data-testid={`claim-card-${claim.providerId}`}
							>
								<span className="bg-muted flex size-9 shrink-0 items-center justify-center rounded-md">
									{mark ? (
										<CarrierMark
											src={mark}
											alt=""
											className="size-5 object-contain"
										/>
									) : (
										<PlaneTakeoff className="text-primary size-4" aria-hidden />
									)}
								</span>
								<div className="min-w-0 flex-1">
									<p className="truncate text-sm font-semibold">
										{claim.providerName}
									</p>
									<div className="flex flex-wrap items-center gap-1.5">
										<Badge
											variant={
												claim.status === "active"
													? "success"
													: claim.status === "pending"
														? "pending"
														: "secondary"
											}
										>
											{claim.status === "active"
												? "Live"
												: claim.status === "pending"
													? "Under review"
													: claim.status}
										</Badge>
										{editable && claim.profileMissing.length > 0 ? (
											<Badge variant="destructive">Profile incomplete</Badge>
										) : null}
									</div>
								</div>
								{editable ? (
									<Button
										asChild
										size="sm"
										variant="outline"
										className="shrink-0"
									>
										<Link
											href={brandHref(claim.providerId)}
											data-testid={`edit-branding-${claim.providerId}`}
										>
											<Palette className="size-3.5" aria-hidden />
											Edit branding
										</Link>
									</Button>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}

			{company.claims.length > 0 &&
			company.claims.every((claim) => claim.status !== "active") ? (
				<div
					className="border-primary/40 bg-primary/10 rounded-lg border px-4 py-3 text-sm"
					data-testid="claim-review-notice"
				>
					Your carrier claim is with the regulator — we approve every new
					carrier before it goes live. We&apos;ll ping you in the shared Slack
					channel once you&apos;re cleared.
				</div>
			) : null}

			<div className="grid gap-4 sm:grid-cols-3">
				<StatCard
					label="Requests"
					value={stats ? formatCompact(stats.totals.requestCount) : "—"}
					hint={
						stats
							? `${formatCompact(stats.totals.errorCount)} error${stats.totals.errorCount === 1 ? "" : "s"}`
							: undefined
					}
				/>
				<StatCard
					label="Tokens out"
					value={stats ? formatCompact(stats.totals.outputTokens) : "—"}
					hint={
						stats ? `${formatCompact(stats.totals.inputTokens)} in` : undefined
					}
				/>
				<StatCard
					label="Billed traffic"
					value={stats ? formatUsd(stats.totals.cost) : "—"}
				/>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="font-display">Daily traffic</CardTitle>
					<CardDescription>
						Requests and billed traffic across your claimed carriers.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<TrafficChart daily={stats?.daily ?? []} />
				</CardContent>
			</Card>

			<div className="grid gap-4 lg:grid-cols-2">
				<Card>
					<CardHeader className="flex-row items-center justify-between">
						<div>
							<CardTitle className="font-display flex items-center gap-2">
								<Stamp className="text-primary size-4" /> Pending filings
							</CardTitle>
							<CardDescription>
								Tariffs waiting on regulator approval.
							</CardDescription>
						</div>
						<Button asChild variant="ghost" size="sm">
							<Link href="/dashboard/filings">
								All filings <ArrowUpRight className="size-3.5" />
							</Link>
						</Button>
					</CardHeader>
					<CardContent>
						{pendingFilings.length === 0 ? (
							<p className="text-muted-foreground text-sm">
								Nothing in the queue — your tariffs are all cleared.
							</p>
						) : (
							<ul className="space-y-2">
								{pendingFilings.slice(0, 4).map((filing) => (
									<li
										key={filing.id}
										className="border-border flex items-center justify-between rounded-md border px-3 py-2"
									>
										<div className="min-w-0">
											<span className="font-mono text-sm">{filing.name}</span>
											<p className="text-muted-foreground text-xs">
												filed <RelativeDate date={filing.createdAt} />
											</p>
										</div>
										<Badge variant="pending">{filing.label}</Badge>
									</li>
								))}
							</ul>
						)}
					</CardContent>
				</Card>

				<Card>
					<CardHeader>
						<CardTitle className="font-display">Top models</CardTitle>
						<CardDescription>By billed traffic, last 30 days.</CardDescription>
					</CardHeader>
					<CardContent>
						{!stats || stats.byModel.length === 0 ? (
							<p className="text-muted-foreground text-sm">
								No traffic yet — once dispatch routes passengers to your models,
								they land here.
							</p>
						) : (
							<ul className="space-y-2">
								{stats.byModel.slice(0, 4).map((row) => (
									<li
										key={`${row.providerId}/${row.model}`}
										className="flex items-center justify-between text-sm"
									>
										<span className="font-mono">{row.model}</span>
										<span className="text-muted-foreground">
											{formatCompact(row.requestCount)} req ·{" "}
											{formatUsd(row.cost)}
										</span>
									</li>
								))}
							</ul>
						)}
					</CardContent>
				</Card>
			</div>

			<CrewChannelCard companyId={company?.id} email={user?.email ?? ""} />
		</div>
	);
}
