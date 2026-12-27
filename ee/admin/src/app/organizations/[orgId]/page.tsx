import {
	ArrowLeft,
	Building2,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Droplet,
	ExternalLink,
	FolderOpen,
	Key,
	KeyRound,
	List,
	Link2,
	Lock,
	Receipt,
	ScrollText,
	Settings,
	Shield,
	ShieldBan,
	StickyNote,
	Users,
} from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AccountRiskAlert } from "@/components/account-risk-alert";
import { BlockOrgButton } from "@/components/block-org-button";
import { BloodGatewayOptInField } from "@/components/blood-gateway-controls";
import { ChildSafetyTiers } from "@/components/child-safety-tiers";
import { EnterpriseDealDialog } from "@/components/enterprise-deal-dialog";
import { GiftCreditsDialog } from "@/components/gift-credits-dialog";
import { LogsSection } from "@/components/logs-section";
import { ManualCreditsDialog } from "@/components/manual-credits-dialog";
import { PlanTermBadge } from "@/components/plan-term-badge";
import { RefundPaymentDialog } from "@/components/refund-payment-dialog";
import { SignInPrompt } from "@/components/sign-in-prompt";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { TabsContent, TabsList } from "@/components/ui/tabs";
import { UnblockOrgButton } from "@/components/unblock-org-button";
import { canRefund, canWrite } from "@/lib/admin-role";
import { transactionPaymentMethodLabel } from "@/lib/enterprise-deals";
import { getSessionAdminRole } from "@/lib/get-admin-role";
import { KEY_STATUS_DEFAULT, parseKeyStatus } from "@/lib/key-status";
import {
	buildLogModelOptions,
	buildLogProviderOptions,
} from "@/lib/log-filter-options";
import { requireSession } from "@/lib/require-session";
import { createServerApiClient } from "@/lib/server-api";
import { stripeSearchUrl, stripeTransactionUrl } from "@/lib/stripe-dashboard";

import { ApiKeysTable } from "./api-keys-table";
import { AuditLogsTab } from "./audit-logs-tab";
import { DataStreamsDialog } from "./data-streams-dialog";
import { GuardrailsTab } from "./guardrails-tab";
import { LegalHoldDialog } from "./legal-hold-dialog";
import { LinkedAccountsTab } from "./linked-accounts-tab";
import { ManageOrgDialog } from "./manage-org-dialog";
import { MemberAccessTab } from "./member-access-tab";
import { NotesTab } from "./notes-tab";
import { OrgContentFilterActivity } from "./org-content-filter-activity";
import { OrgCostByModel } from "./org-cost-by-model";
import { OrgCostByModelTimeseries } from "./org-cost-by-model-timeseries";
import { OrgMetricsSection } from "./org-metrics";
import { OrgSettingsTab } from "./org-settings-tab";
import { parseOrganizationTab } from "./organization-tab-values";
import { OrganizationTabs, OrganizationTabTrigger } from "./organization-tabs";
import { ProviderAccessTab } from "./provider-access-tab";
import { ProviderKeysTable } from "./provider-keys-table";
import { ReferralBonusDialog } from "./referral-bonus-dialog";
import { SsoTab } from "./sso-tab";

const currencyFormatter = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 4,
});

const creditsFormatter = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 2,
});

function parsePage(value: string | undefined) {
	const parsed = parseInt(value ?? "1", 10);
	return Number.isNaN(parsed) ? 1 : Math.max(1, parsed);
}

function formatDate(dateString: string) {
	return new Date(dateString).toLocaleDateString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
}

function getPlanBadgeVariant(plan: string) {
	switch (plan) {
		case "enterprise":
			return "default";
		case "pro":
			return "secondary";
		default:
			return "outline";
	}
}

function getDevPlanBadgeVariant(devPlan: string) {
	switch (devPlan) {
		case "max":
			return "default";
		case "pro":
			return "secondary";
		case "lite":
			return "outline";
		default:
			return "outline";
	}
}

function getTransactionTypeBadgeVariant(type: string) {
	if (type.includes("cancel") || type.includes("refund")) {
		return "destructive";
	}
	if (
		type.includes("start") ||
		type.includes("topup") ||
		type.includes("gift") ||
		type.includes("manual_payment") ||
		type === "enterprise_license_fee"
	) {
		return "default";
	}
	if (type.includes("upgrade")) {
		return "secondary";
	}
	return "outline";
}

function formatTransactionType(type: string) {
	return type.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Transactions pagination link. It carries the other tabs' state so paging one
 * list does not silently reset the API-key page or its status filter.
 */
function buildTransactionsHref(
	orgId: string,
	txPage: number,
	akPage: number,
	akStatus: string,
	pkStatus: string,
) {
	const params = new URLSearchParams({
		tab: "transactions",
		txPage: String(txPage),
		akPage: String(akPage),
	});
	if (akStatus !== KEY_STATUS_DEFAULT) {
		params.set("akStatus", akStatus);
	}
	if (pkStatus !== KEY_STATUS_DEFAULT) {
		params.set("pkStatus", pkStatus);
	}
	return `/organizations/${orgId}?${params.toString()}`;
}

export default async function OrganizationPage({
	params,
	searchParams,
}: {
	params: Promise<{ orgId: string }>;
	searchParams?: Promise<{
		txPage?: string;
		akPage?: string;
		akStatus?: string;
		pkStatus?: string;
		alPage?: string;
		alAction?: string;
		alResource?: string;
		tab?: string;
	}>;
}) {
	await requireSession();

	const { orgId } = await params;
	const searchParamsData = await searchParams;
	const txPage = parsePage(searchParamsData?.txPage);
	const akPage = parsePage(searchParamsData?.akPage);
	const akStatus = parseKeyStatus(searchParamsData?.akStatus);
	const pkStatus = parseKeyStatus(searchParamsData?.pkStatus);
	const alPage = parsePage(searchParamsData?.alPage);
	const alAction = searchParamsData?.alAction ?? "";
	const alResource = searchParamsData?.alResource ?? "";
	const activeTab = parseOrganizationTab(searchParamsData?.tab);
	const txLimit = 25;
	const txOffset = (txPage - 1) * txLimit;
	const akLimit = 25;
	const akOffset = (akPage - 1) * akLimit;
	const alLimit = 25;
	const alOffset = (alPage - 1) * alLimit;

	const role = await getSessionAdminRole();
	const isAdmin = canWrite(role);
	const mayRefund = canRefund(role);

	const $api = await createServerApiClient();
	const paymentMethodsRequest =
		activeTab === "settings"
			? $api.GET("/admin/organizations/{orgId}/payment-methods", {
					params: { path: { orgId } },
				})
			: Promise.resolve(null);
	const [
		transactionsRes,
		projectsRes,
		apiKeysRes,
		providerKeysRes,
		membersRes,
		auditLogsRes,
		orgMetricsRes,
		settingsRes,
		paymentMethodsRes,
		guardrailsRes,
		ssoRes,
		linkedAccountsRes,
	] = await Promise.all([
		$api.GET("/admin/organizations/{orgId}/transactions", {
			params: {
				path: { orgId },
				query: { limit: txLimit, offset: txOffset },
			},
		}),
		$api.GET("/admin/organizations/{orgId}/projects", {
			params: { path: { orgId } },
		}),
		$api.GET("/admin/organizations/{orgId}/api-keys", {
			params: {
				path: { orgId },
				query: { limit: akLimit, offset: akOffset, status: akStatus },
			},
		}),
		$api.GET("/admin/organizations/{orgId}/provider-keys", {
			params: { path: { orgId }, query: { status: pkStatus } },
		}),
		$api.GET("/admin/organizations/{orgId}/members", {
			params: { path: { orgId } },
		}),
		$api.GET("/admin/organizations/{orgId}/audit-logs", {
			params: {
				path: { orgId },
				query: {
					limit: alLimit,
					offset: alOffset,
					action: alAction || undefined,
					resourceType: alResource || undefined,
				},
			},
		}),
		$api.GET("/admin/organizations/{orgId}", {
			params: { path: { orgId }, query: {} },
		}),
		$api.GET("/admin/organizations/{orgId}/settings", {
			params: { path: { orgId } },
		}),
		paymentMethodsRequest,
		activeTab === "guardrails"
			? $api.GET("/admin/organizations/{orgId}/guardrails", {
					params: { path: { orgId } },
				})
			: Promise.resolve(null),
		activeTab === "sso"
			? $api.GET("/admin/organizations/{orgId}/sso", {
					params: { path: { orgId } },
				})
			: Promise.resolve(null),
		activeTab === "linked-accounts"
			? $api.GET("/admin/organizations/{orgId}/linked-accounts", {
					params: { path: { orgId } },
				})
			: Promise.resolve(null),
	]);
	const transactionsData = transactionsRes.data;
	const trustTier = orgMetricsRes.data?.trustTier;
	const contentFilterTier = orgMetricsRes.data?.contentFilterTier;
	const allTimeTopUpsGross = orgMetricsRes.data?.allTimeTopUpsGross;
	const allTimeTopUpsNet = orgMetricsRes.data?.allTimeTopUpsNet;
	const allTimeGiftedCredits = orgMetricsRes.data?.allTimeGiftedCredits;
	const projectsData = projectsRes.data;
	const apiKeysData = apiKeysRes.data;
	const providerKeysData = providerKeysRes.data;
	const membersData = membersRes.data;
	const auditLogsData = auditLogsRes.data;
	const settingsData = settingsRes.data;
	const paymentMethodsData = paymentMethodsRes?.data;
	const guardrailsData = guardrailsRes?.data;
	const ssoData = ssoRes?.data;
	const linkedAccountsData = linkedAccountsRes?.data;

	if (transactionsRes.response.status === 401) {
		return <SignInPrompt />;
	}

	if (!transactionsData) {
		notFound();
	}

	const org = transactionsData.organization;
	const onLegalHold =
		!!org.legalHoldUntil && new Date(org.legalHoldUntil) > new Date();
	const actionsContentId = `organization-actions-${orgId}`;
	const transactions = transactionsData.transactions;
	const txTotal = transactionsData.total;
	const txTotalPages = Math.ceil(txTotal / txLimit);

	const emptyKeyCounts = { all: 0, active: 0, inactive: 0, deleted: 0 };
	const projects = projectsData?.projects ?? [];
	const apiKeys = apiKeysData?.apiKeys ?? [];
	const akTotal = apiKeysData?.total ?? 0;
	const akCounts = apiKeysData?.counts ?? emptyKeyCounts;
	const akTotalPages = Math.ceil(akTotal / akLimit);
	const providerKeys = providerKeysData?.providerKeys ?? [];
	const pkCounts = providerKeysData?.counts ?? emptyKeyCounts;
	const membersTotal = membersData?.total ?? 0;
	const members = membersData?.members ?? [];
	// Members whose abuse-IP flag restricts this organization. A flagged org
	// whose member was cleared some other way still offers every member.
	const flaggedMembers = members.filter(
		(member) => member.user.risk.status === "flagged",
	);
	const riskReviewMembers =
		flaggedMembers.length || !org.riskFlagged ? flaggedMembers : members;
	const seatOptions = members
		.map((member) => ({ email: member.user.email, name: member.user.name }))
		.toSorted((a, b) => a.email.localeCompare(b.email));

	return (
		<div className="mx-auto flex w-full max-w-[1920px] flex-col gap-6 px-4 py-8 md:px-8">
			<div className="flex items-center gap-2">
				<Button variant="ghost" size="sm" asChild>
					<Link href="/organizations">
						<ArrowLeft className="h-4 w-4" />
						Back
					</Link>
				</Button>
			</div>

			<header className="rounded-2xl border border-border/60 bg-card/50 p-5 shadow-sm">
				<Collapsible>
					<div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
						<div className="min-w-0">
							<div className="flex items-center gap-3">
								<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
									<Building2 className="h-5 w-5" />
								</div>
								<div className="min-w-0">
									<h1 className="truncate text-2xl font-semibold tracking-tight">
										{org.name}
									</h1>
									<p className="truncate font-mono text-xs text-muted-foreground">
										{org.id}
									</p>
								</div>
							</div>
							<div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
								<span>{org.billingEmail}</span>
								<a
									href={stripeSearchUrl(org.billingEmail)}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1 text-blue-600 hover:underline"
									title={`Search Stripe for ${org.billingEmail}`}
								>
									<ExternalLink className="h-3 w-3" />
									Stripe
								</a>
								<span>Created {formatDate(org.createdAt)}</span>
							</div>
						</div>
						<div className="flex shrink-0 items-center gap-2">
							{isAdmin ? (
								<ManageOrgDialog
									orgId={orgId}
									orgName={org.name}
									plan={org.plan}
									seats={org.seats ?? null}
									apiKeyLimit={org.apiKeyLimit ?? null}
									projectLimit={org.projectLimit ?? null}
									trustTierOverride={
										trustTier
											? trustTier.overridden
												? trustTier.tier
												: null
											: undefined
									}
									contentFilterTierOverride={
										settingsData?.organization.contentFilterTierOverride
									}
									contentFilterLogOnly={
										settingsData?.organization.contentFilterLogOnly
									}
									contentFilterExempt={
										settingsData?.organization.contentFilterExempt
									}
									planExpiresAt={org.planExpiresAt ?? null}
									planStartedAt={org.planStartedAt ?? null}
									isTrialActive={org.isTrialActive ?? false}
									trialStartDate={org.trialStartDate ?? null}
									trialEndDate={org.trialEndDate ?? null}
									enterpriseFeatures={org.enterpriseFeatures ?? null}
									primaryTrigger
								/>
							) : null}
							<CollapsibleTrigger
								aria-controls={actionsContentId}
								className={buttonVariants({
									variant: "outline",
									size: "sm",
									className: "group gap-2",
								})}
							>
								More actions
								<ChevronDown className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" />
							</CollapsibleTrigger>
						</div>
					</div>

					{riskReviewMembers.length ? (
						<div className="mt-4 grid gap-2 lg:grid-cols-2">
							{riskReviewMembers.map((member) => (
								<AccountRiskAlert
									key={member.id}
									userId={member.user.id}
									email={member.user.email}
									risk={member.user.risk}
									title={
										org.riskFlagged
											? "Restricted — flagged as high risk"
											: "Member flagged as high risk"
									}
									canApprove={isAdmin}
								>
									<p className="mt-1 text-xs text-muted-foreground">
										{org.riskFlagged
											? "No inference or credit purchases until the account is approved."
											: "This shared organization is not restricted; the member's own organizations are."}
									</p>
								</AccountRiskAlert>
							))}
						</div>
					) : null}

					<div className="mt-5 grid overflow-hidden rounded-xl border border-border/60 bg-background/70 sm:grid-cols-2 xl:grid-cols-4">
						<div className="border-b border-border/60 p-4 sm:border-r xl:border-b-0">
							<p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
								Plan
							</p>
							<div className="mt-2 flex flex-wrap items-center gap-2">
								<Badge variant={getPlanBadgeVariant(org.plan)}>
									{org.plan}
								</Badge>
								{org.devPlan !== "none" ? (
									<Badge variant={getDevPlanBadgeVariant(org.devPlan)}>
										Dev: {org.devPlan}
									</Badge>
								) : null}
								<PlanTermBadge
									planExpiresAt={org.planExpiresAt}
									planStartedAt={org.planStartedAt}
									isTrialActive={org.isTrialActive}
									trialStartDate={org.trialStartDate}
									trialEndDate={org.trialEndDate}
								/>
							</div>
						</div>
						<div className="border-b border-border/60 p-4 xl:border-b-0 xl:border-r">
							<p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
								Account
							</p>
							<div className="mt-2 flex flex-wrap items-center gap-2">
								<Badge
									variant={org.status === "active" ? "secondary" : "outline"}
								>
									{org.status ?? "active"}
								</Badge>
								{org.riskFlagged ? (
									<Link href="/flagged-accounts">
										<Badge variant="destructive">High risk — review</Badge>
									</Link>
								) : null}
								{org.bloodGatewayEnabled ? (
									<Badge variant="outline" asChild>
										<Link href="/blood-gateway">
											<Droplet />
											Blood gateway
										</Link>
									</Badge>
								) : null}
								{onLegalHold && org.legalHoldUntil ? (
									<Badge variant="destructive">
										Legal hold until {formatDate(org.legalHoldUntil)}
									</Badge>
								) : null}
							</div>
						</div>
						<div className="flex gap-6 border-b border-border/60 p-4 sm:border-r sm:border-b-0">
							<div>
								<p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
									Credits
								</p>
								<p className="mt-1.5 text-xl font-semibold tabular-nums">
									{creditsFormatter.format(parseFloat(org.credits))}
								</p>
								{allTimeGiftedCredits !== undefined ? (
									<p className="mt-1 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
										{creditsFormatter.format(parseFloat(allTimeGiftedCredits))}{" "}
										gifted
									</p>
								) : null}
							</div>
							<div title="All-time completed Stripe top-ups (incl. fees) and manual payments. Net subtracts their refunds.">
								<p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
									Net top-ups
								</p>
								<p className="mt-1.5 text-xl font-semibold tabular-nums">
									{allTimeTopUpsNet !== undefined
										? creditsFormatter.format(parseFloat(allTimeTopUpsNet))
										: "—"}
								</p>
								{allTimeTopUpsGross !== undefined ? (
									<p className="mt-1 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
										{creditsFormatter.format(parseFloat(allTimeTopUpsGross))}{" "}
										gross
									</p>
								) : null}
							</div>
						</div>
						<div className="p-4">
							<p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
								Trust policy
							</p>
							<p className="mt-1.5 text-sm font-medium">
								{!trustTier
									? "Default"
									: trustTier.exempt === "none"
										? `Tier ${trustTier.tier}${trustTier.overridden ? " · manual" : ""}`
										: trustTier.exempt === "enterprise"
											? "Enterprise exemption"
											: trustTier.exempt === "dev"
												? "Dev plan limits"
												: "Chat plan limits"}
							</p>
							<p className="mt-1 text-xs text-muted-foreground">
								<Link
									href="#content-filter"
									className="underline-offset-2 hover:underline"
								>
									Content filter:{" "}
									{!contentFilterTier
										? "default"
										: `tier ${contentFilterTier.tier} · ${contentFilterTier.level}${contentFilterTier.overridden ? " · manual" : ""}${contentFilterTier.exempt ? " · enterprise" : ""}${contentFilterTier.logOnly ? " · log only" : ""}`}
								</Link>
							</p>
						</div>
					</div>

					<div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
						{org.seats !== null && org.seats !== undefined ? (
							<span>
								Seats{" "}
								<strong className="font-medium text-foreground">
									{org.seats}
								</strong>
							</span>
						) : null}
						{org.apiKeyLimit !== null && org.apiKeyLimit !== undefined ? (
							<span>
								API keys{" "}
								<strong className="font-medium text-foreground">
									{org.apiKeyLimit}
								</strong>
							</span>
						) : null}
						{org.projectLimit !== null && org.projectLimit !== undefined ? (
							<span>
								Projects{" "}
								<strong className="font-medium text-foreground">
									{org.projectLimit}
								</strong>
							</span>
						) : null}
						{trustTier?.exempt === "none" ? (
							<>
								<span>{trustTier.rpmMultiplier}× RPM</span>
								<span>
									{creditsFormatter.format(trustTier.dailyCapUsd)}/day
								</span>
								<span>
									{creditsFormatter.format(trustTier.monthlyCapUsd)}/month
								</span>
								<span>
									{creditsFormatter.format(trustTier.topUpDailyCapUsd)}/24h
									top-ups
								</span>
								<span>
									{trustTier.overridden
										? "Override active"
										: `${trustTier.accountAgeDays}d age · ${creditsFormatter.format(trustTier.qualifyingSpendUsd)} net usage`}
								</span>
							</>
						) : null}
					</div>

					<CollapsibleContent id={actionsContentId}>
						<div className="mt-4 grid gap-3 rounded-xl border border-border/60 bg-background p-4 md:grid-cols-2 xl:grid-cols-4">
							{isAdmin ? (
								<div>
									<p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
										Credits
									</p>
									<div className="flex flex-wrap gap-2">
										<GiftCreditsDialog orgId={orgId} orgName={org.name} />
										<ManualCreditsDialog orgId={orgId} orgName={org.name} />
									</div>
								</div>
							) : null}
							{isAdmin ? (
								<div>
									<p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
										Commercial
									</p>
									<div className="flex flex-wrap gap-2">
										<EnterpriseDealDialog orgId={orgId} orgName={org.name} />
										<ReferralBonusDialog
											orgId={orgId}
											orgName={org.name}
											enabled={org.referralBonusEnabled ?? false}
											percent={org.referralBonusPercent ?? 50}
											unlocked={org.referralUnlocked ?? false}
										/>
										<DataStreamsDialog
											orgId={orgId}
											orgName={org.name}
											dataStreamsEnabled={org.dataStreamsEnabled ?? false}
											requestLogExportEnabled={
												org.requestLogExportEnabled ?? false
											}
										/>
										<BloodGatewayOptInField
											orgId={orgId}
											enabled={org.bloodGatewayEnabled ?? false}
										/>
									</div>
								</div>
							) : null}
							<div>
								<p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
									Controls
								</p>
								<div className="flex flex-wrap gap-2">
									<Button variant="outline" size="sm" asChild>
										<Link href={`/organizations/${orgId}/discounts`}>
											Discounts
										</Link>
									</Button>
									<Button variant="outline" size="sm" asChild>
										<Link href={`/organizations/${orgId}/rate-limits`}>
											Rate limits
										</Link>
									</Button>
									{org.kind === "devpass" ? (
										<Button variant="outline" size="sm" asChild>
											<Link href={`/devpass/${orgId}`}>Open in DevPass</Link>
										</Button>
									) : null}
								</div>
							</div>
							{isAdmin ? (
								<div>
									<p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-destructive">
										Account safety
									</p>
									<div className="flex flex-wrap gap-2">
										{(org.status ?? "active") === "active" ? (
											<BlockOrgButton
												orgId={orgId}
												orgName={org.name}
												variant="full"
												credits={org.credits}
											/>
										) : (
											<UnblockOrgButton
												orgId={orgId}
												orgName={org.name}
												variant="full"
											/>
										)}
										<LegalHoldDialog
											orgId={orgId}
											orgName={org.name}
											legalHoldUntil={
												onLegalHold ? (org.legalHoldUntil ?? null) : null
											}
										/>
									</div>
								</div>
							) : null}
						</div>
					</CollapsibleContent>
				</Collapsible>
			</header>

			<OrgMetricsSection orgId={orgId} />

			<OrgCostByModel orgId={orgId} />

			<OrgCostByModelTimeseries orgId={orgId} />

			<OrgContentFilterActivity orgId={orgId} />

			{/* The stats route serves full-access admins only. */}
			{isAdmin ? <ChildSafetyTiers orgId={orgId} /> : null}

			{projects.length > 0 && (
				<section className="space-y-4">
					<div className="flex items-center gap-2">
						<FolderOpen className="h-5 w-5 text-muted-foreground" />
						<h2 className="text-lg font-semibold">Projects</h2>
						<span className="text-sm text-muted-foreground">
							({projects.length})
						</span>
					</div>
					<div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
						{projects.map((project) => (
							<Link
								key={project.id}
								href={`/organizations/${orgId}/projects/${project.id}`}
								className="rounded-lg border border-border/60 bg-card p-4 transition-colors hover:border-border hover:bg-accent/50"
							>
								<div className="flex items-start justify-between gap-2">
									<div>
										<p className="font-medium">{project.name}</p>
										<p className="text-xs text-muted-foreground">
											{project.id}
										</p>
									</div>
									<Badge
										variant={
											project.status === "active" ? "secondary" : "outline"
										}
									>
										{project.status ?? "active"}
									</Badge>
								</div>
								<div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
									<Badge variant="outline">{project.mode}</Badge>
									{project.cachingEnabled && (
										<Badge variant="outline">cached</Badge>
									)}
									<span>{formatDate(project.createdAt)}</span>
								</div>
							</Link>
						))}
					</div>
				</section>
			)}

			<OrganizationTabs defaultValue={activeTab}>
				<TabsList className="w-full justify-start overflow-x-auto sm:w-auto">
					<OrganizationTabTrigger value="transactions">
						<Receipt className="mr-1.5 h-4 w-4" />
						Transactions ({txTotal})
					</OrganizationTabTrigger>
					<OrganizationTabTrigger
						value="api-keys"
						title="Active / total API keys"
					>
						<Key className="mr-1.5 h-4 w-4" />
						API Keys ({akCounts.active}/{akCounts.all})
					</OrganizationTabTrigger>
					<OrganizationTabTrigger
						value="provider-keys"
						title="Active / total provider keys"
					>
						<KeyRound className="mr-1.5 h-4 w-4" />
						Provider Keys ({pkCounts.active}/{pkCounts.all})
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="members">
						<Users className="mr-1.5 h-4 w-4" />
						Members ({membersTotal})
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="linked-accounts">
						<Link2 className="mr-1.5 h-4 w-4" />
						Linked Accounts
					</OrganizationTabTrigger>
					{isAdmin ? (
						<OrganizationTabTrigger value="notes">
							<StickyNote className="mr-1.5 h-4 w-4" />
							Notes
						</OrganizationTabTrigger>
					) : null}
					<OrganizationTabTrigger value="logs">
						<List className="mr-1.5 h-4 w-4" />
						Request Logs
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="audit-logs">
						<ScrollText className="mr-1.5 h-4 w-4" />
						Audit Logs ({auditLogsData?.total ?? 0})
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="settings">
						<Settings className="mr-1.5 h-4 w-4" />
						Settings
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="guardrails">
						<Shield className="mr-1.5 h-4 w-4" />
						Guardrails
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="provider-access">
						<ShieldBan className="mr-1.5 h-4 w-4" />
						Provider Access
					</OrganizationTabTrigger>
					<OrganizationTabTrigger value="sso">
						<Lock className="mr-1.5 h-4 w-4" />
						SSO
					</OrganizationTabTrigger>
				</TabsList>

				<TabsContent value="transactions">
					<div className="space-y-4">
						<div className="overflow-x-auto rounded-lg border border-border/60 bg-card">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Date</TableHead>
										<TableHead>Type</TableHead>
										<TableHead>Amount</TableHead>
										<TableHead>Credits</TableHead>
										<TableHead>Status</TableHead>
										<TableHead>Reference</TableHead>
										<TableHead>Description</TableHead>
										<TableHead>Stripe</TableHead>
										<TableHead className="text-right">Actions</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{transactions.length === 0 ? (
										<TableRow>
											<TableCell
												colSpan={9}
												className="h-24 text-center text-muted-foreground"
											>
												No transactions found
											</TableCell>
										</TableRow>
									) : (
										transactions.map((transaction) => {
											const stripeUrl = stripeTransactionUrl(transaction);
											return (
												<TableRow key={transaction.id}>
													<TableCell className="text-muted-foreground">
														{formatDate(transaction.createdAt)}
													</TableCell>
													<TableCell>
														<Badge
															variant={getTransactionTypeBadgeVariant(
																transaction.type,
															)}
														>
															{formatTransactionType(transaction.type)}
														</Badge>
													</TableCell>
													<TableCell className="tabular-nums">
														{transaction.amount
															? currencyFormatter.format(
																	parseFloat(transaction.amount),
																)
															: "—"}
													</TableCell>
													<TableCell className="tabular-nums">
														{transaction.creditAmount
															? creditsFormatter.format(
																	parseFloat(transaction.creditAmount),
																)
															: "—"}
													</TableCell>
													<TableCell>
														<Badge
															variant={
																transaction.status === "completed"
																	? "secondary"
																	: transaction.status === "failed"
																		? "destructive"
																		: "outline"
															}
														>
															{transaction.status}
														</Badge>
													</TableCell>
													<TableCell className="max-w-[180px] text-xs text-muted-foreground">
														<div className="truncate font-mono">
															{transaction.externalReference ?? "—"}
														</div>
														{transaction.paymentMethod ? (
															<div className="truncate">
																{transactionPaymentMethodLabel(
																	transaction.paymentMethod,
																)}
															</div>
														) : null}
													</TableCell>
													<TableCell className="max-w-[200px] truncate text-muted-foreground">
														{transaction.description ?? "—"}
													</TableCell>
													<TableCell>
														{stripeUrl ? (
															<a
																href={stripeUrl}
																target="_blank"
																rel="noopener noreferrer"
																className="inline-flex items-center gap-1 text-blue-600 hover:underline"
															>
																<ExternalLink className="h-3 w-3" />
																View
															</a>
														) : (
															<span className="text-muted-foreground">—</span>
														)}
													</TableCell>
													<TableCell className="text-right">
														{transaction.refundability && (
															<div className="flex items-center justify-end gap-2">
																{parseFloat(
																	transaction.refundability.refundedAmount,
																) > 0 && (
																	<Badge variant="outline">
																		refunded{" "}
																		{creditsFormatter.format(
																			parseFloat(
																				transaction.refundability
																					.refundedAmount,
																			),
																		)}
																	</Badge>
																)}
																{mayRefund ? (
																	<RefundPaymentDialog
																		orgId={orgId}
																		transactionId={transaction.id}
																		transactionLabel={formatTransactionType(
																			transaction.type,
																		)}
																		amount={transaction.amount ?? "0"}
																		refundedAmount={
																			transaction.refundability.refundedAmount
																		}
																		refundableAmount={
																			transaction.refundability.refundableAmount
																		}
																		refundable={
																			transaction.refundability.refundable
																		}
																		refundIneligibleReason={
																			transaction.refundability.reason
																		}
																	/>
																) : null}
															</div>
														)}
														{isAdmin &&
														transaction.type === "enterprise_license_fee" ? (
															<EnterpriseDealDialog
																orgId={orgId}
																orgName={org.name}
																deal={transaction}
															/>
														) : null}
													</TableCell>
												</TableRow>
											);
										})
									)}
								</TableBody>
							</Table>
						</div>

						{txTotalPages > 1 && (
							<div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
								<p className="text-sm text-muted-foreground">
									Showing {txOffset + 1} to{" "}
									{Math.min(txOffset + txLimit, txTotal)} of {txTotal}
								</p>
								<div className="flex items-center gap-2">
									<Button
										variant="outline"
										size="sm"
										asChild
										disabled={txPage <= 1}
									>
										<Link
											href={buildTransactionsHref(
												orgId,
												txPage - 1,
												akPage,
												akStatus,
												pkStatus,
											)}
											className={
												txPage <= 1 ? "pointer-events-none opacity-50" : ""
											}
										>
											<ChevronLeft className="h-4 w-4" />
											Previous
										</Link>
									</Button>
									<span className="text-sm text-muted-foreground">
										Page {txPage} of {txTotalPages}
									</span>
									<Button
										variant="outline"
										size="sm"
										asChild
										disabled={txPage >= txTotalPages}
									>
										<Link
											href={buildTransactionsHref(
												orgId,
												txPage + 1,
												akPage,
												akStatus,
												pkStatus,
											)}
											className={
												txPage >= txTotalPages
													? "pointer-events-none opacity-50"
													: ""
											}
										>
											Next
											<ChevronRight className="h-4 w-4" />
										</Link>
									</Button>
								</div>
							</div>
						)}
					</div>
				</TabsContent>

				<TabsContent value="api-keys">
					<ApiKeysTable
						apiKeys={apiKeys}
						orgId={orgId}
						txPage={txPage}
						akPage={akPage}
						akOffset={akOffset}
						akLimit={akLimit}
						akTotal={akTotal}
						akTotalPages={akTotalPages}
						akStatus={akStatus}
						counts={akCounts}
					/>
				</TabsContent>

				<TabsContent value="provider-keys">
					<ProviderKeysTable
						providerKeys={providerKeys}
						pkStatus={pkStatus}
						counts={pkCounts}
					/>
				</TabsContent>

				<TabsContent value="members">
					{membersData ? (
						<MemberAccessTab
							data={membersData}
							organizationName={org.name}
							plan={org.plan}
						/>
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load members and teams
						</p>
					)}
				</TabsContent>

				<TabsContent value="linked-accounts">
					{linkedAccountsData ? (
						<LinkedAccountsTab data={linkedAccountsData} />
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load linked accounts
						</p>
					)}
				</TabsContent>

				{isAdmin ? (
					<TabsContent value="notes">
						<NotesTab orgId={orgId} orgName={org.name} />
					</TabsContent>
				) : null}

				<TabsContent value="logs">
					<LogsSection
						orgId={orgId}
						providerOptions={buildLogProviderOptions()}
						modelOptions={buildLogModelOptions()}
						seatOptions={seatOptions}
						projectOptions={projects.map((p) => ({
							id: p.id,
							name: p.name,
						}))}
						title="Requests across all projects"
					/>
				</TabsContent>

				<TabsContent value="audit-logs">
					{auditLogsData ? (
						<AuditLogsTab
							data={auditLogsData}
							orgId={orgId}
							page={alPage}
							limit={alLimit}
							action={alAction}
							resourceType={alResource}
						/>
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load audit logs
						</p>
					)}
				</TabsContent>

				<TabsContent value="settings">
					{settingsData ? (
						<OrgSettingsTab
							orgId={orgId}
							settings={settingsData}
							paymentMethods={paymentMethodsData?.paymentMethods ?? null}
							devPlanCardFingerprints={
								paymentMethodsData?.devPlanCardFingerprints ?? []
							}
							paymentMethodsLoadError={!paymentMethodsData}
						/>
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load organization settings
						</p>
					)}
				</TabsContent>

				<TabsContent value="guardrails">
					{guardrailsData ? (
						<GuardrailsTab data={guardrailsData} />
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load guardrails
						</p>
					)}
				</TabsContent>

				<TabsContent value="provider-access">
					<ProviderAccessTab orgId={orgId} />
				</TabsContent>

				<TabsContent value="sso">
					{ssoData ? (
						<SsoTab data={ssoData} />
					) : (
						<p className="py-8 text-center text-sm text-muted-foreground">
							Failed to load SSO settings
						</p>
					)}
				</TabsContent>
			</OrganizationTabs>
		</div>
	);
}
