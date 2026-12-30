"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNowStrict } from "date-fns";
import { Info, Loader2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { getCycleCarriedIn, usePlans } from "@/app/dashboard/plans";
import { CHANGE_PLAN_SECTION_ID } from "@/app/dashboard/types";
import {
	invalidateDevPlanStatus,
	useDevPlanStatus,
} from "@/app/dashboard/useDevPlanStatus";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { loadStripeInstance } from "@/lib/stripe";
import { cn, formatUsd } from "@/lib/utils";

import {
	formatDateTime,
	useDisplayTimeZone,
	type DevPlanCancellationReason,
} from "@llmgateway/shared";
import { useRerenderAt } from "@llmgateway/shared/components";
import { usePostHog } from "@llmgateway/shared/posthog-lazy";

import type { TierChangeTiming } from "@/app/dashboard/components/ActivePlanChangeTier";
import type { PlanTier } from "@/app/dashboard/types";
import type { DevPlanStatus } from "@/app/dashboard/useDevPlanStatus";
import type { paths } from "@/lib/api/v1";

type PaymentMethod =
	paths["/dev-plans/payment-method"]["get"]["responses"]["200"]["content"]["application/json"];

function errorMessage(error: unknown): string | undefined {
	return error && typeof error === "object" && "message" in error
		? String((error as { message: unknown }).message)
		: undefined;
}

const ActivePlanChangeTier = dynamic(
	() => import("@/app/dashboard/components/ActivePlanChangeTier"),
);

const CancelPlanDialog = dynamic(
	() => import("@/app/dashboard/components/CancelPlanDialog"),
);

// The dialog only mounts on first open; preloading on hover/focus hides the
// chunk download behind the user's intent.
function preloadCancelPlanDialog() {
	void import("@/app/dashboard/components/CancelPlanDialog");
}

const DevPassPaymentMethod = dynamic(
	() => import("@/app/dashboard/components/DevPassPaymentMethod"),
);

const DevPassBillingDetails = dynamic(
	() => import("@/app/dashboard/components/DevPassBillingDetails"),
);

const DevPassInvoices = dynamic(
	() => import("@/app/dashboard/components/DevPassInvoices"),
);

interface BillingClientProps {
	initialDevPlanStatus?: DevPlanStatus | null;
	initialPaymentMethod?: PaymentMethod | null;
}

/**
 * The plan's next renewal instant. Prefers Stripe's real `current_period_end`;
 * only falls back to projecting a cycle from `billingCycleStart` for legacy
 * rows missing the recorded end. The projection diverges from the actual
 * billing schedule after a mid-cycle proration upgrade (the anchor is
 * preserved, the cycle start is not).
 */
function resolveRenewAt(status: DevPlanStatus | null | undefined): Date | null {
	if (!status) {
		return null;
	}
	if (status.devPlanExpiresAt) {
		return new Date(status.devPlanExpiresAt);
	}
	if (!status.devPlanBillingCycleStart) {
		return null;
	}
	const projected = new Date(status.devPlanBillingCycleStart);
	if ((status.devPlanCycle ?? "monthly") === "annual") {
		projected.setFullYear(projected.getFullYear() + 1);
	} else {
		projected.setMonth(projected.getMonth() + 1);
	}
	return projected;
}

export default function BillingClient({
	initialDevPlanStatus,
	initialPaymentMethod,
}: BillingClientProps) {
	const config = useAppConfig();
	const { posthogKey } = config;
	const posthog = usePostHog();
	const plans = usePlans();
	const api = useApi();
	const queryClient = useQueryClient();
	const { timeZone: displayTimeZone } = useDisplayTimeZone();

	const { data: devPlanStatus } = useDevPlanStatus(initialDevPlanStatus);

	// Resolved up here, above the early returns below, so the boundary timer is
	// an unconditional hook call. `renewalProcessing` is clock-derived and the
	// status poll keeps returning the same row until the paid invoice advances
	// it, so nothing else would re-render the hint when the moment passes.
	const renewAt = resolveRenewAt(devPlanStatus);
	useRerenderAt(renewAt);

	const invalidateInvoices = () =>
		queryClient.invalidateQueries({
			predicate: (query) => {
				const key = query.queryKey;
				return Array.isArray(key) && key[1] === "/dev-plans/invoices";
			},
		});

	const invalidateStatus = () => invalidateDevPlanStatus(queryClient);

	const cancelMutation = api.useMutation("post", "/dev-plans/cancel");
	const resumeMutation = api.useMutation("post", "/dev-plans/resume");
	const changeTierMutation = api.useMutation("post", "/dev-plans/change-tier");
	const cancelDowngradeMutation = api.useMutation(
		"post",
		"/dev-plans/cancel-downgrade",
	);

	const [subscribingTier, setSubscribingTier] = useState<PlanTier | null>(null);
	const [cancelOpen, setCancelOpen] = useState(false);
	// Mounted on first open so the dialog's chunk isn't fetched on every
	// billing view; stays mounted afterwards to keep the close animation.
	const [cancelMounted, setCancelMounted] = useState(false);
	const [isCancelling, setIsCancelling] = useState(false);
	const [isResuming, setIsResuming] = useState(false);
	const [isCancellingDowngrade, setIsCancellingDowngrade] = useState(false);

	// After a 3DS-confirmed upgrade the tier is applied by the
	// invoice.payment_succeeded webhook, not the change-tier response — poll
	// status until the new tier lands so the dashboard reflects it promptly.
	const waitForTierChange = async (newTier: PlanTier): Promise<boolean> => {
		for (let attempt = 0; attempt < 15; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			try {
				// staleTime: 0 overrides the 5-minute default, which would make
				// every later attempt re-read the cached pre-upgrade tier.
				const status = await queryClient.fetchQuery({
					...api.queryOptions("get", "/dev-plans/status"),
					staleTime: 0,
				});
				if (status?.devPlan === newTier) {
					return true;
				}
			} catch {
				// Transient fetch failure — keep polling until the attempts run out.
			}
		}
		return false;
	};

	// Shared post-change refresh: pull the just-recorded upgrade invoice and the
	// new current tier / pending-change state, and record the analytics event.
	const refreshAfterTierChange = async (
		newTier: PlanTier,
		timing?: TierChangeTiming,
	): Promise<void> => {
		await Promise.all([invalidateInvoices(), invalidateStatus()]);
		if (posthogKey) {
			posthog.capture("dev_plan_tier_changed", { newTier, timing });
		}
	};

	const handleChangeTier = async (
		newTier: PlanTier,
		expectedAmountDueCents?: number,
		timing?: TierChangeTiming,
	): Promise<void> => {
		// Cycle is intentionally not sent — the server preserves the existing
		// monthly/annual cadence by reading it from the org's stored devPlanCycle
		// and looks up the matching annual or monthly Stripe price ID.
		setSubscribingTier(newTier);
		// Start loading Stripe.js now so it races the change-tier request and is
		// ready if the bank requires a 3DS challenge.
		const stripePromise = loadStripeInstance(config.stripePublishableKey);
		try {
			const result = await changeTierMutation.mutateAsync({
				body: { newTier, expectedAmountDueCents, timing },
			});
			if ("status" in result && result.status === "requires_action") {
				// The bank requires 3DS authentication for the upgrade charge. The
				// server left the change as a Stripe pending update; confirming the
				// payment intent here completes it (the webhook then applies the
				// tier), while abandoning the challenge leaves the plan unchanged.
				const stripe = await stripePromise;
				if (!stripe) {
					throw new Error("Stripe is not ready. Please refresh and try again.");
				}
				const confirmation = await stripe.confirmCardPayment(
					result.clientSecret,
				);
				if (confirmation.error) {
					throw new Error(
						confirmation.error.message ?? "Payment authentication failed",
					);
				}
				const applied = await waitForTierChange(newTier);
				await refreshAfterTierChange(newTier, timing);
				if (applied) {
					toast.success("Plan updated");
				} else {
					toast.success("Payment confirmed", {
						description: "Your plan will update in a moment.",
					});
				}
				return;
			}
			// An immediate upgrade records a new dev_plan_upgrade invoice
			// server-side; refetch so the Invoices section reflects the just-paid
			// charge immediately, and refresh status so the current tier /
			// pending-change state updates.
			await refreshAfterTierChange(newTier, timing);
			toast.success(
				timing === "next_cycle"
					? "Plan change scheduled for your next renewal"
					: "Plan updated",
			);
		} catch (error) {
			toast.error("Failed to change plan", {
				description: errorMessage(error),
			});
		} finally {
			setSubscribingTier(null);
		}
	};

	const handleCancelDowngrade = async (): Promise<void> => {
		setIsCancellingDowngrade(true);
		try {
			await cancelDowngradeMutation.mutateAsync({});
			await invalidateStatus();
			toast.success("Scheduled plan change cancelled");
		} catch (error) {
			toast.error("Failed to cancel plan change", {
				description: errorMessage(error),
			});
		} finally {
			setIsCancellingDowngrade(false);
		}
	};

	// The cancel dialog's save offer: a deferred downgrade needs no payment and
	// keeps the subscription alive, so it closes the dialog on success.
	const handleDowngrade = async (tier: PlanTier): Promise<void> => {
		setSubscribingTier(tier);
		try {
			await changeTierMutation.mutateAsync({
				body: { newTier: tier, timing: "next_cycle" },
			});
			await refreshAfterTierChange(tier, "next_cycle");
			setCancelOpen(false);
			toast.success(
				`Switching to ${plans.find((p) => p.tier === tier)?.name ?? tier} at your next renewal`,
				{ description: "You keep your current allowance until then." },
			);
		} catch (error) {
			toast.error("Failed to change plan", {
				description: errorMessage(error),
			});
		} finally {
			setSubscribingTier(null);
		}
	};

	// The cancel dialog's upgrade offer: the plan picker below already previews
	// and confirms the charge, so the offer hands over to it and lands on the
	// offered plan's own button.
	const handleReviewUpgrade = (tier: PlanTier): void => {
		const picker = document.getElementById(CHANGE_PLAN_SECTION_ID);
		if (!picker) {
			return;
		}
		picker.scrollIntoView({ behavior: "smooth", block: "start" });
		const action = picker.querySelector<HTMLButtonElement>(
			`[data-plan-tier="${tier}"] button:not(:disabled)`,
		);
		(action ?? picker).focus({ preventScroll: true });
	};

	const handleCancel = async (
		reason: DevPlanCancellationReason,
		comments: string | undefined,
	): Promise<void> => {
		setIsCancelling(true);
		try {
			const result = await cancelMutation.mutateAsync({
				body: { reason, comments },
			});
			await Promise.all([invalidateStatus(), invalidateInvoices()]);
			if (posthogKey) {
				posthog.capture("dev_plan_cancelled", { reason });
			}
			setCancelOpen(false);
			toast.success("Subscription cancelled", {
				description: result.immediate
					? "Your subscription has ended. No further renewal charges will be attempted."
					: renewWhen
						? `Your plan will remain active until ${renewWhen}.`
						: "Your plan will remain active until the end of your billing period.",
			});
		} catch {
			toast.error("Failed to cancel subscription");
		} finally {
			setIsCancelling(false);
		}
	};

	const handleResume = async (): Promise<void> => {
		setIsResuming(true);
		try {
			const result = await resumeMutation.mutateAsync({});
			// The subscription had already fully ended, so it can't be resumed — the
			// server reset the plan to "none". Refresh status so the dashboard swaps
			// to the plan chooser and the user can subscribe again.
			if (result.ended) {
				await invalidateStatus();
				toast.info("Your subscription has ended", {
					description: "Choose a plan to subscribe again.",
				});
				return;
			}
			await invalidateStatus();
			if (posthogKey) {
				posthog.capture("dev_plan_resumed");
			}
			toast.success("Subscription resumed");
		} catch {
			toast.error("Failed to resume subscription");
		} finally {
			setIsResuming(false);
		}
	};

	if (!devPlanStatus) {
		return <BillingSkeleton />;
	}

	const currentPlan = devPlanStatus.devPlan ?? null;
	const activeTier: PlanTier | null =
		currentPlan === "lite" || currentPlan === "pro" || currentPlan === "max"
			? currentPlan
			: null;
	const currentPlanData = plans.find((p) => p.tier === currentPlan);
	// A plan that ended — or was refunded, which cancels immediately — clears the
	// tier, but this page stays useful: invoices and receipts remain
	// downloadable and an unused Reset Pass is still refundable. Everything that
	// acts on a live subscription (payment method, tier changes, cancel/resume)
	// is dropped, since those endpoints require one.
	if (activeTier === null) {
		return (
			<div className="space-y-10">
				<BillingHeader />

				<div className="rounded-xl border bg-card p-6">
					<div className="flex flex-wrap items-start justify-between gap-4">
						<div>
							<h2 className="font-semibold">No active plan</h2>
							<p className="mt-1 text-sm text-muted-foreground">
								{devPlanStatus.hasBillingHistory
									? "Your DevPass subscription has ended. Your invoices and receipts stay available here."
									: "You don't have a DevPass plan yet."}
							</p>
						</div>
						<Button asChild size="sm">
							<Link href="/dashboard">Choose a plan</Link>
						</Button>
					</div>
				</div>

				<DevPassPaymentMethod
					initialData={initialPaymentMethod}
					allowAdd={false}
				/>

				{/* Past invoices */}
				<DevPassInvoices />

				{/* Billing details (invoice details) */}
				<DevPassBillingDetails />
			</div>
		);
	}

	const pendingTier = devPlanStatus.devPlanPendingTier ?? null;
	const pendingPlanData = plans.find((p) => p.tier === pendingTier);
	const cycle = devPlanStatus.devPlanCycle ?? "monthly";
	const cancelled = devPlanStatus.devPlanCancelled ?? false;
	// A cancelled subscription ends before its next renewal, so a scheduled
	// tier change would never take effect — surfacing it alongside "Cancelling"
	// is confusing. Hide the pending-change UI while cancelled; the tier is kept
	// in the DB (cancel/resume don't clear it), so it reappears if the user
	// resumes.
	const showPendingChange = pendingTier !== null && !cancelled;
	const pendingIsUpgrade =
		(pendingPlanData?.price ?? 0) > (currentPlanData?.price ?? 0);
	const paymentPastDue = devPlanStatus.subscriptionPaymentStatus === "past_due";
	const carriedIn = getCycleCarriedIn(plans, devPlanStatus);

	// Plan lifecycle moments are rendered to the minute with the zone name:
	// "when exactly does my plan stop working" is a support question a bare
	// date can't answer, and the zone suffix makes clear whose clock it is.
	const renewWhen = renewAt
		? formatDateTime(renewAt, displayTimeZone, "monthDayYearHourMinuteZone")
		: null;
	const renewalProcessing =
		!cancelled && !paymentPastDue && renewAt !== null && renewAt <= new Date();

	const renewalHint = paymentPastDue
		? "Renewal payment failed"
		: renewalProcessing
			? "Renewal payment processing"
			: !renewAt
				? "—"
				: cancelled
					? `Ends ${renewWhen}`
					: `Renews ${renewWhen} (in ${formatDistanceToNowStrict(renewAt)})`;

	// A scheduled tier change keeps the current tier active until renewal, then
	// switches. Surface both the pending tier and the date it applies.
	const pendingChangeNotice =
		showPendingChange && pendingPlanData
			? `Your plan ${pendingIsUpgrade ? "upgrades" : "switches"} to ${pendingPlanData.name}${
					renewWhen ? ` on ${renewWhen}` : " at your next renewal"
				}. You keep your current allowance until then.`
			: null;

	return (
		<div className="space-y-10">
			<BillingHeader />

			{/* Current subscription summary */}
			<div className="rounded-xl border bg-card p-6">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div>
						<div className="flex items-center gap-2">
							<h2 className="font-semibold">
								{currentPlanData?.name ?? "DevPass"} plan
							</h2>
							<span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground capitalize">
								{cycle}
							</span>
							{cancelled && (
								<span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">
									Cancelling
								</span>
							)}
							{paymentPastDue && (
								<span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">
									Payment failed
								</span>
							)}
							{renewalProcessing && (
								<span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">
									Renewal processing
								</span>
							)}
							{showPendingChange && pendingPlanData && (
								<span
									className={cn(
										"rounded-md px-1.5 py-0.5 text-xs font-medium",
										pendingIsUpgrade
											? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
											: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
									)}
								>
									{pendingIsUpgrade ? "Upgrading" : "Downgrading"} to{" "}
									{pendingPlanData.name}
								</span>
							)}
						</div>
						<p className="mt-1 text-sm text-muted-foreground">
							${currentPlanData?.price ?? 0}/mo · ${currentPlanData?.usage ?? 0}{" "}
							in monthly usage
							{carriedIn > 0
								? ` · +${formatUsd(carriedIn)} carried over this cycle`
								: null}
						</p>
						<p className="mt-0.5 text-xs text-muted-foreground">
							{renewalHint}
						</p>
						{pendingChangeNotice && (
							<p
								className={cn(
									"mt-0.5 text-xs",
									pendingIsUpgrade
										? "text-emerald-700 dark:text-emerald-400"
										: "text-amber-700 dark:text-amber-400",
								)}
							>
								{pendingChangeNotice}
							</p>
						)}
					</div>

					{cancelled ? (
						<Button
							variant="outline"
							size="sm"
							onClick={handleResume}
							disabled={isResuming}
						>
							{isResuming && (
								<Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
							)}
							Resume subscription
						</Button>
					) : (
						<>
							<Button
								variant="ghost"
								size="sm"
								disabled={isCancelling}
								className="text-muted-foreground"
								onMouseEnter={preloadCancelPlanDialog}
								onFocus={preloadCancelPlanDialog}
								onClick={() => {
									setCancelMounted(true);
									setCancelOpen(true);
								}}
								data-testid="cancel-plan-open"
							>
								{isCancelling && (
									<Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
								)}
								Cancel subscription
							</Button>
							{cancelMounted && (
								<CancelPlanDialog
									open={cancelOpen}
									onOpenChange={setCancelOpen}
									tier={activeTier}
									creditsUsed={parseFloat(
										devPlanStatus.devPlanCreditsUsed ?? "0",
									)}
									creditsLimit={parseFloat(
										devPlanStatus.devPlanCreditsLimit ?? "0",
									)}
									renewWhen={renewWhen}
									pendingTier={pendingTier}
									renewalRollover={parseFloat(
										devPlanStatus.devPlanRenewalRollover ?? "0",
									)}
									paygEnabled={devPlanStatus.devPlanPaygEnabled ?? false}
									organizationId={devPlanStatus.organizationId ?? null}
									isCancelling={isCancelling}
									isDowngrading={subscribingTier !== null}
									onCancel={handleCancel}
									onDowngrade={handleDowngrade}
									onUpgrade={handleReviewUpgrade}
								/>
							)}
						</>
					)}
				</div>

				{/* Clarify DevPass vs pay-as-you-go billing */}
				<div className="mt-5 flex gap-3 rounded-lg border border-border/60 bg-muted/40 p-3.5">
					<Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
					<p className="text-xs leading-relaxed text-muted-foreground">
						Your DevPass subscription is billed separately from LLM Gateway
						pay-as-you-go credits, so it won&apos;t appear in the standard LLM
						Gateway billing dashboard. Manage the plan and payment method for
						DevPass right here.
					</p>
				</div>
			</div>

			{/* Payment method */}
			<DevPassPaymentMethod initialData={initialPaymentMethod} />

			{/* Change plan */}
			<ActivePlanChangeTier
				plans={plans}
				currentPlan={currentPlan}
				pendingTier={showPendingChange ? pendingTier : null}
				cancelled={cancelled}
				subscribingTier={subscribingTier}
				isCancellingDowngrade={isCancellingDowngrade}
				onChangeTier={handleChangeTier}
				onCancelDowngrade={handleCancelDowngrade}
			/>

			{/* Past invoices */}
			<DevPassInvoices key={devPlanStatus.devPlanBillingCycleStart} />

			{/* Billing details (invoice details) */}
			<DevPassBillingDetails />
		</div>
	);
}

function BillingHeader() {
	return (
		<div>
			<h1 className="text-lg font-semibold tracking-tight">Billing</h1>
			<p className="mt-0.5 text-sm text-muted-foreground">
				Manage your DevPass subscription and plan.
			</p>
		</div>
	);
}

function BillingSkeleton() {
	return (
		<div className="space-y-10">
			<div className="space-y-2">
				<Skeleton className="h-6 w-24" />
				<Skeleton className="h-4 w-72" />
			</div>

			<div className="rounded-xl border bg-card p-6">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div className="space-y-2">
						<Skeleton className="h-5 w-40" />
						<Skeleton className="h-4 w-56" />
						<Skeleton className="h-3 w-48" />
					</div>
					<Skeleton className="h-8 w-36" />
				</div>
				<Skeleton className="mt-5 h-16 w-full rounded-lg" />
			</div>

			<div className="rounded-xl border bg-card p-6">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div className="space-y-2">
						<Skeleton className="h-5 w-36" />
						<Skeleton className="h-4 w-64" />
					</div>
					<Skeleton className="h-8 w-24" />
				</div>
				<Skeleton className="mt-5 h-16 w-full rounded-lg" />
			</div>

			<div className="space-y-4">
				<Skeleton className="h-5 w-28" />
				<div className="grid gap-4 md:grid-cols-3">
					{Array.from({ length: 3 }).map((_, i) => (
						<Skeleton key={i} className="h-44 w-full rounded-xl" />
					))}
				</div>
			</div>
		</div>
	);
}
