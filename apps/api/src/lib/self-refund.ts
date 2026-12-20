import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import { countFailedRefunds } from "@/lib/admin-refund.js";
import { getStripe } from "@/routes/payments.js";
import { getPaymentIntentFromInvoicePayments } from "@/stripe.js";

import { logAuditEvent } from "@llmgateway/audit";
import { db, tables } from "@llmgateway/db";
import {
	DEV_PLAN_RESET_PASS_PRICES,
	isRefundFeedbackComplete,
	REFUND_COMMENTS_MAX_LENGTH,
	REFUND_REASONS,
	RESET_PASS_SELF_REFUND_WINDOW_DAYS,
	getSelfRefundUsagePercent,
	SELF_REFUND_WINDOW_DAYS,
	type DevPlanTier,
} from "@llmgateway/shared";

import type { RefundFeedbackKind } from "@llmgateway/db";
import type { RefundReason } from "@llmgateway/shared";

type OrganizationRow = typeof tables.organization.$inferSelect;
type TransactionRow = typeof tables.transaction.$inferSelect;

const SELF_REFUND_WINDOW_MS = SELF_REFUND_WINDOW_DAYS * 24 * 60 * 60 * 1000;

// Reset Passes get a shorter window than plan payments: an unused pass can be
// returned within its own window, after which the purchase is final.
const RESET_PASS_SELF_REFUND_WINDOW_MS =
	RESET_PASS_SELF_REFUND_WINDOW_DAYS * 24 * 60 * 60 * 1000;

function dec(value: string | number | null | undefined): Decimal {
	return new Decimal(value ?? 0);
}

function usageExceedsThreshold(
	used: Decimal,
	total: Decimal,
	transaction: TransactionRow,
): boolean {
	const threshold = new Decimal(
		getSelfRefundUsagePercent(transaction.createdAt),
	).div(100);
	return used.gte(total.times(threshold));
}

export type SelfRefundIneligibilityReason =
	| "unsupported_type"
	| "not_completed"
	| "already_refunded"
	| "window_expired"
	| "not_owner"
	| "not_latest_purchase"
	| "plan_inactive"
	| "usage_exceeded"
	| "pass_already_used";

export interface SelfRefundEligibility {
	eligible: boolean;
	reason?: SelfRefundIneligibilityReason;
}

export const SELF_REFUNDABLE_TYPES = [
	"credit_topup",
	"dev_plan_start",
	"dev_plan_renewal",
	// An upgrade charges the new tier in full and starts a fresh billing cycle,
	// so it is refundable on the same terms as a start or a renewal.
	"dev_plan_upgrade",
	"dev_plan_reset_pass",
	"chat_plan_start",
	"chat_plan_renewal",
	"chat_plan_upgrade",
] as const;

export type SelfRefundableType = (typeof SELF_REFUNDABLE_TYPES)[number];

export function isSelfRefundCandidateType(
	type: string,
): type is SelfRefundableType {
	return (SELF_REFUNDABLE_TYPES as readonly string[]).includes(type);
}

/**
 * Whether a billing-history row should surface a refund control at all. Every
 * customer charge gets one — disabled, with a reason, when it cannot actually
 * be refunded — so a payment never silently lacks the button. Refund rows and
 * zero-amount lifecycle bookkeeping (plan cancelled/resumed/ended, gifts,
 * rewards) get nothing.
 */
export function hasRefundAction(transaction: TransactionRow): boolean {
	return (
		transaction.type !== "credit_refund" &&
		transaction.type !== "subscription_refund" &&
		dec(transaction.amount).gt(0)
	);
}

const REFUND_FEEDBACK_KIND_BY_TYPE: Record<
	SelfRefundableType,
	RefundFeedbackKind
> = {
	credit_topup: "credits",
	dev_plan_start: "devpass",
	dev_plan_renewal: "devpass",
	dev_plan_upgrade: "devpass",
	dev_plan_reset_pass: "devpass",
	chat_plan_start: "chat",
	chat_plan_renewal: "chat",
	chat_plan_upgrade: "chat",
};

export function refundFeedbackKindForType(type: string): RefundFeedbackKind {
	return isSelfRefundCandidateType(type)
		? REFUND_FEEDBACK_KIND_BY_TYPE[type]
		: "credits";
}

/**
 * Body both self-refund endpoints take: a required category so every refund
 * yields comparable data, plus optional freeform detail.
 */
export const refundFeedbackBodySchema = z.object({
	reason: z.enum(REFUND_REASONS).openapi({
		description: "Closest category for why the customer wants a refund",
	}),
	comments: z
		.string()
		.trim()
		.max(REFUND_COMMENTS_MAX_LENGTH)
		.optional()
		.openapi({
			description:
				"Freeform detail. Optional, except when reason is 'other' — that category carries no signal on its own.",
		}),
});

function ineligible(
	reason: SelfRefundIneligibilityReason,
): SelfRefundEligibility {
	return { eligible: false, reason };
}

function isCompleted(t: TransactionRow): boolean {
	return t.status === "completed";
}

function latestOf(rows: TransactionRow[]): TransactionRow | undefined {
	return rows.reduce<TransactionRow | undefined>(
		(latest, row) =>
			!latest || row.createdAt > latest.createdAt ? row : latest,
		undefined,
	);
}

/**
 * Total credits ever consumed by the org, reconstructed from the pooled
 * balance: every credit grant besides gateway usage is recorded either as a
 * transaction row (topups, manual payments, gifts, refunds) or on
 * the org row itself (referral earnings, which are only ever incremented), so
 * usage = grants − balance. Referral-bonus reversals aren't reconstructed,
 * which only over-counts usage — erring toward denying the refund.
 */
function computeUsedCredits(
	organization: OrganizationRow,
	transactions: TransactionRow[],
): Decimal {
	let granted = dec(organization.referralEarnings);
	for (const t of transactions) {
		if (!isCompleted(t)) {
			continue;
		}
		if (
			t.type === "credit_topup" ||
			t.type === "credit_gift" ||
			t.type === "credit_manual_payment" ||
			t.type === "credit_refund"
		) {
			// credit_refund rows carry a negative creditAmount, netting out the
			// refunded grant.
			granted = granted.plus(dec(t.creditAmount));
		}
		// end_user_bonus rows (bonuses and live wallet grants) only move org
		// credits into end-user wallets, where they are spent; leaving them out
		// counts the move as usage, and a claw-back simply restores the balance.
	}
	return granted.minus(dec(organization.credits));
}

function checkCreditTopupEligibility(
	organization: OrganizationRow,
	transactions: TransactionRow[],
	transaction: TransactionRow,
): SelfRefundEligibility {
	const creditAmount = dec(transaction.creditAmount);
	if (!creditAmount.gt(0)) {
		return ineligible("unsupported_type");
	}

	const completedTopups = transactions.filter(
		(t) => t.type === "credit_topup" && isCompleted(t),
	);

	if (completedTopups.length <= 1) {
		// First-ever top-up: all consumption counts, including gift/signup
		// credits, so free credits can't be burned and the paid top-up refunded
		// in full afterwards.
		const usedCredits = computeUsedCredits(organization, transactions);
		if (usageExceedsThreshold(usedCredits, creditAmount, transaction)) {
			return ineligible("usage_exceeded");
		}
		return { eligible: true };
	}

	// Repeat top-ups: only the most recent purchase is refundable, and only
	// while usage attributed to it stays below its limit. The remaining
	// balance is attributed to the newest purchase first.
	const latestTopup = latestOf(completedTopups);
	if (latestTopup?.id !== transaction.id) {
		return ineligible("not_latest_purchase");
	}
	if (
		usageExceedsThreshold(
			creditAmount.minus(dec(organization.credits)),
			creditAmount,
			transaction,
		)
	) {
		return ineligible("usage_exceeded");
	}
	return { eligible: true };
}

function checkPlanEligibility(
	organization: OrganizationRow,
	transactions: TransactionRow[],
	transaction: TransactionRow,
	product: "dev" | "chat",
): SelfRefundEligibility {
	const isDev = product === "dev";
	const plan = isDev ? organization.devPlan : organization.chatPlan;
	const subscriptionId = isDev
		? organization.devPlanStripeSubscriptionId
		: organization.chatPlanStripeSubscriptionId;
	const creditsUsed = dec(
		isDev ? organization.devPlanCreditsUsed : organization.chatPlanCreditsUsed,
	);
	const creditsLimit = dec(
		isDev
			? organization.devPlanCreditsLimit
			: organization.chatPlanCreditsLimit,
	);

	// Refunding a plan payment cancels the subscription; without an active
	// subscription there is nothing to refund against.
	if (plan === "none" || !subscriptionId) {
		return ineligible("plan_inactive");
	}
	const paymentTypes: string[] = isDev
		? ["dev_plan_start", "dev_plan_renewal", "dev_plan_upgrade"]
		: ["chat_plan_start", "chat_plan_renewal", "chat_plan_upgrade"];
	const planPayments = transactions.filter(
		(t) => paymentTypes.includes(t.type) && isCompleted(t),
	);

	// Only the latest plan payment corresponds to the current billing cycle's
	// usage counters; older starts/renewals can't be checked against usage.
	const latestPayment = latestOf(planPayments);
	if (latestPayment?.id !== transaction.id) {
		return ineligible("not_latest_purchase");
	}

	if (
		!creditsLimit.gt(0) ||
		usageExceedsThreshold(creditsUsed, creditsLimit, transaction)
	) {
		return ineligible("usage_exceeded");
	}
	return { eligible: true };
}

/**
 * A Reset Pass purchase is returnable while the pass itself is still unused.
 * Passes are fungible within a tier, so redemptions are attributed to the
 * oldest un-refunded purchase first: a purchase is only refundable while it
 * ranks within the newest `inventory` un-refunded purchases of its tier.
 * Gating on the rank rather than just `inventory >= 1` stops a second
 * purchase from being refunded against the same unredeemed pass — both
 * outright (a redeemed older purchase never becomes refundable again) and
 * during the window before the `charge.refunded` webhook records the first
 * refund's clawback. The tier is recovered from the charged amount —
 * fulfilment validated it against the tier's fixed price, so the mapping is
 * unambiguous. The webhook performs the clawback clamped at zero, so a
 * redeem racing the refund can at worst leave empty inventory, never a free
 * pass.
 */
function checkResetPassEligibility(
	organization: OrganizationRow,
	transactions: TransactionRow[],
	transaction: TransactionRow,
): SelfRefundEligibility {
	const amount = dec(transaction.amount);
	const tier = (Object.keys(DEV_PLAN_RESET_PASS_PRICES) as DevPlanTier[]).find(
		(t) => amount.eq(DEV_PLAN_RESET_PASS_PRICES[t]),
	);
	if (!tier) {
		return ineligible("unsupported_type");
	}
	const inventory =
		(tier === "lite"
			? organization.devPlanResetPassesLite
			: tier === "pro"
				? organization.devPlanResetPassesPro
				: organization.devPlanResetPassesMax) ?? 0;

	const refundedIds = new Set(
		transactions
			// Failed refunds count too: the pass clawback of a full refund stays.
			.filter(
				(t) =>
					(t.type === "credit_refund" || t.type === "subscription_refund") &&
					t.relatedTransactionId,
			)
			.map((t) => t.relatedTransactionId),
	);
	const tierPrice = dec(DEV_PLAN_RESET_PASS_PRICES[tier]);
	const newerUnrefundedSameTier = transactions.filter(
		(t) =>
			t.type === "dev_plan_reset_pass" &&
			isCompleted(t) &&
			!refundedIds.has(t.id) &&
			dec(t.amount).eq(tierPrice) &&
			(t.createdAt > transaction.createdAt ||
				(t.createdAt.getTime() === transaction.createdAt.getTime() &&
					t.id > transaction.id)),
	).length;
	if (newerUnrefundedSameTier >= inventory) {
		return ineligible("pass_already_used");
	}
	return { eligible: true };
}

/**
 * Decide whether a transaction can be self-refunded by the org owner.
 * `transactions` must be the org's complete transaction list (any order); the
 * same list the transactions endpoints already fetch.
 */
export function computeSelfRefundEligibility({
	organization,
	role,
	transactions,
	transaction,
	now = new Date(),
}: {
	organization: OrganizationRow;
	role: string | null | undefined;
	transactions: TransactionRow[];
	transaction: TransactionRow;
	now?: Date;
}): SelfRefundEligibility {
	if (!isSelfRefundCandidateType(transaction.type)) {
		return ineligible("unsupported_type");
	}
	if (!isCompleted(transaction)) {
		return ineligible("not_completed");
	}
	if (
		!dec(transaction.amount).gt(0) ||
		(!transaction.stripePaymentIntentId && !transaction.stripeInvoiceId)
	) {
		return ineligible("unsupported_type");
	}
	// A refund that failed in Stripe returned nothing, so it can be retried,
	// except a Reset Pass refund: its pass clawback is not undone.
	if (
		transactions.some(
			(t) =>
				(t.type === "credit_refund" || t.type === "subscription_refund") &&
				(t.status !== "failed" || transaction.type === "dev_plan_reset_pass") &&
				t.relatedTransactionId === transaction.id,
		)
	) {
		return ineligible("already_refunded");
	}
	const windowMs =
		transaction.type === "dev_plan_reset_pass"
			? RESET_PASS_SELF_REFUND_WINDOW_MS
			: SELF_REFUND_WINDOW_MS;
	if (now.getTime() - new Date(transaction.createdAt).getTime() > windowMs) {
		return ineligible("window_expired");
	}
	if (role !== "owner") {
		return ineligible("not_owner");
	}

	switch (transaction.type) {
		case "credit_topup":
			return checkCreditTopupEligibility(
				organization,
				transactions,
				transaction,
			);
		case "dev_plan_start":
		case "dev_plan_renewal":
		case "dev_plan_upgrade":
			return checkPlanEligibility(
				organization,
				transactions,
				transaction,
				"dev",
			);
		case "dev_plan_reset_pass":
			return checkResetPassEligibility(organization, transactions, transaction);
		case "chat_plan_start":
		case "chat_plan_renewal":
		case "chat_plan_upgrade":
			return checkPlanEligibility(
				organization,
				transactions,
				transaction,
				"chat",
			);
	}
}

/**
 * Issue the Stripe refund for an already-eligibility-checked transaction. All
 * bookkeeping is left to the webhooks: charge.refunded records the refund row
 * (credit_refund for top-ups, subscription_refund for plan payments — and, for
 * a dev/chat plan payment, cancels the Stripe subscription), and
 * the resulting customer.subscription.deleted resets the plan fields. Keeping
 * the cancellation in the webhook means it fires for every refund source, not
 * just this endpoint.
 *
 * `reason` and the optional `comments` are why the user says they are
 * refunding; they are stored before the refund is issued so the feedback
 * survives a Stripe failure.
 */
export async function executeSelfRefund({
	organization,
	transaction,
	userId,
	reason,
	comments,
}: {
	organization: OrganizationRow;
	transaction: TransactionRow;
	userId: string;
	reason: RefundReason;
	comments?: string;
}): Promise<{ stripeRefundId: string }> {
	if (!isRefundFeedbackComplete(reason, comments)) {
		throw new HTTPException(400, {
			message: "Tell us what happened so we know what to fix.",
		});
	}

	await db
		.insert(tables.refundFeedback)
		.values({
			organizationId: organization.id,
			userId,
			transactionId: transaction.id,
			kind: refundFeedbackKindForType(transaction.type),
			reason,
			comments: comments ?? null,
		})
		.onConflictDoUpdate({
			target: tables.refundFeedback.transactionId,
			set: { reason, comments: comments ?? null, userId },
		});

	const stripe = getStripe();

	let paymentIntentId = transaction.stripePaymentIntentId;
	if (!paymentIntentId && transaction.stripeInvoiceId) {
		// Plan payments record only the invoice id; resolve the payment intent
		// through the invoice's payments (stripe 18.x dropped invoice.payment_intent).
		const invoice = await stripe.invoices.retrieve(transaction.stripeInvoiceId);
		const paymentIntent = await getPaymentIntentFromInvoicePayments(invoice);
		paymentIntentId = paymentIntent?.id ?? null;
	}
	if (!paymentIntentId) {
		throw new HTTPException(400, {
			message: "No refundable payment found for this transaction",
		});
	}

	// The idempotency key makes double-clicks and races return the same refund
	// instead of issuing a second one. The failure count gives a retry after a
	// failed refund its own key, so Stripe doesn't replay the failed one.
	const failedRefunds = await countFailedRefunds(paymentIntentId);
	const refund = await stripe.refunds.create(
		{
			payment_intent: paymentIntentId,
			reason: "requested_by_customer",
		},
		{
			idempotencyKey: `self-refund-${transaction.id}${failedRefunds > 0 ? `-f${failedRefunds}` : ""}`,
		},
	);

	await logAuditEvent({
		organizationId: organization.id,
		userId,
		action: "payment.self_refund",
		resourceType: "payment",
		resourceId: transaction.id,
		metadata: {
			stripeRefundId: refund.id,
			transactionType: transaction.type,
			amount: transaction.amount,
		},
	});

	return { stripeRefundId: refund.id };
}
