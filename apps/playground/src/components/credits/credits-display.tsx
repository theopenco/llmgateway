"use client";

import { useQuery } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { ChevronRight, CreditCard, Sparkles, TrendingUp } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useState } from "react";

import { useChatPlanStatus } from "@/hooks/useChatPlanStatus";
import { useCreditChanges } from "@/hooks/useRefreshCredits";
import { useApi } from "@/lib/fetch-client";
import { formatCredits } from "@/lib/format-credits";

import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

import type { Organization } from "@/lib/types";

// Balances also refresh after each generation (useRefreshCredits) and on
// every window focus, for usage from another tab or device.
const BALANCE_STALE_MS = 30_000;

// Every studio sidebar renders this component, so a static import here would
// put the Stripe top-up dialog and @stripe/react-stripe-js back into each
// page's initial bundle — exactly what the page clients' own lazy dialogs
// avoid. It renders nothing until opened, so there is no SSR output to lose.
const TopUpCreditsDialog = dynamic(
	() => import("./top-up-credits-dialog").then((m) => m.TopUpCreditsDialog),
	{ ssr: false },
);

interface CreditsDisplayProps {
	organization: Organization | null;
	isLoading?: boolean;
	// True when showing the dedicated chat-plan ("Chat plan") context rather than a
	// real dashboard org. The chat plan and its upgrade nudge only apply here.
	isChatPlanOrg?: boolean;
}

export function CreditsDisplay({
	organization,
	isLoading,
	isChatPlanOrg = false,
}: CreditsDisplayProps) {
	const api = useApi();
	const [showTopUp, setShowTopUp] = useState(false);
	// Mounted on first open and kept mounted after, so the chunk is never
	// fetched for sidebars whose dialog is never opened, while closing keeps
	// Radix's exit animation and the dialog's state.
	const [topUpMounted, setTopUpMounted] = useState(false);
	const showsBalance = isChatPlanOrg || isOrganizationAdmin(organization?.role);
	const planQuery = useChatPlanStatus(isChatPlanOrg);
	const plan = planQuery.data;
	const hasActivePlan = isChatPlanOrg && plan && plan.chatPlan !== "none";
	// The organization prop can come from the server render, which never
	// updates, so the balance is read from the client's copy when it has one.
	const orgsQuery = useQuery({
		...api.queryOptions("get", "/orgs", {
			params: { query: { includeChat: "true" } },
		}),
		enabled: Boolean(organization) && showsBalance,
		retryOnMount: false,
		staleTime: BALANCE_STALE_MS,
		refetchOnWindowFocus: "always",
	});
	const currentOrg = orgsQuery.data
		? orgsQuery.data.organizations.find((org) => org.id === organization?.id)
		: organization;
	const credits = currentOrg?.credits ?? organization?.credits;
	const balanceOrgId = isChatPlanOrg ? plan?.organizationId : currentOrg?.id;
	useCreditChanges(
		showsBalance ? balanceOrgId : null,
		isChatPlanOrg ? plan?.organizationUpdatedAt : currentOrg?.updatedAt,
		isChatPlanOrg ? "/chat-plans/status" : "/orgs",
	);

	if (!showsBalance) {
		return null;
	}

	if (isLoading || (isChatPlanOrg && !plan)) {
		return (
			<div className="px-2 py-1.5">
				<div className="w-full flex items-center justify-between p-2 rounded-md">
					<div className="flex items-center gap-2">
						<CreditCard className="h-4 w-4 text-muted-foreground" />
						<div className="flex flex-col">
							<span className="text-sm font-medium">Credits</span>
							<span className="text-xs text-muted-foreground">
								{isChatPlanOrg && planQuery.isError
									? "Retrying…"
									: "Loading..."}
							</span>
						</div>
					</div>
				</div>
			</div>
		);
	}

	const creditsBalance = new Decimal(credits ?? 0);

	const planRemaining = hasActivePlan
		? Number(plan!.chatPlanCreditsRemaining)
		: 0;
	const isLowCredits = creditsBalance.lt(1);
	const hasNoCredits = creditsBalance.lte(0);

	return (
		<div className="px-2 py-1.5">
			{hasActivePlan && plan && (
				<Link
					href="/pricing"
					className="mb-1 block rounded-md border border-lounge-gold/25 bg-lounge-gold/[0.06] px-2 py-1.5 hover:bg-lounge-gold/10 transition-colors"
				>
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2 min-w-0">
							<Sparkles className="h-3.5 w-3.5 shrink-0 text-lounge-gold" />
							<div className="flex flex-col min-w-0">
								<span className="text-xs font-medium truncate">
									{plan.chatPlan[0].toUpperCase() + plan.chatPlan.slice(1)}{" "}
									membership
								</span>
								<span className="text-[10px] text-muted-foreground tabular-nums">
									${formatCredits(planRemaining)} of $
									{formatCredits(Number(plan.chatPlanCreditsLimit))} left
								</span>
							</div>
						</div>
					</div>
				</Link>
			)}
			{/* Pay-as-you-go credits only apply in an organization context. In the
			    Chat plan context we hide them so users top up / use credits by
			    switching to an organization instead. */}
			{!isChatPlanOrg && (
				<>
					<button
						onClick={() => {
							setTopUpMounted(true);
							setShowTopUp(true);
						}}
						// Mount the closed dialog on intent so its chunk and /orgs
						// lookup are warm before the click; the dialog renders null
						// until that lookup resolves.
						onMouseEnter={() => setTopUpMounted(true)}
						onFocus={() => setTopUpMounted(true)}
						className="w-full flex items-center justify-between p-2 rounded-md hover:bg-accent hover:text-accent-foreground transition-colors text-left"
					>
						<div className="flex items-center gap-2">
							<CreditCard
								className={`h-4 w-4 ${hasNoCredits ? "text-destructive" : isLowCredits ? "text-yellow-500" : "text-muted-foreground"}`}
							/>
							<div className="flex flex-col">
								<span className="text-sm font-medium">Credits</span>
								<span
									className={`text-xs ${hasNoCredits ? "text-destructive" : isLowCredits ? "text-yellow-600" : "text-muted-foreground"}`}
								>
									${formatCredits(creditsBalance.toNumber())}
								</span>
							</div>
						</div>
						<span className="text-xs text-muted-foreground">Add</span>
					</button>
					{topUpMounted && (
						<TopUpCreditsDialog
							open={showTopUp}
							onOpenChange={setShowTopUp}
							organizationId={organization?.id}
						/>
					)}
				</>
			)}
			{isChatPlanOrg && plan?.chatPlan === "none" && (
				<Link
					href="/pricing"
					className="group mt-1 flex items-center gap-2.5 rounded-md border border-lounge-gold/25 bg-lounge-gold/[0.06] px-2 py-2 transition-colors hover:bg-lounge-gold/10"
				>
					<span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-lounge-gold/15 text-lounge-gold">
						<TrendingUp className="size-3.5" />
					</span>
					<div className="flex min-w-0 flex-col">
						<span className="text-xs font-medium leading-tight">
							Get up to 3× the credits
						</span>
						<span className="text-[10px] text-muted-foreground leading-tight">
							Become a member · from $9/mo
						</span>
					</div>
					<ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
				</Link>
			)}
			{!isChatPlanOrg && hasNoCredits && (
				<div className="mt-1 px-2">
					<p className="text-xs text-destructive">⚠️ No credits remaining</p>
				</div>
			)}
			{!isChatPlanOrg && isLowCredits && !hasNoCredits && (
				<div className="mt-1 px-2">
					<p className="text-xs text-yellow-600">⚡ Low credits remaining</p>
				</div>
			)}
		</div>
	);
}
