"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Stamp } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { loadStripeInstance } from "@/lib/stripe";

import {
	DEV_PLAN_RESET_PASS_PURCHASE_MAX_CYCLE_USAGE,
	DEV_PLAN_RESET_PASS_REDEEM_MAX_CYCLE_USAGE,
	getDevPlanCycleUsageFraction,
} from "@llmgateway/shared";

interface ResetPassCardProps {
	tier: string;
	organizationId: string | null;
	purchased: number;
	includedTotal: number;
	includedRemaining: number;
	price: number | null;
	premiumCreditsUsed: number;
	premiumWeeklyLimit: number;
	cycleCreditsUsed: number;
	cycleCreditsLimit: number;
}

const PENDING_PURCHASE_STORAGE_KEY = "llmgateway-reset-pass-pending-purchase";

// The server refuses to retry an attempt older than this (Stripe forgets
// idempotency keys after 24 hours); past it, a refusal ends the attempt.
const PENDING_PURCHASE_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

interface PendingPurchase {
	id: string;
	startedAt: number;
}

// Storage access throws when the browser blocks site data; the pending
// attempt then lives only as long as the page. An unreadable entry counts
// as no attempt.
function readPendingPurchase(key: string): PendingPurchase | null {
	try {
		const raw = window.localStorage.getItem(key);
		const parsed: unknown = raw ? JSON.parse(raw) : null;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"id" in parsed &&
			typeof parsed.id === "string" &&
			"startedAt" in parsed &&
			typeof parsed.startedAt === "number"
		) {
			return { id: parsed.id, startedAt: parsed.startedAt };
		}
		return null;
	} catch {
		return null;
	}
}

function writePendingPurchase(key: string, pending: PendingPurchase | null) {
	try {
		if (pending) {
			window.localStorage.setItem(key, JSON.stringify(pending));
		} else {
			window.localStorage.removeItem(key);
		}
	} catch {
		// See readPendingPurchase.
	}
}

// A single visa-stamp slot in the pass strip. Held passes render as inked
// stamps; spent/empty slots stay as faint dashed outlines, like the unused
// squares of a passport page.
function PassStamp({
	filled,
	kind,
	index,
}: {
	filled: boolean;
	kind: "included" | "purchased";
	index: number;
}) {
	const ink =
		kind === "included"
			? "border-emerald-700/70 text-emerald-800 dark:border-emerald-400/60 dark:text-emerald-300"
			: "border-indigo-700/70 text-indigo-800 dark:border-indigo-400/60 dark:text-indigo-300";
	return (
		<motion.div
			initial={filled ? { opacity: 0, scale: 1.6, rotate: -14 } : false}
			animate={
				filled
					? { opacity: 1, scale: 1, rotate: index % 2 === 0 ? -6 : 4 }
					: { opacity: 1 }
			}
			transition={{ type: "spring", duration: 0.45, delay: index * 0.08 }}
			className={
				filled
					? `flex h-14 w-14 flex-col items-center justify-center rounded-full border-[3px] border-double text-center font-mono uppercase mix-blend-multiply dark:mix-blend-screen ${ink}`
					: "flex h-14 w-14 flex-col items-center justify-center rounded-full border-2 border-dashed border-stone-300 text-stone-300 dark:border-stone-700 dark:text-stone-700"
			}
			title={
				filled
					? kind === "included"
						? "Included with your plan this cycle"
						: "Purchased Reset Pass"
					: "Empty stamp slot"
			}
		>
			{filled ? (
				<>
					<span className="text-[7px] leading-none tracking-[0.18em]">
						RESET
					</span>
					<Stamp className="my-0.5 h-3.5 w-3.5" />
					<span className="text-[6px] leading-none tracking-[0.14em]">
						{kind === "included" ? "INCLUDED" : "PURCHASED"}
					</span>
				</>
			) : (
				<span className="font-mono text-[8px] tracking-[0.2em]">·</span>
			)}
		</motion.div>
	);
}

export default function ResetPassCard({
	tier,
	organizationId,
	purchased,
	includedTotal,
	includedRemaining,
	price,
	premiumCreditsUsed,
	premiumWeeklyLimit,
	cycleCreditsUsed,
	cycleCreditsLimit,
}: ResetPassCardProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const { stripePublishableKey } = useAppConfig();
	// The bank's authentication challenge is open for the current purchase.
	const [authenticating, setAuthenticating] = useState(false);
	const [stampOverlay, setStampOverlay] = useState<
		{ kind: "redeemed" } | { kind: "purchased"; amount: number } | null
	>(null);
	// A purchase attempt whose outcome is not known yet. It is kept (across
	// reloads too) until the server reports success or a definite "not
	// charged" (402), or refuses an expired attempt; retrying with it makes
	// the server report the original charge instead of creating another.
	const pendingPurchaseKey = `${PENDING_PURCHASE_STORAGE_KEY}:${organizationId ?? "personal"}`;
	const [pendingPurchase, setPendingPurchase] =
		useState<PendingPurchase | null>(null);
	const pendingPurchaseId = pendingPurchase?.id ?? null;
	const reduceMotion = useReducedMotion();

	const available = includedRemaining + purchased;
	const nothingToReset = premiumCreditsUsed <= 0;
	// Near the end of the monthly credit pool a pass may restore a cap with
	// little remaining spend. Buying is blocked above 95%; redeeming remains
	// available but requires an explicit acknowledgement above 90%.
	const cycleUsage = getDevPlanCycleUsageFraction(
		cycleCreditsUsed,
		cycleCreditsLimit,
	);
	const purchaseBlocked =
		cycleUsage > DEV_PLAN_RESET_PASS_PURCHASE_MAX_CYCLE_USAGE;
	const requiresHighUsageConfirmation =
		cycleUsage > DEV_PLAN_RESET_PASS_REDEEM_MAX_CYCLE_USAGE;
	const serial = (organizationId ?? "GATEWAY").slice(-6).toUpperCase();

	const invalidateStatus = () =>
		queryClient.invalidateQueries({
			predicate: (query) => {
				const key = query.queryKey;
				return Array.isArray(key) && key[1] === "/dev-plans/status";
			},
		});

	useEffect(() => {
		setPendingPurchase(readPendingPurchase(pendingPurchaseKey));
	}, [pendingPurchaseKey]);

	const rememberPendingPurchase = (pending: PendingPurchase | null) => {
		setPendingPurchase(pending);
		writePendingPurchase(pendingPurchaseKey, pending);
	};

	const redeemMutation = api.useMutation(
		"post",
		"/dev-plans/reset-pass/redeem",
		{
			onSuccess: async () => {
				setStampOverlay({ kind: "redeemed" });
				setTimeout(() => setStampOverlay(null), 2200);
				await invalidateStatus();
			},
			onError: () => {
				toast.error("Could not redeem the pass. Refresh and try again.");
			},
		},
	);

	const purchaseMutation = api.useMutation(
		"post",
		"/dev-plans/reset-pass/purchase",
		{
			onSuccess: async (data, variables) => {
				if (data.status === "requires_action") {
					// The bank wants the cardholder to authenticate (3DS, India-issued
					// cards). Once confirmed, the same purchase id collects the pass.
					setAuthenticating(true);
					try {
						const stripe = await loadStripeInstance(stripePublishableKey);
						if (!stripe) {
							toast.error("Stripe is not ready. Please refresh and try again.");
							return;
						}
						const confirmation = await stripe.confirmCardPayment(
							data.clientSecret,
						);
						// A retried challenge can report an error for an intent that
						// already went through; that purchase is paid.
						if (
							confirmation.error &&
							confirmation.error.payment_intent?.status !== "succeeded"
						) {
							// Only an intent Stripe reports back as unpaid is a definite
							// failure. Without one (a dropped connection) the purchase
							// stays pending, so a retry reports what happened.
							const failed = ["requires_payment_method", "canceled"].includes(
								confirmation.error.payment_intent?.status ?? "",
							);
							if (failed) {
								rememberPendingPurchase(null);
							}
							toast.error(
								failed
									? (confirmation.error.message ??
											"Your bank did not confirm the payment. Try again.")
									: "We couldn't confirm the payment. Retry your last purchase; you won't be charged twice.",
							);
							return;
						}
					} finally {
						setAuthenticating(false);
					}
					purchaseMutation.mutate(variables);
					return;
				}
				rememberPendingPurchase(null);
				setStampOverlay({ kind: "purchased", amount: data.amount });
				setTimeout(() => setStampOverlay(null), 2200);
				await invalidateStatus();
			},
			onError: (error) => {
				const status = (error as { status?: number })?.status;
				const pending = readPendingPurchase(pendingPurchaseKey);
				const expired =
					status === 409 &&
					pending !== null &&
					Date.now() - pending.startedAt >= PENDING_PURCHASE_RETRY_WINDOW_MS;
				if (status === 402 || expired) {
					rememberPendingPurchase(null);
				}
				toast.error(
					(error as { message?: string })?.message ??
						"The payment could not be completed. Check your payment method and try again.",
				);
			},
		},
	);

	// Stamp slots: included first (they're consumed first), then purchased.
	// Cap the strip so a pass hoarder doesn't stretch the layout.
	const slots: { filled: boolean; kind: "included" | "purchased" }[] = [];
	for (let i = 0; i < includedTotal; i++) {
		slots.push({ filled: i < includedRemaining, kind: "included" });
	}
	for (let i = 0; i < Math.min(purchased, 4); i++) {
		slots.push({ filled: true, kind: "purchased" });
	}
	if (slots.length === 0) {
		slots.push({ filled: false, kind: "purchased" });
	}
	const overflow = purchased > 4 ? purchased - 4 : 0;

	return (
		<div
			id="reset-pass-card"
			className="relative mt-4 overflow-hidden rounded-lg border border-dashed border-stone-400/70 bg-stone-50/70 dark:border-stone-600/70 dark:bg-stone-900/30"
		>
			{/* Full-card stamp slammed on a successful redeem or purchase */}
			<AnimatePresence>
				{stampOverlay && (
					<motion.div
						key={stampOverlay.kind}
						initial={
							reduceMotion
								? { opacity: 0 }
								: stampOverlay.kind === "redeemed"
									? { opacity: 0, scale: 2.2, rotate: -18 }
									: { opacity: 0, scale: 2.2, rotate: 16 }
						}
						animate={
							reduceMotion
								? { opacity: 1 }
								: {
										opacity: 1,
										scale: 1,
										rotate: stampOverlay.kind === "redeemed" ? -8 : 6,
									}
						}
						exit={{ opacity: 0 }}
						transition={{ type: "spring", duration: 0.4 }}
						className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
					>
						{stampOverlay.kind === "redeemed" ? (
							<div className="rounded-md border-4 border-double border-emerald-700/80 px-6 py-2 text-center font-mono uppercase text-emerald-800 mix-blend-multiply dark:border-emerald-400/80 dark:text-emerald-300 dark:mix-blend-screen">
								<div className="text-sm font-bold tracking-[0.3em]">
									Allowance restored
								</div>
								<div className="mt-0.5 text-[9px] tracking-[0.2em]">
									Fresh week · full premium limit
								</div>
							</div>
						) : (
							<div className="rounded-md border-4 border-double border-indigo-700/80 px-6 py-2 text-center font-mono uppercase text-indigo-800 mix-blend-multiply dark:border-indigo-400/80 dark:text-indigo-300 dark:mix-blend-screen">
								<div className="text-sm font-bold tracking-[0.3em]">
									Pass acquired
								</div>
								<div className="mt-0.5 text-[9px] tracking-[0.2em]">
									${stampOverlay.amount} charged · redeem anytime
								</div>
							</div>
						)}
					</motion.div>
				)}
			</AnimatePresence>

			<div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4 p-4 sm:p-5">
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-baseline justify-between gap-2">
						<div className="font-mono text-[10px] uppercase tracking-[0.35em] text-stone-500 dark:text-stone-400">
							Reset Pass · Visa Extension
						</div>
						<div className="font-mono text-[9px] tracking-[0.25em] text-stone-400 dark:text-stone-500">
							No. RP-{serial}
						</div>
					</div>
					<p className="mt-2 max-w-md text-sm text-muted-foreground">
						Stamp a fresh week: redeeming a pass instantly lifts the weekly
						premium limit (up to {`$${premiumWeeklyLimit.toFixed(2)} `}again) —
						it doesn&apos;t add credits; usage still draws from your monthly
						allowance.
						{includedTotal > 0 && (
							<>
								{" "}
								{tier.toUpperCase()} includes {includedTotal} pass
								{includedTotal === 1 ? "" : "es"} per cycle.
							</>
						)}
					</p>
					<div className="mt-3 flex flex-wrap items-center gap-2">
						<AlertDialog>
							<AlertDialogTrigger asChild>
								<Button
									size="sm"
									disabled={
										available === 0 ||
										nothingToReset ||
										redeemMutation.isPending
									}
									title={
										available === 0
											? "No passes held — buy one below"
											: nothingToReset
												? "Nothing to reset yet — your allowance is untouched"
												: undefined
									}
								>
									{redeemMutation.isPending ? (
										<Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
									) : (
										<Stamp className="mr-1.5 h-4 w-4" />
									)}
									Use a pass
								</Button>
							</AlertDialogTrigger>
							<AlertDialogContent data-testid="redeem-pass-confirm">
								<AlertDialogHeader>
									<AlertDialogTitle>
										{requiresHighUsageConfirmation
											? "Use a Reset Pass with limited monthly allowance?"
											: "Stamp a Reset Pass now?"}
									</AlertDialogTitle>
									<AlertDialogDescription>
										{requiresHighUsageConfirmation ? (
											<>
												More than 90% of this cycle&apos;s monthly allowance is
												already used. This will reset your weekly premium limit,
												but it doesn&apos;t add credits, so only the remaining
												monthly allowance will be available. This spends one
												pass and can&apos;t be undone.
											</>
										) : (
											<>
												This spends one of your{" "}
												{`${available} pass${available === 1 ? "" : "es"}`} (
												{includedRemaining > 0 ? "included" : "purchased"}) and
												immediately lifts the weekly premium limit back to{" "}
												{`$${premiumWeeklyLimit.toFixed(2)}`}. It doesn&apos;t
												add credits — usage still draws from your monthly
												allowance, and a spent pass can&apos;t be undone.
											</>
										)}
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Not now</AlertDialogCancel>
									<AlertDialogAction
										onClick={() =>
											redeemMutation.mutate({
												body: {
													confirmHighCycleUsage: requiresHighUsageConfirmation,
												},
											})
										}
										data-testid="redeem-pass-confirm-action"
									>
										{requiresHighUsageConfirmation
											? "Use pass anyway"
											: "Stamp the pass"}
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>
						{price !== null && purchaseBlocked && (
							<Button
								size="sm"
								variant="outline"
								disabled
								title="Over 95% of this cycle's credits are used — a pass would give you almost nothing to use. Buy one again when your credits renew."
							>
								Buy a pass · ${price}
							</Button>
						)}
						{price !== null && !purchaseBlocked && (
							<AlertDialog>
								<AlertDialogTrigger asChild>
									<Button
										size="sm"
										variant={available === 0 ? "default" : "outline"}
										disabled={purchaseMutation.isPending || authenticating}
									>
										{purchaseMutation.isPending || authenticating ? (
											<Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
										) : null}
										{pendingPurchaseId
											? "Retry last purchase"
											: `Buy a pass · $${price}`}
									</Button>
								</AlertDialogTrigger>
								<AlertDialogContent>
									<AlertDialogHeader>
										<AlertDialogTitle>
											Buy a Reset Pass for ${price}?
										</AlertDialogTitle>
										<AlertDialogDescription>
											{pendingPurchaseId && (
												<>
													This retries your unconfirmed purchase: if it already
													charged you, the pass is delivered without a second
													charge.{" "}
												</>
											)}
											Your saved payment method is charged {`$${price} `}now and
											one pass is stamped into your passport. Redeem it anytime
											to lift the weekly premium limit — it doesn&apos;t add
											credits; usage still draws from your monthly allowance.
										</AlertDialogDescription>
									</AlertDialogHeader>
									<AlertDialogFooter>
										<AlertDialogCancel>Not now</AlertDialogCancel>
										<AlertDialogAction
											onClick={() => {
												const pending = pendingPurchase ?? {
													id: crypto.randomUUID(),
													startedAt: Date.now(),
												};
												rememberPendingPurchase(pending);
												purchaseMutation.mutate({
													body: { purchaseId: pending.id },
												});
											}}
										>
											Charge ${price}
										</AlertDialogAction>
									</AlertDialogFooter>
								</AlertDialogContent>
							</AlertDialog>
						)}
					</div>
					{pendingPurchaseId &&
						!purchaseBlocked &&
						!purchaseMutation.isPending && (
							<p
								role="status"
								className="mt-2 max-w-md text-xs text-amber-700 dark:text-amber-400"
							>
								Your last purchase wasn&apos;t confirmed. Retry it to check: you
								are charged at most once for it.
							</p>
						)}
				</div>

				<div className="flex items-center gap-2">
					{slots.map((slot, i) => (
						<PassStamp
							key={`${slot.kind}-${i}`}
							filled={slot.filled}
							kind={slot.kind}
							index={i}
						/>
					))}
					{overflow > 0 && (
						<div className="font-mono text-xs text-muted-foreground">
							+{overflow}
						</div>
					)}
				</div>
			</div>

			{/* Machine-readable zone, purely decorative */}
			<div
				aria-hidden="true"
				className="select-none overflow-hidden whitespace-nowrap border-t border-dashed border-stone-300/80 px-4 pb-1.5 pt-1 font-mono text-[9px] tracking-[0.3em] text-stone-400/80 dark:border-stone-700/80 dark:text-stone-600"
			>
				RP{`<`}LLMGATEWAY{`<<`}PREMIUM{`<`}RESET{`<`}
				{tier.toUpperCase()}
				{`<<`}
				{serial}
				{`<`.repeat(24)}
			</div>
		</div>
	);
}
