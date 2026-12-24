import { ShieldCheck } from "lucide-react";
import Link from "next/link";

import { ChildSafetyTiers } from "@/components/child-safety-tiers";
import {
	ContentFilterFailedChecks,
	ContentFilterRate,
	ContentFilterShadows,
} from "@/components/content-filter-coverage";
import { ContentFilterSettingsForm } from "@/components/content-filter-settings-form";
import { InternalClassifierCheckExport } from "@/components/internal-classifier-check-export";
import { SignInPrompt } from "@/components/sign-in-prompt";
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
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	getContentFilterFocusOrganizations,
	getContentFilterViolations,
} from "@/lib/admin-content-filter";
import {
	getContentFilterSettings,
	getEuContentFilterSettings,
} from "@/lib/admin-settings";
import { scoredLabel } from "@/lib/content-filter-coverage";
import { contentFilterModelLabel } from "@/lib/content-filter-model";
import {
	MIN_SAMPLED_FOR_RATE,
	type ContentFilterViolationsGroupBy,
	type ContentFilterViolationsSort,
	type ContentFilterViolationsWindow,
} from "@/lib/content-filter-ranking";
import { requireSession } from "@/lib/require-session";

import { formatNumber } from "@llmgateway/shared/number-format";

const WINDOWS: { value: ContentFilterViolationsWindow; label: string }[] = [
	{ value: "24h", label: "24 hours" },
	{ value: "7d", label: "7 days" },
	{ value: "30d", label: "30 days" },
];

const SORTS: { value: ContentFilterViolationsSort; label: string }[] = [
	{ value: "violations", label: "Most violations" },
	{ value: "rate", label: "Highest rate" },
	{ value: "failed", label: "Failed checks" },
	{ value: "shadow", label: "Shadow flags" },
];

const GAPS_HINT =
	"Organizations whose checks failed, or that only a shadow classifier flagged, are under Failed checks and Shadow flags.";

const SORT_DESCRIPTIONS: Record<ContentFilterViolationsSort, string> = {
	violations: `Ranked by violation count. ${GAPS_HINT}`,
	rate: `Ranked by violation rate among organizations with at least ${MIN_SAMPLED_FOR_RATE} scored requests in the window. ${GAPS_HINT}`,
	failed:
		"Only organizations with failed checks: those never scored first, then those without a usable rate, then by failed checks.",
	shadow:
		"Only organizations a shadow classifier flagged: those without a deciding violation first, then by the shadow classifier that flagged most.",
};

const EMPTY_MESSAGES: Record<ContentFilterViolationsSort, string> = {
	violations: "No moderated requests in this window.",
	rate: `No organization has ${MIN_SAMPLED_FOR_RATE} or more scored requests in this window.`,
	failed: "No failed checks recorded in this window.",
	shadow: "No shadow classifier flagged a request in this window.",
};

const GROUP_BYS: { value: ContentFilterViolationsGroupBy; label: string }[] = [
	{ value: "model", label: "By model" },
	{ value: "provider", label: "By provider" },
];

// The org page shares one window param across its charts; map ours onto it.
const ORG_PAGE_WINDOW: Record<ContentFilterViolationsWindow, string> = {
	"24h": "1d",
	"7d": "7d",
	"30d": "30d",
};

function parseWindow(value: string | undefined): ContentFilterViolationsWindow {
	return WINDOWS.some((w) => w.value === value)
		? (value as ContentFilterViolationsWindow)
		: "24h";
}

function parseSort(value: string | undefined): ContentFilterViolationsSort {
	return SORTS.find((sort) => sort.value === value)?.value ?? "violations";
}

function parseGroupBy(
	value: string | undefined,
): ContentFilterViolationsGroupBy {
	return value === "provider" ? "provider" : "model";
}

// The row of the cross-tenant ranking that is drilled into, if any.
interface RankingFocus {
	usedProvider: string;
	usedModel?: string;
}

function pageHref(
	window: ContentFilterViolationsWindow,
	sort: ContentFilterViolationsSort,
	groupBy: ContentFilterViolationsGroupBy,
	focus?: RankingFocus,
): string {
	const params = new URLSearchParams();
	if (window !== "24h") {
		params.set("window", window);
	}
	if (sort !== "violations") {
		params.set("sort", sort);
	}
	if (groupBy !== "model") {
		params.set("groupBy", groupBy);
	}
	if (focus) {
		params.set("focusProvider", focus.usedProvider);
		if (focus.usedModel) {
			params.set("focusModel", focus.usedModel);
		}
	}
	const query = params.toString();
	return query ? `/content-filter?${query}` : "/content-filter";
}

// Switching the grouping or drilling into a row only changes the ranking card,
// so keep the reader on it rather than scrolling back to the organization
// table. Changing the grouping drops any focus: a model row has no meaning in
// the provider ranking, and vice versa.
function rankingHref(
	window: ContentFilterViolationsWindow,
	sort: ContentFilterViolationsSort,
	groupBy: ContentFilterViolationsGroupBy,
	focus?: RankingFocus,
): string {
	return `${pageHref(window, sort, groupBy, focus)}#ranking`;
}

function isFocused(
	focus: RankingFocus | undefined,
	row: RankingFocus,
): boolean {
	return (
		focus?.usedProvider === row.usedProvider &&
		focus?.usedModel === row.usedModel
	);
}

// usedModel is stored as "<provider>/<model>", and the provider already has its
// own column here, so drop the redundant prefix to keep the row scannable.
function shortModelName(usedModel: string, usedProvider: string): string {
	if (!usedModel) {
		return contentFilterModelLabel(usedModel);
	}
	const prefix = `${usedProvider}/`;
	return usedModel.startsWith(prefix)
		? usedModel.slice(prefix.length)
		: usedModel;
}

const usdFormatter = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 0,
});

function formatUsd(value: number): string {
	return value === 0 ? "—" : usdFormatter.format(value);
}

export default async function ContentFilterPage({
	searchParams,
}: {
	searchParams?: Promise<{
		window?: string;
		sort?: string;
		groupBy?: string;
		focusProvider?: string;
		focusModel?: string;
	}>;
}) {
	await requireSession();
	const params = await searchParams;
	const window = parseWindow(params?.window);
	const sort = parseSort(params?.sort);
	const groupBy = parseGroupBy(params?.groupBy);
	// A model focus needs both halves of the rollup key; the provider ranking
	// summarizes every model, so it carries the provider alone.
	const focus: RankingFocus | undefined = params?.focusProvider
		? {
				usedProvider: params.focusProvider,
				usedModel:
					groupBy === "model" ? (params.focusModel ?? undefined) : undefined,
			}
		: undefined;
	const [settings, euSettings, violations, focusedOrganizations] =
		await Promise.all([
			getContentFilterSettings(),
			getEuContentFilterSettings(),
			getContentFilterViolations(window, sort),
			focus
				? getContentFilterFocusOrganizations(
						window,
						focus.usedProvider,
						focus.usedModel,
						sort,
					)
				: null,
		]);

	// requireSession only checks the cookie; the API may still reject it.
	if (settings === null || violations === null) {
		return <SignInPrompt />;
	}

	const focusLabel = focus?.usedModel ?? focus?.usedProvider;
	const focusSort = sort === "violations" ? "rate" : sort;

	// Both groupings come back in the same payload, so switching is a re-render
	// rather than another round trip.
	const ranking =
		groupBy === "provider"
			? violations.providers.map((provider) => ({
					...provider,
					key: provider.usedProvider,
					label: provider.usedProvider,
					focus: { usedProvider: provider.usedProvider } as RankingFocus,
				}))
			: violations.models.map((model) => ({
					...model,
					key: `${model.usedProvider}/${model.usedModel}`,
					label: shortModelName(model.usedModel, model.usedProvider),
					focus: {
						usedProvider: model.usedProvider,
						usedModel: model.usedModel,
					} as RankingFocus,
				}));

	return (
		<div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-3">
					<div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
						<ShieldCheck className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-2xl font-semibold tracking-tight">
							Content Filter
						</h1>
						<p className="text-sm text-muted-foreground">
							Tiered gateway moderation: sampling, enforcement and per-provider
							rollout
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
						<Link href={`/content-filter/scores?window=${window}`}>
							Score distribution
						</Link>
					</Button>
					<Button asChild variant="outline" size="sm">
						<Link href={`/content-filter/errors?window=${window}`}>
							Moderation errors
						</Link>
					</Button>
					<Button asChild variant="outline" size="sm">
						<Link href="/content-filter/flagged-payloads">
							Flagged payloads
						</Link>
					</Button>
					<Button asChild variant="outline" size="sm">
						<Link href="/content-filter/child-safety-review">
							Child-safety review
						</Link>
					</Button>
				</div>
			</header>

			<Card>
				<CardHeader>
					<CardTitle>Settings</CardTitle>
					<CardDescription>
						Requests routed to an enabled provider are sampled through the
						selected moderation classifier. Organizations at trust tier 0–2 use
						the strict thresholds, tier 3–4 the lenient ones; an admin pin on
						the organization overrides the tier. Off for every provider until
						enabled here. When the deciding classifier returns no verdict on a
						request&apos;s text, this filter lets the request through with the
						fallback on Off or Monitor; on Enforce, a shadow classifier&apos;s
						verdict can still block it, and without one it goes through.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<Tabs defaultValue="us">
						<TabsList>
							<TabsTrigger value="us">US</TabsTrigger>
							<TabsTrigger value="eu">EU</TabsTrigger>
						</TabsList>
						{/* Mounted while hidden, so drafts and pending saves survive a tab switch. */}
						<TabsContent
							value="us"
							forceMount
							className="pt-4 data-[state=inactive]:hidden"
						>
							<ContentFilterSettingsForm settings={settings} />
						</TabsContent>
						<TabsContent
							value="eu"
							forceMount
							className="space-y-4 pt-4 data-[state=inactive]:hidden"
						>
							<p className="text-sm text-muted-foreground">
								Applies to the EU endpoint only, separately from the US
								settings. Off until enabled here.
							</p>
							{euSettings ? (
								<ContentFilterSettingsForm settings={euSettings} region="eu" />
							) : (
								<p className="text-sm text-destructive">
									Failed to load the EU settings.
								</p>
							)}
						</TabsContent>
					</Tabs>
				</CardContent>
			</Card>

			<ChildSafetyTiers />

			<Card>
				<CardHeader>
					<CardTitle>Internal classifier checks</CardTitle>
					<CardDescription>
						Every internal classifier verdict, passes included, with the audit
						CSV&apos;s columns and prompt fingerprints, read from request logs.
						Up to 24 hours per export; logs keep them for 30 days.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<InternalClassifierCheckExport />
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
						<div>
							<CardTitle>Violations by organization</CardTitle>
							<CardDescription>
								From the hourly rollup. Sampled counts the checks that returned
								a verdict; violations are the ones over their tier&apos;s
								thresholds, whether or not they were blocked.{" "}
								{SORT_DESCRIPTIONS[sort]}
							</CardDescription>
						</div>
						<div className="flex flex-col gap-2 sm:shrink-0 sm:items-end">
							<div className="flex flex-wrap items-center gap-1">
								{WINDOWS.map((option) => (
									<Button
										key={option.value}
										asChild
										variant={window === option.value ? "default" : "outline"}
										size="sm"
									>
										<Link href={pageHref(option.value, sort, groupBy)}>
											{option.label}
										</Link>
									</Button>
								))}
							</div>
							<div className="flex flex-wrap items-center gap-1">
								{SORTS.map((option) => (
									<Button
										key={option.value}
										asChild
										variant={sort === option.value ? "default" : "outline"}
										size="sm"
									>
										<Link href={pageHref(window, option.value, groupBy)}>
											{option.label}
										</Link>
									</Button>
								))}
							</div>
						</div>
					</div>
				</CardHeader>
				<CardContent>
					<div className="mb-4 flex flex-wrap items-start gap-6 text-sm">
						<div>
							<span className="text-muted-foreground">Sampled</span>
							<p className="text-xl font-semibold tabular-nums">
								{formatNumber(violations.totals.sampledCount)}
							</p>
						</div>
						<div>
							<span className="text-muted-foreground">Violations</span>
							<p className="text-xl font-semibold tabular-nums">
								{formatNumber(violations.totals.violationCount)}
							</p>
						</div>
						<div>
							<span className="text-muted-foreground">Blocked</span>
							<p className="text-xl font-semibold tabular-nums">
								{formatNumber(violations.totals.blockedCount)}
							</p>
						</div>
						<div>
							<span className="text-muted-foreground">Failed checks</span>
							<ContentFilterFailedChecks
								coverage={violations.totals.coverage}
								className="text-xl font-semibold"
							/>
							<p className="text-xs text-muted-foreground tabular-nums">
								{scoredLabel(
									violations.totals.sampledCount,
									violations.totals.coverage,
								)}
							</p>
						</div>
					</div>
					{violations.organizations.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							{EMPTY_MESSAGES[sort]}
						</p>
					) : (
						<div className="overflow-x-auto">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Organization</TableHead>
										<TableHead>Billing email</TableHead>
										<TableHead
											className="text-right"
											title="All-time credit top-ups and manual payments, net of refunds"
										>
											Top-ups (net)
										</TableHead>
										<TableHead
											className="text-right"
											title="All-time DevPass, Chat Plan and Pro subscription payments, net of refunds"
										>
											Subscriptions
										</TableHead>
										<TableHead className="text-right">Sampled</TableHead>
										<TableHead className="text-right">Violations</TableHead>
										<TableHead className="text-right">Rate</TableHead>
										<TableHead className="text-right">Blocked</TableHead>
										<TableHead className="text-right">Failed checks</TableHead>
										<TableHead>Shadow (not in Blocked)</TableHead>
										<TableHead>Top categories</TableHead>
										<TableHead>Top providers</TableHead>
										<TableHead>Top categories by provider</TableHead>
										<TableHead>Top models</TableHead>
										<TableHead>Top mappings</TableHead>
										<TableHead>Top API keys</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{violations.organizations.map((org) => (
										<TableRow key={org.organizationId}>
											<TableCell>
												<Link
													href={`/organizations/${org.organizationId}?window=${ORG_PAGE_WINDOW[window]}#content-filter`}
													className="font-medium hover:underline"
												>
													{org.organizationName ?? org.organizationId}
												</Link>
												{org.plan ? (
													<Badge variant="outline" className="ml-2">
														{org.plan}
													</Badge>
												) : null}
											</TableCell>
											<TableCell className="text-sm">
												{org.billingEmail ?? "—"}
											</TableCell>
											<TableCell className="text-right tabular-nums">
												{formatUsd(org.topUpNet)}
											</TableCell>
											<TableCell className="text-right tabular-nums">
												{formatUsd(org.subscriptionNet)}
											</TableCell>
											<TableCell className="text-right tabular-nums">
												{formatNumber(org.sampledCount)}
											</TableCell>
											<TableCell className="text-right tabular-nums">
												{formatNumber(org.violationCount)}
											</TableCell>
											<TableCell className="text-right">
												<ContentFilterRate figures={org} />
											</TableCell>
											<TableCell className="text-right tabular-nums">
												{formatNumber(org.blockedCount)}
											</TableCell>
											<TableCell className="text-right">
												<ContentFilterFailedChecks
													coverage={org.coverage}
													mainFailure={org.mainFailure}
												/>
											</TableCell>
											<TableCell>
												<ContentFilterShadows shadows={org.shadows} />
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topCategories
													.map((c) => `${c.category} (${c.violationCount})`)
													.join(", ") || "—"}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topProviders.length === 0 ? (
													"—"
												) : (
													<div className="flex flex-col gap-0.5">
														{org.topProviders.map((p) => (
															<span
																key={p.usedProvider}
																className="whitespace-nowrap"
															>
																{p.usedProvider} ({p.violationCount})
															</span>
														))}
													</div>
												)}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topProviders.every(
													(p) => p.topCategories.length === 0,
												) ? (
													"—"
												) : (
													<div className="flex flex-col gap-0.5">
														{org.topProviders
															.filter((p) => p.topCategories.length > 0)
															.map((p) => (
																<span
																	key={p.usedProvider}
																	className="whitespace-nowrap"
																>
																	<span className="font-medium text-foreground">
																		{p.usedProvider}
																	</span>
																	:{" "}
																	{p.topCategories
																		.map(
																			(c) =>
																				`${c.category} (${formatNumber(c.violationCount)})`,
																		)
																		.join(", ")}
																</span>
															))}
													</div>
												)}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topModels.length === 0 ? (
													"—"
												) : (
													<div className="flex flex-col gap-0.5">
														{org.topModels.map((m) => (
															<span
																key={`${m.usedProvider}/${m.usedModel}`}
																className="whitespace-nowrap"
															>
																{shortModelName(m.usedModel, m.usedProvider)} (
																{m.violationCount})
															</span>
														))}
													</div>
												)}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topModels.length === 0 ? (
													"—"
												) : (
													<div className="flex flex-col gap-0.5">
														{org.topModels.map((m) => (
															<span
																key={`${m.usedProvider}/${m.usedModel}`}
																className="whitespace-nowrap"
															>
																{contentFilterModelLabel(m.usedModel)} (
																{formatNumber(m.violationCount)})
															</span>
														))}
													</div>
												)}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{org.topApiKeys.length === 0 ? (
													"—"
												) : (
													<div className="flex flex-col gap-0.5">
														{org.topApiKeys.map((k) => (
															<span
																key={k.apiKeyId}
																className="whitespace-nowrap"
																title={k.apiKeyId}
															>
																{k.description ?? k.apiKeyId} (
																{formatNumber(k.violationCount)})
															</span>
														))}
													</div>
												)}
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</div>
					)}
				</CardContent>
			</Card>

			<Card id="ranking" className="scroll-mt-6">
				<CardHeader>
					<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
						<div>
							<CardTitle>
								{groupBy === "provider"
									? "Violations by provider"
									: "Violations by model"}
							</CardTitle>
							<CardDescription>
								The same window, grouped by what served the request instead of
								the organization that sent it. Counts are cross-tenant, so one{" "}
								{groupBy} can appear here without any single organization
								standing out.
								{sort === "rate"
									? ` Ranked by violation rate among ${groupBy}s with at least ${MIN_SAMPLED_FOR_RATE} scored requests.`
									: groupBy === "model" && sort === "failed"
										? " Models with failed checks come first, those never scored on top; the others follow by violation count."
										: groupBy === "model" && sort === "shadow"
											? " Models a shadow classifier flagged come first; the others follow by violation count."
											: " Ranked by violation count."}{" "}
								A request retried on another model counts once per model. Select
								a {groupBy} to see which organizations drive it.
							</CardDescription>
						</div>
						<div className="flex flex-wrap items-center gap-1">
							{GROUP_BYS.map((option) => (
								<Button
									key={option.value}
									asChild
									variant={groupBy === option.value ? "default" : "outline"}
									size="sm"
								>
									<Link href={rankingHref(window, sort, option.value)}>
										{option.label}
									</Link>
								</Button>
							))}
						</div>
					</div>
				</CardHeader>
				<CardContent>
					{ranking.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No moderated requests in this window.
						</p>
					) : (
						<div className="overflow-x-auto">
							<Table>
								<TableHeader>
									<TableRow>
										{groupBy === "provider" ? (
											<TableHead>Provider</TableHead>
										) : (
											<>
												<TableHead>Model</TableHead>
												<TableHead>Provider</TableHead>
											</>
										)}
										<TableHead className="text-right">Sampled</TableHead>
										<TableHead className="text-right">Violations</TableHead>
										<TableHead className="text-right">Rate</TableHead>
										<TableHead className="text-right">Blocked</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{ranking.map((row) => {
										const selected = isFocused(focus, row.focus);
										// Clicking the selected row again clears the drill-down.
										const href = rankingHref(
											window,
											sort,
											groupBy,
											selected ? undefined : row.focus,
										);
										return (
											<TableRow
												key={row.key}
												data-state={selected ? "selected" : undefined}
											>
												{groupBy === "provider" ? (
													<TableCell className="font-medium">
														<Link href={href} className="hover:underline">
															{row.usedProvider}
														</Link>
													</TableCell>
												) : (
													<>
														<TableCell className="font-medium">
															<Link href={href} className="hover:underline">
																{row.label}
															</Link>
														</TableCell>
														<TableCell className="text-muted-foreground">
															{row.usedProvider}
														</TableCell>
													</>
												)}
												<TableCell className="text-right tabular-nums">
													{formatNumber(row.sampledCount)}
												</TableCell>
												<TableCell className="text-right tabular-nums">
													{formatNumber(row.violationCount)}
												</TableCell>
												<TableCell className="text-right">
													<ContentFilterRate
														figures={row}
														perModelTried={groupBy === "provider"}
													/>
												</TableCell>
												<TableCell className="text-right tabular-nums">
													{formatNumber(row.blockedCount)}
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					)}
					{focus && focusLabel ? (
						<div className="mt-6 border-t pt-4">
							<div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
								<div>
									<p className="text-sm font-medium">
										Organizations on {focusLabel}
									</p>
									<p className="text-sm text-muted-foreground">
										{sort === "failed" || sort === "shadow"
											? SORT_DESCRIPTIONS[sort]
											: `Ranked by violation rate among organizations with at least ${focusedOrganizations?.minSampled ?? 0} scored requests on this ${groupBy}; the others follow, ordered by violations.`}
										{focus.usedModel
											? null
											: " All counts, failed checks included, are per model tried."}
									</p>
								</div>
								<div className="flex flex-wrap items-center gap-1">
									{SORTS.filter((option) => option.value !== "violations").map(
										(option) => {
											const active = option.value === focusSort;
											return (
												<Button
													key={option.value}
													asChild
													variant={active ? "default" : "outline"}
													size="sm"
												>
													<Link
														href={rankingHref(
															window,
															option.value,
															groupBy,
															focus,
														)}
													>
														{option.label}
													</Link>
												</Button>
											);
										},
									)}
									<Button asChild variant="outline" size="sm">
										<Link href={rankingHref(window, sort, groupBy)}>Clear</Link>
									</Button>
								</div>
							</div>
							{!focusedOrganizations ||
							focusedOrganizations.organizations.length === 0 ? (
								<p className="text-sm text-muted-foreground">
									{sort === "failed" || sort === "shadow"
										? EMPTY_MESSAGES[sort]
										: `No moderated requests on this ${groupBy} in this window.`}
								</p>
							) : (
								<div className="overflow-x-auto">
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Organization</TableHead>
												<TableHead className="text-right">Sampled</TableHead>
												<TableHead className="text-right">Violations</TableHead>
												<TableHead className="text-right">Rate</TableHead>
												<TableHead className="text-right">Blocked</TableHead>
												<TableHead className="text-right">
													Failed checks
												</TableHead>
												<TableHead>Shadow (not in Blocked)</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{focusedOrganizations.organizations.map((org) => (
												<TableRow key={org.organizationId}>
													<TableCell>
														<Link
															href={`/organizations/${org.organizationId}?window=${ORG_PAGE_WINDOW[window]}#content-filter`}
															className="font-medium hover:underline"
														>
															{org.organizationName ?? org.organizationId}
														</Link>
														{org.plan ? (
															<Badge variant="outline" className="ml-2">
																{org.plan}
															</Badge>
														) : null}
														{org.belowSampleFloor ? (
															<span className="ml-2 text-xs text-muted-foreground">
																too few scored to rank by rate
															</span>
														) : null}
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{formatNumber(org.sampledCount)}
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{formatNumber(org.violationCount)}
													</TableCell>
													<TableCell className="text-right">
														<ContentFilterRate
															figures={org}
															perModelTried={!focus?.usedModel}
														/>
													</TableCell>
													<TableCell className="text-right tabular-nums">
														{formatNumber(org.blockedCount)}
													</TableCell>
													<TableCell className="text-right">
														<ContentFilterFailedChecks
															coverage={org.coverage}
														/>
													</TableCell>
													<TableCell>
														<ContentFilterShadows
															shadows={org.shadows}
															perModelTried={!focus?.usedModel}
														/>
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</div>
							)}
						</div>
					) : null}
				</CardContent>
			</Card>
		</div>
	);
}
