import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import Stripe from "stripe";
import { z } from "zod";

import {
	DEVPASS_CHARGE_MODE,
	releaseDevPassTopUpGate,
} from "@/lib/devpass-charge.js";
import { createRoute } from "@/utils/create-route.js";

import {
	checkAndReserveTopUp,
	releaseTopUpReservation,
} from "@llmgateway/actions";
import { publishCreditChanges } from "@llmgateway/cache";
import {
	and,
	db,
	enqueueWebhookDeliveries,
	eq,
	inArray,
	isNull,
	ne,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	DEV_PLAN_RESET_PASS_PRICES,
	buildRefundDescription,
	getChatPlanCreditsLimit,
	getDevPlanCreditsLimit,
	getDevPlanRenewalCredits,
	getDevPlanUpgradeCredits,
	type ChatPlanCycle,
	type ChatPlanTier,
	type DevPlanCycle,
	type DevPlanTier,
} from "@llmgateway/shared";

import { devPlanInvoiceLine } from "./lib/dev-plan-invoice-line.js";
import {
	ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY,
	ENTERPRISE_LICENSE_FEE_TYPE,
	ENTERPRISE_LICENSE_FEE_PRODUCT_NAME,
} from "./lib/enterprise-license-fee.js";
import { computeReferralBonus } from "./lib/referral-bonus.js";
import { clawBackReferralEarnings } from "./lib/referral-eligibility.js";
import { posthog } from "./posthog.js";
import { getStripe, type StripeMode } from "./routes/payments.js";
import {
	claimDevPlanCardFingerprint,
	rememberDevPlanCardFingerprint,
} from "./utils/dev-plan-card-fingerprints.js";
import { getDevPlanTierFromInvoice } from "./utils/dev-plan-prices.js";
import {
	notifyAirsideListingPaid,
	notifyChatPlanCancelled,
	notifyChatPlanRenewed,
	notifyChatPlanResumed,
	notifyChatPlanSubscribed,
	notifyCreditsPurchased,
	notifyRefund,
	notifyDevPlanCancelled,
	notifyDevPlanRenewed,
	notifyDevPlanResumed,
	notifyDevPlanSubscribed,
	notifyResetPassPurchased,
} from "./utils/discord.js";
import {
	generateDevPlanCancellationFeedbackEmailHtml,
	generateDevPlanDuplicateCardEmailHtml,
	generatePaymentFailureEmailHtml,
	generateSubscriptionCancelledEmailHtml,
	sendTransactionalEmail,
} from "./utils/email.js";
import {
	generateAndEmailInvoice,
	buildInvoiceDataForTransaction,
} from "./utils/invoice.js";
import {
	resolveChatPlanBillingDetails,
	resolveDevPassBillingDetails,
	resolveInvoiceBillingDetails,
} from "./utils/plan-billing.js";
import { recordProviderListingPayment } from "./utils/provider-listing-payment.js";
import { sendReceiptEmail } from "./utils/receipt.js";

import type { InvoiceLineItem } from "./utils/invoice.js";
import type { ServerTypes } from "./vars.js";

export async function ensureStripeCustomer(
	organizationId: string,
): Promise<string> {
	// Claim the row under a lock so two concurrent callers (e.g. the
	// setup_intent.succeeded webhook racing a payment-intent request) can't
	// each create a Stripe customer. Losing that race orphans one customer
	// and strands any payment method attached to it, which later breaks
	// off-session charges with "PaymentMethod does not belong to the
	// Customer". The second caller blocks until the first commits, then
	// sees the persisted id.
	const { stripeCustomerId, created, billingEmail } = await db.transaction(
		async (tx) => {
			const [organization] = await tx
				.select()
				.from(tables.organization)
				.where(eq(tables.organization.id, organizationId))
				.for("update")
				.limit(1);

			if (!organization) {
				throw new Error(`Organization not found: ${organizationId}`);
			}

			if (organization.stripeCustomerId) {
				return {
					stripeCustomerId: organization.stripeCustomerId,
					created: false,
					billingEmail: organization.billingEmail,
				};
			}

			// Deterministic idempotency key: if Stripe creates the customer but
			// the surrounding DB transaction fails to commit, the retry returns
			// the already-created customer instead of minting a duplicate.
			const customer = await getStripe().customers.create(
				{
					email: organization.billingEmail,
					metadata: {
						organizationId,
					},
				},
				{
					idempotencyKey: `ensure-stripe-customer:${organizationId}`,
				},
			);

			await tx
				.update(tables.organization)
				.set({
					stripeCustomerId: customer.id,
				})
				.where(eq(tables.organization.id, organizationId));

			return {
				stripeCustomerId: customer.id,
				created: true,
				billingEmail: organization.billingEmail,
			};
		},
	);

	if (!created) {
		// Update existing customer email if billingEmail has changed
		await getStripe().customers.update(stripeCustomerId, {
			email: billingEmail,
		});
	}

	return stripeCustomerId;
}

/**
 * LLM SDK: ensure the end-customer has its own Stripe customer, separate
 * from the developer's org customer, so cards and receipts are per-end-user.
 */
export async function ensureEndCustomerStripeCustomer(
	endCustomerId: string,
	mode: StripeMode = "live",
): Promise<string> {
	// Claim the row under a lock so two concurrent top-ups for the same customer
	// can't each create a Stripe customer (orphaning one). The second caller
	// blocks until the first commits, then sees the persisted id.
	return await db.transaction(async (tx) => {
		const [endCustomer] = await tx
			.select()
			.from(tables.endCustomer)
			.where(eq(tables.endCustomer.id, endCustomerId))
			.for("update")
			.limit(1);

		if (!endCustomer) {
			throw new Error(`End customer not found: ${endCustomerId}`);
		}

		if (endCustomer.stripeCustomerId) {
			return endCustomer.stripeCustomerId;
		}

		// Deterministic idempotency key: if Stripe creates the customer but
		// the surrounding DB transaction fails to commit, the retry returns
		// the already-created customer instead of minting a duplicate.
		const customer = await getStripe(mode).customers.create(
			{
				email: endCustomer.email ?? undefined,
				name: endCustomer.name ?? undefined,
				metadata: {
					endCustomerId,
					projectId: endCustomer.projectId,
					organizationId: endCustomer.organizationId,
				},
			},
			{
				idempotencyKey: `ensure-end-customer-stripe-customer:${endCustomerId}`,
			},
		);

		await tx
			.update(tables.endCustomer)
			.set({ stripeCustomerId: customer.id })
			.where(eq(tables.endCustomer.id, endCustomerId));

		return customer.id;
	});
}

/**
 * Unified helper to resolve organizationId from various Stripe event sources
 * and validate that the organization exists in the database.
 */
async function resolveOrganizationFromStripeEvent(eventData: {
	metadata?: { organizationId?: string };
	customer?: string;
	subscription?: string;
	lines?: { data?: Array<{ metadata?: { organizationId?: string } }> };
}): Promise<{ organizationId: string; organization: any } | null> {
	let organizationId: string | null = null;

	// 1. Try to get organizationId from direct metadata
	if (eventData.metadata?.organizationId) {
		organizationId = eventData.metadata.organizationId;
		logger.debug("Found organizationId in direct metadata", { organizationId });
	}

	// 2. Check line items metadata (common in invoices)
	if (!organizationId && eventData.lines?.data) {
		logger.info(
			`Checking ${eventData.lines.data.length} line items for organizationId`,
		);
		for (const lineItem of eventData.lines.data) {
			if (lineItem.metadata?.organizationId) {
				organizationId = lineItem.metadata.organizationId;
				logger.info(
					`Found organizationId in line item metadata: ${organizationId}`,
				);
				break;
			}
		}
	}

	// 3. Try to get from subscription metadata if subscription ID is available
	if (!organizationId && eventData.subscription) {
		try {
			const stripeSubscription = await getStripe().subscriptions.retrieve(
				eventData.subscription,
			);
			if (stripeSubscription.metadata?.organizationId) {
				organizationId = stripeSubscription.metadata.organizationId;
				logger.info(
					`Found organizationId in subscription metadata: ${organizationId}`,
				);
			}
		} catch (error) {
			logger.error("Error retrieving subscription:", error as Error);
		}
	}

	// 4. Fallback: find organization by Stripe customer ID
	if (!organizationId && eventData.customer) {
		const organization = await db.query.organization.findFirst({
			where: {
				stripeCustomerId: eventData.customer,
			},
		});

		if (organization) {
			organizationId = organization.id;
			logger.info(
				`Found organizationId via customer lookup: ${organizationId}`,
			);
		}
	}

	if (!organizationId) {
		logger.error(`Organization not found for event data:`, {
			hasMetadata: !!eventData.metadata,
			customer: eventData.customer,
			subscription: eventData.subscription,
			lineItemsCount: eventData.lines?.data?.length ?? 0,
		});
		return null;
	}

	// Validate that the organization exists
	const organization = await db.query.organization.findFirst({
		where: {
			id: organizationId,
		},
	});

	if (!organization) {
		logger.error(
			`Organization with ID ${organizationId} does not exist in database`,
		);
		return null;
	}

	logger.info(
		`Successfully resolved organization: ${organization.name} (${organization.id})`,
	);
	return { organizationId, organization };
}

export const stripeRoutes = new OpenAPIHono<ServerTypes>();

const webhookHandler = createRoute({
	method: "post",
	path: "/webhook",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						received: z.boolean(),
					}),
				},
			},
			description: "Webhook received successfully",
		},
	},
});

/** A `stripe-signature` header the Stripe SDK cannot verify without crashing. */
class MalformedStripeSignatureError extends Error {}

const STRIPE_V1_SIGNATURE = /^[0-9a-f]+$/;

/**
 * The SDK's `secureCompare` throws a plain Error on an empty `v1` value and a
 * RangeError on a non-ASCII one, instead of StripeSignatureVerificationError.
 * Stripe always sends lowercase hex, so reject anything else before verifying.
 */
function assertWellFormedSignatureHeader(sig: string): void {
	for (const item of sig.split(",")) {
		const [key, value = ""] = item.split("=");
		if (key === "v1" && !STRIPE_V1_SIGNATURE.test(value)) {
			throw new MalformedStripeSignatureError(
				"stripe-signature header has a malformed v1 signature",
			);
		}
	}
}

/**
 * Verify a Stripe webhook signature against the live secret, then the sandbox
 * secret. Whichever verifies wins; if both are configured and neither matches,
 * the last error is rethrown so the handler returns 400.
 */
function constructWebhookEvent(
	body: string,
	sig: string,
): { event: Stripe.Event; mode: StripeMode } {
	assertWellFormedSignatureHeader(sig);
	const secrets: ReadonlyArray<[StripeMode, string | undefined]> = [
		["live", process.env.STRIPE_WEBHOOK_SECRET],
		["test", process.env.STRIPE_WEBHOOK_SECRET_TEST],
	];
	let lastError: Error | undefined;
	for (const [mode, secret] of secrets) {
		if (!secret) {
			continue;
		}
		try {
			return {
				event: getStripe(mode).webhooks.constructEvent(body, sig, secret),
				mode,
			};
		} catch (err) {
			lastError = err instanceof Error ? err : new Error(String(err));
		}
	}
	throw lastError ?? new Error("No Stripe webhook secret configured");
}

/**
 * Test-mode (sandbox) webhook events are only ever legitimate for LLM SDK
 * end-user wallet top-ups. Route them to the SDK handlers only — never the live
 * org billing handlers (credit top-ups, subscriptions, invoices) — even if the
 * test webhook endpoint is configured to forward broader event types. The
 * `payment_intent.*` handlers already gate on `kind === "end_user_topup"`, and
 * `charge.refunded` and the refund update events are restricted to end-user
 * top-up refunds here.
 */
async function handleTestModeWebhookEvent(event: Stripe.Event): Promise<void> {
	switch (event.type) {
		case "payment_intent.succeeded": {
			const pi = event.data.object;
			if (pi.metadata?.kind === "end_user_topup") {
				await handleEndUserTopUpSucceeded(pi, "test");
			} else {
				logger.warn("Ignoring non-SDK test-mode payment_intent.succeeded", {
					paymentIntentId: pi.id,
				});
			}
			break;
		}
		case "payment_intent.payment_failed": {
			const pi = event.data.object;
			logger.info("Test-mode payment intent failed", {
				paymentIntentId: pi.id,
				kind: pi.metadata?.kind,
			});
			break;
		}
		case "charge.refunded":
			await handleChargeRefunded(event, { endUserOnly: true });
			break;
		case "charge.refund.updated":
		case "refund.updated":
		case "refund.failed":
			await handleChargeRefundUpdated(event, { endUserOnly: true });
			break;
		default:
			logger.info(`Ignoring test-mode event: ${event.type}`);
	}
}

stripeRoutes.openapi(webhookHandler, async (c) => {
	const sig = c.req.header("stripe-signature");

	if (!sig) {
		throw new HTTPException(400, {
			message: "Missing stripe-signature header",
		});
	}

	try {
		const body = await c.req.raw.text();

		// Verify against the live secret first, then the sandbox secret. Stripe
		// signs test-mode events (from LLM SDK test secret keys topping up via the
		// sandbox) with STRIPE_WEBHOOK_SECRET_TEST, delivered to the same endpoint.
		const { event, mode } = constructWebhookEvent(body, sig);

		logger.info("Stripe webhook received", {
			eventId: event.id,
			eventType: event.type,
			mode,
		});

		// Sandbox events must never reach the live org billing handlers — only the
		// SDK end-user wallet flow operates in test mode.
		if (mode === "test") {
			await handleTestModeWebhookEvent(event);
			return c.json({ received: true });
		}

		switch (event.type) {
			case "payment_intent.succeeded":
				await handlePaymentIntentSucceeded(event);
				break;
			case "payment_intent.payment_failed":
				await handlePaymentIntentFailed(event);
				break;
			case "setup_intent.succeeded":
				await handleSetupIntentSucceeded(event);
				break;
			case "checkout.session.completed":
				await handleCheckoutSessionCompleted(event);
				break;
			case "checkout.session.async_payment_succeeded": {
				// Delayed payment methods settle after `completed` fired with
				// payment_status "unpaid". Only the airside listing fee opts into
				// this event; other checkout flows settle synchronously.
				const settledSession = event.data.object as Stripe.Checkout.Session;
				if (settledSession.metadata?.type === "airside_listing_fee") {
					await handleAirsideListingCheckout(settledSession);
				}
				break;
			}
			case "invoice.payment_succeeded":
				await handleInvoicePaymentSucceeded(event);
				break;
			case "invoice.paid":
				await handleInvoicePaymentSucceeded(event);
				break;
			case "invoice.payment_failed":
				await handleInvoicePaymentFailed(event);
				break;
			case "customer.subscription.created":
				await handleSubscriptionCreated(event);
				break;
			case "customer.subscription.updated":
				await handleSubscriptionUpdated(event);
				break;
			case "customer.subscription.deleted":
				await handleSubscriptionDeleted(event);
				break;
			case "charge.refunded":
				await handleChargeRefunded(event);
				break;
			case "charge.refund.updated":
			case "refund.updated":
			case "refund.failed":
				await handleChargeRefundUpdated(event);
				break;
			default:
				logger.warn(`Unhandled event type: ${event.type}`);
		}

		return c.json({ received: true });
	} catch (error) {
		// Signature verification failures are almost always spoofed/bogus traffic
		// hitting the public webhook endpoint (e.g. a `fake_signature` header). They
		// are not actionable, so log at warn level and still return 400 rather than
		// raising an error alert.
		if (
			error instanceof Stripe.errors.StripeSignatureVerificationError ||
			error instanceof MalformedStripeSignatureError
		) {
			logger.warn("Ignoring Stripe webhook with invalid signature", {
				message: error.message,
			});
			throw new HTTPException(400, { message: "Invalid signature" });
		}
		logger.error("Webhook error:", error as Error);
		throw new HTTPException(400, {
			message: `Webhook error: ${error instanceof Error ? error.message : "Unknown error"}`,
		});
	}
});

/**
 * Resolve the card fingerprint used for a Stripe subscription. Returns null
 * when the subscription is paid by a non-card payment method (SEPA, etc.) or
 * when the payment method is missing for any reason.
 */
async function getSubscriptionCardFingerprint(
	subscriptionId: string,
): Promise<string | null> {
	try {
		const subscription = await getStripe().subscriptions.retrieve(
			subscriptionId,
			{ expand: ["default_payment_method"] },
		);

		const defaultPaymentMethod = subscription.default_payment_method;
		let paymentMethod: Stripe.PaymentMethod | null = null;

		if (defaultPaymentMethod) {
			paymentMethod =
				typeof defaultPaymentMethod === "string"
					? await getStripe().paymentMethods.retrieve(defaultPaymentMethod)
					: defaultPaymentMethod;
		} else if (subscription.latest_invoice) {
			const invoiceId =
				typeof subscription.latest_invoice === "string"
					? subscription.latest_invoice
					: subscription.latest_invoice.id;
			if (invoiceId) {
				const invoice = await getStripe().invoices.retrieve(invoiceId, {
					expand: ["payment_intent"],
				});
				const paymentIntent = (invoice as any).payment_intent as
					Stripe.PaymentIntent | string | null | undefined;
				const pi =
					typeof paymentIntent === "string"
						? await getStripe().paymentIntents.retrieve(paymentIntent)
						: paymentIntent;
				const pm = pi?.payment_method;
				if (pm) {
					paymentMethod =
						typeof pm === "string"
							? await getStripe().paymentMethods.retrieve(pm)
							: pm;
				}
			}
		}

		if (!paymentMethod || paymentMethod.type !== "card") {
			return null;
		}
		return paymentMethod.card?.fingerprint ?? null;
	} catch (error) {
		logger.error(
			`Failed to resolve card fingerprint for subscription ${subscriptionId}`,
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

export type FinalizeDevPlanResult =
	| { status: "ok"; subscriptionId: string }
	| {
			status: "requires_action";
			subscriptionId: string;
			clientSecret: string;
			paymentMethodId?: string;
	  }
	| {
			status: "payment_pending";
			subscriptionId: string;
			subscriptionStatus?: string;
			invoiceId?: string;
			invoiceStatus?: string | null;
			paymentIntentStatus?: string;
			hasClientSecret?: boolean;
	  }
	| { status: "duplicate_card"; conflictingOrgId: string }
	| { status: "already_processed"; subscriptionId: string | null }
	| { status: "no_payment_method" }
	| { status: "invalid_session"; reason: string };

// The current billing period end lives on the subscription item in current
// Stripe API versions. Only persist it after payment is confirmed.
function getSubscriptionPeriodEnd(
	subscription: Stripe.Subscription,
): Date | null {
	const periodEnd = subscription.items.data[0]?.current_period_end;
	return periodEnd ? new Date(periodEnd * 1000) : null;
}

function getInvoicePeriodEnd(invoice: Stripe.Invoice): Date | null {
	const periodEnd = invoice.lines.data.reduce(
		(max, line) => Math.max(max, line.period?.end ?? 0),
		0,
	);
	return periodEnd ? new Date(periodEnd * 1000) : null;
}

function isStripePaymentIntent(value: unknown): value is Stripe.PaymentIntent {
	if (!value || typeof value !== "object") {
		return false;
	}
	return (value as { object?: unknown }).object === "payment_intent";
}

function getSubscriptionPaymentIntent(
	subscription: Stripe.Subscription,
): Stripe.PaymentIntent | null {
	const latestInvoice = subscription.latest_invoice;
	if (
		!latestInvoice ||
		typeof latestInvoice === "string" ||
		!("payment_intent" in latestInvoice)
	) {
		return null;
	}

	const { payment_intent: paymentIntent } = latestInvoice as {
		payment_intent?: unknown;
	};
	if (!paymentIntent || typeof paymentIntent === "string") {
		return null;
	}

	return isStripePaymentIntent(paymentIntent) ? paymentIntent : null;
}

function getInvoiceConfirmationClientSecret(
	invoice: Stripe.Invoice,
): string | null {
	const confirmationSecret = invoice.confirmation_secret;
	return confirmationSecret?.client_secret ?? null;
}

export async function getPaymentIntentFromInvoicePayments(
	invoice: Stripe.Invoice,
): Promise<Stripe.PaymentIntent | null> {
	let invoicePayments = invoice.payments?.data ?? [];
	if (invoicePayments.length === 0) {
		const listedPayments = await getStripe().invoicePayments.list({
			invoice: invoice.id,
			limit: 10,
		});
		invoicePayments = listedPayments.data;
	}

	for (const invoicePayment of invoicePayments) {
		const paymentIntent = invoicePayment.payment.payment_intent;
		if (!paymentIntent) {
			continue;
		}
		if (typeof paymentIntent !== "string") {
			if (isStripePaymentIntent(paymentIntent)) {
				return paymentIntent;
			}
			continue;
		}
		const retrieved = await getStripe().paymentIntents.retrieve(paymentIntent);
		return isStripePaymentIntent(retrieved) ? retrieved : null;
	}

	return null;
}

async function getSubscriptionInvoice(
	subscription: Stripe.Subscription,
): Promise<Stripe.Invoice | null> {
	const latestInvoice = subscription.latest_invoice;
	if (!latestInvoice) {
		return null;
	}
	if (typeof latestInvoice !== "string") {
		return latestInvoice;
	}

	return await getStripe().invoices.retrieve(latestInvoice, {
		expand: ["payment_intent"],
	});
}

export async function getSubscriptionPaymentConfirmation(
	subscription: Stripe.Subscription,
): Promise<{
	paymentIntent: Stripe.PaymentIntent | null;
	clientSecret: string | null;
	invoice: Stripe.Invoice | null;
}> {
	const invoice = await getSubscriptionInvoice(subscription);
	if (!invoice) {
		return { paymentIntent: null, clientSecret: null, invoice: null };
	}

	let paymentIntent = getSubscriptionPaymentIntent(subscription);
	if (!paymentIntent) {
		const { payment_intent: invoicePaymentIntent } = invoice as {
			payment_intent?: unknown;
		};
		if (
			invoicePaymentIntent &&
			typeof invoicePaymentIntent !== "string" &&
			isStripePaymentIntent(invoicePaymentIntent)
		) {
			paymentIntent = invoicePaymentIntent;
		}
	}
	paymentIntent ??= await getPaymentIntentFromInvoicePayments(invoice);

	return {
		paymentIntent,
		clientSecret:
			paymentIntent?.client_secret ??
			getInvoiceConfirmationClientSecret(invoice),
		invoice,
	};
}

function getPaymentPendingResult({
	subscription,
	invoice,
	paymentIntent,
	clientSecret,
}: {
	subscription: Stripe.Subscription;
	invoice: Stripe.Invoice | null;
	paymentIntent: Stripe.PaymentIntent | null;
	clientSecret: string | null;
}): FinalizeDevPlanResult {
	logger.info("Dev plan subscription payment is pending", {
		subscriptionId: subscription.id,
		subscriptionStatus: subscription.status,
		invoiceId: invoice?.id,
		invoiceStatus: invoice?.status,
		paymentIntentId: paymentIntent?.id,
		paymentIntentStatus: paymentIntent?.status,
		hasClientSecret: Boolean(clientSecret),
	});

	return {
		status: "payment_pending",
		subscriptionId: subscription.id,
		subscriptionStatus: subscription.status,
		invoiceId: invoice?.id,
		invoiceStatus: invoice?.status,
		paymentIntentStatus: paymentIntent?.status,
		hasClientSecret: Boolean(clientSecret),
	};
}

async function findDevPlanSubscriptionForSetupSession(
	customerId: string,
	sessionId: string,
): Promise<Stripe.Subscription | null> {
	const subscriptions = await getStripe().subscriptions.list({
		customer: customerId,
		status: "all",
		limit: 100,
	});
	const existing = subscriptions.data.find(
		(subscription) => subscription.metadata?.setupSessionId === sessionId,
	);
	if (!existing) {
		return null;
	}

	return await getStripe().subscriptions.retrieve(existing.id, {
		expand: ["latest_invoice.payment_intent"],
	});
}

/**
 * Cancel stale DevPass subscriptions left on the customer by an earlier checkout
 * attempt. A setup-mode checkout creates one subscription per setup session, so
 * a first attempt whose payment never completes leaves a dangling `incomplete`
 * subscription that later flips to `incomplete_expired` — emitting events for a
 * plan the org never activated and, before the id-gating fix, freezing the
 * active plan's credits. Before activating the current session's subscription we
 * cancel those dangling attempts so the customer is never left with duplicate
 * DevPass subscriptions. The current session's own subscription is matched by
 * `setupSessionId` and never cancelled — which also keeps this safe under the
 * finalize/webhook race (both runs share the same session id).
 */
async function cancelStaleDevPlanSubscriptions(
	customerId: string,
	currentSessionId: string,
): Promise<void> {
	const subscriptions = await getStripe().subscriptions.list({
		customer: customerId,
		status: "all",
		limit: 100,
	});
	const stale = subscriptions.data.filter(
		(s) =>
			s.metadata?.subscriptionType === "dev_plan" &&
			s.metadata?.setupSessionId !== currentSessionId &&
			(s.status === "incomplete" || s.status === "past_due"),
	);
	for (const s of stale) {
		try {
			await getStripe().subscriptions.cancel(s.id);
			logger.info(
				`Cancelled stale DevPass subscription ${s.id} (status ${s.status}) for customer ${customerId}`,
			);
		} catch (err) {
			logger.warn(`Failed to cancel stale DevPass subscription ${s.id}`, {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

/**
 * Collapse duplicate copies of a card down to a single payment method. Each
 * setup session saves the card as a fresh PaymentMethod object, so a retried
 * checkout would otherwise leave several PaymentMethods for the same physical
 * card on the customer. Keeps `keepPaymentMethodId` and detaches every other
 * payment method that shares its fingerprint.
 */
async function detachDuplicateCardPaymentMethods(
	customerId: string,
	keepPaymentMethodId: string,
	fingerprint: string | null,
): Promise<void> {
	if (!fingerprint) {
		return;
	}
	const paymentMethods = await getStripe().paymentMethods.list({
		customer: customerId,
		type: "card",
		limit: 100,
	});
	const duplicates = paymentMethods.data.filter(
		(pm) =>
			pm.id !== keepPaymentMethodId && pm.card?.fingerprint === fingerprint,
	);
	for (const pm of duplicates) {
		try {
			await getStripe().paymentMethods.detach(pm.id);
			logger.info(
				`Detached duplicate card ${pm.id} (fingerprint ${fingerprint}) from customer ${customerId}`,
			);
		} catch (err) {
			logger.warn(`Failed to detach duplicate card ${pm.id}`, {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

async function resolvePaymentMethodFromSetupSession(
	session: Stripe.Checkout.Session,
): Promise<Stripe.PaymentMethod | null> {
	let setupIntent: Stripe.SetupIntent | null = null;
	const rawSetupIntent = session.setup_intent;
	if (typeof rawSetupIntent === "string") {
		setupIntent = await getStripe().setupIntents.retrieve(rawSetupIntent);
	} else if (rawSetupIntent) {
		setupIntent = rawSetupIntent;
	}

	if (!setupIntent?.payment_method) {
		return null;
	}

	const pm = setupIntent.payment_method;
	if (typeof pm === "string") {
		return await getStripe().paymentMethods.retrieve(pm);
	}
	return pm;
}

/**
 * Whether the one-card-per-DevPass-account rule is enforced. Disabled in local
 * development so the same Stripe test card (e.g. 4242 4242 4242 4242) can be
 * reused across dev accounts without hitting `duplicate_card`. Stays enforced
 * in test and production.
 */
export function isDevPlanCardDedupeEnforced(): boolean {
	return process.env.NODE_ENV !== "development";
}

// The plan chooser's pay-as-you-go opt-in travels through checkout metadata
// as "true"/"false"; absent means the org keeps its existing setting.
function parseDevPlanPaygEnabled(
	value: string | undefined,
): boolean | undefined {
	return value === "true" ? true : value === "false" ? false : undefined;
}

/**
 * Finalize a DevPass setup-mode checkout session: verify the card fingerprint
 * is not already in use by another organization, then create the Stripe
 * subscription server-side. Idempotent: safe to call from both the
 * /dev-plans/finalize endpoint (user-triggered after redirect) and the
 * checkout.session.completed webhook (fallback if the user closes the tab).
 *
 * Critically, no Stripe subscription is created — and no charge is issued —
 * when the card is a duplicate. The duplicate payment method is detached
 * from the customer so it isn't accidentally reused later.
 */
// Pass expectedOrganizationId when a caller-supplied session id must belong to
// that org; the webhook omits it because Stripe vouches for the session.
export async function finalizeDevPlanSetupSession(
	sessionId: string,
	expectedOrganizationId?: string,
): Promise<FinalizeDevPlanResult> {
	let session: Stripe.Checkout.Session;
	try {
		session = await getStripe().checkout.sessions.retrieve(sessionId);
	} catch (error) {
		if (
			error instanceof Stripe.errors.StripeInvalidRequestError &&
			error.code === "resource_missing"
		) {
			logger.warn("Dev plan finalize: checkout session not found", {
				sessionId,
			});
			return { status: "invalid_session", reason: "not_found" };
		}
		throw error;
	}

	if (session.mode !== "setup") {
		return { status: "invalid_session", reason: "not_setup_mode" };
	}

	const metadata = session.metadata ?? {};
	if (metadata.subscriptionType !== "dev_plan") {
		return { status: "invalid_session", reason: "not_dev_plan" };
	}

	const organizationId = metadata.organizationId;
	const devPlanTier = metadata.devPlan as DevPlanTier | undefined;
	const devPlanCycle: DevPlanCycle =
		metadata.devPlanCycle === "annual" ? "annual" : "monthly";
	const priceId = metadata.priceId;
	const userEmail = metadata.userEmail;
	const devPlanPaygEnabled = parseDevPlanPaygEnabled(
		metadata.devPlanPaygEnabled,
	);

	if (!organizationId || !devPlanTier || !priceId) {
		return { status: "invalid_session", reason: "missing_metadata" };
	}

	if (expectedOrganizationId && organizationId !== expectedOrganizationId) {
		return { status: "invalid_session", reason: "org_mismatch" };
	}

	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
	});
	if (!organization) {
		return { status: "invalid_session", reason: "org_not_found" };
	}

	if (
		organization.devPlan !== "none" &&
		organization.devPlanStripeSubscriptionId
	) {
		return {
			status: "already_processed",
			subscriptionId: organization.devPlanStripeSubscriptionId,
		};
	}

	const paymentMethod = await resolvePaymentMethodFromSetupSession(session);
	if (!paymentMethod) {
		return { status: "no_payment_method" };
	}

	const fingerprint =
		paymentMethod.type === "card"
			? (paymentMethod.card?.fingerprint ?? null)
			: null;

	if (fingerprint && isDevPlanCardDedupeEnforced()) {
		const conflictingOrg = await claimDevPlanCardFingerprint(
			organizationId,
			fingerprint,
		);
		if (conflictingOrg) {
			try {
				await getStripe().paymentMethods.detach(paymentMethod.id);
			} catch (err) {
				logger.warn(
					`Failed to detach duplicate dev plan card ${paymentMethod.id}`,
					{
						error: err instanceof Error ? err.message : String(err),
					},
				);
			}

			logger.warn(
				`Rejecting dev plan setup ${sessionId} for org ${organizationId}: card fingerprint already used by org ${conflictingOrg.id}`,
			);

			posthog.capture({
				distinctId: "organization",
				event: "dev_plan_blocked_duplicate_card",
				groups: { organization: organizationId },
				properties: {
					organization: organizationId,
					conflictingOrganization: conflictingOrg.id,
					sessionId,
				},
			});

			const notifyEmail = userEmail ?? organization.billingEmail;
			if (notifyEmail) {
				try {
					await sendTransactionalEmail({
						to: notifyEmail,
						organizationId: organization.id,
						subject: "DevPass activation failed — card already in use",
						html: generateDevPlanDuplicateCardEmailHtml(organization.name),
					});
				} catch (err) {
					logger.error(
						"Failed to send dev plan duplicate-card email",
						err instanceof Error ? err : new Error(String(err)),
					);
				}
			}

			return {
				status: "duplicate_card",
				conflictingOrgId: conflictingOrg.id,
			};
		}
	}

	const stripeCustomerId = await ensureStripeCustomer(organizationId);

	// A setup session activates one subscription. Once that plan ends the org's
	// devPlan columns are cleared, so only the subscription's own status tells a
	// replayed session from a fresh one.
	const existingSubscription = await findDevPlanSubscriptionForSetupSession(
		stripeCustomerId,
		sessionId,
	);
	if (
		existingSubscription?.status === "canceled" ||
		existingSubscription?.status === "incomplete_expired"
	) {
		return { status: "invalid_session", reason: "subscription_ended" };
	}

	await getStripe().customers.update(stripeCustomerId, {
		invoice_settings: { default_payment_method: paymentMethod.id },
	});

	// Prevent duplicate DevPass subscriptions/cards from a retried checkout. A
	// failed first attempt leaves a dangling `incomplete` subscription and a
	// duplicate copy of the card on the customer; cancel the former and detach the
	// latter before creating/activating this session's subscription. Cancel stale
	// subscriptions before detaching cards so we never detach a card still
	// referenced by a live subscription.
	await cancelStaleDevPlanSubscriptions(stripeCustomerId, sessionId);
	await detachDuplicateCardPaymentMethods(
		stripeCustomerId,
		paymentMethod.id,
		fingerprint,
	);

	// The /finalize endpoint and the checkout.session.completed webhook can
	// race for the same setup session. We guard against duplicate subscription
	// creation on two levels: (1) a deterministic Stripe idempotency key
	// derived from org+session so a second `subscriptions.create()` call
	// returns the same subscription instead of a new one; (2) an atomic
	// conditional UPDATE that only writes the dev plan state if no other
	// writer has filled in devPlanStripeSubscriptionId yet — the loser then
	// reports already_processed so it doesn't double-insert the transaction
	// row or re-send notifications.
	const stripeIdempotencyKey = `devpass-sub:${organizationId}:${sessionId}`;
	const subscription =
		existingSubscription ??
		(await getStripe().subscriptions.create(
			{
				customer: stripeCustomerId,
				items: [{ price: priceId }],
				default_payment_method: paymentMethod.id,
				// No 3DS request here: the setup Checkout already authenticated the
				// card, and subscription payment settings apply to every renewal.
				payment_behavior: "default_incomplete",
				metadata: {
					organizationId,
					subscriptionType: "dev_plan",
					devPlan: devPlanTier,
					devPlanCycle,
					setupSessionId: sessionId,
					userEmail: userEmail ?? "",
					...(devPlanPaygEnabled !== undefined
						? { devPlanPaygEnabled: String(devPlanPaygEnabled) }
						: {}),
				},
				expand: ["latest_invoice.payment_intent"],
			},
			{ idempotencyKey: stripeIdempotencyKey },
		));

	const { paymentIntent, clientSecret, invoice } =
		await getSubscriptionPaymentConfirmation(subscription);
	if (
		clientSecret &&
		((paymentIntent &&
			(paymentIntent.status === "requires_action" ||
				paymentIntent.status === "requires_confirmation" ||
				paymentIntent.status === "requires_payment_method")) ||
			(!paymentIntent &&
				(subscription.status === "incomplete" ||
					subscription.status === "past_due")))
	) {
		return {
			status: "requires_action",
			subscriptionId: subscription.id,
			clientSecret,
			paymentMethodId: paymentMethod.id,
		};
	}
	if (paymentIntent && paymentIntent.status !== "succeeded") {
		return getPaymentPendingResult({
			subscription,
			invoice,
			paymentIntent,
			clientSecret,
		});
	}
	if (
		!paymentIntent &&
		(subscription.status === "incomplete" || subscription.status === "past_due")
	) {
		return getPaymentPendingResult({
			subscription,
			invoice,
			paymentIntent,
			clientSecret,
		});
	}

	const creditsLimit = getDevPlanCreditsLimit(devPlanTier);

	const claimed = await db
		.update(tables.organization)
		.set({
			devPlan: devPlanTier,
			devPlanCreditsLimit: creditsLimit.toString(),
			devPlanCreditsUsed: "0",
			devPlanIncludedResetPassesUsed: 0,
			devPlanBillingCycleStart: new Date(),
			devPlanExpiresAt: getSubscriptionPeriodEnd(subscription),
			devPlanStripeSubscriptionId: subscription.id,
			devPlanCancelled: false,
			devPlanCycle,
			devPlanCardFingerprint: fingerprint,
			...(devPlanPaygEnabled !== undefined ? { devPlanPaygEnabled } : {}),
			subscriptionPaymentStatus: "current",
		})
		.where(
			and(
				eq(tables.organization.id, organizationId),
				isNull(tables.organization.devPlanStripeSubscriptionId),
			),
		)
		.returning({ id: tables.organization.id });

	if (claimed.length === 0) {
		logger.info(
			`Dev plan finalize lost the race for org ${organizationId} session ${sessionId}; another path already activated subscription ${subscription.id}`,
		);
		return { status: "already_processed", subscriptionId: subscription.id };
	}
	await rememberDevPlanCardFingerprint(organizationId, fingerprint);

	logger.info(
		`Successfully activated dev plan ${devPlanTier} for organization ${organizationId} with ${creditsLimit} credits via setup-mode checkout`,
	);

	const latestInvoice = subscription.latest_invoice;
	const stripeInvoiceId =
		typeof latestInvoice === "string"
			? latestInvoice
			: (latestInvoice?.id ?? undefined);
	const invoiceAmount =
		typeof latestInvoice === "object" && latestInvoice
			? stripeAmountToDecimal(latestInvoice.amount_paid).toString()
			: "0";
	const invoiceCurrency = (
		typeof latestInvoice === "object" && latestInvoice
			? latestInvoice.currency
			: "usd"
	).toUpperCase();

	const existing = stripeInvoiceId
		? await db.query.transaction.findFirst({
				where: { stripeInvoiceId: { eq: stripeInvoiceId } },
			})
		: null;

	if (!existing) {
		const [transaction] = await db
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "dev_plan_start",
				amount: invoiceAmount,
				creditAmount: creditsLimit.toString(),
				currency: invoiceCurrency,
				status: "completed",
				stripeInvoiceId,
				description: `Dev Plan ${devPlanTier.toUpperCase()} started via Stripe Checkout`,
			})
			.returning();

		try {
			const billingDetails = await resolveDevPassBillingDetails(organization);
			await generateAndEmailInvoice({
				organizationId: organization.id,
				invoiceNumber: transaction.id,
				invoiceDate: new Date(),
				organizationName: organization.name,
				...billingDetails,
				lineItems: [
					{
						description: `Dev Plan ${devPlanTier.toUpperCase()} ($${creditsLimit} credits included)`,
						amount: parseFloat(invoiceAmount),
					},
				],
				currency: invoiceCurrency,
			});
		} catch (e) {
			logger.error(
				"Invoice email failed (dev plan finalize); suppressing failure",
				e as Error,
			);
		}
	}

	posthog.groupIdentify({
		groupType: "organization",
		groupKey: organizationId,
		properties: { name: organization.name },
	});
	posthog.capture({
		distinctId: await resolvePurchaserDistinctId(
			userEmail,
			organization.billingEmail,
		),
		event: "dev_plan_started",
		groups: { organization: organizationId },
		properties: {
			devPlan: devPlanTier,
			creditsLimit,
			organization: organizationId,
			subscriptionId: subscription.id,
			source: "stripe_checkout_setup",
		},
	});

	const subscribedEmail = userEmail ?? organization.billingEmail;
	if (subscribedEmail) {
		const subscribedUser = await db.query.user.findFirst({
			where: { email: { eq: subscribedEmail } },
		});
		await notifyDevPlanSubscribed(
			subscribedEmail,
			subscribedUser?.name,
			devPlanTier,
			devPlanCycle,
			parseFloat(invoiceAmount),
			invoiceCurrency,
		);
	}

	return { status: "ok", subscriptionId: subscription.id };
}

/**
 * Same one-card-one-org policy as DevPass — cancels a chat plan subscription
 * that was rejected because the card already activated a chat plan on another
 * organization.
 */
async function rejectDuplicateChatPlanSubscription(
	subscriptionId: string,
	reason: string,
) {
	try {
		await getStripe().subscriptions.cancel(subscriptionId, {
			invoice_now: false,
			prorate: false,
		});
	} catch (error) {
		logger.error(
			`Failed to cancel duplicate chat plan subscription ${subscriptionId}: ${reason}`,
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function handleCheckoutSessionCompleted(
	event: Stripe.CheckoutSessionCompletedEvent,
) {
	const session = event.data.object;
	const { customer, metadata, subscription } = session;

	logger.info(
		`Processing checkout session completed for customer: ${customer}, subscription: ${subscription}, mode: ${session.mode}`,
	);

	// DevPass uses setup-mode checkout so the card is collected without
	// charging. We verify the card fingerprint and create the subscription
	// server-side via finalizeDevPlanSetupSession. The /dev-plans/finalize
	// endpoint also calls the same helper when the user lands back on the
	// dashboard; this webhook is the fallback if the user closes the tab.
	if (session.mode === "setup" && metadata?.subscriptionType === "dev_plan") {
		try {
			const result = await finalizeDevPlanSetupSession(session.id);
			logger.info(
				`Dev plan setup-mode finalize result for session ${session.id}: ${result.status}`,
			);
		} catch (error) {
			logger.error(
				`Error finalizing dev plan setup session ${session.id}`,
				error instanceof Error ? error : new Error(String(error)),
			);
			if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) {
				throw error;
			}
		}
		return;
	}

	if (!subscription && metadata?.type === "credit_topup") {
		await handleCreditTopUpCheckout(session);
		return;
	}

	if (!subscription && metadata?.type === "provider_listing") {
		await handleProviderListingCheckout(session);
		return;
	}

	if (!subscription && metadata?.type === "airside_listing_fee") {
		await handleAirsideListingCheckout(session);
		return;
	}

	if (!subscription) {
		logger.info("Not a subscription checkout session, skipping");
		return;
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
		subscription:
			typeof subscription === "string" ? subscription : subscription?.id,
	});

	if (!result) {
		logger.error(
			`Organization not found for customer: ${customer}, subscription: ${subscription}`,
		);
		return;
	}

	const { organizationId, organization } = result;
	const subscriptionId =
		typeof subscription === "string" ? subscription : subscription?.id;

	// Check if this is a dev plan subscription
	const isDevPlan = metadata?.subscriptionType === "dev_plan";
	const devPlanTier = metadata?.devPlan as DevPlanTier | undefined;
	const devPlanCycle: DevPlanCycle =
		metadata?.devPlanCycle === "annual" ? "annual" : "monthly";

	// Check if this is a chat plan subscription
	const isChatPlan = metadata?.subscriptionType === "chat_plan";
	const chatPlanTier = metadata?.chatPlan as ChatPlanTier | undefined;
	// Chat plans are monthly only.
	const chatPlanCycle: ChatPlanCycle = "monthly";

	logger.info(
		`Found organization: ${organization.name} (${organization.id}), current plan: ${organization.plan}, isDevPlan: ${isDevPlan}, isChatPlan: ${isChatPlan}`,
	);

	try {
		if (isChatPlan && chatPlanTier) {
			// Same card-fingerprint dedupe as dev plans — prevents a single card
			// from claiming the included chat plan allowance across multiple orgs.
			const fingerprint = subscriptionId
				? await getSubscriptionCardFingerprint(subscriptionId)
				: null;

			if (fingerprint) {
				const conflictingOrg = await db.query.organization.findFirst({
					where: {
						chatPlanCardFingerprint: { eq: fingerprint },
						id: { ne: organizationId },
					},
				});

				if (conflictingOrg) {
					logger.warn(
						`Rejecting duplicate chat plan subscription ${subscriptionId} for organization ${organizationId}: card fingerprint already claimed by organization ${conflictingOrg.id}`,
					);
					await rejectDuplicateChatPlanSubscription(
						subscriptionId!,
						"duplicate_card_fingerprint",
					);
					posthog.capture({
						distinctId: "organization",
						event: "chat_plan_blocked_duplicate_card",
						groups: {
							organization: organizationId,
						},
						properties: {
							organization: organizationId,
							conflictingOrganization: conflictingOrg.id,
							subscriptionId,
						},
					});
					return;
				}
			}

			const creditsLimit = getChatPlanCreditsLimit(chatPlanTier);

			// Only this handler sets chatPlanStripeSubscriptionId, so a match means
			// the checkout was already processed; a redelivery must not reset usage.
			const activated = await db
				.update(tables.organization)
				.set({
					chatPlan: chatPlanTier,
					chatPlanCreditsLimit: creditsLimit.toString(),
					chatPlanCreditsUsed: "0",
					chatPlanBillingCycleStart: new Date(),
					chatPlanStripeSubscriptionId: subscriptionId,
					chatPlanCancelled: false,
					chatPlanCycle,
					chatPlanCardFingerprint: fingerprint,
					subscriptionPaymentStatus: "current",
				})
				.where(
					and(
						eq(tables.organization.id, organizationId),
						// Without a subscription id there is nothing to match a redelivery
						// on, so keep activating as before.
						subscriptionId
							? sql`${tables.organization.chatPlanStripeSubscriptionId} IS DISTINCT FROM ${subscriptionId}`
							: undefined,
					),
				)
				.returning({ id: tables.organization.id });
			// Still fall through on a redelivery: the invoice-keyed transaction
			// insert below is deduplicated and may not have run the first time.
			if (activated.length === 0) {
				logger.info(
					`Chat plan already activated for subscription ${subscriptionId}; not resetting usage on redelivered checkout`,
				);
			} else {
				void publishCreditChanges([organizationId]);
				logger.info(
					`Successfully activated chat plan ${chatPlanTier} for organization ${organizationId} with ${creditsLimit} credits`,
				);
			}

			const stripeInvoiceId = session.invoice as string | undefined;
			const existing = stripeInvoiceId
				? await db.query.transaction.findFirst({
						where: {
							stripeInvoiceId: {
								eq: stripeInvoiceId,
							},
						},
					})
				: null;

			if (!existing) {
				const [transaction] = await db
					.insert(tables.transaction)
					.values({
						organizationId,
						type: "chat_plan_start",
						amount: stripeAmountToDecimal(session.amount_total).toString(),
						creditAmount: creditsLimit.toString(),
						currency: (session.currency ?? "USD").toUpperCase(),
						status: "completed",
						stripeInvoiceId: stripeInvoiceId,
						description: `Lounge ${chatPlanTier.toUpperCase()} membership started via Stripe Checkout`,
					})
					// A concurrent delivery may insert the invoice-keyed row first.
					.onConflictDoNothing()
					.returning();

				if (transaction) {
					try {
						const billingDetails =
							await resolveChatPlanBillingDetails(organization);
						await generateAndEmailInvoice({
							organizationId: organization.id,
							invoiceNumber: transaction.id,
							invoiceDate: new Date(),
							organizationName: organization.name,
							...billingDetails,
							lineItems: [
								{
									description: `Lounge ${chatPlanTier.toUpperCase()} membership ($${creditsLimit} credits included)`,
									amount: stripeAmountToDecimal(
										session.amount_total,
									).toNumber(),
								},
							],
							currency: (session.currency ?? "USD").toUpperCase(),
						});
					} catch (e) {
						logger.error(
							"Invoice email failed (chat plan checkout); suppressing webhook failure",
							e as Error,
						);
					}
				}
			}

			posthog.groupIdentify({
				groupType: "organization",
				groupKey: organizationId,
				properties: {
					name: organization.name,
				},
			});
			posthog.capture({
				distinctId: await resolvePurchaserDistinctId(
					metadata?.userEmail,
					organization.billingEmail,
				),
				event: "chat_plan_started",
				groups: {
					organization: organizationId,
				},
				properties: {
					chatPlan: chatPlanTier,
					creditsLimit: creditsLimit,
					organization: organizationId,
					subscriptionId: subscriptionId,
					source: "stripe_checkout",
				},
			});

			const subscribed = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (subscribed) {
				await notifyChatPlanSubscribed(
					subscribed.email,
					subscribed.name,
					chatPlanTier,
					chatPlanCycle,
				);
			}
		} else if (isDevPlan && devPlanTier) {
			// DevPass activations are now finalized via the setup-mode branch
			// above (see finalizeDevPlanSetupSession). This subscription-mode
			// branch only runs for legacy in-flight sessions created before
			// that switch landed and is kept as a safety net.
			const fingerprint = subscriptionId
				? await getSubscriptionCardFingerprint(subscriptionId)
				: null;

			const creditsLimit = getDevPlanCreditsLimit(devPlanTier);

			await db
				.update(tables.organization)
				.set({
					devPlan: devPlanTier,
					devPlanCreditsLimit: creditsLimit.toString(),
					devPlanCreditsUsed: "0",
					devPlanPremiumCreditsUsed: "0",
					devPlanPremiumWeekStart: new Date(),
					devPlanDailyCreditsUsed: "0",
					devPlanDayStart: null,
					devPlanIncludedResetPassesUsed: 0,
					devPlanBillingCycleStart: new Date(),
					devPlanStripeSubscriptionId: subscriptionId,
					devPlanCancelled: false,
					devPlanCycle,
					devPlanCardFingerprint: fingerprint,
					subscriptionPaymentStatus: "current",
				})
				.where(eq(tables.organization.id, organizationId));
			await rememberDevPlanCardFingerprint(organizationId, fingerprint);

			logger.info(
				`Successfully activated dev plan ${devPlanTier} for organization ${organizationId} with ${creditsLimit} credits`,
			);

			// Create transaction record for dev plan start
			const stripeInvoiceId = session.invoice as string | undefined;
			const existing = stripeInvoiceId
				? await db.query.transaction.findFirst({
						where: {
							stripeInvoiceId: {
								eq: stripeInvoiceId,
							},
						},
					})
				: null;

			if (!existing) {
				const [transaction] = await db
					.insert(tables.transaction)
					.values({
						organizationId,
						type: "dev_plan_start",
						amount: stripeAmountToDecimal(session.amount_total).toString(),
						creditAmount: creditsLimit.toString(),
						currency: (session.currency ?? "USD").toUpperCase(),
						status: "completed",
						stripeInvoiceId: stripeInvoiceId,
						description: `Dev Plan ${devPlanTier.toUpperCase()} started via Stripe Checkout`,
					})
					.returning();

				// Generate and email invoice
				try {
					const billingDetails =
						await resolveDevPassBillingDetails(organization);
					await generateAndEmailInvoice({
						organizationId: organization.id,
						invoiceNumber: transaction.id,
						invoiceDate: new Date(),
						organizationName: organization.name,
						...billingDetails,
						lineItems: [
							{
								description: `Dev Plan ${devPlanTier.toUpperCase()} ($${creditsLimit} credits included)`,
								amount: stripeAmountToDecimal(session.amount_total).toNumber(),
							},
						],
						currency: (session.currency ?? "USD").toUpperCase(),
					});
				} catch (e) {
					logger.error(
						"Invoice email failed (dev plan checkout); suppressing webhook failure",
						e as Error,
					);
				}
			}

			// Track dev plan subscription in PostHog
			posthog.groupIdentify({
				groupType: "organization",
				groupKey: organizationId,
				properties: {
					name: organization.name,
				},
			});
			posthog.capture({
				distinctId: await resolvePurchaserDistinctId(
					metadata?.userEmail,
					organization.billingEmail,
				),
				event: "dev_plan_started",
				groups: {
					organization: organizationId,
				},
				properties: {
					devPlan: devPlanTier,
					creditsLimit: creditsLimit,
					organization: organizationId,
					subscriptionId: subscriptionId,
					source: "stripe_checkout",
				},
			});

			const subscribed = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (subscribed) {
				await notifyDevPlanSubscribed(
					subscribed.email,
					subscribed.name,
					devPlanTier,
					devPlanCycle,
					stripeAmountToDecimal(session.amount_total).toNumber(),
					(session.currency ?? "USD").toUpperCase(),
				);
			}
		} else {
			// Handle regular pro subscription
			// Skip setting plan to "pro" for non-default orgs - devpass orgs use the
			// devPlan field and chat orgs use the chatPlan field instead.
			if (organization.kind !== "default") {
				logger.warn(
					`Skipping plan: "pro" for ${organization.kind} org ${organizationId} - non-default orgs use product-specific plan fields`,
				);
				return;
			}

			const result = await db
				.update(tables.organization)
				.set({
					plan: "pro",
					stripeSubscriptionId: subscriptionId,
					subscriptionCancelled: false,
					subscriptionPaymentStatus: "current",
				})
				.where(eq(tables.organization.id, organizationId))
				.returning();

			logger.info(
				`Successfully upgraded organization ${organizationId} to pro tier via checkout. Updated rows: ${result.length}`,
			);

			// Check for existing transaction to avoid duplicates
			const stripeInvoiceId = session.invoice as string | undefined;
			const existing = stripeInvoiceId
				? await db.query.transaction.findFirst({
						where: {
							stripeInvoiceId: {
								eq: stripeInvoiceId,
							},
						},
					})
				: null;

			if (!existing) {
				// Create transaction record for subscription start
				const [transaction] = await db
					.insert(tables.transaction)
					.values({
						organizationId,
						type: "subscription_start",
						amount: stripeAmountToDecimal(session.amount_total).toString(),
						currency: (session.currency ?? "USD").toUpperCase(),
						status: "completed",
						stripeInvoiceId: stripeInvoiceId,
						description: "Pro subscription started via Stripe Checkout",
					})
					.returning();

				// Generate and email invoice
				try {
					await generateAndEmailInvoice({
						organizationId: organization.id,
						invoiceNumber: transaction.id,
						invoiceDate: new Date(),
						organizationName: organization.name,
						billingEmail: organization.billingEmail,
						billingCompany: organization.billingCompany,
						billingAddress: organization.billingAddress,
						billingTaxId: organization.billingTaxId,
						billingNotes: organization.billingNotes,
						lineItems: [
							{
								description: "Pro Subscription",
								amount: stripeAmountToDecimal(session.amount_total).toNumber(),
							},
						],
						currency: (session.currency ?? "USD").toUpperCase(),
					});
				} catch (e) {
					logger.error(
						"Invoice email failed (checkout); suppressing webhook failure",
						e as Error,
					);
				}
			} else {
				logger.info(
					"Subscription transaction already exists for invoice; skipping duplicate insert/email",
					{ stripeInvoiceId },
				);
			}

			// Track subscription creation in PostHog
			posthog.groupIdentify({
				groupType: "organization",
				groupKey: organizationId,
				properties: {
					name: organization.name,
				},
			});
			posthog.capture({
				distinctId: "organization",
				event: "subscription_created",
				groups: {
					organization: organizationId,
				},
				properties: {
					plan: "pro",
					organization: organizationId,
					subscriptionId: subscriptionId,
					source: "stripe_checkout",
				},
			});
		}
	} catch (error) {
		logger.error(
			`Error updating organization ${organizationId} via checkout:`,
			error as Error,
		);
		throw error;
	}
}

type BonusType = "first_purchase" | "referral";

function getBonusLabel(bonusType: BonusType | null): string {
	switch (bonusType) {
		case "referral":
			return "referral bonus";
		default:
			return "first-time bonus";
	}
}

async function applyFirstTimeBonus({
	organizationId,
	creditAmount,
	isEmailVerified,
}: {
	organizationId: string;
	creditAmount: number;
	isEmailVerified: boolean;
}): Promise<{
	finalCreditAmount: number;
	bonusAmount: number;
	bonusType: BonusType | null;
}> {
	let bonusAmount = 0;
	let finalCreditAmount = creditAmount;
	let bonusType: BonusType | null = null;

	if (!isEmailVerified) {
		return { finalCreditAmount, bonusAmount, bonusType };
	}

	const previousPurchases = await db.query.transaction.findMany({
		where: {
			organizationId: { eq: organizationId },
			type: { eq: "credit_topup" },
			status: { eq: "completed" },
		},
		orderBy: { createdAt: "asc" },
		limit: 2,
	});

	// On the first top-up, a referral signup bonus takes precedence over the
	// generic first-time bonus (they do not stack).
	if (previousPurchases.length === 0) {
		const referralBonus = await computeReferralBonus(
			organizationId,
			creditAmount,
		);
		if (referralBonus > 0) {
			bonusAmount = referralBonus;
			finalCreditAmount = creditAmount + bonusAmount;
			bonusType = "referral";

			logger.info(
				`Applied referral signup bonus of $${bonusAmount} to organization ${organizationId}`,
			);

			return { finalCreditAmount, bonusAmount, bonusType };
		}
	}

	const firstBonusMultiplier = process.env.FIRST_TIME_CREDIT_BONUS_MULTIPLIER
		? parseFloat(process.env.FIRST_TIME_CREDIT_BONUS_MULTIPLIER)
		: 0;

	if (firstBonusMultiplier <= 1) {
		return { finalCreditAmount, bonusAmount, bonusType };
	}

	if (previousPurchases.length === 0) {
		const potentialBonus = creditAmount * (firstBonusMultiplier - 1);
		const maxBonus = 50;
		bonusAmount = Math.min(potentialBonus, maxBonus);
		finalCreditAmount = creditAmount + bonusAmount;
		bonusType = "first_purchase";

		logger.info(
			`Applied first-time bonus of $${bonusAmount} to organization ${organizationId} (${firstBonusMultiplier}x multiplier, max $${maxBonus})`,
		);
	}

	return { finalCreditAmount, bonusAmount, bonusType };
}

function stripeAmountToDecimal(amount: number | null | undefined): Decimal {
	return new Decimal(amount ?? 0).div(100);
}

// https://docs.stripe.com/currencies#zero-decimal and #three-decimal
const STRIPE_ZERO_DECIMAL_CURRENCIES = new Set([
	"bif",
	"clp",
	"djf",
	"gnf",
	"jpy",
	"kmf",
	"krw",
	"mga",
	"pyg",
	"rwf",
	// UGX is zero-decimal but Stripe represents it with two decimals, so it
	// takes the default /100 path.
	"vnd",
	"vuv",
	"xaf",
	"xof",
	"xpf",
]);
const STRIPE_THREE_DECIMAL_CURRENCIES = new Set([
	"bhd",
	"jod",
	"kwd",
	"omr",
	"tnd",
]);

/** Converts a Stripe minor-unit amount to major units for its currency. */
function stripeMinorUnitsToDecimal(amount: number, currency: string): Decimal {
	const code = currency.toLowerCase();
	if (STRIPE_ZERO_DECIMAL_CURRENCIES.has(code)) {
		return new Decimal(amount);
	}
	if (STRIPE_THREE_DECIMAL_CURRENCIES.has(code)) {
		return new Decimal(amount).div(1000);
	}
	return new Decimal(amount).div(100);
}

async function resolvePlanNotificationRecipient(
	metadata: Stripe.Metadata | null | undefined,
	organization: { billingEmail: string | null },
): Promise<{ email: string; name: string | null | undefined } | null> {
	const email = metadata?.userEmail ?? organization.billingEmail;
	if (!email) {
		return null;
	}
	const user = await db.query.user.findFirst({
		where: { email: { eq: email } },
	});
	return { email, name: user?.name };
}

/**
 * Records a failed credit top-up once per payment intent. The check and insert
 * run under the same per-intent lock as `claimCreditTopUpPaymentIntent`, so
 * overlapping webhook redeliveries cannot both insert.
 */
async function insertFailedCreditTopUp(
	values: typeof tables.transaction.$inferInsert & {
		stripePaymentIntentId: string;
	},
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`credit-topup:${values.stripePaymentIntentId}`}))`,
		);
		const existing = await tx.query.transaction.findFirst({
			where: {
				stripePaymentIntentId: { eq: values.stripePaymentIntentId },
				type: { eq: "credit_topup" },
				status: { eq: "failed" },
			},
			columns: { id: true },
		});
		if (!existing) {
			await tx.insert(tables.transaction).values(values);
		}
	});
}

/**
 * Resolves the PostHog distinct id for a purchase conversion event. The
 * frontends identify browser persons with the user's id, so capturing
 * payments against that same id lets pageview journeys be joined to
 * payments in analytics (e.g. the converting-URL sections of the traffic
 * report). Falls back to the legacy "organization" pseudo-person when no
 * user can be resolved.
 */
async function resolvePurchaserDistinctId(
	...emails: (string | null | undefined)[]
): Promise<string> {
	const candidates = new Set(
		emails.filter((email): email is string => Boolean(email)),
	);
	for (const email of candidates) {
		const purchaser = await db.query.user.findFirst({
			where: { email: { eq: email } },
		});
		if (purchaser) {
			return purchaser.id;
		}
	}
	return "organization";
}

/**
 * Inside a transaction, serialize work on one credit top-up payment intent and
 * report whether it was already credited. Returns true for a duplicate.
 */
async function claimCreditTopUpPaymentIntent(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	paymentIntentId: string,
): Promise<boolean> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext(${`credit-topup:${paymentIntentId}`}))`,
	);
	const existing = await tx.query.transaction.findFirst({
		where: {
			stripePaymentIntentId: { eq: paymentIntentId },
			type: { eq: "credit_topup" },
			status: { eq: "completed" },
		},
	});
	return Boolean(existing);
}

interface GrantedBonus {
	bonusAmount: number;
	bonusType: BonusType | null;
}

const NO_BONUS: GrantedBonus = { bonusAmount: 0, bonusType: null };

async function recordCreditTopUp({
	organizationId,
	bonus,
	creditAmount,
	totalAmountInDollars,
	currency,
	stripePaymentIntentId,
	describe,
	organization,
	source,
	purchaserUserId,
	pendingTransaction,
}: {
	organizationId: string;
	/** Bonus computed before the transaction; re-checked inside it. */
	bonus: GrantedBonus;
	creditAmount: number;
	totalAmountInDollars: number;
	currency: string;
	stripePaymentIntentId: string | null;
	describe: (bonus: GrantedBonus) => string;
	organization: {
		name: string;
		billingEmail: string | null;
		billingCompany: string | null;
		billingAddress: string | null;
		billingTaxId: string | null;
		billingNotes: string | null;
	};
	source: string;
	purchaserUserId?: string | null;
	pendingTransaction?: {
		id: string;
		describe: (bonus: GrantedBonus) => string;
	};
}): Promise<GrantedBonus | null> {
	// Credit and record the purchase atomically, serialized per payment intent,
	// so overlapping or retried deliveries of one event credit it only once.
	const result = await db.transaction(async (tx) => {
		if (stripePaymentIntentId) {
			if (await claimCreditTopUpPaymentIntent(tx, stripePaymentIntentId)) {
				return null;
			}
		}

		// First-purchase and referral bonuses apply once per organization.
		// Serialize top-ups of the organization and re-check under the lock, so
		// concurrent deliveries of different payment intents cannot each grant it.
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`credit-topup-org:${organizationId}`}))`,
		);
		let granted = bonus;
		if (granted.bonusAmount > 0) {
			const priorPurchase = await tx.query.transaction.findFirst({
				where: {
					organizationId: { eq: organizationId },
					type: { eq: "credit_topup" },
					status: { eq: "completed" },
				},
			});
			if (priorPurchase) {
				granted = NO_BONUS;
			}
		}
		const finalCreditAmount = new Decimal(creditAmount)
			.plus(granted.bonusAmount)
			.toNumber();
		const description = describe(granted);

		await tx
			.update(tables.organization)
			.set({
				credits: sql`${tables.organization.credits} + ${finalCreditAmount}`,
				paymentFailureCount: 0,
				lastPaymentFailureAt: null,
				paymentFailureStartedAt: null,
				lastTopUpAmount: creditAmount.toString(),
			})
			.where(eq(tables.organization.id, organizationId));

		// Reset low-balance email dedup so alerts can fire again on next cycle
		await tx
			.delete(tables.followUpEmail)
			.where(
				and(
					eq(tables.followUpEmail.organizationId, organizationId),
					inArray(tables.followUpEmail.emailType, [
						"low_balance_20",
						"low_balance_5",
					]),
				),
			);

		if (pendingTransaction) {
			const [updated] = await tx
				.update(tables.transaction)
				.set({
					status: "completed",
					stripePaymentIntentId,
					description: pendingTransaction.describe(granted),
					creditAmount: finalCreditAmount.toString(),
					amount: totalAmountInDollars.toString(),
				})
				.where(
					and(
						eq(tables.transaction.id, pendingTransaction.id),
						eq(tables.transaction.organizationId, organizationId),
					),
				)
				.returning();
			if (updated) {
				return { row: updated, granted };
			}
			logger.warn(
				`Could not find pending transaction ${pendingTransaction.id} for organization ${organizationId}, creating new record`,
			);
		}

		const [row] = await tx
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "credit_topup",
				creditAmount: finalCreditAmount.toString(),
				amount: totalAmountInDollars.toString(),
				currency,
				status: "completed",
				stripePaymentIntentId,
				description,
			})
			.returning();
		return { row, granted };
	});

	if (!result) {
		logger.info(
			`Skipping duplicate credit top-up for payment intent ${stripePaymentIntentId}`,
		);
		return null;
	}
	void publishCreditChanges([organizationId]);
	const { row: completedTransaction, granted } = result;
	const { bonusAmount, bonusType } = granted;

	// The completed transaction row now covers this amount in the velocity
	// window's DB sum, so the initiation-time Redis reservation would count it
	// twice until its TTL — release it here (never recreates an expired key).
	// Auto top-ups (pendingTransaction) are already released by the worker.
	if (!pendingTransaction) {
		try {
			await releaseTopUpReservation(organizationId, totalAmountInDollars);
		} catch (e) {
			logger.error("Top-up velocity settle-release failed", e as Error);
		}
	}

	// Defense-in-depth observability for the top-up velocity cap: initiation is
	// where it is enforced, but a payment can settle after the window moved (e.g.
	// a checkout link paid late). Never refuse or refund a settled payment here —
	// just surface that the org ended up over its cap.
	try {
		const orgRow = await db.query.organization.findFirst({
			where: { id: { eq: organizationId } },
		});
		const overCapCheck = orgRow
			? await checkAndReserveTopUp({
					org: orgRow,
					amountUsd: 0,
					reserve: false,
				})
			: null;
		if (overCapCheck && !overCapCheck.allowed) {
			logger.warn("Organization exceeded its top-up velocity cap", {
				organizationId,
				capUsd: overCapCheck.capUsd,
				windowUsedUsd: overCapCheck.usedUsd,
				settledUsd: totalAmountInDollars,
			});
		}
	} catch (e) {
		logger.error("Top-up velocity post-check failed", e as Error);
	}

	const lineItems = [
		{
			description: `Credit Top-up ($${creditAmount})`,
			amount: totalAmountInDollars,
		},
	];

	if (bonusAmount > 0) {
		const label = getBonusLabel(bonusType ?? null);
		const bonusLabel = label.charAt(0).toUpperCase() + label.slice(1);
		lineItems.push({
			description: `${bonusLabel} (+$${bonusAmount.toFixed(2)})`,
			amount: 0,
		});
	}

	try {
		await generateAndEmailInvoice({
			organizationId,
			invoiceNumber: completedTransaction.id,
			invoiceDate: new Date(),
			organizationName: organization.name,
			billingEmail: organization.billingEmail ?? "",
			billingCompany: organization.billingCompany,
			billingAddress: organization.billingAddress,
			billingTaxId: organization.billingTaxId,
			billingNotes: organization.billingNotes,
			lineItems,
			currency,
		});
	} catch (e) {
		logger.error(
			"Invoice email failed (credit top-up); suppressing webhook failure",
			e as Error,
		);
	}

	posthog.groupIdentify({
		groupType: "organization",
		groupKey: organizationId,
		properties: {
			name: organization.name,
		},
	});
	posthog.capture({
		distinctId:
			purchaserUserId ??
			(await resolvePurchaserDistinctId(organization.billingEmail)),
		event: "credits_purchased",
		groups: {
			organization: organizationId,
		},
		properties: {
			amount: creditAmount,
			totalPaid: totalAmountInDollars,
			source,
			organization: organizationId,
		},
	});
	return granted;
}

export async function handleAirsideListingCheckout(
	session: Stripe.Checkout.Session,
) {
	if (session.payment_status !== "paid") {
		logger.info(
			`Airside listing checkout session payment not yet settled (status: ${session.payment_status}), skipping`,
		);
		return;
	}
	const providerCompanyId = session.metadata?.providerCompanyId;
	if (!providerCompanyId) {
		logger.error("Airside listing checkout session missing providerCompanyId");
		return;
	}
	// Before the paid-once guard, so a duplicate charge is still counted.
	await recordProviderListingPayment(session);
	const updated = await db
		.update(tables.providerCompany)
		.set({
			paymentStatus: "paid",
			stripeCheckoutSessionId: session.id,
			paidAt: new Date(),
		})
		.where(
			and(
				eq(tables.providerCompany.id, providerCompanyId),
				ne(tables.providerCompany.paymentStatus, "paid"),
			),
		)
		.returning({ id: tables.providerCompany.id });
	if (updated.length === 0) {
		// Already paid via another session: a duplicate successful charge that
		// needs a manual refund.
		logger.error(
			`Airside listing fee paid twice for provider company ${providerCompanyId}; refund checkout session ${session.id}`,
		);
		return;
	}
	logger.info(`Marked airside provider company ${providerCompanyId} as paid`);

	// The conditional update above makes this run once per paid session.
	// Best-effort, like the receipt below: a throw must not 400 the webhook.
	try {
		await notifyAirsideListingPayment(session, providerCompanyId);
	} catch (err) {
		logger.error(
			"Airside listing paid notification failed; suppressing webhook failure",
			err instanceof Error ? err : new Error(String(err)),
		);
	}

	// The carrier paying the listing fee is not an organization member, so this
	// goes out through the receipt sender rather than the org invoice path. The
	// conditional update above makes this run exactly once per paid session.
	// Best-effort: the fee is already recorded as paid. A throw here would 400
	// the webhook and make Stripe redeliver an event we fully processed, which
	// then trips the "paid twice" guard above and logs a false alarm.
	try {
		await sendAirsideListingReceipt(session, providerCompanyId);
	} catch (err) {
		logger.error(
			"Airside listing receipt failed; suppressing webhook failure",
			err instanceof Error ? err : new Error(String(err)),
		);
	}
}

/** Posts the paid listing fee to the enterprise Discord channel. */
async function notifyAirsideListingPayment(
	session: Stripe.Checkout.Session,
	providerCompanyId: string,
): Promise<void> {
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: providerCompanyId } },
	});
	const paymentIntentId =
		typeof session.payment_intent === "string"
			? session.payment_intent
			: (session.payment_intent?.id ?? null);
	await notifyAirsideListingPaid({
		companyName: company?.name ?? "Unknown company",
		companyId: providerCompanyId,
		email: session.customer_details?.email ?? session.customer_email ?? null,
		website: company?.website,
		amount: (session.amount_total ?? 0) / 100,
		currency: session.currency ?? "usd",
		checkoutSessionId: session.id,
		paymentUrl: paymentIntentId
			? `https://dashboard.stripe.com/${session.livemode ? "" : "test/"}payments/${paymentIntentId}`
			: null,
	});
}

/**
 * Emails the carrier a receipt for the one-time Airside listing fee. The
 * Stripe checkout session id doubles as the receipt number. Best-effort — the company is already marked paid.
 */
async function sendAirsideListingReceipt(
	session: Stripe.Checkout.Session,
	providerCompanyId: string,
): Promise<void> {
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: providerCompanyId } },
	});

	// The payer's address comes off the checkout session; fall back to the
	// company owner when Stripe did not return one.
	let to = session.customer_details?.email ?? session.customer_email ?? null;
	if (!to) {
		const owner = await db.query.providerCompanyMember.findFirst({
			where: {
				providerCompanyId: { eq: providerCompanyId },
				role: { eq: "owner" },
			},
			with: { user: true },
		});
		to = owner?.user?.email ?? null;
	}

	await sendReceiptEmail({
		to,
		recipientName: company?.name ?? null,
		subject: "Receipt for your Airside listing fee",
		receiptNumber: session.id,
		date: new Date(),
		lineItems: [
			{
				description: company
					? `Airside carrier listing fee — ${company.name}`
					: "Airside carrier listing fee",
				amount: (session.amount_total ?? 0) / 100,
			},
		],
		currency: (session.currency ?? "usd").toUpperCase(),
	});
}

async function handleProviderListingCheckout(session: Stripe.Checkout.Session) {
	if (session.payment_status !== "paid") {
		logger.info(
			`Provider listing checkout session payment not yet settled (status: ${session.payment_status}), skipping`,
		);
		return;
	}

	const requestId = session.metadata?.submissionId;
	if (!requestId) {
		logger.error("Provider listing checkout session missing submissionId");
		return;
	}

	await recordProviderListingPayment(session);

	await db
		.update(tables.providerListingRequest)
		.set({
			paymentStatus: "paid",
			stripeCheckoutSessionId: session.id,
			paidAt: new Date(),
		})
		.where(eq(tables.providerListingRequest.id, requestId));

	logger.info(`Marked provider listing request ${requestId} as paid`);
}

async function handleCreditTopUpCheckout(session: Stripe.Checkout.Session) {
	const { customer, metadata } = session;

	if (session.payment_status !== "paid") {
		logger.info(
			`Credit top-up checkout session payment not yet settled (status: ${session.payment_status}), skipping`,
		);
		return;
	}

	const creditAmount = Number(metadata?.baseAmount);
	if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
		logger.error("Invalid baseAmount in credit top-up checkout metadata", {
			baseAmount: metadata?.baseAmount,
		});
		return;
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
	});

	if (!result) {
		logger.error(
			"Could not resolve organization from credit top-up checkout session",
		);
		return;
	}

	const { organizationId, organization } = result;
	const totalAmountInDollars = (session.amount_total ?? 0) / 100;

	const stripePaymentIntentId =
		typeof session.payment_intent === "string"
			? session.payment_intent
			: (session.payment_intent?.id ?? null);

	if (!stripePaymentIntentId) {
		logger.error(
			"Credit top-up checkout session has no payment intent, skipping",
		);
		return;
	}

	const existingTransaction = await db.query.transaction.findFirst({
		where: {
			organizationId: { eq: organizationId },
			stripePaymentIntentId: { eq: stripePaymentIntentId },
			type: { eq: "credit_topup" },
			status: { eq: "completed" },
		},
	});

	if (existingTransaction) {
		logger.info(
			`Skipping duplicate credit top-up checkout for organization ${organizationId} (transaction ${existingTransaction.id} already exists)`,
		);
		return;
	}

	const userEmail = metadata?.userEmail;
	const resolvedUser = userEmail
		? await db.query.user.findFirst({
				where: {
					email: { eq: userEmail },
				},
			})
		: null;

	const { bonusAmount: candidateBonus, bonusType: candidateBonusType } =
		await applyFirstTimeBonus({
			organizationId,
			creditAmount,
			isEmailVerified: resolvedUser?.emailVerified ?? false,
		});

	const recorded = await recordCreditTopUp({
		organizationId,
		bonus: { bonusAmount: candidateBonus, bonusType: candidateBonusType },
		creditAmount,
		totalAmountInDollars,
		currency: (session.currency ?? "USD").toUpperCase(),
		stripePaymentIntentId,
		describe: ({ bonusAmount, bonusType }) =>
			bonusAmount > 0
				? `Credit top-up via Stripe Checkout (+$${bonusAmount.toFixed(2)} ${getBonusLabel(bonusType)})`
				: "Credit top-up via Stripe Checkout",
		organization,
		source: "stripe_checkout",
		purchaserUserId: resolvedUser?.id ?? null,
	});
	if (!recorded) {
		return;
	}

	await notifyCreditsPurchased({
		email: userEmail ?? organization.billingEmail,
		name: resolvedUser?.name,
		creditAmount,
		bonusAmount: recorded.bonusAmount,
		grossAmount: totalAmountInDollars,
		currency: (session.currency ?? "USD").toUpperCase(),
		organizationId,
		organizationName: organization.name,
		source: "stripe_checkout",
	});

	logger.info(
		`Added ${new Decimal(creditAmount).plus(recorded.bonusAmount).toString()} credits to organization ${organizationId} via Stripe Checkout (paid $${totalAmountInDollars} including fees)`,
	);
}

/**
 * LLM SDK: credit an end-user wallet after a successful top-up payment.
 * Idempotent on wallet_ledger.stripePaymentIntentId. Splits the charge into the
 * net credited to the wallet, the developer's margin (accrued to the developer
 * org), and the platform fee — all carried in the PaymentIntent metadata that
 * /v1/wallet/top-up set.
 */
export async function handleEndUserTopUpSucceeded(
	paymentIntent: Stripe.PaymentIntent,
	// Mode of the secret that verified the webhook; only wallets of the same
	// mode may be credited.
	eventMode: StripeMode = "live",
) {
	const md = paymentIntent.metadata;
	const walletId = md.walletId;
	const netCredited = Number(md.netCredited);
	const developerMargin = Number(md.developerMargin ?? "0");
	const platformFee = Number(md.platformFee ?? "0");
	const bonusCredited = Number(md.bonusCredited ?? "0");
	const grossPaid = paymentIntent.amount / 100;

	if (!walletId || !Number.isFinite(netCredited) || netCredited <= 0) {
		logger.error("Invalid end_user_topup metadata", {
			paymentIntentId: paymentIntent.id,
			metadata: md,
		});
		return;
	}

	// Fast-path idempotency: a topup ledger row for this payment intent means we
	// already processed it (webhook re-delivery). The authoritative guard is the
	// unique partial index on wallet_ledger(stripePaymentIntentId) WHERE
	// type='topup', enforced inside the transaction below to close the race
	// between concurrent deliveries.
	const existing = await db.query.walletLedger.findFirst({
		where: {
			stripePaymentIntentId: { eq: paymentIntent.id },
			type: { eq: "topup" },
		},
	});
	if (existing) {
		logger.info(
			`Skipping duplicate end-user top-up for wallet ${walletId} (ledger ${existing.id} already processed)`,
		);
		return;
	}

	const wallet = await db.query.wallet.findFirst({
		where: { id: { eq: walletId } },
	});
	if (!wallet) {
		logger.error(`Wallet not found for end-user top-up: ${walletId}`);
		return;
	}
	if (wallet.mode !== eventMode) {
		logger.error("Ignoring end-user top-up for a wallet of another mode", {
			paymentIntentId: paymentIntent.id,
			walletId,
			walletMode: wallet.mode,
			eventMode,
		});
		return;
	}

	// Test-mode top-ups are Stripe-sandbox payments: never accrue real, payable
	// developer margin. Persist zero on the ledger row too, so a later refund
	// (which claws back the ledger's developerMargin) can't erase live earnings.
	const accruedMargin = wallet.mode === "test" ? 0 : developerMargin;

	// Credit the wallet, write the ledger row, and accrue the developer margin
	// atomically. The ledger insert hits the unique index first, so a concurrent
	// duplicate delivery rolls the whole transaction back instead of double-
	// crediting.
	let txResult: { balance: string; bonusApplied: number; ledgerId: string };
	try {
		txResult = await db.transaction(async (tx) => {
			// Developer-funded bonus: resolve and reserve it FIRST, locking the org
			// row (SELECT … FOR UPDATE) and debiting its credits before we touch the
			// wallet. The worker debits org credits before wallet balance
			// (worker.ts), so acquiring the org lock ahead of the wallet here keeps a
			// consistent org→wallet lock order and avoids deadlocking a concurrent
			// usage-debit batch. Live wallets only (test-mode top-ups are Stripe
			// sandbox and must never spend real org credits), and capped with
			// `Math.floor` at the org's available credits so `credits` can never go
			// negative.
			let bonusApplied = 0;
			if (bonusCredited > 0 && wallet.mode !== "test") {
				const [org] = await tx
					.select({ credits: tables.organization.credits })
					.from(tables.organization)
					.where(eq(tables.organization.id, wallet.organizationId))
					.for("update")
					.limit(1);

				const availableCredits = Math.max(0, Number(org?.credits ?? "0"));
				bonusApplied =
					Math.floor(Math.min(bonusCredited, availableCredits) * 1e6) / 1e6;

				if (bonusApplied > 0) {
					await tx
						.update(tables.organization)
						.set({
							credits: sql`${tables.organization.credits} - ${bonusApplied}`,
						})
						.where(eq(tables.organization.id, wallet.organizationId));

					await tx.insert(tables.transaction).values({
						organizationId: wallet.organizationId,
						type: "end_user_bonus",
						amount: String(bonusApplied),
						creditAmount: String(-bonusApplied),
						status: "completed",
						stripePaymentIntentId: paymentIntent.id,
						description: `End-user top-up bonus (wallet ${walletId})`,
					});
				} else {
					logger.warn(
						`Skipping end-user top-up bonus for wallet ${walletId}: developer org ${wallet.organizationId} has insufficient credits (${availableCredits} available, ${bonusCredited} needed)`,
					);
				}
			}

			// Credit the paid amount + write the topup ledger row. The ledger insert
			// hits the unique index, so a concurrent duplicate delivery blocks on the
			// wallet row above, then rolls the whole transaction back here.
			const [updated] = await tx
				.update(tables.wallet)
				.set({ balance: sql`${tables.wallet.balance} + ${netCredited}` })
				.where(eq(tables.wallet.id, walletId))
				.returning();

			const [topUpLedgerRow] = await tx
				.insert(tables.walletLedger)
				.values({
					walletId,
					endCustomerId: wallet.endCustomerId,
					organizationId: wallet.organizationId,
					type: "topup",
					amount: String(netCredited),
					balanceAfter: updated.balance,
					grossPaid: String(grossPaid),
					platformFee: String(platformFee),
					developerMargin: String(accruedMargin),
					netCredited: String(netCredited),
					stripePaymentIntentId: paymentIntent.id,
					description: "End-user credit top-up",
				})
				.returning({ id: tables.walletLedger.id });

			// Record the end-user top-up as LLM Gateway revenue, mirroring an org
			// credit purchase: `amount` = gross Stripe charge, `creditAmount` = net
			// credit value (Stripe fees excluded; the developer's markup margin is
			// tracked separately as a liability, not revenue). Live wallets only —
			// sandbox top-ups are not real money. Reversed on refund below.
			if (wallet.mode !== "test") {
				await tx.insert(tables.transaction).values({
					organizationId: wallet.organizationId,
					type: "end_user_topup",
					amount: String(grossPaid),
					creditAmount: String(netCredited),
					status: "completed",
					stripePaymentIntentId: paymentIntent.id,
					description: `End-user credit top-up (wallet ${walletId})`,
				});
			}

			// Accrue the developer's margin to their org (settled out-of-band / via
			// Stripe Connect) and record it in the org's transaction history.
			if (accruedMargin > 0) {
				await tx
					.update(tables.organization)
					.set({
						endUserMarginBalance: sql`${tables.organization.endUserMarginBalance} + ${accruedMargin}`,
					})
					.where(eq(tables.organization.id, wallet.organizationId));

				await tx.insert(tables.transaction).values({
					organizationId: wallet.organizationId,
					type: "end_user_margin_accrual",
					amount: String(accruedMargin),
					creditAmount: String(accruedMargin),
					status: "completed",
					stripePaymentIntentId: paymentIntent.id,
					description: `End-user top-up margin (wallet ${walletId})`,
				});
			}

			// Credit the reserved bonus on top of the paid amount, in its own ledger
			// row so the economic split stays legible.
			let finalBalance = updated.balance;
			if (bonusApplied > 0) {
				const [bonusUpdated] = await tx
					.update(tables.wallet)
					.set({ balance: sql`${tables.wallet.balance} + ${bonusApplied}` })
					.where(eq(tables.wallet.id, walletId))
					.returning();
				finalBalance = bonusUpdated.balance;

				await tx.insert(tables.walletLedger).values({
					walletId,
					endCustomerId: wallet.endCustomerId,
					organizationId: wallet.organizationId,
					type: "bonus",
					amount: String(bonusApplied),
					balanceAfter: bonusUpdated.balance,
					stripePaymentIntentId: paymentIntent.id,
					description: "End-user top-up bonus",
				});
			}

			return {
				balance: finalBalance,
				bonusApplied,
				ledgerId: topUpLedgerRow.id,
			};
		});
	} catch (err) {
		const code =
			(err as { code?: string; cause?: { code?: string } })?.code ??
			(err as { cause?: { code?: string } })?.cause?.code;
		if (code === "23505") {
			logger.info(
				`Skipping duplicate end-user top-up for wallet ${walletId} (concurrent delivery for ${paymentIntent.id})`,
			);
			return;
		}
		throw err;
	}

	const {
		balance: newBalance,
		bonusApplied,
		ledgerId: topUpLedgerId,
	} = txResult;
	if (bonusApplied > 0) {
		void publishCreditChanges([wallet.organizationId]);
	}

	logger.info(
		`Credited ${netCredited} to end-user wallet ${walletId} (margin ${developerMargin}, platform fee ${platformFee}, bonus ${bonusApplied}, balance now ${newBalance})`,
	);

	// Notify the developer's webhook endpoints (best-effort). Skip for test-mode
	// wallets: webhook endpoints are live-only (test keys can't manage them), so
	// delivering sandbox top-up events to the developer's real consumers would
	// be misleading.
	if (wallet.mode !== "test") {
		try {
			await enqueueWebhookDeliveries({
				projectId: wallet.projectId,
				eventType: "wallet.credited",
				data: {
					walletId,
					endCustomerId: wallet.endCustomerId,
					netCredited,
					// Developer-funded bonus actually applied (post-cap), and the total
					// spend power added, so consumers don't have to infer it from the
					// balance delta.
					bonusCredited: bonusApplied,
					totalCredited: netCredited + bonusApplied,
					grossPaid,
					balance: newBalance,
					currency: wallet.currency,
				},
			});
		} catch (err) {
			logger.warn("Failed to enqueue wallet.credited webhook", {
				walletId,
				error: err instanceof Error ? err.message : String(err),
			});
		}

		// Receipt for the end-user. They bought from the developer's product and
		// have no relationship with us, so the developer's brand leads and we
		// appear as merchant of record. Live wallets only: sandbox top-ups are
		// not real money, and Stripe never receipts test payments either.
		try {
			await sendEndUserTopUpReceipt({
				receiptNumber: topUpLedgerId,
				endCustomerId: wallet.endCustomerId,
				projectId: wallet.projectId,
				currency: wallet.currency,
				grossPaid,
				bonusCredited: bonusApplied,
			});
		} catch (err) {
			logger.error(
				"End-user top-up receipt failed; suppressing webhook failure",
				err instanceof Error ? err : new Error(String(err)),
			);
		}
	}
}

/**
 * Emails an end-user their credit-purchase receipt, branded with the
 * developer's name. Best-effort: the money has already been credited, so a
 * failure here must never surface to Stripe as a webhook error.
 */
async function sendEndUserTopUpReceipt(input: {
	receiptNumber: string;
	endCustomerId: string;
	projectId: string;
	currency: string;
	grossPaid: number;
	bonusCredited: number;
}): Promise<void> {
	const [endCustomer, project] = await Promise.all([
		db.query.endCustomer.findFirst({
			where: { id: { eq: input.endCustomerId } },
		}),
		db.query.project.findFirst({ where: { id: { eq: input.projectId } } }),
	]);

	const brandName = project?.endUserBrandName ?? project?.name ?? null;

	const lineItems = [
		{
			description: brandName
				? `${brandName} — credit purchase`
				: "Credit purchase",
			amount: input.grossPaid,
		},
	];
	// Developer-funded bonus is spend power, not money paid, so it rides along
	// at zero like the org top-up bonus line does.
	if (input.bonusCredited > 0) {
		lineItems.push({
			description: `Bonus credit (+$${input.bonusCredited.toFixed(2)})`,
			amount: 0,
		});
	}

	await sendReceiptEmail({
		to: endCustomer?.email ?? null,
		recipientName: endCustomer?.name ?? null,
		subject: brandName
			? `${brandName} — receipt for your credit purchase`
			: "Receipt for your credit purchase",
		receiptNumber: input.receiptNumber,
		date: new Date(),
		lineItems,
		currency: input.currency,
		merchantBrandName: brandName,
		merchantSupportEmail: project?.endUserSupportEmail ?? null,
		statementDescriptorSuffix:
			project?.endUserStatementDescriptorSuffix ?? null,
		// The end-user bought from the developer's product, so this is the one
		// receipt that has to name us as merchant of record.
		merchantOfRecordNotice: true,
	});
}

/**
 * LLM SDK: book one Stripe refund of an end-user wallet top-up. The refund
 * reverses its share (refund / gross paid) of the credited amount, bonus,
 * revenue and developer margin, so a partial refund takes back only that part.
 * Idempotent per Stripe refund id. The wallet debit is clamped to the current
 * balance (the end-user may have already spent some), and the developer's
 * accrued margin is clawed back (clamped at zero).
 */
export async function handleEndUserTopUpRefunded(
	topUp: typeof tables.walletLedger.$inferSelect,
	// The Stripe refund to book; `amount` is what it returned to the card, in
	// dollars. `previouslyRefunded` is the sum of the charge's earlier refunds,
	// so the shares of all refunds add up to exactly the full top-up.
	refund: { id: string; amount: Decimal; previouslyRefunded?: Decimal },
) {
	const paymentIntentId = topUp.stripePaymentIntentId;
	if (!paymentIntentId) {
		return;
	}

	// A reversal for this refund means a re-delivered event. Reversals written
	// before partial refunds were supported carry no refund id and reversed the
	// whole top-up, so nothing is left to book after one of them.
	const alreadyReversed = await db.query.walletLedger.findFirst({
		where: {
			stripePaymentIntentId: { eq: paymentIntentId },
			type: { eq: "reversal" },
			OR: [
				{ stripeRefundId: { eq: refund.id } },
				{ stripeRefundId: { isNull: true } },
			],
		},
	});
	if (alreadyReversed) {
		logger.info(
			`Skipping duplicate end-user refund ${refund.id} for wallet ${topUp.walletId}`,
		);
		return;
	}

	// The share of the top-up this refund returns: the cumulative refunded share
	// through this refund minus the share through the earlier ones, so rounding
	// never leaves a remainder once the charge is refunded in full. A top-up
	// without a recorded gross amount can only be reversed in full.
	const grossPaid = new Decimal(topUp.grossPaid ?? 0);
	const previouslyRefunded = refund.previouslyRefunded ?? new Decimal(0);
	const shareThrough = (refunded: Decimal): Decimal =>
		grossPaid.gt(0) ? Decimal.min(refunded.div(grossPaid), 1) : new Decimal(1);
	const priorShare = previouslyRefunded.gt(0)
		? shareThrough(previouslyRefunded)
		: new Decimal(0);
	const throughShare = shareThrough(previouslyRefunded.plus(refund.amount));
	const isFullRefund = priorShare.eq(0) && throughShare.eq(1);
	const portion = (total: Decimal, share: Decimal): Decimal =>
		share.eq(1)
			? total
			: total.times(share).toDecimalPlaces(6, Decimal.ROUND_DOWN);
	const shareOf = (value: string | null | undefined): Decimal => {
		const total = new Decimal(value ?? 0);
		return portion(total, throughShare).minus(portion(total, priorShare));
	};

	const creditedShare = shareOf(topUp.netCredited);
	const marginShare = shareOf(topUp.developerMargin);
	const grossShare = shareOf(topUp.grossPaid);
	const platformFeeShare = shareOf(topUp.platformFee);

	// The developer-funded bonus (if any) shares this PaymentIntent. Reverse the
	// same share of it so a refunded top-up can't leave gifted, developer-funded
	// spend power in the wallet (top up → get bonus → refund → keep bonus).
	const bonusRow = await db.query.walletLedger.findFirst({
		where: {
			stripePaymentIntentId: { eq: paymentIntentId },
			type: { eq: "bonus" },
		},
	});
	const bonusShare = shareOf(bonusRow?.amount);

	// Debit the wallet, write the reversal ledger row, and claw back the margin
	// atomically. The ledger insert hits the unique partial index
	// (wallet_ledger_reversal_refund_unique), so a concurrent / re-delivered
	// charge.refunded rolls the whole transaction back instead of
	// double-reversing. The wallet is locked + re-read inside the transaction so
	// the balance clamp can't go stale against a concurrent debit.
	let reversal: {
		amount: Decimal;
		reversalId: string | null;
		bonusRestored?: boolean;
		mode: "live" | "test" | null;
	};
	try {
		reversal = await db.transaction(async (tx) => {
			// When restoring org credits for a bonus claw-back or taking back
			// margin, lock the org row before the wallet to match the worker's
			// org→wallet lock order and the top-up path above, avoiding a deadlock
			// with a concurrent usage-debit.
			let marginBalance = new Decimal(0);
			if (bonusShare.gt(0) || marginShare.gt(0)) {
				const [lockedOrg] = await tx
					.select({
						endUserMarginBalance: tables.organization.endUserMarginBalance,
					})
					.from(tables.organization)
					.where(eq(tables.organization.id, topUp.organizationId))
					.for("update")
					.limit(1);
				marginBalance = new Decimal(lockedOrg?.endUserMarginBalance ?? 0);
			}

			const [wallet] = await tx
				.select()
				.from(tables.wallet)
				.where(eq(tables.wallet.id, topUp.walletId))
				.for("update")
				.limit(1);
			if (!wallet) {
				logger.error(`Wallet not found for end-user refund: ${topUp.walletId}`);
				return { amount: new Decimal(0), reversalId: null, mode: null };
			}

			// Re-check under the wallet lock for a full reversal by the previous
			// release: its rows carry no refund id, so neither unique index rejects
			// it next to this refund's row while both releases serve webhooks.
			const legacyReversal = await tx
				.select({ id: tables.walletLedger.id })
				.from(tables.walletLedger)
				.where(
					and(
						eq(tables.walletLedger.stripePaymentIntentId, paymentIntentId),
						eq(tables.walletLedger.type, "reversal"),
						isNull(tables.walletLedger.stripeRefundId),
					),
				)
				.limit(1);
			if (legacyReversal.length > 0) {
				logger.info(
					`Skipping end-user refund ${refund.id} for wallet ${topUp.walletId}: top-up already reversed in full`,
				);
				return { amount: new Decimal(0), reversalId: null, mode: null };
			}

			// Reverse the paid share first, then the bonus share, each clamped to
			// the balance still in the wallet (the end-user may have already spent
			// some).
			const currentBalance = Decimal.max(new Decimal(wallet.balance ?? 0), 0);
			const topupReversed = Decimal.min(creditedShare, currentBalance);
			const bonusReversed = Decimal.min(
				bonusShare,
				currentBalance.minus(topupReversed),
			);
			const amount = topupReversed.plus(bonusReversed);
			// The margin balance never goes below zero, so this is what is taken.
			const marginTaken = Decimal.min(
				marginShare,
				Decimal.max(marginBalance, 0),
			);

			const [updated] = await tx
				.update(tables.wallet)
				.set({
					balance: sql`${tables.wallet.balance} - ${amount.toString()}::numeric`,
				})
				.where(eq(tables.wallet.id, topUp.walletId))
				.returning();

			const description = isFullRefund
				? "End-user top-up refund"
				: "End-user top-up partial refund";
			const [reversalRow] = await tx
				.insert(tables.walletLedger)
				.values({
					walletId: topUp.walletId,
					endCustomerId: topUp.endCustomerId,
					organizationId: topUp.organizationId,
					type: "reversal",
					amount: amount.neg().toString(),
					balanceAfter: updated.balance,
					stripePaymentIntentId: paymentIntentId,
					stripeRefundId: refund.id,
					// The share of the top-up's economic split this refund returned
					// (positive), so totals net out partial refunds exactly.
					grossPaid: grossShare.toString(),
					platformFee: platformFeeShare.toString(),
					developerMargin: marginShare.toString(),
					netCredited: creditedShare.toString(),
					marginClawback: marginTaken.toString(),
					bonusClawback: bonusReversed.toString(),
					description: bonusReversed.gt(0)
						? `${description} (incl. bonus claw-back)`
						: description,
				})
				.returning({ id: tables.walletLedger.id });

			// Reverse this refund's share of the top-up revenue booked at top-up
			// time, independent of how much of the wallet balance was already
			// spent. Live wallets only, matching the `end_user_topup` grant above.
			if (wallet.mode !== "test" && (creditedShare.gt(0) || grossShare.gt(0))) {
				await tx.insert(tables.transaction).values({
					organizationId: topUp.organizationId,
					type: "end_user_topup",
					amount: grossShare.neg().toString(),
					creditAmount: creditedShare.neg().toString(),
					status: "completed",
					stripePaymentIntentId: paymentIntentId,
					description: `End-user top-up refund reversal (wallet ${topUp.walletId})`,
				});
			}

			if (marginShare.gt(0)) {
				await tx
					.update(tables.organization)
					.set({
						endUserMarginBalance: sql`${tables.organization.endUserMarginBalance} - ${marginTaken.toString()}::numeric`,
					})
					.where(eq(tables.organization.id, topUp.organizationId));

				// Its credit note shows the margin the top-up accrued.
				const [marginAccrual] = await tx
					.select({ id: tables.transaction.id })
					.from(tables.transaction)
					.where(
						and(
							eq(tables.transaction.stripePaymentIntentId, paymentIntentId),
							eq(tables.transaction.type, "end_user_margin_accrual"),
						),
					)
					.limit(1);
				await tx.insert(tables.transaction).values({
					organizationId: topUp.organizationId,
					type: "end_user_refund",
					amount: marginShare.toString(),
					creditAmount: marginShare.toString(),
					status: "completed",
					stripePaymentIntentId: paymentIntentId,
					relatedTransactionId: marginAccrual?.id ?? null,
					description: `End-user top-up refund margin claw-back (wallet ${topUp.walletId})`,
				});
			}

			// Return the clawed-back bonus to the developer org's credit balance.
			if (bonusReversed.gt(0)) {
				await tx
					.update(tables.organization)
					.set({
						credits: sql`${tables.organization.credits} + ${bonusReversed.toString()}::numeric`,
					})
					.where(eq(tables.organization.id, topUp.organizationId));

				await tx.insert(tables.transaction).values({
					organizationId: topUp.organizationId,
					type: "end_user_bonus",
					amount: bonusReversed.toString(),
					creditAmount: bonusReversed.toString(),
					status: "completed",
					stripePaymentIntentId: paymentIntentId,
					description: `End-user top-up bonus claw-back on refund (wallet ${topUp.walletId})`,
				});
			}

			return {
				amount,
				reversalId: reversalRow.id,
				mode: wallet.mode,
				bonusRestored: bonusReversed.gt(0),
			};
		});
	} catch (err) {
		const code =
			(err as { code?: string; cause?: { code?: string } })?.code ??
			(err as { cause?: { code?: string } })?.cause?.code;
		if (code === "23505") {
			logger.info(
				`Skipping duplicate end-user refund ${refund.id} for wallet ${topUp.walletId} (concurrent delivery for ${paymentIntentId})`,
			);
			return;
		}
		throw err;
	}

	if (!reversal.reversalId) {
		return;
	}
	if (reversal.bonusRestored) {
		void publishCreditChanges([topUp.organizationId]);
	}

	logger.info(
		`Reversed ${reversal.amount.toString()} from end-user wallet ${topUp.walletId} on refund ${refund.id}`,
	);

	// Credit note for the end-user. The document must state what Stripe returned
	// to their card, which is not the wallet clamp (they may have already spent
	// some of the balance) and not necessarily the full payment either.
	if (reversal.mode && reversal.mode !== "test" && reversal.reversalId) {
		try {
			await sendEndUserRefundCreditNote({
				receiptNumber: reversal.reversalId,
				endCustomerId: topUp.endCustomerId,
				walletId: topUp.walletId,
				grossRefunded: refund.amount.toNumber(),
			});
		} catch (err) {
			logger.error(
				"End-user refund credit note failed; suppressing webhook failure",
				err instanceof Error ? err : new Error(String(err)),
			);
		}
	}
}

/**
 * Emails an end-user a credit note for a refunded top-up. Best-effort, for the
 * same reason as the receipt: the reversal has already committed.
 */
async function sendEndUserRefundCreditNote(input: {
	receiptNumber: string;
	endCustomerId: string;
	walletId: string;
	grossRefunded: number;
}): Promise<void> {
	const endCustomer = await db.query.endCustomer.findFirst({
		where: { id: { eq: input.endCustomerId } },
	});
	const project = endCustomer
		? await db.query.project.findFirst({
				where: { id: { eq: endCustomer.projectId } },
			})
		: null;

	const brandName = project?.endUserBrandName ?? project?.name ?? null;

	await sendReceiptEmail({
		to: endCustomer?.email ?? null,
		recipientName: endCustomer?.name ?? null,
		subject: brandName
			? `${brandName} — refund confirmation`
			: "Refund confirmation",
		receiptNumber: input.receiptNumber,
		date: new Date(),
		documentType: "credit_note",
		lineItems: [
			{
				description: brandName
					? `Refund — ${brandName} credit purchase`
					: "Refund — credit purchase",
				amount: -input.grossRefunded,
			},
		],
		currency: "USD",
		merchantBrandName: brandName,
		merchantSupportEmail: project?.endUserSupportEmail ?? null,
		statementDescriptorSuffix:
			project?.endUserStatementDescriptorSuffix ?? null,
		// The end-user bought from the developer's product, so this is the one
		// receipt that has to name us as merchant of record.
		merchantOfRecordNotice: true,
	});
}

/**
 * Fulfil a Reset Pass PaymentIntent: validate the tier and charged amount
 * against the metadata stamped at purchase time, then record the payment and
 * grant one pass to that tier's inventory. Called synchronously from the
 * purchase route, and again from the `payment_intent.succeeded` webhook as
 * the recovery path when the API died after the charge but before fulfilment
 * — so a successful charge can never be lost. The advisory lock plus the
 * payment-intent dedup make the two paths race-safe: every charge grants
 * exactly one pass no matter how many times this runs.
 */
export async function fulfillResetPassPurchase(
	paymentIntent: Stripe.PaymentIntent,
): Promise<void> {
	const metadata = paymentIntent.metadata;
	if (metadata?.kind !== "dev_plan_reset_pass") {
		return;
	}

	const tierValue = metadata.devPlan;
	const tier =
		tierValue && tierValue in DEV_PLAN_RESET_PASS_PRICES
			? (tierValue as DevPlanTier)
			: null;
	if (!tier) {
		logger.error("Reset Pass payment intent has no valid tier, skipping", {
			devPlan: metadata.devPlan,
			paymentIntentId: paymentIntent.id,
		});
		return;
	}

	const amountPaid =
		(paymentIntent.amount_received || paymentIntent.amount) / 100;
	if (amountPaid !== DEV_PLAN_RESET_PASS_PRICES[tier]) {
		logger.error(
			"Reset Pass payment intent amount does not match the tier price, skipping",
			{
				tier,
				amountPaid,
				expected: DEV_PLAN_RESET_PASS_PRICES[tier],
				paymentIntentId: paymentIntent.id,
			},
		);
		return;
	}

	const organizationId = metadata.organizationId;
	const organization = organizationId
		? await db.query.organization.findFirst({
				where: { id: { eq: organizationId } },
			})
		: null;
	if (!organization) {
		logger.error("Could not resolve organization for Reset Pass fulfilment", {
			organizationId,
			paymentIntentId: paymentIntent.id,
		});
		return;
	}

	const purchasedIncrement =
		tier === "lite"
			? {
					devPlanResetPassesLite: sql`${tables.organization.devPlanResetPassesLite} + 1`,
				}
			: tier === "pro"
				? {
						devPlanResetPassesPro: sql`${tables.organization.devPlanResetPassesPro} + 1`,
					}
				: {
						devPlanResetPassesMax: sql`${tables.organization.devPlanResetPassesMax} + 1`,
					};

	// Record the payment and grant the pass together so a crash between the
	// two can't sell a pass without delivering it. The advisory xact lock
	// serializes the synchronous route against a concurrently delivered
	// webhook for the same payment intent, so the dedup check below can't
	// race into a double grant.
	const created = await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${paymentIntent.id}))`,
		);

		const existing = await tx.query.transaction.findFirst({
			where: {
				stripePaymentIntentId: { eq: paymentIntent.id },
				type: { eq: "dev_plan_reset_pass" },
				status: { eq: "completed" },
			},
		});
		if (existing) {
			return null;
		}

		const [row] = await tx
			.insert(tables.transaction)
			.values({
				organizationId: organization.id,
				type: "dev_plan_reset_pass",
				amount: amountPaid.toString(),
				currency: "USD",
				status: "completed",
				stripePaymentIntentId: paymentIntent.id,
				description: `DevPass Reset Pass (${tier.toUpperCase()})`,
			})
			.returning();

		await tx
			.update(tables.organization)
			.set(purchasedIncrement)
			.where(eq(tables.organization.id, organization.id));

		return row;
	});

	if (!created) {
		logger.info(
			`Skipping duplicate Reset Pass fulfilment for payment intent ${paymentIntent.id}`,
		);
		return;
	}

	try {
		const billingDetails = await resolveDevPassBillingDetails(organization);
		await generateAndEmailInvoice({
			organizationId: organization.id,
			invoiceNumber: created.id,
			invoiceDate: new Date(),
			organizationName: organization.name,
			...billingDetails,
			lineItems: [
				{
					description: `DevPass Reset Pass (${tier.toUpperCase()}) — weekly premium allowance reset`,
					amount: amountPaid,
				},
			],
			currency: "USD",
		});
	} catch (e) {
		logger.error(
			"Invoice email failed (Reset Pass invoice); suppressing failure",
			e as Error,
		);
	}

	// Notify the internal Discord channel, mirroring the other purchase
	// notifications. Runs after the transaction insert (guarded by the
	// payment-intent dedupe above), so webhook retries won't double-notify.
	if (organization.billingEmail) {
		const purchaseUser = await db.query.user.findFirst({
			where: { email: { eq: organization.billingEmail } },
		});
		await notifyResetPassPurchased(
			organization.billingEmail,
			purchaseUser?.name,
			tier,
			amountPaid,
		);
	}

	posthog.capture({
		distinctId:
			metadata.userId ??
			(await resolvePurchaserDistinctId(
				metadata.userEmail,
				organization.billingEmail,
			)),
		event: "reset_pass_purchased",
		groups: {
			organization: organization.id,
		},
		properties: {
			devPlan: tier,
			amount: amountPaid,
			organization: organization.id,
			source: "saved_payment_method",
		},
	});
}

async function handlePaymentIntentSucceeded(
	event: Stripe.PaymentIntentSucceededEvent,
) {
	const paymentIntent = event.data.object;
	const { metadata, amount } = paymentIntent;

	// LLM SDK end-user wallet top-ups are handled separately and bill an
	// end-user wallet, not the developer's org credits.
	if (paymentIntent.metadata.kind === "end_user_topup") {
		await handleEndUserTopUpSucceeded(paymentIntent);
		return;
	}

	// DevPass Reset Pass purchases are fulfilled synchronously by the
	// purchase route; this webhook is the recovery path when the API died
	// after the charge but before fulfilment (a no-op duplicate otherwise).
	if (paymentIntent.metadata.kind === "dev_plan_reset_pass") {
		await fulfillResetPassPurchase(paymentIntent);
		return;
	}

	// Credit top-ups paid through Stripe Checkout are fulfilled by
	// checkout.session.completed (handleCreditTopUpCheckout). Their PaymentIntent
	// carries the same metadata only so the charge is attributable in the Stripe
	// dashboard — crediting it here as well would double-credit the organization.
	if (paymentIntent.metadata.source === "stripe_checkout") {
		return;
	}

	// payment_intent.succeeded also fires for subscription invoice payments;
	// only credit top-up payment intents set baseAmount in metadata.
	if (paymentIntent.metadata.baseAmount === undefined) {
		return;
	}

	const creditAmount = Number(paymentIntent.metadata.baseAmount);
	if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
		logger.error("Invalid baseAmount in payment intent metadata", {
			baseAmount: paymentIntent.metadata.baseAmount,
			paymentIntentId: paymentIntent.id,
		});
		return;
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata,
		customer: paymentIntent.customer as string,
	});

	if (!result) {
		logger.error("Could not resolve organization from payment intent");
		return;
	}
	const { organizationId, organization } = result;

	const existingTransaction = await db.query.transaction.findFirst({
		where: {
			stripePaymentIntentId: { eq: paymentIntent.id },
			type: { eq: "credit_topup" },
			status: { eq: "completed" },
		},
	});

	if (existingTransaction) {
		logger.info(
			`Skipping duplicate payment_intent.succeeded for organization ${organizationId} (transaction ${existingTransaction.id} already processed)`,
		);
		return;
	}

	const totalAmountInDollars = stripeAmountToDecimal(amount).toNumber();

	const userEmail = metadata?.userEmail;
	const resolvedUser = userEmail
		? await db.query.user.findFirst({
				where: {
					email: { eq: userEmail },
				},
			})
		: null;

	const { bonusAmount: candidateBonus, bonusType: candidateBonusType } =
		await applyFirstTimeBonus({
			organizationId,
			creditAmount,
			isEmailVerified: resolvedUser?.emailVerified ?? false,
		});

	// Check if this is an auto top-up with an existing pending transaction
	const transactionId = metadata?.transactionId;

	// DevPass orgs buy credits as PAYG overflow — name the billing event
	// accordingly so the dashboard history, invoices and admin transaction
	// lists read unambiguously next to plan payments.
	const isDevpassTopup = organization.kind === "devpass";
	const topupNoun = isDevpassTopup ? "DevPass credits top-up" : "Credit top-up";
	const autoTopUpNoun = isDevpassTopup
		? "DevPass credits auto top-up"
		: "Auto top-up completed";
	const withBonus = (base: string, { bonusAmount, bonusType }: GrantedBonus) =>
		bonusAmount > 0
			? `${base} (+$${bonusAmount.toFixed(2)} ${getBonusLabel(bonusType)})`
			: base;
	const recorded = await recordCreditTopUp({
		organizationId,
		bonus: { bonusAmount: candidateBonus, bonusType: candidateBonusType },
		creditAmount,
		totalAmountInDollars,
		currency: paymentIntent.currency.toUpperCase(),
		stripePaymentIntentId: paymentIntent.id,
		describe: (bonus) => withBonus(`${topupNoun} via Stripe`, bonus),
		organization,
		source: "payment_intent",
		purchaserUserId: resolvedUser?.id ?? null,
		pendingTransaction: transactionId
			? {
					id: transactionId,
					describe: (bonus) =>
						withBonus(`${autoTopUpNoun} via Stripe webhook`, bonus),
				}
			: undefined,
	});
	if (!recorded) {
		return;
	}

	await notifyCreditsPurchased({
		email: userEmail ?? organization.billingEmail,
		name: resolvedUser?.name,
		creditAmount,
		bonusAmount: recorded.bonusAmount,
		grossAmount: totalAmountInDollars,
		currency: paymentIntent.currency.toUpperCase(),
		organizationId,
		organizationName: organization.name,
		source: transactionId ? "auto_topup" : "payment_intent",
	});

	logger.info(
		`Added credits to organization ${organizationId} (paid ${totalAmountInDollars} including fees)`,
	);
}

export async function handlePaymentIntentFailed(
	event: Stripe.PaymentIntentPaymentFailedEvent,
) {
	const paymentIntent = event.data.object;
	const { metadata, amount } = paymentIntent;

	// LLM SDK end-user wallet top-ups are not org credit purchases. A failed one
	// (e.g. a Stripe sandbox decline-test card during development) must not mutate
	// the developer org's billing state — payment-failure rows, failure counts,
	// or dunning emails. Just log it and stop.
	if (metadata?.kind === "end_user_topup") {
		logger.info("End-user top-up payment failed", {
			walletId: metadata.walletId,
			paymentIntentId: paymentIntent.id,
		});
		return;
	}

	// A DevPass purchase whose off-session attempt needs the cardholder goes
	// on-session right away (createDevPassCharge in routes/dev-plans.ts), so
	// this attempt is no failed payment: no dunning, no failure count.
	if (
		metadata?.chargeMode === DEVPASS_CHARGE_MODE.offSession &&
		paymentIntent.last_payment_error?.code === "authentication_required"
	) {
		logger.info("DevPass off-session attempt needs authentication", {
			paymentIntentId: paymentIntent.id,
		});
		return;
	}

	// The cardholder failed the bank's challenge on a DevPass top-up: free the
	// velocity reservation the attempt held, so the next try is not refused.
	if (
		metadata?.chargeMode === DEVPASS_CHARGE_MODE.onSession &&
		metadata.organizationId &&
		metadata.purchaseId &&
		metadata.baseAmount
	) {
		await releaseDevPassTopUpGate(
			metadata.organizationId,
			metadata.purchaseId,
			Number(metadata.baseAmount),
		);
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata,
		customer: paymentIntent.customer as string,
	});

	if (!result) {
		logger.error("Could not resolve organization from failed payment intent");
		return;
	}

	const { organizationId, organization } = result;

	// Convert amount from cents to dollars
	const totalAmountInDollars = stripeAmountToDecimal(amount).toNumber();

	// Get the credit amount from metadata if available
	const creditAmount = metadata?.baseAmount
		? parseFloat(metadata.baseAmount)
		: null;

	// Extract error details from Stripe
	const lastPaymentError = paymentIntent.last_payment_error;
	const errorMessage = lastPaymentError?.message ?? "Unknown error";
	const errorCode = lastPaymentError?.code;
	const declineCode = lastPaymentError?.decline_code;

	// Record payment failure for admin dashboard (idempotent — no-op on duplicate)
	await db
		.insert(tables.paymentFailure)
		.values({
			organizationId,
			userEmail: metadata?.userEmail ?? null,
			amount: totalAmountInDollars.toString(),
			currency: paymentIntent.currency.toUpperCase(),
			declineCode: declineCode ?? null,
			errorCode: errorCode ?? null,
			failureMessage: errorMessage,
			stripePaymentIntentId: paymentIntent.id,
			source: metadata?.autoTopUp === "true" ? "auto_topup" : "manual",
		})
		.onConflictDoNothing();

	// Log warning for payment failure
	logger.warn("Payment intent failed", {
		organizationId,
		organizationName: organization.name,
		amount: totalAmountInDollars,
		currency: paymentIntent.currency.toUpperCase(),
		errorMessage,
		errorCode,
		declineCode,
		stripePaymentIntentId: paymentIntent.id,
	});

	// Only credit top-up payment intents may be recorded as a `credit_topup`
	// transaction. Subscription invoice payments (Pro / DevPass / chat plan) also
	// emit `payment_intent.payment_failed`, but recording them here produced a
	// phantom "Credit top-up failed" row on the customer's billing history (and
	// the credit-purchase paths never create such a charge). Mirror the
	// `baseAmount` guard in handlePaymentIntentSucceeded: actual top-ups always
	// set `baseAmount` (manual + auto) or carry a pending `transactionId`;
	// subscription invoice intents carry neither. Failure tracking above
	// (paymentFailure row + dunning email) still runs for subscription invoices,
	// and dev/chat subscription state is handled in handleInvoicePaymentFailed.
	// Checkout-sourced top-ups are excluded as well: the Stripe-hosted page lets
	// the customer retry a declined card on the same PaymentIntent, so recording a
	// row per failure would spam the billing history, and no transaction exists
	// until checkout.session.completed fulfils the payment.
	const transactionId = metadata?.transactionId;
	const isCreditTopup =
		(metadata?.baseAmount !== undefined || transactionId !== undefined) &&
		metadata?.source !== "stripe_checkout";
	if (isCreditTopup) {
		if (transactionId) {
			// Update existing pending transaction to failed
			const updatedTransaction = await db
				.update(tables.transaction)
				.set({
					status: "failed",
					description: `Auto top-up failed via Stripe webhook: ${errorMessage}`,
				})
				.where(eq(tables.transaction.id, transactionId))
				.returning()
				.then((rows) => rows[0]);

			if (updatedTransaction) {
				logger.info(
					`Updated pending transaction ${transactionId} to failed for organization ${organizationId}`,
				);
			} else {
				logger.warn(
					`Could not find pending transaction ${transactionId} for organization ${organizationId}`,
				);
				// Fallback: create new failed transaction record
				await insertFailedCreditTopUp({
					organizationId,
					type: "credit_topup",
					creditAmount: creditAmount ? creditAmount.toString() : null,
					amount: totalAmountInDollars.toString(),
					currency: paymentIntent.currency.toUpperCase(),
					status: "failed",
					stripePaymentIntentId: paymentIntent.id,
					description: `Credit top-up failed via Stripe (fallback): ${errorMessage}`,
				});
			}
		} else {
			// Create new failed transaction record (for manual top-ups or payments without transactionId)
			await insertFailedCreditTopUp({
				organizationId,
				type: "credit_topup",
				creditAmount: creditAmount ? creditAmount.toString() : null,
				amount: totalAmountInDollars.toString(),
				currency: paymentIntent.currency.toUpperCase(),
				status: "failed",
				stripePaymentIntentId: paymentIntent.id,
				description: `Credit top-up failed via Stripe: ${errorMessage}`,
			});
		}
	}

	// Update payment failure tracking with exponential backoff
	// Calculate new failure count and check if we should send an email
	const previousFailureCount = organization.paymentFailureCount ?? 0;
	const previousFailureAt = organization.lastPaymentFailureAt;
	const failureStartedAt = organization.paymentFailureStartedAt ?? new Date();
	const newFailureCount = previousFailureCount + 1;

	// Update organization with new failure count and timestamp
	await db
		.update(tables.organization)
		.set({
			paymentFailureCount: sql`COALESCE(${tables.organization.paymentFailureCount}, 0) + 1`,
			lastPaymentFailureAt: new Date(),
			paymentFailureStartedAt: failureStartedAt,
		})
		.where(eq(tables.organization.id, organizationId));

	// Determine if we should send an email based on exponential backoff
	// Email intervals: 1st failure immediately, then 1h, 2h, 4h, 8h, 16h, 24h (capped)
	let shouldSendEmail = false;
	if (previousFailureCount === 0) {
		// First failure - always send email
		shouldSendEmail = true;
	} else if (previousFailureAt) {
		// Calculate backoff period based on previous failure count
		const baseBackoffHours = 1;
		const maxBackoffHours = 24;
		const backoffHours = Math.min(
			baseBackoffHours * Math.pow(2, previousFailureCount - 1),
			maxBackoffHours,
		);
		const backoffMs = backoffHours * 60 * 60 * 1000;
		const nextEmailTime = new Date(previousFailureAt.getTime() + backoffMs);

		// Send email if we're past the backoff period
		shouldSendEmail = new Date() >= nextEmailTime;
	}

	// Send payment failure email if not in backoff period
	if (shouldSendEmail) {
		try {
			const payInvoiceUrl =
				errorCode === "authentication_required" ||
				declineCode === "authentication_required"
					? await resolveHostedInvoiceUrl(paymentIntent.id)
					: undefined;
			await sendTransactionalEmail({
				to: organization.billingEmail,
				organizationId: organization.id,
				subject: "Payment Failed - Action Required",
				html: generatePaymentFailureEmailHtml(
					{
						id: organizationId,
						name: organization.name,
						kind: organization.kind,
					},
					{
						errorMessage,
						errorCode,
						declineCode,
						amount: totalAmountInDollars,
						currency: paymentIntent.currency.toUpperCase(),
						payInvoiceUrl,
					},
				),
			});

			logger.warn("Payment failure email sent", {
				organizationId,
				billingEmail: organization.billingEmail,
				failureCount: newFailureCount,
			});
		} catch (emailError) {
			logger.error("Failed to send payment failure email", emailError as Error);
		}
	} else {
		logger.warn("Skipping payment failure email (in backoff period)", {
			organizationId,
			failureCount: newFailureCount,
		});
	}
}

// The hosted invoice page is the only place a cardholder can answer the bank's
// authentication request for an off-session renewal, so the dunning email links
// there. Best effort: the email still goes out without it.
async function resolveHostedInvoiceUrl(
	paymentIntentId: string,
): Promise<string | undefined> {
	try {
		const invoiceId = await resolveInvoiceIdForPaymentIntent(paymentIntentId);
		if (!invoiceId) {
			return undefined;
		}
		const invoice = await getStripe().invoices.retrieve(invoiceId);
		return invoice.hosted_invoice_url ?? undefined;
	} catch (error) {
		logger.warn("Could not resolve hosted invoice for failed payment intent", {
			paymentIntentId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

// Current Stripe API versions no longer expose the invoice link on the Charge or
// PaymentIntent objects, so an event for a subscription invoice payment can't be
// mapped back to its invoice directly. DevPass transactions (`dev_plan_start`
// from setup-mode checkout, and invoice renewals) store the invoice id rather
// than the payment intent, so refunds resolve the paid invoice from the invoice
// payment that this payment intent settled. Filtering the invoice_payments list
// by the payment intent is an exact, unbounded lookup — it works even for
// arbitrarily old invoices.
async function resolveInvoiceIdForPaymentIntent(
	paymentIntentId: string,
): Promise<string | undefined> {
	const payments = await getStripe().invoicePayments.list({
		payment: { type: "payment_intent", payment_intent: paymentIntentId },
		limit: 1,
	});
	const invoice = payments.data[0]?.invoice;
	if (!invoice) {
		return undefined;
	}
	return typeof invoice === "string" ? invoice : (invoice.id ?? undefined);
}

// Human-readable product name for a refunded purchase, used in the internal
// Discord refund notification.
function refundProductLabel(type: string): string {
	if (type === "credit_topup") {
		return "Credits";
	}
	if (type === "enterprise_license_fee") {
		return "Enterprise";
	}
	if (type.startsWith("dev_plan")) {
		return "DevPass";
	}
	if (type.startsWith("chat_plan")) {
		return "Lounge";
	}
	return "Subscription";
}

/**
 * Every refund on a charge, newest first. Webhook events do not expand them.
 */
async function listChargeRefunds(
	chargeId: string,
	mode: StripeMode = "live",
): Promise<Stripe.Refund[]> {
	const refunds: Stripe.Refund[] = [];
	let startingAfter: string | undefined;
	for (;;) {
		const page = await getStripe(mode).refunds.list({
			charge: chargeId,
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {}),
		});
		refunds.push(...page.data);
		const last = page.data.at(-1);
		if (!page.has_more || !last) {
			return refunds;
		}
		startingAfter = last.id;
	}
}

export async function handleChargeRefunded(
	event: Stripe.ChargeRefundedEvent,
	options: { endUserOnly?: boolean } = {},
) {
	const charge = event.data.object;
	const { payment_intent } = charge;

	if (!payment_intent) {
		logger.error("No payment intent in charge.refunded event");
		return;
	}

	// LLM SDK: end-user wallet top-up refund. Reverse the credited amount
	// (clamped to the wallet's current balance) and write a reversal ledger row.
	const walletTopUp = await db.query.walletLedger.findFirst({
		where: {
			stripePaymentIntentId: { eq: payment_intent as string },
			type: { eq: "topup" },
		},
	});
	if (walletTopUp) {
		// Sandbox refunds may only reverse sandbox wallets, and live refunds only
		// live ones.
		const eventMode: StripeMode = options.endUserOnly ? "test" : "live";
		const topUpWallet = await db.query.wallet.findFirst({
			where: { id: { eq: walletTopUp.walletId } },
			columns: { mode: true },
		});
		if (topUpWallet?.mode !== eventMode) {
			logger.error("Ignoring end-user refund for a wallet of another mode", {
				paymentIntentId: payment_intent as string,
				walletId: walletTopUp.walletId,
				walletMode: topUpWallet?.mode,
				eventMode,
			});
			return;
		}

		// Webhook events do not expand the charge's refunds, and a delayed or
		// retried event can arrive after later refunds, so book every refund on
		// the charge, oldest first. Each reverses only its own share of the
		// top-up; already-booked refunds are skipped by their Stripe refund id.
		const chargeRefunds = await listChargeRefunds(charge.id, eventMode);
		// Any delivery also settles refunds that failed after an earlier one
		// reversed them; the undo runs once per refund.
		for (const refund of chargeRefunds) {
			if (refund.status === "failed" || refund.status === "canceled") {
				await reverseFailedRefund(refund, {
					endUserOnly: eventMode === "test",
				});
			}
		}
		const activeRefunds = chargeRefunds.filter(
			(refund) => refund.status !== "failed" && refund.status !== "canceled",
		);
		if (activeRefunds.length === 0) {
			if (chargeRefunds.length === 0) {
				logger.error(
					`No refund data found for charge ${charge.id} despite charge.refunded event`,
				);
			}
			return;
		}
		let previouslyRefunded = new Decimal(0);
		for (const refund of [...activeRefunds].reverse()) {
			const amount = stripeMinorUnitsToDecimal(
				refund.amount,
				refund.currency ?? charge.currency,
			);
			await handleEndUserTopUpRefunded(walletTopUp, {
				id: refund.id,
				amount,
				previouslyRefunded,
			});
			previouslyRefunded = previouslyRefunded.plus(amount);
		}
		// A refund can fail between the list read and its reversal. If its
		// refund.failed event was handled before the reversal existed, nothing
		// else undoes it, so check the live status once the reversals are written.
		// A failed read throws so Stripe redelivers, and the redelivery settles
		// it above.
		const liveRefunds = await listChargeRefunds(charge.id, eventMode);
		const bookedIds = new Set(activeRefunds.map((refund) => refund.id));
		for (const current of liveRefunds) {
			if (
				bookedIds.has(current.id) &&
				(current.status === "failed" || current.status === "canceled")
			) {
				await reverseFailedRefund(current, {
					endUserOnly: eventMode === "test",
				});
			}
		}
		return;
	}

	// In test (sandbox) mode only end-user top-up refunds are valid; never touch
	// live org refund state for a non-SDK sandbox charge.
	if (options.endUserOnly) {
		logger.info("Ignoring non-SDK test-mode charge.refunded", {
			paymentIntentId: payment_intent as string,
		});
		return;
	}

	// Listing fees have no transaction row; track the cumulative refund on the
	// payment itself.
	const listingPayment = await db.query.providerListingPayment.findFirst({
		where: { stripePaymentIntentId: { eq: payment_intent as string } },
		columns: { id: true },
	});
	if (listingPayment) {
		await db
			.update(tables.providerListingPayment)
			.set({
				refundedAmount: new Decimal(charge.amount_refunded).div(100).toString(),
			})
			.where(eq(tables.providerListingPayment.id, listingPayment.id));
		return;
	}

	const refundableTypes: (
		| "credit_topup"
		| "dev_plan_start"
		| "dev_plan_renewal"
		| "dev_plan_upgrade"
		| "dev_plan_reset_pass"
		| "chat_plan_start"
		| "chat_plan_renewal"
		| "chat_plan_upgrade"
		| "subscription_start"
	)[] = [
		"credit_topup",
		"dev_plan_start",
		"dev_plan_renewal",
		"dev_plan_upgrade",
		"dev_plan_reset_pass",
		"chat_plan_start",
		"chat_plan_renewal",
		"chat_plan_upgrade",
		"subscription_start",
	];

	// Find the original transaction by stripePaymentIntentId first (covers
	// credit_topup and any row that recorded the payment intent). Only the
	// completed purchase granted credits; a declined attempt on the same payment
	// intent leaves a failed row that must not be matched.
	let originalTransaction = await db.query.transaction.findFirst({
		where: {
			stripePaymentIntentId: { eq: payment_intent as string },
			type: { in: refundableTypes },
			status: { eq: "completed" },
		},
	});

	// Otherwise fall back to the invoice id: dev_plan_start (initial DevPass
	// setup-mode checkout) and invoice renewals record only the invoice id, not
	// the payment intent. Prefer the invoice link on the charge (present on older
	// API versions); current versions drop it, so resolve it from Stripe by
	// finding which of the customer's invoices this payment intent paid.
	let invoiceId: string | undefined;
	if (!originalTransaction) {
		const chargeInvoice = (
			charge as unknown as { invoice?: string | { id?: string } | null }
		).invoice;
		invoiceId =
			typeof chargeInvoice === "string"
				? chargeInvoice
				: (chargeInvoice?.id ?? undefined);
		if (!invoiceId) {
			invoiceId = await resolveInvoiceIdForPaymentIntent(
				payment_intent as string,
			);
		}
		if (invoiceId) {
			originalTransaction = await db.query.transaction.findFirst({
				where: {
					stripeInvoiceId: { eq: invoiceId },
					type: { in: refundableTypes },
					status: { eq: "completed" },
				},
			});
		}
	}

	if (!originalTransaction) {
		// Enterprise license fees charged by Stripe invoice granted no credits,
		// so the refund below only records the credit_refund row and emails the
		// credit note, as for a top-up. Their revenue row is left for an admin
		// to adjust (Edit enterprise deal).
		originalTransaction = await db.query.transaction.findFirst({
			where: {
				type: { eq: "enterprise_license_fee" },
				status: { eq: "completed" },
				// A fee settled by several payments stores only the first
				// PaymentIntent, so also match on the invoice.
				OR: [
					{ stripePaymentIntentId: { eq: payment_intent as string } },
					...(invoiceId ? [{ stripeInvoiceId: { eq: invoiceId } }] : []),
				],
			},
		});
		if (originalTransaction) {
			logger.warn(
				"Refund on a Stripe-paid enterprise license fee; no credits changed, adjust the enterprise deal in admin if needed",
				{
					transactionId: originalTransaction.id,
					organizationId: originalTransaction.organizationId,
					amount: originalTransaction.amount,
					amountRefunded: charge.amount_refunded / 100,
					paymentIntentId: payment_intent as string,
				},
			);
		}
	}

	if (!originalTransaction && charge.metadata?.type === "credit_topup") {
		// Stripe only refunds a charge that succeeded, so a top-up without a
		// completed row (none yet, an auto top-up still pending, or a declined
		// attempt on the same PaymentIntent) has not been booked yet: a delayed or
		// retried purchase webhook. Throw so Stripe retries this event; returning
		// would drop the refund. Re-read in case it was booked since the lookup.
		originalTransaction = await db.query.transaction.findFirst({
			where: {
				stripePaymentIntentId: { eq: payment_intent as string },
				type: { eq: "credit_topup" },
				status: { eq: "completed" },
			},
		});
		if (!originalTransaction) {
			throw new Error(
				`Credit top-up for payment intent ${payment_intent} is not booked yet; retry the refund later`,
			);
		}
	}

	if (!originalTransaction) {
		logger.error(
			`Original transaction not found for payment intent: ${payment_intent}${
				invoiceId ? ` (invoice: ${invoiceId})` : ""
			}`,
		);
		return;
	}

	// Get organization
	const organization = await db.query.organization.findFirst({
		where: {
			id: { eq: originalTransaction.organizationId },
		},
	});

	if (!organization) {
		logger.error(
			`Organization not found: ${originalTransaction.organizationId}`,
		);
		return;
	}

	const refunds = await listChargeRefunds(charge.id);
	// Any delivery also settles refunds that failed after an earlier one booked
	// them; the reversal runs once per refund.
	for (const refund of refunds) {
		if (refund.status === "failed" || refund.status === "canceled") {
			await reverseFailedRefund(refund);
		}
	}
	// Failed and canceled refunds returned no money.
	const activeRefunds = refunds.filter(
		(refund) => refund.status !== "failed" && refund.status !== "canceled",
	);
	const newestRefund = activeRefunds[0];
	if (!newestRefund) {
		logger.error(
			`No refund data found for charge ${charge.id} despite charge.refunded event`,
		);
		return;
	}

	// Refund rows written before they carried a Stripe refund id cannot be
	// matched by id, so treat every refund created by the newest of them as
	// already booked.
	const legacyRefund = await db.query.transaction.findFirst({
		where: {
			stripePaymentIntentId: { eq: payment_intent as string },
			// Backfills may have reclassified these as subscription_refund.
			type: { in: ["credit_refund", "subscription_refund"] },
			stripeRefundId: { isNull: true },
		},
		orderBy: { createdAt: "desc" },
		columns: { createdAt: true },
	});
	const legacyBookedUntil = legacyRefund
		? Math.floor(legacyRefund.createdAt.getTime() / 1000)
		: undefined;
	const unbookedRefunds =
		legacyBookedUntil === undefined
			? activeRefunds
			: activeRefunds.filter((refund) => refund.created > legacyBookedUntil);

	const originalAmount = new Decimal(originalTransaction.amount ?? 0);
	const originalCreditAmount = new Decimal(
		originalTransaction.creditAmount ?? 0,
	);

	// Only credit_topup purchases add to organization.credits, so only those
	// refunds should deduct credits back and be recorded as credit_refund. Dev
	// plan, chat plan, and legacy subscription refunds are recorded as
	// subscription_refund for revenue reporting only — those plans use virtual
	// plan credits, and the subscription cancel/end webhooks handle the plan
	// state changes separately.
	const isCreditTopup = originalTransaction.type === "credit_topup";
	const isEnterpriseFee = originalTransaction.type === "enterprise_license_fee";
	// Enterprise license fees are not plans; their refunds stay credit_refund.
	const refundType =
		isCreditTopup || isEnterpriseFee ? "credit_refund" : "subscription_refund";

	// A delayed or retried event can arrive after later refunds on the same
	// charge, so book every refund not yet recorded, oldest first, not only the
	// newest. Each refund uses its own amount, not charge.amount_refunded,
	// which is cumulative.
	const booked: {
		refund: Stripe.Refund;
		refundTransaction: typeof tables.transaction.$inferSelect;
		refundAmount: Decimal;
		refundRatio: Decimal;
		creditRefundAmount: Decimal;
	}[] = [];
	for (const refund of [...unbookedRefunds].reverse()) {
		// Enterprise fees may be in a zero- or three-decimal currency.
		const refundAmount = stripeMinorUnitsToDecimal(
			refund.amount,
			refund.currency ?? originalTransaction.currency,
		);
		const refundRatio = originalAmount.gt(0)
			? refundAmount.div(originalAmount)
			: new Decimal(0);
		const creditRefundAmount =
			isCreditTopup && originalAmount.gt(0)
				? originalCreditAmount.times(refundAmount).div(originalAmount)
				: new Decimal(0);

		// The refund row, the credit deduction and the referral clawback commit
		// together, and only when this delivery inserted the row: the Stripe
		// refund id is unique, so a retried or concurrent delivery books nothing.
		const changedOrgIds: string[] = [];
		const refundTransaction = await db.transaction(async (tx) => {
			const [inserted] = await tx
				.insert(tables.transaction)
				.values({
					organizationId: originalTransaction.organizationId,
					type: refundType,
					amount: refundAmount.toString(),
					creditAmount: creditRefundAmount.neg().toString(),
					currency: originalTransaction.currency,
					status: "completed",
					stripePaymentIntentId: payment_intent as string,
					stripeRefundId: refund.id,
					relatedTransactionId: originalTransaction.id,
					refundReason: refund.reason ?? null,
					// Named after the refunded purchase; enterprise fees keep their own
					// wording, which also carries a non-USD currency.
					description: isEnterpriseFee
						? `Enterprise license fee refund: ${originalTransaction.currency === "USD" ? `$${refundAmount.toFixed(2)}` : `${refundAmount.toString()} ${originalTransaction.currency}`} (${refundRatio.times(100).toFixed(1)}% of original purchase)`
						: buildRefundDescription(
								refundAmount.toString(),
								originalTransaction,
							),
				})
				.onConflictDoNothing({
					target: tables.transaction.stripeRefundId,
					where: sql`${tables.transaction.stripeRefundId} IS NOT NULL`,
				})
				.returning();
			if (!inserted) {
				return undefined;
			}

			// Deduct credits from organization (allow negative) — only for
			// credit_topup refunds, since dev plan / subscription purchases don't
			// add to credits.
			if (isCreditTopup && !creditRefundAmount.isZero()) {
				await tx
					.update(tables.organization)
					.set({
						credits: sql`${tables.organization.credits} - ${creditRefundAmount.toString()}::numeric`,
					})
					.where(
						eq(tables.organization.id, originalTransaction.organizationId),
					);
				changedOrgIds.push(originalTransaction.organizationId);
			}

			// The referrer earned 1% on usage this payment funded; a refund means
			// that usage was never paid for, so take the matching earnings back. An
			// enterprise license fee funds no usage, so there is nothing to take.
			// Its amount is stored on the refund row so a refund that fails later
			// can give it back.
			if (!isEnterpriseFee) {
				const clawback = await clawBackReferralEarnings(
					originalTransaction.organizationId,
					refundAmount.toNumber(),
					tx,
				);
				if (clawback) {
					await tx
						.update(tables.transaction)
						.set({ referralClawback: clawback.amount.toString() })
						.where(eq(tables.transaction.id, inserted.id));
					changedOrgIds.push(clawback.referrerId);
				}
			}

			return inserted;
		});

		if (!refundTransaction) {
			logger.info(
				`Refund already processed for transaction ${originalTransaction.id} (refund ${refund.id})`,
			);
			continue;
		}
		void publishCreditChanges(changedOrgIds);
		booked.push({
			refund,
			refundTransaction,
			refundAmount,
			refundRatio,
			creditRefundAmount,
		});
	}

	// A refund can fail between the list read above and the insert. If its
	// refund.failed event was handled before the row existed, nothing else
	// reverses it, so check the live status once the rows are committed. The
	// rows are already booked, so a failed read only logs: the side effects
	// below must still run, and they would be skipped on a redelivery.
	let liveRefunds: Stripe.Refund[] | undefined;
	if (booked.length > 0) {
		try {
			liveRefunds = await listChargeRefunds(charge.id);
		} catch (error) {
			logger.error(
				`Could not re-check refunds on charge ${charge.id} after booking them`,
				error as Error,
			);
		}
	}
	const isTerminal = (refund: Stripe.Refund) =>
		refund.status === "failed" || refund.status === "canceled";
	if (liveRefunds) {
		const live = new Map(liveRefunds.map((r) => [r.id, r]));
		for (let i = booked.length - 1; i >= 0; i--) {
			const current = live.get(booked[i].refund.id);
			if (current && isTerminal(current)) {
				await reverseFailedRefund(current);
				booked.splice(i, 1);
			}
		}
	}

	if (booked.length === 0) {
		return;
	}

	// Full-refund side effects run once: in the delivery that booked the newest
	// refund, judged by the refunds on the charge now rather than the event's
	// possibly stale snapshot. The event's `refunded` flag can count a refund
	// that failed since, so once any refund on the charge failed, only the
	// refunds still standing decide.
	const currentRefunds = liveRefunds ?? refunds;
	const refundedMinorUnits = currentRefunds
		.filter((refund) => !isTerminal(refund))
		.reduce((sum, refund) => sum + refund.amount, 0);
	const anyRefundFailed =
		refunds.some(isTerminal) || currentRefunds.some(isTerminal);
	const fullyRefunded =
		booked.some(({ refund }) => refund.id === newestRefund.id) &&
		(anyRefundFailed
			? refundedMinorUnits >= charge.amount_captured
			: charge.refunded || refundedMinorUnits >= charge.amount_captured);

	// A full refund of a Reset Pass claws back one unredeemed pass from the
	// tier-bound inventory the purchase granted, clamped at zero when the pass
	// was already redeemed — a refunded purchase must not leave a free pass
	// behind. The tier comes from the PaymentIntent metadata stamped by the
	// purchase route.
	if (originalTransaction.type === "dev_plan_reset_pass" && fullyRefunded) {
		const refundedIntent = await getStripe().paymentIntents.retrieve(
			payment_intent as string,
		);
		const tierValue = refundedIntent.metadata?.devPlan;
		const tier =
			tierValue && tierValue in DEV_PLAN_RESET_PASS_PRICES
				? (tierValue as DevPlanTier)
				: null;
		if (!tier) {
			logger.error(
				"Refunded Reset Pass has no valid tier in its payment intent metadata",
				{ paymentIntentId: refundedIntent.id },
			);
		} else {
			const clawback =
				tier === "lite"
					? {
							devPlanResetPassesLite: sql`GREATEST(${tables.organization.devPlanResetPassesLite} - 1, 0)`,
						}
					: tier === "pro"
						? {
								devPlanResetPassesPro: sql`GREATEST(${tables.organization.devPlanResetPassesPro} - 1, 0)`,
							}
						: {
								devPlanResetPassesMax: sql`GREATEST(${tables.organization.devPlanResetPassesMax} - 1, 0)`,
							};
			await db
				.update(tables.organization)
				.set(clawback)
				.where(eq(tables.organization.id, organization.id));
			logger.info(
				`Clawed back one ${tier} Reset Pass after full refund for organization ${organization.id}`,
			);
		}
	}

	// A full refund of a dev/chat plan payment ends the plan — cancel the Stripe
	// subscription so the customer isn't left refunded-but-still-subscribed.
	// Handling it here (rather than only in the self-refund endpoint) covers every
	// refund source: the self-service dashboard, the admin panel, and manual
	// refunds issued straight from the Stripe dashboard. Cancelling emits
	// customer.subscription.deleted, which resets the plan fields and records the
	// *_plan_end transaction. Gated on a full refund so a partial refund doesn't
	// tear down the whole plan. A refunded Reset Pass is a one-off purchase, not
	// a plan payment — it must never cancel the underlying subscription.
	if (fullyRefunded) {
		const planSubscriptionId =
			originalTransaction.type.startsWith("dev_plan") &&
			originalTransaction.type !== "dev_plan_reset_pass"
				? organization.devPlanStripeSubscriptionId
				: originalTransaction.type.startsWith("chat_plan")
					? organization.chatPlanStripeSubscriptionId
					: null;
		if (planSubscriptionId) {
			try {
				await getStripe().subscriptions.cancel(planSubscriptionId);
				logger.info(
					`Cancelled subscription ${planSubscriptionId} after full refund of ${originalTransaction.type} for organization ${organization.id}`,
				);
			} catch (error) {
				logger.error(
					`Refund recorded but cancelling subscription ${planSubscriptionId} failed for organization ${organization.id}`,
					error as Error,
				);
			}
		}
	}

	const billingEmail = organization.billingEmail;
	const refundUser = billingEmail
		? await db.query.user.findFirst({
				where: { email: { eq: billingEmail } },
			})
		: undefined;

	for (const {
		refund,
		refundTransaction,
		refundAmount,
		refundRatio,
		creditRefundAmount,
	} of booked) {
		// After the credit and Reset Pass side effects, so they never wait on
		// email delivery.
		try {
			const billingDetails = await resolveInvoiceBillingDetails(organization);
			await generateAndEmailInvoice(
				buildInvoiceDataForTransaction(
					refundTransaction,
					{ id: organization.id, name: organization.name, ...billingDetails },
					originalTransaction,
				),
			);
		} catch (e) {
			logger.error(
				"Credit note email failed (refund); suppressing failure",
				e as Error,
			);
		}

		// Notify the internal Discord channel, mirroring the purchase
		// notification. Only booked refunds reach here, so webhook retries won't
		// double-notify.
		if (billingEmail) {
			await notifyRefund(
				billingEmail,
				refundUser?.name,
				refundAmount.toNumber(),
				refundProductLabel(originalTransaction.type),
			);
		}

		// Track in PostHog
		posthog.groupIdentify({
			groupType: "organization",
			groupKey: originalTransaction.organizationId,
			properties: {
				name: organization.name,
			},
		});
		posthog.capture({
			distinctId: "organization",
			event: "credits_refunded",
			groups: {
				organization: originalTransaction.organizationId,
			},
			properties: {
				refundAmount: refundAmount.toNumber(),
				creditRefundAmount: creditRefundAmount.toNumber(),
				refundRatio: refundRatio.toNumber(),
				originalTransactionId: originalTransaction.id,
				organization: originalTransaction.organizationId,
				reason: refund.reason,
			},
		});

		logger.info(
			`Processed refund ${refund.id} for organization ${originalTransaction.organizationId} ` +
				`(${originalTransaction.type}): refunded $${refundAmount.toString()}` +
				(isCreditTopup
					? ` (${creditRefundAmount.toString()} credits deducted)`
					: ""),
		);
	}
}

/**
 * `charge.refunded` books a refund as soon as Stripe accepts it, but a refund
 * can still fail or be canceled later. Then no money went back, so mark the
 * booked refund failed and return the credits it took. Stripe sends
 * `charge.refund.updated`, `refund.updated` and `refund.failed` for the same
 * change; the guarded update makes the repeats no-ops.
 */
export async function handleChargeRefundUpdated(
	event:
		| Stripe.ChargeRefundUpdatedEvent
		| Stripe.RefundUpdatedEvent
		| Stripe.RefundFailedEvent,
	options: { endUserOnly?: boolean } = {},
) {
	const refund = event.data.object;
	if (refund.status !== "failed" && refund.status !== "canceled") {
		return;
	}
	await reverseFailedRefund(refund, options);
}

/**
 * Undo an end-user wallet reversal whose refund failed: credit the wallet back,
 * re-book the top-up revenue, return the margin and move the bonus back, each
 * by the exact amount the reversal recorded. Runs once per refund: an
 * `adjustment` row with the refund id is written under the wallet lock.
 */
async function undoWalletReversal(
	reversal: typeof tables.walletLedger.$inferSelect,
	refund: Stripe.Refund,
) {
	const details = {
		refundId: refund.id,
		refundStatus: refund.status,
		failureReason: refund.failure_reason,
		walletId: reversal.walletId,
		reversalId: reversal.id,
		organizationId: reversal.organizationId,
	};
	// The dispute decides where the money goes; leave it for a person.
	if (refund.failure_reason === "charge_for_pending_refund_disputed") {
		logger.error(
			"Wallet refund failed because the charge is disputed; left booked, settle it against the dispute outcome",
			details,
		);
		return;
	}
	// Reversals written before the clawback amounts were stored can't be
	// undone exactly.
	if (reversal.marginClawback === null || reversal.bonusClawback === null) {
		logger.error(
			"Wallet refund failed in Stripe; its reversal predates stored clawback amounts, adjust the wallet manually",
			details,
		);
		return;
	}

	const walletCredit = new Decimal(reversal.amount).neg();
	const marginShare = new Decimal(reversal.developerMargin ?? 0);
	const marginTaken = new Decimal(reversal.marginClawback);
	const bonusTaken = new Decimal(reversal.bonusClawback);
	const paymentIntentId = reversal.stripePaymentIntentId;

	const undone = await db.transaction(async (tx) => {
		// Org before wallet, the same lock order as the refund and usage paths.
		await tx
			.select({ id: tables.organization.id })
			.from(tables.organization)
			.where(eq(tables.organization.id, reversal.organizationId))
			.for("update")
			.limit(1);
		const [wallet] = await tx
			.select()
			.from(tables.wallet)
			.where(eq(tables.wallet.id, reversal.walletId))
			.for("update")
			.limit(1);
		if (!wallet) {
			return false;
		}
		const [alreadyUndone] = await tx
			.select({ id: tables.walletLedger.id })
			.from(tables.walletLedger)
			.where(
				and(
					eq(tables.walletLedger.stripeRefundId, refund.id),
					eq(tables.walletLedger.type, "adjustment"),
				),
			)
			.limit(1);
		if (alreadyUndone) {
			return false;
		}

		const [updated] = await tx
			.update(tables.wallet)
			.set({
				balance: sql`${tables.wallet.balance} + ${walletCredit.toString()}::numeric`,
			})
			.where(eq(tables.wallet.id, reversal.walletId))
			.returning();
		await tx.insert(tables.walletLedger).values({
			walletId: reversal.walletId,
			endCustomerId: reversal.endCustomerId,
			organizationId: reversal.organizationId,
			type: "adjustment",
			amount: walletCredit.toString(),
			balanceAfter: updated.balance,
			stripePaymentIntentId: paymentIntentId,
			stripeRefundId: refund.id,
			description: "End-user top-up refund failed; reversal undone",
		});

		// Mark the revenue, margin and bonus rows the refund wrote failed, so no
		// total counts them and no gross figure gains a second top-up. They were
		// written in the reversal's own database transaction, so they share its
		// created_at (now() is the transaction start time); the top-up itself
		// was written in another one.
		if (paymentIntentId) {
			await tx
				.update(tables.transaction)
				.set({ status: "failed" })
				.where(
					and(
						eq(tables.transaction.organizationId, reversal.organizationId),
						eq(tables.transaction.stripePaymentIntentId, paymentIntentId),
						inArray(tables.transaction.type, [
							"end_user_topup",
							"end_user_refund",
							"end_user_bonus",
						]),
						eq(tables.transaction.status, "completed"),
						sql`${tables.transaction.createdAt} = (SELECT created_at FROM ${tables.walletLedger} WHERE id = ${reversal.id})`,
					),
				);
		}
		if (marginShare.gt(0)) {
			await tx
				.update(tables.organization)
				.set({
					endUserMarginBalance: sql`${tables.organization.endUserMarginBalance} + ${marginTaken.toString()}::numeric`,
				})
				.where(eq(tables.organization.id, reversal.organizationId));
		}
		if (bonusTaken.gt(0)) {
			await tx
				.update(tables.organization)
				.set({
					credits: sql`${tables.organization.credits} - ${bonusTaken.toString()}::numeric`,
				})
				.where(eq(tables.organization.id, reversal.organizationId));
		}
		return true;
	});
	if (!undone) {
		return;
	}
	if (bonusTaken.gt(0)) {
		void publishCreditChanges([reversal.organizationId]);
	}
	// Another refund of the same top-up may have been clamped to the balance
	// this one left; its reversal is not recomputed, so flag it.
	const otherReversal = paymentIntentId
		? await db.query.walletLedger.findFirst({
				where: {
					stripePaymentIntentId: { eq: paymentIntentId },
					type: { eq: "reversal" },
					id: { ne: reversal.id },
				},
				columns: { id: true },
			})
		: undefined;
	if (otherReversal) {
		logger.error(
			"Wallet refund undone next to another refund of the same top-up; check that refund's reversal against the wallet",
			{ ...details, otherReversalId: otherReversal.id },
		);
	}
	logger.warn("Wallet refund failed in Stripe; reversal undone", {
		...details,
		walletCredit: walletCredit.toString(),
		marginRestored: marginTaken.toString(),
		bonusReturned: bonusTaken.toString(),
	});
}

async function reverseFailedRefund(
	refund: Stripe.Refund,
	options: { endUserOnly?: boolean } = {},
) {
	const walletReversal = await db.query.walletLedger.findFirst({
		where: { stripeRefundId: { eq: refund.id }, type: { eq: "reversal" } },
	});
	if (walletReversal) {
		const wallet = await db.query.wallet.findFirst({
			where: { id: { eq: walletReversal.walletId } },
			columns: { mode: true },
		});
		// Sandbox refunds may only touch sandbox wallets, and live ones live.
		if (wallet?.mode === (options.endUserOnly ? "test" : "live")) {
			await undoWalletReversal(walletReversal, refund);
		}
		return;
	}
	// Sandbox events only ever touch end-user wallets.
	if (options.endUserOnly) {
		return;
	}

	const booked = await db.query.transaction.findFirst({
		where: {
			stripeRefundId: { eq: refund.id },
			status: { eq: "completed" },
		},
	});
	if (!booked) {
		return;
	}

	// A dispute on the charge fails the pending refund, and the dispute then
	// decides whether the cardholder gets the money back. Leave the refund
	// booked for a person to settle against the dispute outcome.
	if (refund.failure_reason === "charge_for_pending_refund_disputed") {
		logger.error(
			"Refund failed because the charge is disputed; left booked, settle it against the dispute outcome",
			{
				refundId: refund.id,
				transactionId: booked.id,
				organizationId: booked.organizationId,
			},
		);
		return;
	}

	// creditAmount on a refund row is negative: the credits it deducted.
	const restoredCredits = new Decimal(booked.creditAmount ?? 0).neg();
	const referralClawback = new Decimal(booked.referralClawback ?? 0);
	const changedOrgIds = await db.transaction(async (tx) => {
		const [updated] = await tx
			.update(tables.transaction)
			.set({ status: "failed" })
			.where(
				and(
					eq(tables.transaction.id, booked.id),
					eq(tables.transaction.status, "completed"),
				),
			)
			.returning({ id: tables.transaction.id });
		if (!updated) {
			return undefined;
		}
		const changed: string[] = [];
		if (restoredCredits.gt(0)) {
			await tx
				.update(tables.organization)
				.set({
					credits: sql`${tables.organization.credits} + ${restoredCredits.toString()}::numeric`,
				})
				.where(eq(tables.organization.id, booked.organizationId));
			changed.push(booked.organizationId);
		}
		// Give the referrer back exactly the earnings the refund took.
		if (referralClawback.gt(0)) {
			const referral = await tx.query.referral.findFirst({
				where: { referredOrganizationId: { eq: booked.organizationId } },
			});
			if (referral) {
				await tx
					.update(tables.organization)
					.set({
						credits: sql`${tables.organization.credits} + ${referralClawback.toString()}::numeric`,
						referralEarnings: sql`${tables.organization.referralEarnings} + ${referralClawback.toString()}::numeric`,
					})
					.where(eq(tables.organization.id, referral.referrerOrganizationId));
				changed.push(referral.referrerOrganizationId);
			}
		}
		return changed;
	});
	if (!changedOrgIds) {
		return;
	}
	void publishCreditChanges(changedOrgIds);

	const details = {
		refundId: refund.id,
		refundStatus: refund.status,
		failureReason: refund.failure_reason,
		transactionId: booked.id,
		organizationId: booked.organizationId,
		restoredCredits: restoredCredits.toString(),
		restoredReferralEarnings: referralClawback.toString(),
	};
	const original = booked.relatedTransactionId
		? await db.query.transaction.findFirst({
				where: { id: { eq: booked.relatedTransactionId } },
				columns: { type: true },
			})
		: undefined;
	// A full plan or Reset Pass refund already cancelled the subscription or
	// clawed back the pass, and nothing undoes that automatically.
	if (original && original.type !== "credit_topup") {
		logger.error(
			"Plan refund failed in Stripe after its side effects ran; check the subscription or Reset Pass and settle with the customer",
			{ ...details, originalType: original.type },
		);
		return;
	}
	logger.warn(
		"Refund failed in Stripe; marked failed and credits restored",
		details,
	);
}

async function handleSetupIntentSucceeded(
	event: Stripe.SetupIntentSucceededEvent,
) {
	const setupIntent = event.data.object;
	const { metadata, payment_method } = setupIntent;
	const organizationId = metadata?.organizationId;

	// DevPass setup intents are finalized via finalizeDevPlanSetupSession (initial
	// activation) or /dev-plans/update-payment-method (card change) and must NOT
	// be saved into the org's payment_method table (which is for the regular
	// billing UI flow). Skip both ("dev_plan" and "dev_plan_update") here.
	if (metadata?.subscriptionType?.startsWith("dev_plan")) {
		return;
	}

	if (!organizationId || !payment_method) {
		logger.warn(
			`Missing organizationId or payment_method in setupIntent: ${event.id} ${setupIntent.id}`,
			{
				hasOrganizationId: !!organizationId,
				hasPaymentMethod: !!payment_method,
				metadata: setupIntent.metadata,
				paymentMethod: payment_method,
				setupIntentStatus: setupIntent.status,
				customer: setupIntent.customer,
			},
		);
		return;
	}

	let stripeCustomerId;
	try {
		stripeCustomerId = await ensureStripeCustomer(organizationId);
	} catch (error) {
		logger.error(`Error ensuring Stripe customer: ${error} ${organizationId}`);
		return;
	}

	const paymentMethodId =
		typeof payment_method === "string" ? payment_method : payment_method.id;

	// Idempotent: skip if already saved (e.g. by confirm-setup endpoint)
	const alreadySaved = await db.query.paymentMethod.findFirst({
		where: { stripePaymentMethodId: paymentMethodId, organizationId },
	});
	if (alreadySaved) {
		return;
	}

	const paymentMethod =
		await getStripe().paymentMethods.retrieve(paymentMethodId);

	// Setup intents created with a customer come out of confirmation already
	// attached; only PMs from legacy customer-less setup intents still need the
	// manual attach here.
	const attachedCustomerId =
		typeof paymentMethod.customer === "string"
			? paymentMethod.customer
			: (paymentMethod.customer?.id ?? null);

	if (!attachedCustomerId) {
		try {
			await getStripe().paymentMethods.attach(paymentMethodId, {
				customer: stripeCustomerId,
			});
		} catch (error) {
			// A PM consumed by a payment (or detached) before this webhook ran can
			// never be attached — failing the webhook would only make Stripe retry
			// a permanently invalid request for days.
			if (error instanceof Stripe.errors.StripeInvalidRequestError) {
				logger.warn("Skipping unattachable payment method from setup intent", {
					paymentMethodId,
					organizationId,
					stripeMessage: error.message,
				});
				return;
			}
			throw error;
		}
	} else if (attachedCustomerId !== stripeCustomerId) {
		logger.warn("Setup intent payment method is attached to another customer", {
			paymentMethodId,
			organizationId,
			attachedCustomerId,
			expectedCustomerId: stripeCustomerId,
		});
		return;
	}

	const existingMethods = await db.query.paymentMethod.findMany({
		where: { organizationId },
	});

	// Check for duplicate card by fingerprint
	if (paymentMethod.type === "card" && paymentMethod.card?.fingerprint) {
		const fingerprint = paymentMethod.card.fingerprint;
		const stripeMethods = await Promise.all(
			existingMethods.map((existing) =>
				getStripe().paymentMethods.retrieve(existing.stripePaymentMethodId),
			),
		);
		if (
			stripeMethods.some((method) => method.card?.fingerprint === fingerprint)
		) {
			logger.warn(
				`Duplicate card detected for organization ${organizationId}, detaching`,
			);
			await getStripe().paymentMethods.detach(paymentMethodId);
			return;
		}
	}

	const isDefault = existingMethods.length === 0;

	await db.insert(tables.paymentMethod).values({
		stripePaymentMethodId: paymentMethodId,
		organizationId,
		type: paymentMethod.type,
		isDefault,
	});
}

// A cycle-renewal invoice's line period end normally matches the org's stored
// plan expiry exactly (both derive from the subscription's billing anchor), so
// an invoice whose period ends meaningfully before the stored expiry belongs
// to a cycle that a mid-cycle upgrade has since replaced. The tolerance only
// absorbs sub-minute skew; it must stay far below the ~1 hour window Stripe
// leaves between drafting and charging renewal invoices.
const STALE_RENEWAL_TOLERANCE_MS = 60_000;

// Subscription statuses that mean Stripe has not collected the invoice. Kept in
// one place so every handler that decides `subscriptionPaymentStatus` agrees.
const PAYMENT_FAILURE_STATUSES: Stripe.Subscription.Status[] = [
	"past_due",
	"unpaid",
	"incomplete",
	"incomplete_expired",
];

function getInvoiceLineProductId(line: Stripe.InvoiceLineItem): string | null {
	const product: unknown = line.pricing?.price_details?.product;
	if (typeof product === "string") {
		return product;
	}
	if (product && typeof product === "object" && "id" in product) {
		const { id } = product as { id?: unknown };
		return typeof id === "string" ? id : null;
	}
	return null;
}

/**
 * Returns the matched product (null when only the invoice metadata matched)
 * for an enterprise license fee invoice, or `null` when the invoice is not one.
 */
async function matchEnterpriseLicenseFeeInvoice(
	invoice: Stripe.Invoice,
): Promise<{ productId: string | null } | null> {
	const firstPageProductIds = (invoice.lines?.data ?? [])
		.map(getInvoiceLineProductId)
		.filter((id): id is string => id !== null);

	if (invoice.metadata?.type === ENTERPRISE_LICENSE_FEE_TYPE) {
		return { productId: firstPageProductIds[0] ?? null };
	}

	// The event embeds only the first page of lines.
	const lines = [...(invoice.lines?.data ?? [])];
	if (invoice.lines?.has_more && invoice.id) {
		lines.length = 0;
		for await (const line of getStripe().invoices.listLineItems(invoice.id, {
			limit: 100,
		})) {
			lines.push(line);
		}
	}
	const productIds = [
		...new Set(
			lines
				.map(getInvoiceLineProductId)
				.filter((id): id is string => id !== null),
		),
	];

	for (const productId of productIds) {
		const product = await getStripe().products.retrieve(productId);
		if (
			product.metadata?.[ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY] ===
			ENTERPRISE_LICENSE_FEE_TYPE
		) {
			return { productId };
		}
	}

	return null;
}

/**
 * The PaymentIntents that settled an invoice through Stripe (usually one; more
 * with partial payments), with the amount they collected. Unlike
 * getPaymentIntentFromInvoicePayments this ignores open/canceled payments, so
 * an invoice settled out of band yields null.
 */
async function getPaidInvoicePaymentIntents(invoice: Stripe.Invoice): Promise<{
	paymentIntents: Stripe.PaymentIntent[];
	amountPaid: number;
} | null> {
	const paid: Stripe.InvoicePayment[] = [];
	let startingAfter: string | undefined;
	for (;;) {
		const page = await getStripe().invoicePayments.list({
			invoice: invoice.id,
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {}),
		});
		paid.push(
			...page.data.filter(
				(invoicePayment) =>
					invoicePayment.status === "paid" &&
					(invoicePayment.amount_paid ?? 0) > 0 &&
					invoicePayment.payment.type === "payment_intent" &&
					invoicePayment.payment.payment_intent,
			),
		);
		const last = page.data.at(-1);
		if (!page.has_more || !last) {
			break;
		}
		startingAfter = last.id;
	}

	const paymentIntents: Stripe.PaymentIntent[] = [];
	for (const invoicePayment of paid) {
		const ref = invoicePayment.payment.payment_intent!;
		const paymentIntent =
			typeof ref === "string"
				? await getStripe().paymentIntents.retrieve(ref)
				: ref;
		if (isStripePaymentIntent(paymentIntent)) {
			paymentIntents.push(paymentIntent);
		}
	}
	if (paymentIntents.length === 0) {
		return null;
	}
	const amountPaid = paid.reduce(
		(sum, invoicePayment) => sum + (invoicePayment.amount_paid ?? 0),
		0,
	);
	return { paymentIntents, amountPaid };
}

async function resolvePaymentMethodType(
	paymentIntent: Stripe.PaymentIntent,
): Promise<string | null> {
	const paymentMethod = paymentIntent.payment_method;
	if (!paymentMethod) {
		return null;
	}
	if (typeof paymentMethod !== "string") {
		return paymentMethod.type;
	}
	try {
		const retrieved = await getStripe().paymentMethods.retrieve(paymentMethod);
		return retrieved.type;
	} catch (error) {
		logger.warn("Could not resolve payment method type for enterprise fee", {
			paymentIntentId: paymentIntent.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

function describeEnterpriseLicenseFeeInvoice(invoice: Stripe.Invoice): string {
	if (invoice.description?.trim()) {
		return invoice.description.trim();
	}
	const lineDescriptions = (invoice.lines?.data ?? [])
		.map((line) => line.description?.trim())
		.filter((description): description is string => Boolean(description));
	if (lineDescriptions.length > 0) {
		return lineDescriptions.join("; ");
	}
	return "Enterprise license fee (Stripe invoice)";
}

/**
 * Books a paid one-off enterprise license fee invoice as an
 * `enterprise_license_fee` transaction: revenue only, never credits or plan
 * changes. Both `invoice.paid` and `invoice.payment_succeeded` land here; the
 * unique `stripeInvoiceId` index keeps it to one row per invoice.
 */
async function handleEnterpriseLicenseFeeInvoicePaid(
	invoice: Stripe.Invoice,
): Promise<void> {
	const match = invoice.id
		? await matchEnterpriseLicenseFeeInvoice(invoice)
		: null;
	if (!invoice.id || !match) {
		logger.info("Not a subscription invoice, skipping");
		return;
	}

	const existing = await db.query.transaction.findFirst({
		where: { stripeInvoiceId: { eq: invoice.id } },
		columns: { id: true, type: true },
	});
	if (existing) {
		logger.info(
			`Enterprise license fee invoice ${invoice.id} already recorded as transaction ${existing.id} (type=${existing.type})`,
		);
		return;
	}

	if (invoice.status !== "paid" || invoice.amount_paid <= 0) {
		logger.warn("Skipping enterprise license fee invoice without a payment", {
			invoiceId: invoice.id,
			status: invoice.status,
			amountPaid: invoice.amount_paid,
		});
		return;
	}

	const customerId =
		typeof invoice.customer === "string"
			? invoice.customer
			: (invoice.customer?.id ?? undefined);
	const result = await resolveOrganizationFromStripeEvent({
		metadata: invoice.metadata as { organizationId?: string } | undefined,
		customer: customerId,
		lines: invoice.lines,
	});
	if (!result) {
		logger.error(
			"Organization not found for paid enterprise license fee invoice",
			new Error("Unresolved enterprise license fee invoice"),
			{ invoiceId: invoice.id, customerId },
		);
		return;
	}
	const { organizationId, organization } = result;

	// Only money that settled through Stripe is booked here. An invoice marked
	// paid out of band has no paid PaymentIntent; record it from the admin.
	const stripePayment = await getPaidInvoicePaymentIntents(invoice);
	const paymentIntent = stripePayment?.paymentIntents[0];
	if (!stripePayment || !paymentIntent) {
		logger.warn(
			"Enterprise license fee invoice has no Stripe payment (paid out of band?); record it manually in admin",
			{ invoiceId: invoice.id, organizationId },
		);
		return;
	}
	const paymentMethodTypes = [
		...new Set(
			await Promise.all(
				stripePayment.paymentIntents.map(resolvePaymentMethodType),
			),
		),
	];
	// One channel only when every payment resolved to the same type; mixed or
	// unresolved payments stay unknown rather than guessing.
	const paymentMethodType =
		paymentMethodTypes.length === 1 ? paymentMethodTypes[0] : null;
	const paymentMethod =
		paymentMethodType === null
			? null
			: paymentMethodType === "card"
				? "card"
				: "other";

	const amount = stripeMinorUnitsToDecimal(
		stripePayment.amountPaid,
		invoice.currency,
	).toString();
	const currency = invoice.currency.toUpperCase();
	const paidAt = invoice.status_transitions?.paid_at;
	const externalReference = invoice.number ?? invoice.id;
	const description = describeEnterpriseLicenseFeeInvoice(invoice);

	// audit_log.userId is required, so a webhook-recorded fee is attributed to
	// the organization owner and flagged as a system action.
	const owner = await db.query.userOrganization.findFirst({
		where: {
			organizationId: { eq: organizationId },
			role: { eq: "owner" },
		},
		columns: { userId: true },
	});

	// Fee and audit event commit together, so a failed audit write rolls the
	// fee back and the webhook retry records both.
	const fee = await db.transaction(async (tx) => {
		const [inserted] = await tx
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "enterprise_license_fee",
				createdAt: paidAt ? new Date(paidAt * 1000) : new Date(),
				amount,
				creditAmount: null,
				currency,
				status: "completed",
				stripeInvoiceId: invoice.id,
				stripePaymentIntentId: paymentIntent.id,
				description,
				paymentMethod,
				externalReference,
			})
			.onConflictDoNothing()
			.returning({ id: tables.transaction.id });
		if (!inserted || !owner) {
			return inserted;
		}
		await tx.insert(tables.auditLog).values({
			organizationId,
			userId: owner.userId,
			action: "enterprise_license_fee.create",
			resourceType: "transaction",
			resourceId: inserted.id,
			metadata: {
				source: "stripe_webhook",
				actorType: "system",
				amount: Number(amount),
				currency,
				paymentMethod,
				paymentMethodType,
				externalReference,
				comment: description,
				stripeInvoiceId: invoice.id,
				stripeInvoiceNumber: invoice.number,
				stripeCustomerId: customerId,
				stripeProductId: match.productId,
				stripePaymentIntentId: paymentIntent.id,
			},
		});
		return inserted;
	});

	if (!fee) {
		logger.info(
			`Enterprise license fee invoice ${invoice.id} was recorded concurrently, skipping`,
		);
		return;
	}

	if (!owner) {
		logger.warn("No owner to attribute enterprise license fee audit event", {
			organizationId,
			transactionId: fee.id,
		});
	}

	logger.info("Recorded Stripe-paid enterprise license fee", {
		organizationId,
		transactionId: fee.id,
		invoiceId: invoice.id,
		amount,
		currency,
	});

	// Email our own invoice, as for top-ups; the Stripe invoice is not sent.
	// Only the delivery that inserted the fee gets here, so it is sent once.
	try {
		const billingDetails = await resolveInvoiceBillingDetails(organization);
		await generateAndEmailInvoice({
			invoiceNumber: fee.id,
			invoiceDate: paidAt ? new Date(paidAt * 1000) : new Date(),
			organizationName: organization.name,
			organizationId,
			...billingDetails,
			lineItems: await buildEnterpriseLicenseFeeLineItems(
				invoice,
				stripePayment.amountPaid,
				description,
			),
			currency,
		});
	} catch (e) {
		logger.error(
			"Invoice email failed (enterprise license fee); suppressing webhook failure",
			e as Error,
		);
	}
}

export async function handleInvoicePaymentSucceeded(event: {
	data: { object: Stripe.Invoice };
}) {
	const invoice = event.data.object;
	const { customer, metadata } = invoice;
	const subscription = (invoice as any).subscription;

	// Extract subscription ID from line items if not directly available
	let subscriptionId =
		typeof subscription === "string" ? subscription : subscription?.id;
	if (
		!subscriptionId &&
		invoice.lines &&
		invoice.lines.data &&
		invoice.lines.data.length > 0
	) {
		const firstLineItem = invoice.lines.data[0];
		if (
			firstLineItem.parent &&
			firstLineItem.parent.subscription_item_details
		) {
			subscriptionId =
				firstLineItem.parent.subscription_item_details.subscription;
		}
	}

	logger.info(
		`Processing invoice payment succeeded for customer: ${customer}, subscription: ${subscriptionId}`,
	);

	if (!subscriptionId) {
		// One-off invoices: only enterprise license fees charged from the Stripe
		// Dashboard are recorded; anything else is ignored as before.
		await handleEnterpriseLicenseFeeInvoicePaid(invoice);
		return;
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
		subscription: subscriptionId,
		lines: invoice.lines,
	});

	if (!result) {
		logger.error(
			`Organization not found for customer: ${customer}, subscription: ${subscriptionId}`,
		);
		return;
	}

	const { organizationId, organization } = result;

	// Stripe fires both `checkout.session.completed` and
	// `invoice.payment_succeeded` for the FIRST invoice of every new
	// subscription. The checkout handler already inserts the
	// `dev_plan_start` (or `subscription_start`) row and does the
	// idempotent state setup, so re-running this handler for the same
	// invoice would double-insert (and inflate admin revenue reporting)
	// and also reset the just-set billing cycle. Bail out if a row for
	// this invoice already exists, regardless of type.
	if (invoice.id) {
		const existingForInvoice = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: invoice.id } },
		});
		if (existingForInvoice) {
			logger.info(
				`Skipping invoice.payment_succeeded for ${invoice.id}: transaction ${existingForInvoice.id} (type=${existingForInvoice.type}) already recorded`,
			);
			return;
		}
	}

	const isChatPlanSubscription =
		organization.chatPlanStripeSubscriptionId === subscriptionId &&
		organization.chatPlan !== "none";

	const isDevPlanSubscription =
		organization.devPlanStripeSubscriptionId === subscriptionId &&
		organization.devPlan !== "none";
	let subscriptionMetadata: Stripe.Metadata | undefined;
	if (
		organization.devPlan === "none" &&
		organization.devPlanStripeSubscriptionId !== subscriptionId
	) {
		const stripeSubscription =
			await getStripe().subscriptions.retrieve(subscriptionId);
		subscriptionMetadata = stripeSubscription.metadata;
	}
	subscriptionMetadata ??= {};
	const initialDevPlanTier = subscriptionMetadata.devPlan as
		DevPlanTier | undefined;
	const initialDevPlanCycle: DevPlanCycle =
		subscriptionMetadata.devPlanCycle === "annual" ? "annual" : "monthly";
	const initialDevPlanPaygEnabled = parseDevPlanPaygEnabled(
		subscriptionMetadata.devPlanPaygEnabled,
	);
	const isInitialDevPlanSubscription =
		subscriptionMetadata.subscriptionType === "dev_plan" &&
		!!initialDevPlanTier &&
		organization.devPlan === "none" &&
		organization.devPlanStripeSubscriptionId !== subscriptionId;

	// Stripe fires `invoice.payment_succeeded` both for true period renewals
	// (`subscription_cycle`) and for one-off invoices generated when a user
	// changes tier mid-cycle. Only a real cycle renewal should reset the credit
	// allotment. Treating an upgrade invoice as a renewal lets a user downgrade
	// then upgrade to repeatedly refresh a full fresh credit balance — so we
	// gate the credit reset on the billing reason.
	const isDevPlanRenewal =
		isDevPlanSubscription && invoice.billing_reason === "subscription_cycle";
	// A tier upgrade resets the billing cycle (`billing_cycle_anchor: "now"`) and
	// charges the full new-tier price, so Stripe emits its immediate invoice with
	// `billing_reason: "subscription_update"`.
	const isDevPlanUpgradeInvoice =
		isDevPlanSubscription && invoice.billing_reason === "subscription_update";

	// Same billing-reason gate as dev plans: only reset chat plan credits on a
	// true cycle renewal, not on mid-cycle tier-change invoices.
	const isChatPlanRenewal =
		isChatPlanSubscription && invoice.billing_reason === "subscription_cycle";
	// Mid-cycle chat plan tier upgrade: the change-tier endpoint resets the
	// billing cycle (`billing_cycle_anchor: "now"`) and charges the full
	// new-tier price, which Stripe bills as a `subscription_update` invoice.
	const isChatPlanUpgradeInvoice =
		isChatPlanSubscription && invoice.billing_reason === "subscription_update";

	// Stripe does not order webhooks: the first invoice of a brand new Lounge
	// membership can arrive before the `checkout.session.completed` that
	// activates the chat plan, in which case none of the org's chat fields point
	// at this subscription yet. Recognise it from the subscription metadata the
	// checkout set so it isn't mistaken for a Pro subscription below.
	const isInitialChatPlanSubscription =
		subscriptionMetadata.subscriptionType === "chat_plan" &&
		!isChatPlanSubscription;

	logger.info(
		`Found organization: ${organization.name} (${organization.id}), current plan: ${organization.plan}, billingReason: ${invoice.billing_reason}, isDevPlanRenewal: ${isDevPlanRenewal}, isChatPlanRenewal: ${isChatPlanRenewal}`,
	);

	if (isInitialDevPlanSubscription && initialDevPlanTier) {
		const creditsLimit = getDevPlanCreditsLimit(initialDevPlanTier);
		const fingerprint = await getSubscriptionCardFingerprint(subscriptionId);

		// First invoice line covers the initial period, so its end is the real
		// `current_period_end` (= first renewal date).
		const initialPeriodEnd = getInvoicePeriodEnd(invoice);

		const claimed = await db
			.update(tables.organization)
			.set({
				devPlan: initialDevPlanTier,
				devPlanCreditsLimit: creditsLimit.toString(),
				devPlanCreditsUsed: "0",
				devPlanIncludedResetPassesUsed: 0,
				devPlanBillingCycleStart: new Date(),
				devPlanExpiresAt: initialPeriodEnd ?? undefined,
				devPlanStripeSubscriptionId: subscriptionId,
				devPlanCancelled: false,
				devPlanCycle: initialDevPlanCycle,
				devPlanCardFingerprint: fingerprint,
				...(initialDevPlanPaygEnabled !== undefined
					? { devPlanPaygEnabled: initialDevPlanPaygEnabled }
					: {}),
				subscriptionPaymentStatus: "current",
			})
			.where(
				and(
					eq(tables.organization.id, organizationId),
					isNull(tables.organization.devPlanStripeSubscriptionId),
				),
			)
			.returning({ id: tables.organization.id });

		if (claimed.length === 0) {
			logger.info(
				`Skipping initial DevPass invoice ${invoice.id}: subscription ${subscriptionId} was already activated`,
			);
			return;
		}
		await rememberDevPlanCardFingerprint(organizationId, fingerprint);

		const [transaction] = await db
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "dev_plan_start",
				amount: (invoice.amount_paid / 100).toString(),
				creditAmount: creditsLimit.toString(),
				currency: invoice.currency.toUpperCase(),
				status: "completed",
				stripePaymentIntentId: (invoice as { payment_intent?: string | null })
					.payment_intent,
				stripeInvoiceId: invoice.id,
				description: `Dev Plan ${initialDevPlanTier.toUpperCase()} started via Stripe Checkout`,
			})
			.returning();

		try {
			const billingDetails = await resolveDevPassBillingDetails(organization);
			await generateAndEmailInvoice({
				organizationId: organization.id,
				invoiceNumber: transaction.id,
				invoiceDate: new Date(),
				organizationName: organization.name,
				...billingDetails,
				lineItems: [
					{
						description: `Dev Plan ${initialDevPlanTier.toUpperCase()} ($${creditsLimit} credits included)`,
						amount: invoice.amount_paid / 100,
					},
				],
				currency: invoice.currency.toUpperCase(),
			});
		} catch (e) {
			logger.error(
				"Invoice email failed (initial DevPass invoice); suppressing failure",
				e as Error,
			);
		}

		posthog.groupIdentify({
			groupType: "organization",
			groupKey: organizationId,
			properties: { name: organization.name },
		});
		posthog.capture({
			distinctId: await resolvePurchaserDistinctId(
				subscriptionMetadata.userEmail,
				organization.billingEmail,
			),
			event: "dev_plan_started",
			groups: { organization: organizationId },
			properties: {
				devPlan: initialDevPlanTier,
				creditsLimit,
				organization: organizationId,
				subscriptionId,
				source: "stripe_invoice",
			},
		});

		const subscribedEmail =
			subscriptionMetadata.userEmail || organization.billingEmail;
		if (subscribedEmail) {
			const subscribedUser = await db.query.user.findFirst({
				where: { email: { eq: subscribedEmail } },
			});
			await notifyDevPlanSubscribed(
				subscribedEmail,
				subscribedUser?.name,
				initialDevPlanTier,
				initialDevPlanCycle,
				invoice.amount_paid / 100,
				invoice.currency.toUpperCase(),
			);
		}

		logger.info(
			`Activated initial DevPass subscription ${subscriptionId} for organization ${organizationId} from invoice ${invoice.id}`,
		);
	} else if (isChatPlanRenewal) {
		// Same staleness guard as dev plan renewals below: a cycle-renewal
		// invoice charged after an immediate upgrade re-anchored the billing
		// cycle bills a period that no longer exists — record the payment but
		// don't grant a fresh allowance for the superseded cycle.
		const renewedPeriodEnd = getInvoicePeriodEnd(invoice);
		if (
			renewedPeriodEnd &&
			organization.chatPlanExpiresAt &&
			renewedPeriodEnd.getTime() <
				organization.chatPlanExpiresAt.getTime() - STALE_RENEWAL_TOLERANCE_MS
		) {
			await db.insert(tables.transaction).values({
				organizationId,
				type: "chat_plan_renewal",
				amount: (invoice.amount_paid / 100).toString(),
				currency: invoice.currency.toUpperCase(),
				status: "completed",
				stripePaymentIntentId: (invoice as any).payment_intent,
				stripeInvoiceId: invoice.id,
				description: `Lounge ${organization.chatPlan?.toUpperCase()} membership renewal charge for a superseded cycle (credits not reset)`,
			});
			logger.warn(
				`Skipped stale chat plan renewal invoice ${invoice.id} for organization ${organizationId}: invoice period ends ${renewedPeriodEnd.toISOString()} but the current cycle ends ${organization.chatPlanExpiresAt.toISOString()} — the customer was charged for a cycle replaced by a mid-cycle upgrade; consider a refund`,
			);
			return;
		}

		const creditsLimit = getChatPlanCreditsLimit(
			organization.chatPlan as ChatPlanTier,
		);

		// Marker and state applied together — see the dev plan renewal above for
		// why a committed marker without the state update is unrecoverable.
		const renewalTransaction = await db.transaction(async (tx) => {
			const [created] = await tx
				.insert(tables.transaction)
				.values({
					organizationId,
					type: "chat_plan_renewal",
					amount: (invoice.amount_paid / 100).toString(),
					creditAmount: creditsLimit.toString(),
					currency: invoice.currency.toUpperCase(),
					status: "completed",
					stripePaymentIntentId: (invoice as any).payment_intent,
					stripeInvoiceId: invoice.id,
					description: `Lounge ${organization.chatPlan?.toUpperCase()} membership renewed`,
				})
				.onConflictDoNothing({
					target: tables.transaction.stripeInvoiceId,
					where: sql`${tables.transaction.stripeInvoiceId} IS NOT NULL`,
				})
				.returning();

			if (created) {
				await tx
					.update(tables.organization)
					.set({
						chatPlanCreditsLimit: creditsLimit.toString(),
						chatPlanCreditsUsed: "0",
						chatPlanBillingCycleStart: new Date(),
						chatPlanExpiresAt: renewedPeriodEnd ?? undefined,
						chatPlanCancelled: false,
						subscriptionPaymentStatus: "current",
					})
					.where(eq(tables.organization.id, organizationId));
			}

			return created;
		});

		if (!renewalTransaction) {
			logger.info(
				`Skipping chat plan renewal for invoice ${invoice.id}: a concurrent delivery already recorded it`,
			);
			return;
		}

		void publishCreditChanges([organizationId]);
		logger.info(
			`Chat plan ${organization.chatPlan} renewed for organization ${organizationId}, credits reset to 0/${creditsLimit}`,
		);

		try {
			const billingDetails = await resolveChatPlanBillingDetails(organization);
			await generateAndEmailInvoice({
				organizationId: organization.id,
				invoiceNumber: renewalTransaction.id,
				invoiceDate: new Date(),
				organizationName: organization.name,
				...billingDetails,
				lineItems: [
					{
						description: `Lounge ${organization.chatPlan?.toUpperCase()} membership renewal ($${creditsLimit} credits included)`,
						amount: invoice.amount_paid / 100,
					},
				],
				currency: invoice.currency.toUpperCase(),
			});
		} catch (e) {
			logger.error(
				"Invoice email failed (chat plan renewal invoice); suppressing failure",
				e as Error,
			);
		}

		posthog.capture({
			distinctId: "organization",
			event: "chat_plan_renewed",
			groups: {
				organization: organizationId,
			},
			properties: {
				chatPlan: organization.chatPlan,
				creditsLimit: creditsLimit,
				organization: organizationId,
				source: "stripe_invoice",
			},
		});

		if (organization.billingEmail) {
			const renewedUser = await db.query.user.findFirst({
				where: { email: { eq: organization.billingEmail } },
			});
			await notifyChatPlanRenewed(
				organization.billingEmail,
				renewedUser?.name,
				organization.chatPlan ?? "unknown",
			);
		}
	} else if (isDevPlanRenewal) {
		// The renewal invoice's line items cover the upcoming period, so the
		// latest line period end is the new `current_period_end` (= next renewal
		// date).
		const renewedPeriodEnd = getInvoicePeriodEnd(invoice);

		// Staleness guard: Stripe drafts the cycle-renewal invoice at the period
		// boundary but only finalizes and charges it about an hour later. An
		// immediate tier upgrade inside that window re-anchors the billing cycle
		// (`billing_cycle_anchor: "now"`), pushing the org's expiry past this
		// invoice's period end — the cycle this invoice bills no longer exists.
		// Applying the renewal reset here would wipe the freshly purchased
		// allowance and prematurely apply any pending tier change, so record the
		// payment for the audit trail (it's a refund candidate) and leave org
		// state untouched. The upgrade path voids pending cycle invoices before
		// re-anchoring; this is the backstop for a charge that slipped through.
		if (
			renewedPeriodEnd &&
			organization.devPlanExpiresAt &&
			renewedPeriodEnd.getTime() <
				organization.devPlanExpiresAt.getTime() - STALE_RENEWAL_TOLERANCE_MS
		) {
			await db.insert(tables.transaction).values({
				organizationId,
				type: "dev_plan_renewal",
				amount: (invoice.amount_paid / 100).toString(),
				currency: invoice.currency.toUpperCase(),
				status: "completed",
				stripePaymentIntentId: (invoice as any).payment_intent,
				stripeInvoiceId: invoice.id,
				description: `Dev Plan ${organization.devPlan?.toUpperCase()} renewal charge for a superseded cycle (credits not reset)`,
			});
			logger.warn(
				`Skipped stale dev plan renewal invoice ${invoice.id} for organization ${organizationId}: invoice period ends ${renewedPeriodEnd.toISOString()} but the current cycle ends ${organization.devPlanExpiresAt.toISOString()} — the customer was charged for a cycle replaced by a mid-cycle upgrade; consider a refund`,
			);
			return;
		}

		// A scheduled tier change (downgrade, or an upgrade deferred to renewal)
		// normally takes effect now, at the renewal boundary: the tier the user
		// selected mid-cycle becomes the active plan for the new period. But the
		// invoice is the source of truth for what the customer was charged:
		// Stripe drafts the cycle-renewal invoice at the period boundary, so a
		// change scheduled after drafting (but before the invoice is paid — the
		// window is hours to days under dunning) swaps the subscription price
		// without touching this invoice, which still bills the old tier. Granting
		// the pending tier then mismatches the charge (e.g. billed the MAX price,
		// granted PRO credits). So grant the tier the invoice billed and carry
		// the pending change to the next renewal, whose invoice bills the swapped
		// price. When no line matches a known dev plan price, fall back to the
		// pending tier as before.
		const billedTier = getDevPlanTierFromInvoice(invoice);
		const scheduledTier = organization.devPlanPendingTier as DevPlanTier | null;
		const effectiveTier = (billedTier ??
			scheduledTier ??
			organization.devPlan) as DevPlanTier;
		const remainingPendingTier =
			scheduledTier && scheduledTier !== effectiveTier ? scheduledTier : null;
		if (remainingPendingTier) {
			logger.warn(
				`Dev plan renewal invoice ${invoice.id} for organization ${organizationId} billed tier ${effectiveTier}, but a change to ${remainingPendingTier} was scheduled after the invoice was drafted; granting the billed tier and deferring the change to the next renewal`,
			);
		}

		// Record the renewal and apply it in one transaction. The invoice-id marker
		// makes `handleInvoicePaymentSucceeded` return early on a Stripe retry, so
		// committing the marker without the state update would strand the org
		// `past_due` with a stale expiry and un-reset credits, permanently — the
		// `subscription.updated` recovery that used to unstick it is gone.
		// onConflictDoNothing on the unique stripeInvoiceId index makes the pair
		// idempotent when Stripe's duplicate `invoice.paid` /
		// `invoice.payment_succeeded` deliveries race past that early-return guard:
		// only the insert winner applies the reset.
		const renewal = await db.transaction(async (tx) => {
			// The carry-over comes from the row as it is now, locked until the
			// reset below: usage settled after the event's org snapshot, or between
			// this read and the reset, would otherwise come back as rollover.
			const [freshOrg] = await tx
				.select({
					devPlanCreditsUsed: tables.organization.devPlanCreditsUsed,
					devPlanCreditsLimit: tables.organization.devPlanCreditsLimit,
				})
				.from(tables.organization)
				.where(eq(tables.organization.id, organizationId))
				.for("update");
			const { rolloverCredits, newCreditsLimit: creditsLimit } =
				getDevPlanRenewalCredits(
					effectiveTier,
					freshOrg?.devPlanCreditsUsed ?? organization.devPlanCreditsUsed,
					freshOrg?.devPlanCreditsLimit ?? organization.devPlanCreditsLimit,
				);

			const [created] = await tx
				.insert(tables.transaction)
				.values({
					organizationId,
					type: "dev_plan_renewal",
					amount: (invoice.amount_paid / 100).toString(),
					creditAmount: creditsLimit.toString(),
					currency: invoice.currency.toUpperCase(),
					status: "completed",
					stripePaymentIntentId: (invoice as any).payment_intent,
					stripeInvoiceId: invoice.id,
					description: `Dev Plan ${effectiveTier.toUpperCase()} renewed`,
				})
				.onConflictDoNothing({
					target: tables.transaction.stripeInvoiceId,
					where: sql`${tables.transaction.stripeInvoiceId} IS NOT NULL`,
				})
				.returning();

			if (created) {
				// Reset credits used and update billing cycle start. The limit
				// becomes the tier's full allotment plus the capped carry-over,
				// recomputed here from what the ended cycle left, so an earlier
				// carry-over or upgrade rollover never outlives this renewal on its
				// own. Persist the effective tier; a pending change is cleared when
				// this renewal applied it, and kept when the invoice billed the old
				// tier (it applies at the next renewal instead).
				await tx
					.update(tables.organization)
					.set({
						devPlan: effectiveTier,
						devPlanPendingTier: remainingPendingTier,
						devPlanCreditsLimit: creditsLimit.toString(),
						devPlanCreditsUsed: "0",
						devPlanPremiumCreditsUsed: "0",
						devPlanPremiumWeekStart: new Date(),
						devPlanDailyCreditsUsed: "0",
						devPlanDayStart: null,
						devPlanIncludedResetPassesUsed: 0,
						devPlanBillingCycleStart: new Date(),
						devPlanExpiresAt: renewedPeriodEnd ?? undefined,
						devPlanCancelled: false,
						subscriptionPaymentStatus: "current",
					})
					.where(eq(tables.organization.id, organizationId));
			}

			return { transaction: created, creditsLimit, rolloverCredits };
		});
		const {
			transaction: renewalTransaction,
			creditsLimit,
			rolloverCredits,
		} = renewal;

		// Row already existed (concurrent/duplicate event won the insert): the
		// winning path reconciled state and emailed, so bail out here.
		if (!renewalTransaction) {
			logger.info(
				`Skipping dev plan renewal for invoice ${invoice.id}: a concurrent delivery already recorded it`,
			);
			return;
		}

		logger.info(
			`Dev plan ${effectiveTier} renewed for organization ${organizationId}, credits reset to 0/${creditsLimit} (${rolloverCredits} carried over)`,
		);

		try {
			const billingDetails = await resolveDevPassBillingDetails(organization);
			await generateAndEmailInvoice({
				organizationId: organization.id,
				invoiceNumber: renewalTransaction.id,
				invoiceDate: new Date(),
				organizationName: organization.name,
				...billingDetails,
				lineItems: [
					{
						description: devPlanInvoiceLine(
							"renewal",
							effectiveTier,
							rolloverCredits,
						),
						amount: invoice.amount_paid / 100,
					},
				],
				currency: invoice.currency.toUpperCase(),
			});
		} catch (e) {
			logger.error(
				"Invoice email failed (DevPass renewal invoice); suppressing failure",
				e as Error,
			);
		}

		// Track dev plan renewal in PostHog
		posthog.capture({
			distinctId: "organization",
			event: "dev_plan_renewed",
			groups: {
				organization: organizationId,
			},
			properties: {
				devPlan: effectiveTier,
				creditsLimit: creditsLimit,
				organization: organizationId,
				source: "stripe_invoice",
			},
		});

		if (organization.billingEmail) {
			const renewedUser = await db.query.user.findFirst({
				where: { email: { eq: organization.billingEmail } },
			});
			await notifyDevPlanRenewed(
				organization.billingEmail,
				renewedUser?.name,
				effectiveTier,
			);
		}
	} else if (isDevPlanUpgradeInvoice) {
		// Immediate invoice from a tier upgrade. An upgrade resets the billing
		// cycle (`billing_cycle_anchor: "now"`) and charges the full new-tier
		// price, so Stripe emits this with `billing_reason: "subscription_update"`.
		// The change-tier endpoint normally resets org state, records the
		// transaction and emails the invoice synchronously (and the early-return
		// guard above then short-circuits this handler). This path is the fallback
		// if that process exited after Stripe collected payment but before the
		// local insert. It reproduces the same fresh-cycle reset, idempotently via
		// onConflictDoNothing on the unique stripeInvoiceId, reading the target
		// tier from the subscription metadata the update set. Like the endpoint,
		// it rolls the unused remainder of the replaced cycle into the new limit
		// (the org row still holds the old cycle's used/limit in this crash
		// window, since only the insert winner applies the reset).
		const upgradeSubscription =
			await getStripe().subscriptions.retrieve(subscriptionId);
		const toTier = (upgradeSubscription.metadata?.devPlan ??
			organization.devPlan) as DevPlanTier;

		// The invoice lines cover the new period, so the latest line end is the new
		// current_period_end (= next renewal date).
		const newPeriodEnd = getInvoicePeriodEnd(invoice);

		const upgradeResult = await db.transaction(async (tx) => {
			// Recompute the rollover from a fresh row read inside the transaction:
			// usage may have advanced since the event's org snapshot was resolved
			// (a Stripe retrieve intervenes above), and the stale snapshot would
			// over-grant that spend as rollover.
			const freshOrg = await tx.query.organization.findFirst({
				where: { id: { eq: organizationId } },
			});
			const { rolloverCredits, newCreditsLimit: creditsLimit } =
				getDevPlanUpgradeCredits(
					toTier,
					freshOrg?.devPlanCreditsUsed ?? organization.devPlanCreditsUsed,
					freshOrg?.devPlanCreditsLimit ?? organization.devPlanCreditsLimit,
				);

			const [created] = await tx
				.insert(tables.transaction)
				.values({
					organizationId,
					type: "dev_plan_upgrade",
					amount: (invoice.amount_paid / 100).toString(),
					creditAmount: creditsLimit.toString(),
					currency: invoice.currency.toUpperCase(),
					status: "completed",
					stripePaymentIntentId: (invoice as any).payment_intent,
					stripeInvoiceId: invoice.id,
					description: `Dev Plan ${toTier.toUpperCase()} upgrade`,
				})
				.onConflictDoNothing()
				.returning();

			if (created) {
				// Fresh billing cycle: set the limit to the new tier's full
				// allowance plus the rollover, zero out usage (including the premium
				// weekly window), advance the cycle start, clear any pending
				// downgrade and persist the new period end
				// as the renewal date.
				await tx
					.update(tables.organization)
					.set({
						devPlan: toTier,
						devPlanCreditsLimit: creditsLimit.toString(),
						devPlanCreditsUsed: "0",
						devPlanPremiumCreditsUsed: "0",
						devPlanPremiumWeekStart: new Date(),
						devPlanDailyCreditsUsed: "0",
						devPlanDayStart: null,
						devPlanIncludedResetPassesUsed: 0,
						devPlanBillingCycleStart: new Date(),
						devPlanExpiresAt: newPeriodEnd ?? undefined,
						devPlanPendingTier: null,
						subscriptionPaymentStatus: "current",
					})
					.where(eq(tables.organization.id, organizationId));
			}

			return created ? { created, rolloverCredits } : null;
		});

		if (upgradeResult) {
			const { created, rolloverCredits } = upgradeResult;
			try {
				const billingDetails = await resolveDevPassBillingDetails(organization);
				await generateAndEmailInvoice({
					organizationId: organization.id,
					invoiceNumber: created.id,
					invoiceDate: new Date(),
					organizationName: organization.name,
					...billingDetails,
					lineItems: [
						{
							description: devPlanInvoiceLine(
								"upgrade",
								toTier,
								rolloverCredits,
							),
							amount: invoice.amount_paid / 100,
						},
					],
					currency: invoice.currency.toUpperCase(),
				});
			} catch (e) {
				logger.error(
					"Invoice email failed (DevPass upgrade invoice); suppressing failure",
					e as Error,
				);
			}

			logger.info(
				`Recorded dev plan upgrade invoice for organization ${organizationId}; reset to fresh ${toTier} cycle`,
			);
		} else {
			logger.info(
				`Dev plan upgrade transaction already exists for invoice ${invoice.id}; skipping duplicate insert/email`,
			);
		}
	} else if (isDevPlanSubscription) {
		// Any other dev-plan invoice (e.g. `manual`, or a `subscription_create`
		// that somehow wasn't deduped above). Leave credits untouched and do not
		// fall through to the Pro-subscription handler, which would wrongly flip
		// the org to the Pro plan.
		logger.info(
			`Skipping non-renewal dev plan invoice for organization ${organizationId} (billingReason: ${invoice.billing_reason})`,
		);
	} else if (isChatPlanUpgradeInvoice) {
		// Immediate invoice from a mid-cycle chat plan upgrade. The change-tier
		// endpoint normally applies the fresh-cycle reset synchronously (new tier's
		// full allowance, usage zeroed), so by the time this webhook arrives the
		// org is already on the new tier and credits must be left untouched —
		// re-zeroing usage here would grant free usage for anything consumed since
		// the endpoint ran. If that process died after Stripe collected payment but
		// before the local update, the org is still on the old tier: reproduce the
		// same fresh-cycle reset here, reading the target tier from the
		// subscription metadata the update set. The old cycle's unused credits are
		// discarded, never rolled over. onConflictDoNothing on the unique
		// stripeInvoiceId index keeps the row, email, and fallback reset at-most-
		// once against Stripe retries.
		const upgradeSubscription =
			await getStripe().subscriptions.retrieve(subscriptionId);
		const toTier = (upgradeSubscription.metadata?.chatPlan ??
			organization.chatPlan) as ChatPlanTier;
		const creditsLimit = getChatPlanCreditsLimit(toTier);

		const upgradeTransaction = await db.transaction(async (tx) => {
			const [created] = await tx
				.insert(tables.transaction)
				.values({
					organizationId,
					type: "chat_plan_upgrade",
					amount: (invoice.amount_paid / 100).toString(),
					creditAmount: creditsLimit.toString(),
					currency: invoice.currency.toUpperCase(),
					status: "completed",
					stripePaymentIntentId: (invoice as any).payment_intent,
					stripeInvoiceId: invoice.id,
					description: `Lounge ${toTier.toUpperCase()} membership upgrade`,
				})
				.onConflictDoNothing()
				.returning();

			if (created && organization.chatPlan !== toTier) {
				await tx
					.update(tables.organization)
					.set({
						chatPlan: toTier,
						chatPlanCreditsLimit: creditsLimit.toString(),
						chatPlanCreditsUsed: "0",
						chatPlanBillingCycleStart: new Date(),
						chatPlanExpiresAt: getInvoicePeriodEnd(invoice) ?? undefined,
						subscriptionPaymentStatus: "current",
					})
					.where(eq(tables.organization.id, organizationId));
			}

			return created;
		});

		if (upgradeTransaction) {
			if (organization.chatPlan !== toTier) {
				void publishCreditChanges([organizationId]);
			}
			try {
				const billingDetails =
					await resolveChatPlanBillingDetails(organization);
				await generateAndEmailInvoice({
					organizationId: organization.id,
					invoiceNumber: upgradeTransaction.id,
					invoiceDate: new Date(),
					organizationName: organization.name,
					...billingDetails,
					lineItems: [
						{
							description: `Lounge ${toTier.toUpperCase()} membership upgrade`,
							amount: invoice.amount_paid / 100,
						},
					],
					currency: invoice.currency.toUpperCase(),
				});
			} catch (e) {
				logger.error(
					"Invoice email failed (chat plan upgrade invoice); suppressing failure",
					e as Error,
				);
			}
			logger.info(
				`Recorded chat plan upgrade invoice for organization ${organizationId}`,
			);
		} else {
			logger.info(
				`Chat plan upgrade transaction already exists for invoice ${invoice.id}; skipping duplicate insert/email`,
			);
		}
	} else if (isChatPlanSubscription) {
		// Any other chat-plan invoice (e.g. `manual`). Do not fall through to the
		// Pro-subscription handler, which would wrongly flip the org to the Pro
		// plan and email a Pro invoice.
		logger.info(
			`Skipping non-renewal chat plan invoice for organization ${organizationId} (billingReason: ${invoice.billing_reason})`,
		);
	} else if (isInitialChatPlanSubscription) {
		// First invoice of a new Lounge membership, delivered before its
		// `checkout.session.completed`. Skip it: the checkout handler owns the
		// activation (including the duplicate-card check) and records the
		// `chat_plan_start` row keyed on this same invoice id. Falling through to
		// the Pro handler instead used to write a `subscription_start` row against
		// the chat org, which the checkout handler then skipped as "already
		// recorded" — leaving the membership with a payment row that is not a
		// self-refund candidate, so the member never saw a Refund button.
		logger.info(
			`Skipping initial chat plan invoice ${invoice.id} for organization ${organizationId}; checkout.session.completed records it`,
		);
	} else if (organization.kind !== "default") {
		// Pro is only sold to regular dashboard orgs; devpass/chat orgs use their
		// product-specific plan fields. Mirrors the same guard in the checkout
		// handler so a stray subscription invoice can never flip them to "pro".
		logger.warn(
			`Skipping plan: "pro" for ${organization.kind} org ${organizationId} (invoice ${invoice.id}) - non-default orgs use product-specific plan fields`,
		);
	} else if (
		organization.stripeSubscriptionId &&
		organization.stripeSubscriptionId !== subscriptionId
	) {
		// A superseded Pro subscription can still deliver a paid invoice, and org
		// resolution finds the org by customer/metadata regardless. Writing here
		// would move the active subscription's paid-through date back to the stale
		// invoice's period and mark it current. Mirrors the id checks the dev and
		// chat branches already apply. A *new* subscription whose first invoice
		// beats its `checkout.session.completed` still passes: the id is null then,
		// and the checkout handler owns that first invoice either way.
		logger.warn(
			`Skipping stale Pro subscription invoice ${invoice.id} for organization ${organizationId}: invoice subscription ${subscriptionId} is not the active subscription ${organization.stripeSubscriptionId}`,
		);
	} else {
		// Handle regular pro subscription
		// Create transaction record for subscription start
		const [transaction] = await db
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "subscription_start",
				amount: (invoice.amount_paid / 100).toString(),
				currency: invoice.currency.toUpperCase(),
				status: "completed",
				stripePaymentIntentId: (invoice as any).payment_intent,
				stripeInvoiceId: invoice.id,
				description: "Pro subscription started",
			})
			.returning();

		// Update organization to pro tier and mark subscription as not cancelled
		try {
			const result = await db
				.update(tables.organization)
				.set({
					plan: "pro",
					planExpiresAt: getInvoicePeriodEnd(invoice) ?? undefined,
					subscriptionCancelled: false,
					subscriptionPaymentStatus: "current",
				})
				.where(eq(tables.organization.id, organizationId))
				.returning();

			logger.info(
				`Successfully upgraded organization ${organizationId} to pro tier. Updated rows: ${result.length}`,
			);

			logger.info(
				`Verification - organization plan is now: ${result && result[0]?.plan}`,
			);

			// Generate and email invoice
			await generateAndEmailInvoice({
				organizationId: organization.id,
				invoiceNumber: transaction.id,
				invoiceDate: new Date(),
				organizationName: organization.name,
				billingEmail: organization.billingEmail,
				billingCompany: organization.billingCompany,
				billingAddress: organization.billingAddress,
				billingNotes: organization.billingNotes,
				lineItems: [
					{
						description: "Pro Subscription",
						amount: invoice.amount_paid / 100,
					},
				],
				currency: invoice.currency.toUpperCase(),
			});

			// Track subscription creation in PostHog
			posthog.groupIdentify({
				groupType: "organization",
				groupKey: organizationId,
				properties: {
					name: organization.name,
				},
			});
			posthog.capture({
				distinctId: "organization",
				event: "subscription_created",
				groups: {
					organization: organizationId,
				},
				properties: {
					plan: "pro",
					organization: organizationId,
					subscriptionId: subscriptionId,
					source: "stripe_invoice",
				},
			});
		} catch (error) {
			logger.error(
				`Error updating organization ${organizationId} to pro tier:`,
				error as Error,
			);
			throw error;
		}
	}
}

async function handleInvoicePaymentFailed(
	event: Stripe.InvoicePaymentFailedEvent,
) {
	const invoice = event.data.object;
	const { customer, metadata } = invoice;
	// Stripe v18 removed the top-level `Invoice.subscription` from the typed
	// surface. The subscription that produced this invoice now lives under
	// `invoice.parent.subscription_details`. Fall back to the per-line item
	// pointer for invoices created before this restructuring landed.
	const parentSubscription =
		invoice.parent?.subscription_details?.subscription ?? null;

	let subscriptionId: string | null | undefined =
		typeof parentSubscription === "string"
			? parentSubscription
			: parentSubscription?.id;
	if (
		!subscriptionId &&
		invoice.lines &&
		invoice.lines.data &&
		invoice.lines.data.length > 0
	) {
		const firstLineItem = invoice.lines.data[0];
		if (
			firstLineItem.parent &&
			firstLineItem.parent.subscription_item_details
		) {
			subscriptionId =
				firstLineItem.parent.subscription_item_details.subscription;
		}
	}

	if (!subscriptionId) {
		logger.info("Invoice payment failed but not for a subscription, skipping");
		return;
	}

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
		subscription: subscriptionId,
		lines: invoice.lines,
	});

	if (!result) {
		logger.error(
			`Organization not found for failed invoice (customer: ${customer}, subscription: ${subscriptionId})`,
		);
		return;
	}

	const { organizationId, organization } = result;

	const isChatPlan =
		organization.chatPlanStripeSubscriptionId === subscriptionId &&
		organization.chatPlan !== "none";
	const isDevPlan =
		organization.devPlanStripeSubscriptionId === subscriptionId &&
		organization.devPlan !== "none";
	const isProPlan = organization.stripeSubscriptionId === subscriptionId;

	if (!isDevPlan && !isChatPlan && !isProPlan) {
		return;
	}

	// Webhook delivery isn't guaranteed in order. Smart Retries can have
	// recovered the invoice (or the customer paid out-of-band) before this
	// event reaches us — in which case the subscription is already back to
	// active/trialing and we'd mark a healthy account past due. Fetch the live
	// subscription state and only update it on a confirmed failure status.
	let liveSubscription: Stripe.Subscription;
	try {
		liveSubscription = await getStripe().subscriptions.retrieve(subscriptionId);
	} catch (error) {
		logger.error(
			`Failed to retrieve subscription ${subscriptionId} for failed invoice ${invoice.id}`,
			error instanceof Error ? error : new Error(String(error)),
		);
		return;
	}

	if (!PAYMENT_FAILURE_STATUSES.includes(liveSubscription.status)) {
		logger.info(
			`Skipping payment failure for organization ${organizationId}: subscription ${subscriptionId} is ${liveSubscription.status} (invoice ${invoice.id})`,
		);
		return;
	}

	await db
		.update(tables.organization)
		.set({ subscriptionPaymentStatus: "past_due" })
		.where(eq(tables.organization.id, organizationId));
}

export async function handleSubscriptionUpdated(
	event: Stripe.CustomerSubscriptionUpdatedEvent,
) {
	const subscription = event.data.object;
	const { customer, metadata } = subscription;

	const currentPeriodEnd =
		subscription.items.data.length > 0
			? subscription.items.data[0].current_period_end
			: undefined;
	const cancelAtPeriodEnd = subscription.cancel_at_period_end;

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
		subscription: subscription.id,
	});

	if (!result) {
		logger.error(`Organization not found for customer: ${customer}`);
		return;
	}

	const { organizationId, organization } = result;

	// Check if this is a chat plan subscription
	const isChatPlan =
		metadata?.subscriptionType === "chat_plan" ||
		organization.chatPlanStripeSubscriptionId === subscription.id;

	// Check if this is a dev plan subscription
	const isDevPlan =
		metadata?.subscriptionType === "dev_plan" ||
		organization.devPlanStripeSubscriptionId === subscription.id;

	// A subscription event can target a *superseded* subscription — e.g. an
	// abandoned first checkout attempt whose payment never completed and that
	// Stripe later marks `incomplete_expired`. Its metadata still carries
	// `subscriptionType: dev_plan`/`chat_plan`, so the metadata-based detection
	// above would let that stale event mutate billing state (expiry/cancel flags)
	// or payment state.
	// Once the org has activated a specific subscription, only that subscription
	// may drive these changes. (handleInvoicePaymentFailed already gates isDevPlan
	// on this matching id; this mirrors it for subscription.updated.)
	if (
		isDevPlan &&
		organization.devPlanStripeSubscriptionId &&
		organization.devPlanStripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale dev-plan subscription.updated ${subscription.id} for org ${organizationId} (active sub: ${organization.devPlanStripeSubscriptionId}, status: ${subscription.status})`,
		);
		return;
	}
	if (
		isChatPlan &&
		organization.chatPlanStripeSubscriptionId &&
		organization.chatPlanStripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale chat-plan subscription.updated ${subscription.id} for org ${organizationId} (active sub: ${organization.chatPlanStripeSubscriptionId}, status: ${subscription.status})`,
		);
		return;
	}
	if (
		!isDevPlan &&
		!isChatPlan &&
		organization.stripeSubscriptionId &&
		organization.stripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale Pro subscription.updated ${subscription.id} for org ${organizationId} (active sub: ${organization.stripeSubscriptionId}, status: ${subscription.status})`,
		);
		return;
	}

	// Update plan expiration date
	const expiresAt = currentPeriodEnd
		? new Date(currentPeriodEnd * 1000)
		: undefined;

	// Check if subscription is active and organization was previously cancelled
	const isSubscriptionActive = !cancelAtPeriodEnd;
	// Only the org's currently active subscription may flip it past due. The
	// superseded-id guards above need an active id to compare against; a churned
	// org, or one that abandoned its first checkout, has none, so that abandoned
	// subscription's `incomplete_expired` would otherwise mark an org with no
	// plan past due — and nothing clears it until a later checkout. Mirrors the
	// gate in handleInvoicePaymentFailed.
	const isOrgActiveSubscription = isChatPlan
		? organization.chatPlanStripeSubscriptionId === subscription.id &&
			organization.chatPlan !== "none"
		: isDevPlan
			? organization.devPlanStripeSubscriptionId === subscription.id &&
				organization.devPlan !== "none"
			: organization.stripeSubscriptionId === subscription.id;
	// A past-due org can also recover without a paid invoice: voiding the failed
	// renewal or marking it uncollectible returns the subscription to `active`
	// with no `invoice.paid`, so confirm that against Stripe here as well.
	const reportsRecovery =
		organization.subscriptionPaymentStatus === "past_due" &&
		(subscription.status === "active" || subscription.status === "trialing");
	let paymentStatusUpdate: "past_due" | "current" | undefined;
	if (
		isOrgActiveSubscription &&
		(PAYMENT_FAILURE_STATUSES.includes(subscription.status) || reportsRecovery)
	) {
		try {
			const liveSubscription = await getStripe().subscriptions.retrieve(
				subscription.id,
			);
			if (PAYMENT_FAILURE_STATUSES.includes(liveSubscription.status)) {
				paymentStatusUpdate = "past_due";
			} else if (
				liveSubscription.status === "active" ||
				liveSubscription.status === "trialing"
			) {
				paymentStatusUpdate = "current";
			}
		} catch (error) {
			logger.error(
				`Failed to verify payment status for subscription ${subscription.id}`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	if (isChatPlan) {
		const wasChatPlanCancelled = organization.chatPlanCancelled;

		if (!isSubscriptionActive && !wasChatPlanCancelled) {
			await db.insert(tables.transaction).values({
				organizationId,
				type: "chat_plan_cancel",
				currency: "USD",
				status: "completed",
				description: `Lounge ${organization.chatPlan?.toUpperCase()} membership cancelled`,
			});

			const recipient = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (recipient) {
				await notifyChatPlanCancelled(
					recipient.email,
					recipient.name,
					organization.chatPlan ?? "unknown",
				);
			}
		}

		await db
			.update(tables.organization)
			.set({
				// Backfill only: writing the snapshot back would undo a renewal a
				// concurrent invoice.payment_succeeded committed after it was read.
				chatPlanExpiresAt: organization.chatPlanExpiresAt
					? undefined
					: expiresAt,
				chatPlanCancelled: !isSubscriptionActive,
				subscriptionPaymentStatus: paymentStatusUpdate,
			})
			.where(eq(tables.organization.id, organizationId));

		if (isSubscriptionActive && wasChatPlanCancelled) {
			// Mirror of the `chat_plan_cancel` row above: without it a
			// cancel/resume/cancel flip-flop reads as a run of bare cancels in the
			// subscription history.
			await db.insert(tables.transaction).values({
				organizationId,
				type: "chat_plan_resume",
				currency: "USD",
				status: "completed",
				description: `Lounge ${organization.chatPlan?.toUpperCase()} membership resumed`,
			});

			posthog.capture({
				distinctId: "organization",
				event: "chat_plan_reactivated",
				groups: {
					organization: organizationId,
				},
				properties: {
					chatPlan: organization.chatPlan,
					organization: organizationId,
					source: "stripe_subscription_updated",
				},
			});
			const recipient = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (recipient) {
				await notifyChatPlanResumed(
					recipient.email,
					recipient.name,
					organization.chatPlan ?? "unknown",
				);
			}

			logger.info(
				`Reactivated chat plan subscription for organization ${organizationId}`,
			);
		}

		logger.info(
			`Updated chat plan subscription for organization ${organizationId}, expires at: ${expiresAt}, cancelled: ${!isSubscriptionActive}`,
		);
	} else if (isDevPlan) {
		// Handle dev plan subscription update
		const wasDevPlanCancelled = organization.devPlanCancelled;

		// Create transaction record for dev plan cancellation if it was cancelled
		if (!isSubscriptionActive && !wasDevPlanCancelled) {
			await db.insert(tables.transaction).values({
				organizationId,
				type: "dev_plan_cancel",
				currency: "USD",
				status: "completed",
				description: `Dev Plan ${organization.devPlan?.toUpperCase()} cancelled`,
			});

			if (organization.billingEmail) {
				await sendTransactionalEmail({
					to: organization.billingEmail,
					organizationId: organization.id,
					subject: "Before you go — could we get your feedback?",
					html: generateDevPlanCancellationFeedbackEmailHtml(
						organization.billingEmail,
					),
					// A feedback survey is a retention ask, not account mail.
					category: "marketing",
				});

				logger.info(
					`Sent dev plan cancellation feedback email to ${organization.billingEmail} for organization ${organizationId}`,
				);
			}

			const recipient = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (recipient) {
				await notifyDevPlanCancelled(
					recipient.email,
					recipient.name,
					organization.devPlan ?? "unknown",
				);
			}
		}

		await db
			.update(tables.organization)
			.set({
				devPlanExpiresAt: organization.devPlanExpiresAt ? undefined : expiresAt,
				devPlanCancelled: !isSubscriptionActive,
				subscriptionPaymentStatus: paymentStatusUpdate,
			})
			.where(eq(tables.organization.id, organizationId));

		// Track dev plan reactivation if it was previously cancelled and is now active
		if (isSubscriptionActive && wasDevPlanCancelled) {
			// Mirror of the `dev_plan_cancel` row above: without it a
			// cancel/resume/cancel flip-flop reads as a run of bare cancels in the
			// subscription history.
			await db.insert(tables.transaction).values({
				organizationId,
				type: "dev_plan_resume",
				currency: "USD",
				status: "completed",
				description: `Dev Plan ${organization.devPlan?.toUpperCase()} resumed`,
			});

			posthog.capture({
				distinctId: "organization",
				event: "dev_plan_reactivated",
				groups: {
					organization: organizationId,
				},
				properties: {
					devPlan: organization.devPlan,
					organization: organizationId,
					source: "stripe_subscription_updated",
				},
			});
			const recipient = await resolvePlanNotificationRecipient(
				metadata,
				organization,
			);
			if (recipient) {
				await notifyDevPlanResumed(
					recipient.email,
					recipient.name,
					organization.devPlan ?? "unknown",
				);
			}

			logger.info(
				`Reactivated dev plan subscription for organization ${organizationId}`,
			);
		}

		logger.info(
			`Updated dev plan subscription for organization ${organizationId}, expires at: ${expiresAt}, cancelled: ${!isSubscriptionActive}`,
		);
	} else {
		// Handle regular pro subscription update
		const wasSubscriptionCancelled = organization.subscriptionCancelled;

		// Create transaction record for subscription cancellation if it was cancelled
		if (!isSubscriptionActive && !wasSubscriptionCancelled) {
			await db.insert(tables.transaction).values({
				organizationId,
				type: "subscription_cancel",
				currency: "USD",
				status: "completed",
				description: "Pro subscription cancelled",
			});
		}

		await db
			.update(tables.organization)
			.set({
				planExpiresAt: organization.planExpiresAt ? undefined : expiresAt,
				subscriptionCancelled: !isSubscriptionActive,
				subscriptionPaymentStatus: paymentStatusUpdate,
			})
			.where(eq(tables.organization.id, organizationId));

		// Track subscription reactivation if it was previously cancelled and is now active
		if (isSubscriptionActive && wasSubscriptionCancelled) {
			posthog.groupIdentify({
				groupType: "organization",
				groupKey: organizationId,
				properties: {
					name: organization.name,
				},
			});
			posthog.capture({
				distinctId: "organization",
				event: "subscription_reactivated",
				groups: {
					organization: organizationId,
				},
				properties: {
					plan: "pro",
					organization: organizationId,
					source: "stripe_subscription_updated",
				},
			});
			logger.info(
				`Reactivated subscription for organization ${organizationId}`,
			);
		}

		logger.info(
			`Updated subscription for organization ${organizationId}, expires at: ${expiresAt}, cancelled: ${!isSubscriptionActive}`,
		);
	}
}

export async function handleSubscriptionDeleted(
	event: Stripe.CustomerSubscriptionDeletedEvent,
) {
	const subscription = event.data.object;
	const { customer, metadata } = subscription;

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
	});

	if (!result) {
		logger.error(`Organization not found for customer: ${customer}`);
		return;
	}

	const { organizationId, organization } = result;

	// Check if this is a chat plan subscription
	const isChatPlan =
		metadata?.subscriptionType === "chat_plan" ||
		organization.chatPlanStripeSubscriptionId === subscription.id;

	// Check if this is a dev plan subscription
	const isDevPlan =
		metadata?.subscriptionType === "dev_plan" ||
		organization.devPlanStripeSubscriptionId === subscription.id;

	// A deletion event can target a *superseded* subscription — e.g. the user
	// cancelled at period end, then started a NEW plan before the old one's
	// period actually elapsed. The old subscription's metadata still carries
	// `subscriptionType: dev_plan`/`chat_plan`, so the metadata-based detection
	// above would let its deletion wipe the org's fresh plan (tier, credits,
	// subscription id) hours after the new checkout completed. Once the org has
	// activated a different subscription, its deletion events must be ignored.
	// (handleSubscriptionUpdated applies the same guard.)
	if (
		isDevPlan &&
		organization.devPlanStripeSubscriptionId &&
		organization.devPlanStripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale dev-plan subscription.deleted ${subscription.id} for org ${organizationId} (active sub: ${organization.devPlanStripeSubscriptionId})`,
		);
		return;
	}
	if (
		isChatPlan &&
		organization.chatPlanStripeSubscriptionId &&
		organization.chatPlanStripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale chat-plan subscription.deleted ${subscription.id} for org ${organizationId} (active sub: ${organization.chatPlanStripeSubscriptionId})`,
		);
		return;
	}
	if (
		!isDevPlan &&
		!isChatPlan &&
		organization.stripeSubscriptionId &&
		organization.stripeSubscriptionId !== subscription.id
	) {
		logger.info(
			`Ignoring stale subscription.deleted ${subscription.id} for org ${organizationId} (active sub: ${organization.stripeSubscriptionId})`,
		);
		return;
	}

	if (isChatPlan) {
		const previousChatPlan = organization.chatPlan;

		await db.insert(tables.transaction).values({
			organizationId,
			type: "chat_plan_end",
			currency: "USD",
			status: "completed",
			description: `Lounge ${previousChatPlan?.toUpperCase()} membership ended`,
		});

		await db
			.update(tables.organization)
			.set({
				chatPlan: "none",
				chatPlanCreditsLimit: "0",
				chatPlanCreditsUsed: "0",
				chatPlanStripeSubscriptionId: null,
				chatPlanExpiresAt: null,
				chatPlanCancelled: false,
				chatPlanBillingCycleStart: null,
				subscriptionPaymentStatus: "current",
				// Release the card so the dedupe query no longer matches this
				// ended org and the same card can claim a new chat plan.
				chatPlanCardFingerprint: null,
			})
			.where(eq(tables.organization.id, organizationId));

		void publishCreditChanges([organizationId]);
		await sendTransactionalEmail({
			to: organization.billingEmail,
			organizationId: organization.id,
			subject: "Your Lounge Membership Has Been Cancelled",
			html: generateSubscriptionCancelledEmailHtml({
				id: organizationId,
				name: organization.name,
				kind: "chat",
			}),
		});

		logger.info(
			`Sent chat plan cancelled email to ${organization.billingEmail} for organization ${organizationId}`,
		);

		posthog.capture({
			distinctId: "organization",
			event: "chat_plan_ended",
			groups: {
				organization: organizationId,
			},
			properties: {
				previousChatPlan: previousChatPlan,
				organization: organizationId,
				source: "stripe_subscription_deleted",
			},
		});

		logger.info(
			`Ended chat plan ${previousChatPlan} for organization ${organizationId}`,
		);
	} else if (isDevPlan) {
		// Handle dev plan subscription deletion
		const previousDevPlan = organization.devPlan;

		// Create transaction record for dev plan end
		await db.insert(tables.transaction).values({
			organizationId,
			type: "dev_plan_end",
			currency: "USD",
			status: "completed",
			description: `Dev Plan ${previousDevPlan?.toUpperCase()} ended`,
		});

		// Reset dev plan fields
		await db
			.update(tables.organization)
			.set({
				devPlan: "none",
				devPlanPendingTier: null,
				devPlanCreditsLimit: "0",
				devPlanCreditsUsed: "0",
				devPlanPremiumCreditsUsed: "0",
				devPlanPremiumWeekStart: null,
				devPlanDailyCreditsUsed: "0",
				devPlanDayStart: null,
				// Included passes expire with the plan; purchased passes
				// (devPlanResetPasses) are kept — they were paid for and apply
				// again on resubscribe.
				devPlanIncludedResetPassesUsed: 0,
				devPlanStripeSubscriptionId: null,
				devPlanExpiresAt: null,
				devPlanCancelled: false,
				devPlanBillingCycleStart: null,
				subscriptionPaymentStatus: "current",
			})
			.where(eq(tables.organization.id, organizationId));

		// Send dev plan cancelled email
		await sendTransactionalEmail({
			to: organization.billingEmail,
			organizationId: organization.id,
			subject: "Your LLMGateway Dev Plan Has Been Cancelled",
			html: generateSubscriptionCancelledEmailHtml({
				id: organizationId,
				name: organization.name,
				kind: "devpass",
			}),
		});

		logger.info(
			`Sent dev plan cancelled email to ${organization.billingEmail} for organization ${organizationId}`,
		);

		// Track dev plan cancellation in PostHog
		posthog.capture({
			distinctId: "organization",
			event: "dev_plan_ended",
			groups: {
				organization: organizationId,
			},
			properties: {
				previousDevPlan: previousDevPlan,
				organization: organizationId,
				source: "stripe_subscription_deleted",
			},
		});

		logger.info(
			`Ended dev plan ${previousDevPlan} for organization ${organizationId}`,
		);
	} else {
		// Handle regular pro subscription deletion
		// Create transaction record for subscription end
		await db.insert(tables.transaction).values({
			organizationId,
			type: "subscription_end",
			currency: "USD",
			status: "completed",
			description: "Pro subscription ended",
		});

		// Downgrade organization to free plan and mark subscription as cancelled
		await db
			.update(tables.organization)
			.set({
				plan: "free",
				stripeSubscriptionId: null,
				planExpiresAt: null,
				subscriptionCancelled: false,
				subscriptionPaymentStatus: "current",
			})
			.where(eq(tables.organization.id, organizationId));

		// Send subscription cancelled email
		await sendTransactionalEmail({
			to: organization.billingEmail,
			organizationId: organization.id,
			subject: "Your LLMGateway Subscription Has Been Cancelled",
			html: generateSubscriptionCancelledEmailHtml({
				id: organizationId,
				name: organization.name,
				kind: "default",
			}),
		});

		logger.info(
			`Sent subscription cancelled email to ${organization.billingEmail} for organization ${organizationId}`,
		);

		// Track subscription cancellation in PostHog
		posthog.groupIdentify({
			groupType: "organization",
			groupKey: organizationId,
			properties: {
				name: organization.name,
			},
		});
		posthog.capture({
			distinctId: "organization",
			event: "subscription_cancelled",
			groups: {
				organization: organizationId,
			},
			properties: {
				previousPlan: "pro",
				newPlan: "free",
				organization: organizationId,
				source: "stripe_subscription_deleted",
			},
		});

		logger.info(`Downgraded organization ${organizationId} to free plan`);
	}
}

export async function handleSubscriptionCreated(
	event: Stripe.CustomerSubscriptionCreatedEvent,
) {
	const subscription = event.data.object;
	const { customer, metadata } = subscription;

	logger.info(
		`Processing subscription created for customer: ${customer}, subscription: ${subscription.id}`,
	);

	const result = await resolveOrganizationFromStripeEvent({
		metadata: metadata as { organizationId?: string } | undefined,
		customer: typeof customer === "string" ? customer : customer?.id,
		subscription: subscription.id,
	});

	if (!result) {
		logger.error(
			`Organization not found for customer: ${customer}, subscription: ${subscription.id}`,
		);
		return;
	}

	const { organizationId, organization } = result;

	logger.info(
		`Found organization: ${organization.name} (${organization.id}) for subscription creation`,
	);

	// DevPass/Chat subscriptions use the devPlan/chatPlan fields — they must
	// not be coerced to plan="pro" or have stripeSubscriptionId set, which is
	// reserved for regular Pro subscriptions on team orgs.
	if (
		metadata?.subscriptionType === "dev_plan" ||
		metadata?.subscriptionType === "chat_plan" ||
		organization.kind !== "default"
	) {
		logger.info(
			`Skipping plan: "pro" for dev/chat plan or ${organization.kind} org ${organizationId}`,
		);
		return;
	}

	try {
		await db
			.update(tables.organization)
			.set({
				plan: "pro",
				stripeSubscriptionId: subscription.id,
				subscriptionCancelled: false,
				// Derive rather than assume "current": a subscription can be created
				// `incomplete`/`past_due`, and an `invoice.payment_failed` that raced
				// ahead of this handler was skipped by its active-subscription guard
				// (stripeSubscriptionId was not set yet), so nothing else would mark
				// it. Clearing unconditionally would show a failed Pro subscription as
				// healthy indefinitely. Once checkout has recorded this subscription,
				// leave the state it derived from the actual payment alone: the first
				// invoice is deduped by then, so a stale `incomplete` written here
				// would have nothing left to clear it.
				subscriptionPaymentStatus:
					organization.stripeSubscriptionId === subscription.id
						? undefined
						: PAYMENT_FAILURE_STATUSES.includes(subscription.status)
							? "past_due"
							: "current",
			})
			.where(eq(tables.organization.id, organizationId))
			.returning();

		logger.info(
			`Successfully updated organization ${organizationId} with subscription ${subscription.id}`,
		);

		// Track subscription creation in PostHog
		posthog.groupIdentify({
			groupType: "organization",
			groupKey: organizationId,
			properties: {
				name: organization.name,
			},
		});
		posthog.capture({
			distinctId: "organization",
			event: "subscription_created",
			groups: {
				organization: organizationId,
			},
			properties: {
				plan: "pro",
				organization: organizationId,
				subscriptionId: subscription.id,
				source: "stripe_subscription_created",
			},
		});
	} catch (error) {
		logger.error(
			`Error updating organization ${organizationId} with subscription ${subscription.id}:`,
			error as Error,
		);
		throw error;
	}
}
/**
 * Invoice lines for the emailed enterprise fee invoice, taken from the Stripe
 * invoice. Falls back to one line for the amount paid when the Stripe lines do
 * not add up to it (discounts, tax, partial payment).
 */
async function buildEnterpriseLicenseFeeLineItems(
	invoice: Stripe.Invoice,
	amountPaid: number,
	fallbackDescription: string,
): Promise<InvoiceLineItem[]> {
	const lines = [...(invoice.lines?.data ?? [])];
	if (invoice.lines?.has_more && invoice.id) {
		lines.length = 0;
		for await (const line of getStripe().invoices.listLineItems(invoice.id, {
			limit: 100,
		})) {
			lines.push(line);
		}
	}
	const linesAddUp =
		lines.length > 0 &&
		lines.every(
			(line) => typeof line.amount === "number" && line.amount >= 0,
		) &&
		lines.reduce((sum, line) => sum + line.amount, 0) === amountPaid;
	if (linesAddUp) {
		return lines.map((line) => ({
			description:
				line.description?.trim() || ENTERPRISE_LICENSE_FEE_PRODUCT_NAME,
			amount: stripeMinorUnitsToDecimal(
				line.amount,
				invoice.currency,
			).toNumber(),
		}));
	}
	return [
		{
			description: fallbackDescription,
			amount: stripeMinorUnitsToDecimal(
				amountPaid,
				invoice.currency,
			).toNumber(),
		},
	];
}
