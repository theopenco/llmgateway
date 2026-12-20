import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationNotHighRisk } from "@/lib/account-risk.js";
import { readApiKeyMask } from "@/lib/api-key-mask.js";
import { cancelPlanSubscription } from "@/lib/cancel-plan-subscription.js";
import {
	CLI_CODE_CHALLENGE_PATTERN,
	issueCliAuthCode,
} from "@/lib/cli-auth-code.js";
import { assertCreditPurchaseAllowed } from "@/lib/credit-purchase-guard.js";
import {
	devPlanCancellationCommentsSchema,
	devPlanCancellationReasonSchema,
	refineCancellationComments,
} from "@/lib/dev-plan-cancellation.js";
import { devPlanInvoiceLine } from "@/lib/dev-plan-invoice-line.js";
import {
	DEVPASS_CHARGE_MODE,
	DEVPASS_CHARGE_MODE_TTL_SECONDS,
	devPassTopUpGateGrossUsd,
	devPassTopUpGateKey,
	releaseDevPassTopUpGate,
} from "@/lib/devpass-charge.js";
import { voidPendingCycleRenewalInvoices } from "@/lib/pending-renewal.js";
import {
	renewalPaymentResultSchema,
	retryDevPlanRenewal,
} from "@/lib/retry-dev-plan-renewal.js";
import {
	computeSelfRefundEligibility,
	executeSelfRefund,
	hasRefundAction,
	refundFeedbackBodySchema,
} from "@/lib/self-refund.js";
import { getStripeCardErrorMessage } from "@/lib/stripe-card-error.js";
import { forcedDevPlanThreeDSecureOptions } from "@/lib/three-d-secure.js";
import { assertTopUpVelocityAllowed } from "@/lib/topup-velocity.js";
import { posthog } from "@/posthog.js";
import {
	ensureStripeCustomer,
	finalizeDevPlanSetupSession,
	fulfillResetPassPurchase,
	getSubscriptionPaymentConfirmation,
	isDevPlanCardDedupeEnforced,
} from "@/stripe.js";
import { createRoute } from "@/utils/create-route.js";
import { findDefaultOrganization } from "@/utils/default-org.js";
import {
	claimDevPlanCardFingerprint,
	rememberDevPlanCardFingerprint,
	rememberDevPlanCardFingerprints,
} from "@/utils/dev-plan-card-fingerprints.js";
import { requireDevPlanPriceId } from "@/utils/dev-plan-prices.js";
import { LEGACY_DEV_PLAN_TX_TYPES } from "@/utils/devpass-filter.js";
import {
	buildInvoiceDataForTransaction,
	generateAndEmailInvoice,
	generateInvoicePDF,
	isInvoiceableTransaction,
	isRefundTransaction,
} from "@/utils/invoice.js";
import { getOrCreatePersonalOrg } from "@/utils/personal-org.js";
import { resolveDevPassBillingDetails } from "@/utils/plan-billing.js";
import {
	providerCacheAutoTtlSchema,
	providerCacheControlModeSchema,
	resolveProviderCacheControlMode,
} from "@/utils/provider-cache-control.js";

import { logAuditEvent } from "@llmgateway/audit";
import { redisClient } from "@llmgateway/cache";
import {
	cdb,
	db,
	tables,
	eq,
	and,
	or,
	lt,
	gte,
	isNull,
	inArray,
	desc,
	shortid,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	calculateFees,
	TOPUP_VELOCITY_RESERVATION_TTL_SECONDS,
	CREDIT_TOP_UP_MAX_AMOUNT,
	CREDIT_TOP_UP_MIN_AMOUNT,
	DEV_PLAN_DAY_LENGTH_MS,
	DEV_PLAN_INCLUDED_RESET_PASSES,
	DEV_PLAN_PREMIUM_WEEK_LENGTH_MS,
	DEV_PLAN_PRICES,
	DEV_PLAN_RESET_PASS_PRICES,
	DEV_PLAN_RESET_PASS_PURCHASE_MAX_CYCLE_USAGE,
	DEV_PLAN_RESET_PASS_REDEEM_MAX_CYCLE_USAGE,
	buildRefundDescription,
	getDevPlanCycleUsageFraction,
	getDevPlanDailyLimit,
	getDevPlanPremiumWeeklyLimit,
	getDevPlanRenewalCredits,
	getDevPlanUpgradeCredits,
	getIncludedResetPassesRemaining,
	getRemainingPremiumWeeklyAllowance,
	isDailyWindowExpired,
	isPremiumWeekExpired,
	type DevPlanCycle,
	type DevPlanTier,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { getStripe } from "./payments.js";

import type { ServerTypes } from "@/vars.js";
import type {
	ProviderCacheControlMode,
	ProviderCompliancePolicy,
} from "@llmgateway/models";
import type Stripe from "stripe";

export const devPlans = new OpenAPIHono<ServerTypes>();

// How long an unreleased tier-change lease is honored before a retry may take
// it over. Well above the Stripe SDK's request timeout (80s per attempt), so a
// lease this old cannot still have an upgrade charge in flight.
const STALE_TIER_CHANGE_CLAIM_MS = 15 * 60 * 1000;

// How long a top-up's velocity gate marker stays "pending"; the gate itself
// takes well under this, and "passed" then extends it to the reservation TTL.
const DEVPASS_GATE_PENDING_TTL_SECONDS = 30;

// Plan charges that prove the org was (or still is) a paying DevPass
// subscriber, used to keep the billing page reachable after a plan ends.
const DEV_PLAN_INVOICE_TYPES = [
	"dev_plan_start",
	"dev_plan_renewal",
	"dev_plan_upgrade",
	"dev_plan_reset_pass",
] as const;

// Transaction types that surface in the DevPass billing history: everything a
// devpass personal org can carry — the plan lifecycle, Reset Passes, PAYG
// overflow top-ups and the refunds/credit grants booked against them. The
// remaining types (Pro subscriptions, chat plans, end-user wallets) never
// occur on a devpass org.
const DEV_PLAN_HISTORY_TYPES = [
	"dev_plan_start",
	"dev_plan_renewal",
	"dev_plan_upgrade",
	"dev_plan_downgrade",
	"dev_plan_cancel",
	"dev_plan_resume",
	"dev_plan_end",
	"dev_plan_reset_pass",
	"dev_plan_reset_pass_reward",
	"dev_plan_reset_pass_gift",
	"credit_topup",
	"credit_refund",
	"subscription_refund",
	"credit_gift",
	"credit_manual_payment",
] as const;

type DevPlanHistoryType = (typeof DEV_PLAN_HISTORY_TYPES)[number];

// A failed release is swallowed: the lease then simply expires via the
// staleness window instead of blocking upgrades until renewal.
async function releaseTierChangeLease(organizationId: string) {
	await db
		.update(tables.organization)
		.set({ devPlanTierChangeClaimedAt: null })
		.where(eq(tables.organization.id, organizationId))
		.catch((releaseError) => {
			logger.error(
				"Failed to release dev plan tier-change lease",
				releaseError instanceof Error
					? releaseError
					: new Error(String(releaseError)),
			);
		});
}

// Stripe errors carry a machine-readable `code` (e.g. `card_declined`,
// `subscription_payment_intent_requires_action`) but the SDK types them as
// `unknown` at the catch site, so narrow to the string code (or undefined).
function getStripeErrorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

// DevPass allows exactly one active developer key per default project. Match it
// by key type, not description: members can rename keys through /keys/api.
function activeDevPassKeyFilter(projectId: string) {
	return and(
		eq(tables.apiKey.projectId, projectId),
		eq(tables.apiKey.status, "active"),
		eq(tables.apiKey.keyType, "user"),
		eq(tables.apiKey.kind, "regular"),
	);
}

// Raw SQL because select() inside a cdb transaction is served from the query
// cache and can miss a key created or rotated since.
function selectActiveDevPassKey(projectId: string) {
	return sql`
		SELECT ${tables.apiKey.id} AS id, ${tables.apiKey.tokenMasked} AS "tokenMasked"
		FROM ${tables.apiKey}
		WHERE ${activeDevPassKeyFilter(projectId)}
		ORDER BY ${tables.apiKey.createdAt} DESC
		LIMIT 1
	`;
}

function newDevPassToken(): string {
	return (
		(process.env.NODE_ENV === "development" ? "llmgdev_" : "llmgtwy_") +
		shortid(40)
	);
}

// Returns the personal org's DevPass key, creating it if none is active. The
// project row lock keeps concurrent status requests from minting two keys.
async function getOrCreatePersonalOrgApiKey(
	projectId: string,
	userId: string,
): Promise<{ id: string; maskedToken: string }> {
	const [existingKey] = await db
		.select()
		.from(tables.apiKey)
		.where(activeDevPassKeyFilter(projectId))
		.orderBy(desc(tables.apiKey.createdAt))
		.limit(1);
	if (existingKey) {
		return { id: existingKey.id, maskedToken: readApiKeyMask(existingKey) };
	}

	return await cdb.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT ${tables.project.id} FROM ${tables.project} WHERE ${tables.project.id} = ${projectId} FOR UPDATE`,
		);
		const lockedRows = await tx.execute<{
			id: string;
			tokenMasked: string | null;
		}>(selectActiveDevPassKey(projectId));
		const lockedKey = lockedRows.rows[0];
		if (lockedKey) {
			return { id: lockedKey.id, maskedToken: readApiKeyMask(lockedKey) };
		}

		const [apiKey] = await tx
			.insert(tables.apiKey)
			.values({
				...hashApiKeyForStorage(newDevPassToken()),
				projectId,
				description: "Dev Plan API Key",
				createdBy: userId,
			})
			.returning();

		return { id: apiKey.id, maskedToken: readApiKeyMask(apiKey) };
	});
}

// Find the user's personal org without creating one. Used by the billing
// payment-method routes, which only apply to users that already have a DevPass.
async function findPersonalMembership(userId: string) {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId },
		with: { organization: true },
	});
	const membership = userOrgs.find((uo) => uo.organization?.kind === "devpass");
	if (!membership?.organization) {
		return null;
	}
	return { organization: membership.organization, role: membership.role };
}

async function findPersonalOrg(userId: string) {
	return (await findPersonalMembership(userId))?.organization ?? null;
}

// Purchased Reset Passes are tier-bound: only the inventory bought for the
// org's current tier is redeemable, so a cheap Lite pass can't reset the
// larger Pro/Max allowance.
function getPurchasedResetPasses(
	org: {
		devPlanResetPassesLite: number;
		devPlanResetPassesPro: number;
		devPlanResetPassesMax: number;
	},
	tier: DevPlanTier,
): number {
	switch (tier) {
		case "lite":
			return org.devPlanResetPassesLite;
		case "pro":
			return org.devPlanResetPassesPro;
		case "max":
			return org.devPlanResetPassesMax;
	}
}

function getStripeId(value: string | { id?: string } | null | undefined) {
	if (!value) {
		return null;
	}
	if (typeof value === "string") {
		return value;
	}
	return value.id ?? null;
}

function getInvoicePaymentIntentId(invoice: Stripe.Invoice) {
	const invoiceWithPaymentIntent = invoice as Stripe.Invoice & {
		payment_intent?: string | { id?: string } | null;
	};
	return getStripeId(invoiceWithPaymentIntent.payment_intent);
}

// The full price of a tier charged on an upgrade. Reads the Stripe price's
// unit amount so it stays correct for both monthly and legacy annual cadences
// (DEV_PLAN_PRICES only tracks the monthly dollar figure).
async function getDevPlanFullPriceCents(priceId: string): Promise<number> {
	const price = await getStripe().prices.retrieve(priceId);
	return price.unit_amount ?? 0;
}

function getDevPlanChangeInvoiceId(subscription: Stripe.Subscription) {
	const latestInvoice = (
		subscription as Stripe.Subscription & {
			latest_invoice?: string | Stripe.Invoice | null;
		}
	).latest_invoice;
	if (!latestInvoice) {
		return { invoiceId: null, paymentIntentId: null, amountPaid: null };
	}
	if (typeof latestInvoice === "string") {
		return {
			invoiceId: latestInvoice,
			paymentIntentId: null,
			amountPaid: null,
		};
	}
	return {
		invoiceId: latestInvoice.id ?? null,
		paymentIntentId: getInvoicePaymentIntentId(latestInvoice),
		amountPaid:
			typeof latestInvoice.amount_paid === "number"
				? latestInvoice.amount_paid
				: null,
	};
}

// Get or create personal organization for user
const getPersonalOrg = createRoute({
	method: "get",
	path: "/personal-org",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						id: z.string(),
						name: z.string(),
						kind: z.enum(["default", "chat", "devpass"]),
						devPlan: z.enum(["none", "lite", "pro", "max"]),
						devPlanCreditsUsed: z.string(),
						devPlanCreditsLimit: z.string(),
						devPlanBillingCycleStart: z.string().nullable(),
						devPlanCancelled: z.boolean(),
						devPlanExpiresAt: z.string().nullable(),
						subscriptionPaymentStatus: z.enum(["current", "past_due"]),
						credits: z.string(),
					}),
				},
			},
			description: "Personal organization retrieved or created",
		},
	},
});

devPlans.openapi(getPersonalOrg, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const org = await getOrCreatePersonalOrg(user);

	return c.json({
		id: org.id,
		name: org.name,
		kind: org.kind,
		devPlan: org.devPlan,
		devPlanCreditsUsed: org.devPlanCreditsUsed,
		devPlanCreditsLimit: org.devPlanCreditsLimit,
		devPlanBillingCycleStart:
			org.devPlanBillingCycleStart?.toISOString() ?? null,
		devPlanCancelled: org.devPlanCancelled,
		devPlanExpiresAt: org.devPlanExpiresAt?.toISOString() ?? null,
		subscriptionPaymentStatus: org.subscriptionPaymentStatus,
		credits: org.credits,
	});
});

// Reset a personal org's dev-plan fields after its Stripe subscription has
// fully ended (`canceled` / `incomplete_expired`). This mirrors the reset the
// `customer.subscription.deleted` webhook performs, so the dashboard falls back
// to the plan chooser and the user can subscribe again. It exists as a
// self-heal for the case where that webhook was delayed or missed: without it
// the org is stuck holding a reference to a dead subscription — resume is
// rejected by Stripe and a fresh subscribe is blocked as "already active".
async function resetEndedDevPlan(
	organizationId: string,
	subscriptionId?: string,
): Promise<void> {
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
			// Included passes are a per-cycle grant, so their used-counter clears
			// with the plan; purchased passes were paid for and survive to a
			// future resubscribe.
			devPlanIncludedResetPassesUsed: 0,
			devPlanStripeSubscriptionId: null,
			devPlanExpiresAt: null,
			devPlanCancelled: false,
			devPlanBillingCycleStart: null,
			subscriptionPaymentStatus: "current",
		})
		.where(
			and(
				eq(tables.organization.id, organizationId),
				subscriptionId
					? eq(tables.organization.devPlanStripeSubscriptionId, subscriptionId)
					: undefined,
			),
		);
}

// Subscribe to a dev plan
const subscribe = createRoute({
	method: "post",
	path: "/subscribe",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						tier: z.enum(["lite", "pro", "max"]),
						// Opt into pay-as-you-go overflow at signup. Written before
						// checkout so the plan activates with overflow already on; the
						// gateway ignores the flag until a plan is active.
						paygEnabled: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						checkoutUrl: z.string(),
					}),
				},
			},
			description: "Stripe Checkout session created successfully",
		},
	},
});

devPlans.openapi(subscribe, async (c) => {
	const user = c.get("user");
	const { tier, paygEnabled } = c.req.valid("json");

	// Dev plans are billed monthly only; the Stripe monthly cycle drives credit
	// refreshes. (Legacy annual subscriptions are still serviced on read.)
	const cycle: DevPlanCycle = "monthly";

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// Require email verification
	if (!user.emailVerified) {
		throw new HTTPException(403, {
			message: "Email verification required",
		});
	}

	// Get or create personal org
	const personalOrg = await getOrCreatePersonalOrg(user);

	// Check if already has an active dev plan subscription. A stale reference to
	// a subscription Stripe has already ended (deletion webhook delayed/missed)
	// would otherwise permanently block resubscribing, so verify the recorded
	// subscription is really live before rejecting — and self-heal if it isn't.
	if (
		personalOrg.devPlan !== "none" &&
		personalOrg.devPlanStripeSubscriptionId
	) {
		const existing = await getStripe().subscriptions.retrieve(
			personalOrg.devPlanStripeSubscriptionId,
		);
		if (
			existing.status === "canceled" ||
			existing.status === "incomplete_expired"
		) {
			await resetEndedDevPlan(personalOrg.id);
		} else {
			throw new HTTPException(400, {
				message:
					"Already have an active dev plan. Please upgrade or cancel first.",
			});
		}
	}

	const priceId = requireDevPlanPriceId(tier, cycle);

	let session;
	try {
		const stripeCustomerId = await ensureStripeCustomer(personalOrg.id);

		// We use `mode: "setup"` (not "subscription") so the card is collected
		// but the customer is NOT charged at checkout. After redirect we check
		// the card fingerprint against existing DevPass orgs; if it conflicts
		// we reject the activation without ever creating a Stripe subscription
		// or charging the user. The shared metadata carries everything the
		// finalize step needs to create the subscription server-side,
		// including the pay-as-you-go opt-in, which is applied only on activation.
		const checkoutMetadata = {
			organizationId: personalOrg.id,
			subscriptionType: "dev_plan",
			devPlan: tier,
			devPlanCycle: cycle,
			priceId,
			userEmail: user.email,
			...(paygEnabled !== undefined
				? { devPlanPaygEnabled: String(paygEnabled) }
				: {}),
		};
		session = await getStripe().checkout.sessions.create({
			customer: stripeCustomerId,
			mode: "setup",
			payment_method_types: ["card"],
			...(await forcedDevPlanThreeDSecureOptions()),
			success_url: `${process.env.CODE_URL ?? "http://localhost:3004"}/dashboard?setup_session_id={CHECKOUT_SESSION_ID}`,
			cancel_url: `${process.env.CODE_URL ?? "http://localhost:3004"}/dashboard?canceled=true`,
			metadata: checkoutMetadata,
			setup_intent_data: { metadata: checkoutMetadata },
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error(
			"Stripe checkout session error for dev plan",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to create checkout session",
		});
	}

	if (!session.url) {
		throw new HTTPException(500, {
			message: "Failed to generate checkout URL",
		});
	}

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "dev_plan.subscribe",
		resourceType: "dev_plan",
		metadata: {
			tier,
			cycle,
			paygEnabled: paygEnabled === true,
		},
	});

	return c.json({
		checkoutUrl: session.url,
	});
});

// Finalize a dev plan setup session — called by the dashboard after the user
// returns from Stripe Checkout. Verifies the card fingerprint and creates the
// subscription server-side, or rejects with 409 if the card is already used
// by another DevPass org (no charge is made in that case).
const finalize = createRoute({
	method: "post",
	path: "/finalize",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						sessionId: z.string().min(1),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.union([
						z.object({
							status: z.enum(["ok", "already_processed"]),
						}),
						z.object({
							status: z.literal("requires_action"),
							subscriptionId: z.string(),
							clientSecret: z.string(),
							paymentMethodId: z.string().optional(),
						}),
						z.object({
							status: z.literal("payment_pending"),
							subscriptionId: z.string(),
							subscriptionStatus: z.string().optional(),
							invoiceId: z.string().optional(),
							invoiceStatus: z.string().nullable().optional(),
							paymentIntentStatus: z.string().optional(),
							hasClientSecret: z.boolean().optional(),
						}),
					]),
				},
			},
			description: "Dev plan subscription finalized",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.literal("duplicate_card"),
						message: z.string(),
					}),
				},
			},
			description: "Card already in use by another DevPass account",
		},
	},
});

devPlans.openapi(finalize, async (c) => {
	const user = c.get("user");
	const { sessionId } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	let result;
	try {
		result = await finalizeDevPlanSetupSession(sessionId, personalOrg.id);
	} catch (error) {
		logger.error(
			`Failed to finalize dev plan session ${sessionId}`,
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to finalize subscription",
		});
	}

	switch (result.status) {
		case "ok":
		case "already_processed":
			return c.json({ status: result.status }, 200);
		case "requires_action":
			return c.json(
				{
					status: result.status,
					subscriptionId: result.subscriptionId,
					clientSecret: result.clientSecret,
					paymentMethodId: result.paymentMethodId,
				},
				200,
			);
		case "payment_pending":
			return c.json(
				{
					status: result.status,
					subscriptionId: result.subscriptionId,
					subscriptionStatus: result.subscriptionStatus,
					invoiceId: result.invoiceId,
					invoiceStatus: result.invoiceStatus,
					paymentIntentStatus: result.paymentIntentStatus,
					hasClientSecret: result.hasClientSecret,
				},
				200,
			);
		case "duplicate_card":
			return c.json(
				{
					error: "duplicate_card" as const,
					message:
						"This card is already associated with another DevPass account. Please use a different payment method.",
				},
				409,
			);
		case "no_payment_method":
			throw new HTTPException(400, {
				message: "No payment method found on the checkout session",
			});
		case "invalid_session":
			throw new HTTPException(400, {
				message: `Invalid checkout session: ${result.reason}`,
			});
	}
});

// Cancel dev plan subscription. The cancel dialog collects the survey answer
// up front and sends it here, so the feedback row is written in the same
// request instead of waiting for the webhook to flip devPlanCancelled.
const cancel = createRoute({
	method: "post",
	path: "/cancel",
	request: {
		body: {
			required: false,
			content: {
				"application/json": {
					schema: z
						.object({
							reason: devPlanCancellationReasonSchema.optional(),
							comments: devPlanCancellationCommentsSchema,
						})
						.superRefine(refineCancellationComments),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						// True when the subscription was unpaid and ended right away
						// instead of at period end.
						immediate: z.boolean(),
					}),
				},
			},
			description: "Dev plan subscription cancelled successfully",
		},
	},
});

devPlans.openapi(cancel, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// The body is optional; without a JSON payload the validator yields nothing.
	const { reason, comments } = c.req.valid("json") ?? {
		reason: undefined,
		comments: undefined,
	};

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	let immediate: boolean;
	try {
		({ immediate } = await cancelPlanSubscription(
			personalOrg.devPlanStripeSubscriptionId,
		));
		if (immediate) {
			await resetEndedDevPlan(
				personalOrg.id,
				personalOrg.devPlanStripeSubscriptionId,
			);
		}

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.cancel",
			resourceType: "dev_plan",
			resourceId: personalOrg.devPlanStripeSubscriptionId,
			metadata: {
				tier: personalOrg.devPlan,
				reason: reason ?? null,
				immediate,
			},
		});
	} catch (error) {
		logger.error(
			"Stripe dev plan cancellation error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to cancel dev plan subscription",
		});
	}

	// The subscription is already cancelled at this point, so a failure here
	// must not turn the response into a 500 the dialog would read as "not
	// cancelled". Log it and keep going.
	if (reason) {
		const previousDevPlan =
			personalOrg.devPlan === "lite" ||
			personalOrg.devPlan === "pro" ||
			personalOrg.devPlan === "max"
				? personalOrg.devPlan
				: null;
		const trimmedComments = comments?.trim() || null;
		try {
			await db
				.insert(tables.devPlanCancellationFeedback)
				.values({
					organizationId: personalOrg.id,
					userId: user.id,
					devPlanStripeSubscriptionId: personalOrg.devPlanStripeSubscriptionId,
					previousDevPlan,
					reason,
					comments: trimmedComments,
				})
				.onConflictDoUpdate({
					target: [
						tables.devPlanCancellationFeedback.organizationId,
						tables.devPlanCancellationFeedback.devPlanStripeSubscriptionId,
					],
					set: {
						reason,
						comments: trimmedComments,
						userId: user.id,
						updatedAt: new Date(),
					},
				});
		} catch (error) {
			logger.error(
				"Failed to record dev plan cancellation feedback",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	if (!immediate) {
		// Wait for the scheduled-cancellation webhook.
		await new Promise((resolve) => setTimeout(resolve, 3000));
	}

	return c.json({
		success: true,
		immediate,
	});
});

// Resume cancelled dev plan subscription
const resume = createRoute({
	method: "post",
	path: "/resume",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						// True when the subscription had already fully ended and could
						// not be resumed — the org was reset to "none" and the user
						// should subscribe again via the plan chooser.
						ended: z.boolean().optional(),
					}),
				},
			},
			description: "Dev plan subscription resumed successfully",
		},
		409: {
			description: "A payment method is required before resuming",
		},
	},
});

devPlans.openapi(resume, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No dev plan subscription found",
		});
	}

	try {
		const subscription = await getStripe().subscriptions.retrieve(
			personalOrg.devPlanStripeSubscriptionId,
		);

		// A subscription Stripe has fully ended (`canceled`, or expired before its
		// first payment) can no longer be resumed by clearing `cancel_at_period_end`:
		// Stripe rejects the update with `invalid_canceled_subscription_fields`
		// ("A canceled subscription can only update its cancellation_details and
		// metadata"). This state is normally transient — the
		// `customer.subscription.deleted` webhook resets the org's dev plan to
		// "none" — but a resume reaching Stripe before that webhook lands, or if it
		// was missed, would hit the rejected update. Self-heal the stale row so the
		// dashboard falls back to the plan chooser, and tell the client the
		// subscription has ended so it can prompt a fresh subscribe.
		if (
			subscription.status === "canceled" ||
			subscription.status === "incomplete_expired"
		) {
			await resetEndedDevPlan(personalOrg.id);
			return c.json({ success: false, ended: true }, 200);
		}

		if (!subscription.cancel_at_period_end) {
			throw new HTTPException(400, {
				message: "Subscription is not cancelled",
			});
		}

		if (!getStripeId(subscription.default_payment_method)) {
			throw new HTTPException(409, {
				message: "Add a payment method before resuming your subscription.",
			});
		}

		await getStripe().subscriptions.update(
			personalOrg.devPlanStripeSubscriptionId,
			{
				cancel_at_period_end: false,
			},
		);

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.resume",
			resourceType: "dev_plan",
			resourceId: personalOrg.devPlanStripeSubscriptionId,
			metadata: {
				tier: personalOrg.devPlan,
			},
		});

		// Wait for webhook to process
		await new Promise((resolve) => {
			setTimeout(resolve, 3000);
		});

		return c.json({
			success: true,
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error(
			"Stripe dev plan resume error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to resume dev plan subscription",
		});
	}
});

const changeTierPreviewBodySchema = z.object({
	newTier: z.enum(["lite", "pro", "max"]),
});

const changeTierBodySchema = changeTierPreviewBodySchema.extend({
	expectedAmountDueCents: z.number().int().nonnegative().optional(),
	// When an upgrade takes effect. "now" (default) charges the full new-tier
	// price immediately, restarts the cycle, and rolls unused credits over;
	// "next_cycle" schedules the new tier for the upcoming renewal like a
	// downgrade — no charge today, current allowance kept until then.
	// Downgrades always apply at renewal, so timing is ignored for them.
	timing: z.enum(["now", "next_cycle"]).optional(),
});

const tierChangePreviewResponseSchema = z.object({
	currentTier: z.enum(["lite", "pro", "max"]),
	newTier: z.enum(["lite", "pro", "max"]),
	isUpgrade: z.boolean(),
	amountDueCents: z.number().int().nonnegative(),
	currency: z.literal("USD"),
	currentCreditsLimit: z.number(),
	newCreditsLimit: z.number(),
	rolloverCredits: z.number(),
	billingPeriodStart: z.string(),
	billingPeriodEnd: z.string(),
});

// Preview the exact charge and credit change for a dev plan tier change.
const changeTierPreview = createRoute({
	method: "post",
	path: "/change-tier-preview",
	request: {
		body: {
			content: {
				"application/json": {
					schema: changeTierPreviewBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: tierChangePreviewResponseSchema,
				},
			},
			description: "Dev plan tier change preview",
		},
	},
});

devPlans.openapi(changeTierPreview, async (c) => {
	const user = c.get("user");
	const { newTier } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	if (personalOrg.devPlan === newTier) {
		throw new HTTPException(400, {
			message: `Already on ${newTier} plan`,
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const currentTier: DevPlanTier = personalOrg.devPlan;
	const isUpgrade = DEV_PLAN_PRICES[newTier] > DEV_PLAN_PRICES[currentTier];
	const existingCycle: DevPlanCycle = personalOrg.devPlanCycle;
	const subscription = await getStripe().subscriptions.retrieve(
		personalOrg.devPlanStripeSubscriptionId,
	);
	const subscriptionItem = subscription.items.data[0];

	if (!subscriptionItem) {
		throw new HTTPException(500, {
			message: "Subscription item not found",
		});
	}

	// Upgrades charge the full new-tier price today and start a fresh billing
	// cycle (no proration); downgrades stay deferred to renewal, so nothing is
	// due today. On an upgrade the new allowance is the new tier's full
	// allotment plus the unused remainder of the current cycle rolled over.
	const currentCreditsLimit = parseFloat(personalOrg.devPlanCreditsLimit);
	let amountDueCents = 0;
	let newCreditsLimit = currentCreditsLimit;
	let rolloverCredits = 0;
	if (isUpgrade) {
		const newPriceId = requireDevPlanPriceId(newTier, existingCycle);
		amountDueCents = await getDevPlanFullPriceCents(newPriceId);
		({ rolloverCredits, newCreditsLimit } = getDevPlanUpgradeCredits(
			newTier,
			personalOrg.devPlanCreditsUsed,
			personalOrg.devPlanCreditsLimit,
		));
	}

	return c.json({
		currentTier,
		newTier,
		isUpgrade,
		amountDueCents,
		currency: "USD" as const,
		currentCreditsLimit,
		newCreditsLimit,
		rolloverCredits,
		billingPeriodStart: new Date(
			subscriptionItem.current_period_start * 1000,
		).toISOString(),
		billingPeriodEnd: new Date(
			subscriptionItem.current_period_end * 1000,
		).toISOString(),
	});
});

// Upgrade or downgrade dev plan tier
const changeTier = createRoute({
	method: "post",
	path: "/change-tier",
	request: {
		body: {
			content: {
				"application/json": {
					schema: changeTierBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.union([
						z.object({
							success: z.boolean(),
						}),
						z.object({
							status: z.literal("requires_action"),
							clientSecret: z.string(),
						}),
					]),
				},
			},
			description:
				"Dev plan tier changed successfully, or the upgrade payment requires customer authentication (3DS) — confirm the returned client secret with Stripe.js to complete it",
		},
	},
});

devPlans.openapi(changeTier, async (c) => {
	const user = c.get("user");
	const { newTier, expectedAmountDueCents, timing } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	if (personalOrg.devPlan === newTier) {
		throw new HTTPException(400, {
			message: `Already on ${newTier} plan`,
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const currentTier: DevPlanTier = personalOrg.devPlan;
	const subscriptionId = personalOrg.devPlanStripeSubscriptionId;

	// Preserve the subscriber's existing billing cadence so an annual
	// subscriber doesn't silently get switched to monthly when changing tier.
	const existingCycle: DevPlanCycle = personalOrg.devPlanCycle;
	const newPriceId = requireDevPlanPriceId(newTier, existingCycle);

	const isUpgrade = DEV_PLAN_PRICES[newTier] > DEV_PLAN_PRICES[currentTier];
	// An upgrade applies immediately unless the user opted to schedule it for
	// the next renewal; downgrades are always deferred to renewal.
	const applyNow = isUpgrade && timing !== "next_cycle";

	// Tracks whether this request won the upgrade lease, so only the winning
	// request releases it — a request that lost the claim race must not clear a
	// lease still held by the in-flight upgrade.
	let claimedLeaseThisCall = false;

	try {
		const subscription =
			await getStripe().subscriptions.retrieve(subscriptionId);

		// A subscription Stripe has fully ended (`canceled`, or expired before its
		// first payment) can no longer have its price/items changed: Stripe rejects
		// the update with `invalid_canceled_subscription_fields`, which previously
		// surfaced as a generic 500. This state is normally transient — the
		// `customer.subscription.deleted` webhook resets the org's dev plan to
		// "none", after which this handler short-circuits earlier — but a downgrade
		// (which has no active-status guard below) reaching Stripe before that
		// webhook lands, or if it was missed, would hit the rejected update. Bail
		// out early with a clear message and without claiming the per-cycle change.
		if (
			subscription.status === "canceled" ||
			subscription.status === "incomplete_expired"
		) {
			throw new HTTPException(409, {
				message:
					"Your dev plan subscription has ended. Subscribe again to choose a new plan.",
			});
		}

		if (
			applyNow &&
			subscription.status !== "active" &&
			subscription.status !== "trialing"
		) {
			throw new HTTPException(402, {
				message:
					"Upgrade payment could not be collected. Update your payment method and try again.",
			});
		}

		const subscriptionItem = subscription.items.data[0];
		const subscriptionItemId = subscriptionItem?.id;
		const currentPriceId = subscriptionItem?.price.id;

		if (!subscriptionItem || !subscriptionItemId || !currentPriceId) {
			throw new HTTPException(500, {
				message: "Subscription item not found",
			});
		}

		// A scheduled tier change (upgrade or downgrade) doesn't hard-lock the
		// plan: the user can still upgrade immediately, which supersedes and
		// clears the pending change (the immediate-upgrade branch below sets
		// devPlanPendingTier back to null). Only block scheduling *another*
		// change while one is already pending — to revert to the current tier
		// the user uses the dedicated cancel action.
		if (personalOrg.devPlanPendingTier && !applyNow) {
			throw new HTTPException(409, {
				message:
					"You've already scheduled a plan change for your next renewal. Upgrade immediately or cancel the scheduled change first.",
			});
		}

		// Guard UPGRADES against a double charge. An upgrade resets the billing
		// cycle and charges the full new-tier price, so two racing requests (e.g. a
		// double-clicked confirm) would each start a fresh cycle and charge again.
		// Take a lease atomically *before* any Stripe call: a single conditional
		// UPDATE stamps the claim time only if no lease is held, so of two racing
		// requests only one wins and the other gets 409. The lease is released when
		// the request completes (success or failure); if the request dies without
		// releasing (process crash or restart mid-flight), the lease expires after
		// the staleness window — far above the Stripe SDK's request timeout, so a
		// lease that old cannot still have a charge in flight — and a retry
		// re-claims it. A re-submit after a completed upgrade is not this guard's
		// job: it is rejected by the "Already on <tier> plan" check above.
		// Scheduled changes (downgrades and next-cycle upgrades) are exempt: they
		// only record the target tier for renewal (no charge), so an in-flight
		// upgrade must not block them.
		if (applyNow) {
			const staleClaimBefore = new Date(
				Date.now() - STALE_TIER_CHANGE_CLAIM_MS,
			);
			const claimed = await db
				.update(tables.organization)
				.set({ devPlanTierChangeClaimedAt: new Date() })
				.where(
					and(
						eq(tables.organization.id, personalOrg.id),
						or(
							isNull(tables.organization.devPlanTierChangeClaimedAt),
							lt(
								tables.organization.devPlanTierChangeClaimedAt,
								staleClaimBefore,
							),
						),
					),
				)
				.returning({ id: tables.organization.id });
			if (claimed.length === 0) {
				logger.warn("Dev plan upgrade denied: lease already held", {
					organizationId: personalOrg.id,
					claimedAt: personalOrg.devPlanTierChangeClaimedAt?.toISOString(),
				});
				throw new HTTPException(409, {
					message:
						"An upgrade is already being processed. Please try again in a few minutes.",
				});
			}
			claimedLeaseThisCall = true;
		}

		// Immediate upgrades charge the full new-tier price today; scheduled
		// changes are deferred to renewal and cost nothing now.
		const amountDueCents = applyNow
			? await getDevPlanFullPriceCents(newPriceId)
			: 0;

		// Guard against charging the user more than the preview they confirmed. The
		// full price is deterministic per tier, so this only trips if the Stripe
		// price changed between the preview and the confirmation.
		if (
			typeof expectedAmountDueCents === "number" &&
			amountDueCents > expectedAmountDueCents
		) {
			throw new HTTPException(409, {
				message:
					"The upgrade amount changed before payment. Refresh the preview and try again.",
			});
		}

		if (applyNow) {
			// If the previous cycle just ended, its renewal invoice may still be
			// pending (Stripe drafts it at the period boundary and charges ~an hour
			// later). Void it before re-anchoring — otherwise it would later charge
			// for a cycle this upgrade replaces and its webhook would clobber the
			// fresh allowance granted below.
			await voidPendingCycleRenewalInvoices(subscriptionId);

			// Swap to the new price, reset the billing cycle to now
			// (`billing_cycle_anchor: "now"`) so Stripe immediately invoices the full
			// new-tier price and starts a fresh period, and suppress proration
			// (`proration_behavior: "none"`) so no partial credit or debit is applied.
			// `error_if_incomplete` makes the update atomic: if the charge can't be
			// collected Stripe throws and leaves the subscription on the old tier, so
			// there's no half-applied upgrade to roll back.
			let updated: Stripe.Subscription;
			try {
				updated = await getStripe().subscriptions.update(subscriptionId, {
					items: [
						{
							id: subscriptionItemId,
							price: newPriceId,
						},
					],
					proration_behavior: "none",
					billing_cycle_anchor: "now",
					payment_behavior: "error_if_incomplete",
					expand: ["latest_invoice.payment_intent"],
					metadata: {
						...subscription.metadata,
						devPlan: newTier,
						devPlanCycle: existingCycle,
					},
				});
			} catch (updateError) {
				const updateErrCode = getStripeErrorCode(updateError);
				if (updateErrCode !== "subscription_payment_intent_requires_action") {
					throw updateError;
				}
				// The bank demands 3DS/SCA authentication, which only the customer can
				// complete in the browser. Re-issue the update as a Stripe pending
				// update (`pending_if_incomplete`): nothing — price, cycle anchor, or
				// metadata — is applied until the invoice is paid, and if the customer
				// abandons the challenge Stripe voids the invoice and discards the
				// update after at most 23 hours, leaving the subscription untouched.
				// The client confirms the returned payment intent secret with
				// Stripe.js; on success the `invoice.payment_succeeded` webhook's
				// `subscription_update` fallback applies the tier change, credit
				// rollover, transaction row and invoice email idempotently.
				const pending = await getStripe().subscriptions.update(subscriptionId, {
					items: [
						{
							id: subscriptionItemId,
							price: newPriceId,
						},
					],
					proration_behavior: "none",
					billing_cycle_anchor: "now",
					payment_behavior: "pending_if_incomplete",
					expand: ["latest_invoice.payment_intent"],
					metadata: {
						...subscription.metadata,
						devPlan: newTier,
						devPlanCycle: existingCycle,
					},
				});
				const { clientSecret } =
					await getSubscriptionPaymentConfirmation(pending);
				if (!clientSecret) {
					// No confirmable payment intent to hand to the client; surface the
					// original failure through the shared catch below.
					throw updateError;
				}
				logger.info("Dev plan tier change pending customer authentication", {
					organizationId: personalOrg.id,
					subscriptionId,
					newTier,
				});
				// Release the lease: the charge is no longer in flight server-side, and
				// the webhook completes (or Stripe discards) the change out-of-band.
				// Releasing here — rather than holding until the webhook resolves — keeps
				// the common "abandon the 3DS challenge, then retry" path unblocked (the
				// completion webhook lives in the Stripe handler and never touches the
				// lease, so a held lease would only clear on the 15-minute staleness
				// window). A concurrent retry during the challenge cannot double-charge:
				// a subscription holds at most one pending update, so re-issuing simply
				// voids the prior invoice and replaces it — last write wins.
				if (claimedLeaseThisCall) {
					await releaseTierChangeLease(personalOrg.id);
				}
				return c.json(
					{
						status: "requires_action" as const,
						clientSecret,
					},
					200,
				);
			}

			if (updated.status !== "active" && updated.status !== "trialing") {
				throw new HTTPException(402, {
					message:
						"Upgrade payment could not be collected. Update your payment method and try again.",
				});
			}

			const newExpiresAt = new Date(
				updated.items.data[0].current_period_end * 1000,
			);
			const { invoiceId, paymentIntentId, amountPaid } =
				getDevPlanChangeInvoiceId(updated);
			const chargedAmount = new Decimal(amountPaid ?? amountDueCents).div(100);

			// Insert the unique-stripeInvoiceId marker and reset the org to the new
			// tier's full allowance in one transaction so they commit together.
			// onConflictDoNothing keeps this idempotent against the
			// `invoice.payment_succeeded` webhook fallback: only the path that wins
			// the insert resets org state and emails the invoice, so a concurrent
			// webhook can't double-apply the reset, produce a second transaction row,
			// or send a duplicate email.
			const upgradeResult = await db.transaction(async (tx) => {
				// The new allowance is the new tier's full allotment plus the unused
				// remainder of the cycle being replaced — the user already paid for
				// it, so it rolls over instead of being forfeited. The next renewal
				// recomputes the limit from the base allotment and the capped
				// carry-over. Recompute from a fresh row read inside the transaction:
				// usage may have advanced during the Stripe round-trips above, and the
				// request-start snapshot would over-grant that spend as rollover.
				const freshOrg = await tx.query.organization.findFirst({
					where: { id: { eq: personalOrg.id } },
				});
				const { rolloverCredits, newCreditsLimit } = getDevPlanUpgradeCredits(
					newTier,
					freshOrg?.devPlanCreditsUsed ?? personalOrg.devPlanCreditsUsed,
					freshOrg?.devPlanCreditsLimit ?? personalOrg.devPlanCreditsLimit,
				);

				const [created] = await tx
					.insert(tables.transaction)
					.values({
						organizationId: personalOrg.id,
						type: "dev_plan_upgrade",
						amount: chargedAmount.toFixed(2),
						creditAmount: newCreditsLimit.toString(),
						currency: "USD",
						status: "completed",
						stripePaymentIntentId: paymentIntentId,
						stripeInvoiceId: invoiceId,
						description: `Changed from ${currentTier} to ${newTier} plan`,
					})
					.onConflictDoNothing()
					.returning();

				if (created) {
					// Fresh billing cycle: set the limit to the new tier's full
					// allowance plus the rollover, zero out usage (including the
					// premium weekly window), advance the cycle start, clear any
					// pending change and persist the new
					// period end as the renewal date.
					await tx
						.update(tables.organization)
						.set({
							devPlan: newTier,
							devPlanCreditsLimit: newCreditsLimit.toString(),
							devPlanCreditsUsed: "0",
							devPlanPremiumCreditsUsed: "0",
							devPlanPremiumWeekStart: new Date(),
							devPlanDailyCreditsUsed: "0",
							devPlanDayStart: null,
							devPlanIncludedResetPassesUsed: 0,
							devPlanBillingCycleStart: new Date(),
							devPlanExpiresAt: newExpiresAt,
							devPlanPendingTier: null,
							subscriptionPaymentStatus: "current",
						})
						.where(eq(tables.organization.id, personalOrg.id));
				}

				return created ? { created, rolloverCredits } : null;
			});

			if (upgradeResult) {
				const { created, rolloverCredits } = upgradeResult;
				try {
					const billingDetails =
						await resolveDevPassBillingDetails(personalOrg);
					await generateAndEmailInvoice({
						invoiceNumber: created.id,
						invoiceDate: new Date(),
						organizationName: personalOrg.name,
						organizationId: personalOrg.id,
						...billingDetails,
						lineItems: [
							{
								description: devPlanInvoiceLine(
									"upgrade",
									newTier,
									rolloverCredits,
								),
								amount: chargedAmount.toNumber(),
							},
						],
						currency: "USD",
					});
				} catch (e) {
					logger.error(
						"Invoice email failed (DevPass upgrade invoice); suppressing failure",
						e as Error,
					);
				}
			}
		} else {
			// Scheduled change (a downgrade, or an upgrade the user chose to defer):
			// the new tier takes effect at the next renewal, so keep `devPlan` (and
			// the current cycle's credits) on the current tier and record the target
			// tier as pending. Swap the Stripe price with no proration and no cycle
			// reset, so the renewal invoice bills the new price; the renewal webhook
			// then flips `devPlan` to the pending tier and resets credits to its
			// allotment. No invoice is generated now, so record the tier-change
			// transaction here.
			await getStripe().subscriptions.update(subscriptionId, {
				items: [
					{
						id: subscriptionItemId,
						price: newPriceId,
					},
				],
				proration_behavior: "none",
				payment_behavior: "allow_incomplete",
				metadata: {
					...subscription.metadata,
					devPlan: newTier,
					devPlanCycle: existingCycle,
				},
			});

			await db
				.update(tables.organization)
				.set({
					devPlanPendingTier: newTier,
				})
				.where(eq(tables.organization.id, personalOrg.id));

			// Scheduled downgrades keep their historical no-amount transaction row.
			// A scheduled upgrade records no transaction: `dev_plan_upgrade` rows
			// are treated as payment rows by the invoice list and self-refund
			// eligibility, so a $0 marker would pollute both. The audit event below
			// captures the scheduling; the renewal itself is recorded by the
			// `dev_plan_renewal` transaction when it bills.
			if (!isUpgrade) {
				await db.insert(tables.transaction).values({
					organizationId: personalOrg.id,
					type: "dev_plan_downgrade",
					description: `Changed from ${currentTier} to ${newTier} plan`,
					status: "completed",
				});
			}
		}

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.change_tier",
			resourceType: "dev_plan",
			resourceId: personalOrg.devPlanStripeSubscriptionId,
			metadata: {
				changes: {
					tier: { old: currentTier, new: newTier },
				},
				timing: applyNow ? "now" : "next_cycle",
			},
		});

		if (claimedLeaseThisCall) {
			await releaseTierChangeLease(personalOrg.id);
		}

		return c.json({
			success: true,
		});
	} catch (error) {
		// Release the lease if we won it but the change didn't complete, so a
		// transient failure (e.g. a declined upgrade charge) doesn't block retries
		// for the full staleness window.
		if (claimedLeaseThisCall) {
			await releaseTierChangeLease(personalOrg.id);
		}
		if (error instanceof HTTPException) {
			throw error;
		}
		// Stripe returns StripeCardError / StripeInvalidRequestError when an
		// upgrade can't be collected (declined card, no payment method on file,
		// etc.). Surface this to the caller as a 402 instead of a generic 500
		// so the UI can prompt the user to update billing. This is an expected
		// user-facing outcome, not a server fault, so log it at warn — never
		// error — to avoid noisy alerts for declined cards.
		const errCode = getStripeErrorCode(error);
		const cardErrorMessage = getStripeCardErrorMessage(error);
		if (cardErrorMessage) {
			// Any card error (incorrect CVC, expired card, insufficient funds, plain
			// decline, ...) carries Stripe's user-facing explanation — pass it
			// through so the user learns what to fix instead of a generic failure.
			logger.warn("Dev plan tier change payment declined", {
				code: errCode,
			});
			throw new HTTPException(402, {
				message: `${cardErrorMessage} Update your payment method and try again.`,
			});
		}
		if (errCode === "card_declined" || errCode === "invoice_payment_required") {
			logger.warn("Dev plan tier change payment declined", {
				code: errCode,
			});
			throw new HTTPException(402, {
				message:
					"Upgrade payment could not be collected. Update your payment method and try again.",
			});
		}
		// `error_if_incomplete` throws this when the bank demands 3DS/SCA
		// authentication, which can't be completed server-side; the subscription
		// is left unchanged. Also an expected user-facing outcome, so 402 + warn.
		if (errCode === "subscription_payment_intent_requires_action") {
			logger.warn("Dev plan tier change requires payment authentication", {
				code: errCode,
			});
			throw new HTTPException(402, {
				message:
					"Your bank requires additional verification to complete this payment. Update or re-add your payment method and try again.",
			});
		}
		logger.error(
			"Stripe dev plan tier change error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to change dev plan tier",
		});
	}
});

// Cancel a scheduled downgrade and stay on the current tier
const cancelDowngrade = createRoute({
	method: "post",
	path: "/cancel-downgrade",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
					}),
				},
			},
			description:
				"Scheduled dev plan tier change (upgrade or downgrade) cancelled successfully",
		},
	},
});

devPlans.openapi(cancelDowngrade, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	if (!personalOrg.devPlanPendingTier || personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No scheduled plan change to cancel",
		});
	}

	const currentTier: DevPlanTier = personalOrg.devPlan;
	const existingCycle: DevPlanCycle = personalOrg.devPlanCycle;
	const currentTierPriceId = requireDevPlanPriceId(currentTier, existingCycle);

	try {
		const subscription = await getStripe().subscriptions.retrieve(
			personalOrg.devPlanStripeSubscriptionId,
		);

		if (
			subscription.status === "canceled" ||
			subscription.status === "incomplete_expired"
		) {
			throw new HTTPException(409, {
				message:
					"Your dev plan subscription has ended. Subscribe again to choose a new plan.",
			});
		}

		const subscriptionItem = subscription.items.data[0];
		const subscriptionItemId = subscriptionItem?.id;
		if (!subscriptionItem || !subscriptionItemId) {
			throw new HTTPException(500, {
				message: "Subscription item not found",
			});
		}

		// Scheduling the change swapped the Stripe price to the target tier so the
		// renewal would bill it; reverting to the current tier's price keeps the
		// subscriber on their current plan going forward. Proration stays suppressed
		// (no charge or refund) — the current tier was never actually left.
		await getStripe().subscriptions.update(
			personalOrg.devPlanStripeSubscriptionId,
			{
				items: [{ id: subscriptionItemId, price: currentTierPriceId }],
				proration_behavior: "none",
				payment_behavior: "allow_incomplete",
				metadata: {
					...subscription.metadata,
					devPlan: currentTier,
					devPlanCycle: existingCycle,
				},
			},
		);

		await db
			.update(tables.organization)
			.set({ devPlanPendingTier: null })
			.where(eq(tables.organization.id, personalOrg.id));

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.cancel_downgrade",
			resourceType: "dev_plan",
			resourceId: personalOrg.devPlanStripeSubscriptionId,
			metadata: {
				cancelledPendingTier: personalOrg.devPlanPendingTier,
				tier: currentTier,
			},
		});

		return c.json({
			success: true,
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		logger.error(
			"Stripe dev plan cancel-downgrade error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to cancel scheduled plan change",
		});
	}
});

// Get dev plan status
const getStatus = createRoute({
	method: "get",
	path: "/status",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						hasPersonalOrg: z.boolean(),
						// Whether the org ever produced a DevPass invoice. Stays true
						// after a plan ends, so the dashboard keeps showing billing to
						// past subscribers (invoices, receipts, Reset Pass refunds).
						hasBillingHistory: z.boolean(),
						devPlan: z.enum(["none", "lite", "pro", "max"]),
						devPlanPendingTier: z.enum(["lite", "pro", "max"]).nullable(),
						devPlanCycle: z.enum(["monthly", "annual"]),
						devPlanCreditsUsed: z.string(),
						devPlanCreditsLimit: z.string(),
						devPlanCreditsRemaining: z.string(),
						// Unused allowance a renewal would carry into the next cycle
						// if it happened now, on the tier that renews.
						devPlanRenewalRollover: z.string(),
						devPlanPremiumWeeklyLimit: z.string(),
						devPlanPremiumCreditsUsed: z.string(),
						devPlanPremiumWeekResetsAt: z.string().nullable(),
						// Daily pacing allowance: plan credits per rolling 24-hour
						// window, how much of it is used, and when the window rolls.
						devPlanDailyLimit: z.string(),
						devPlanDailyCreditsUsed: z.string(),
						devPlanDayResetsAt: z.string().nullable(),
						// Purchased Reset Passes redeemable on the current tier
						// (purchased inventory is tier-bound).
						devPlanResetPasses: z.number(),
						// Plan-included Reset Passes: per-cycle grant and how many
						// of those are still available this cycle.
						devPlanIncludedResetPasses: z.number(),
						devPlanIncludedResetPassesRemaining: z.number(),
						// One-time price of a Reset Pass for the current tier.
						devPlanResetPassPrice: z.number().nullable(),
						devPlanBillingCycleStart: z.string().nullable(),
						devPlanCancelled: z.boolean(),
						devPlanExpiresAt: z.string().nullable(),
						subscriptionPaymentStatus: z.enum(["current", "past_due"]),
						regularCredits: z.string(),
						// Opt-in pay-as-you-go overflow: bill the org's regular
						// credits once the monthly allowance is exhausted.
						devPlanPaygEnabled: z.boolean(),
						// Auto-reload: top up automatically when the credits balance
						// falls below the threshold.
						autoTopUpEnabled: z.boolean(),
						autoTopUpThreshold: z.string().nullable(),
						autoTopUpAmount: z.string().nullable(),
						organizationId: z.string().nullable(),
						projectId: z.string().nullable(),
						apiKey: z
							.object({
								id: z.string(),
								maskedToken: z.string(),
							})
							.nullable(),
						devPlanServiceTier: z.enum(["default", "flex"]),
						defaultRoutingStrategy: z.enum([
							"auto",
							"price",
							"throughput",
							"latency",
						]),
						providerCacheControlMode: providerCacheControlModeSchema,
						providerCacheAutoTtl: providerCacheAutoTtlSchema,
						blockApiTraining: z.boolean(),
						zeroDataRetentionEnabled: z.boolean(),
					}),
				},
			},
			description: "Dev plan status retrieved successfully",
		},
	},
});

devPlans.openapi(getStatus, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		return c.json({
			hasPersonalOrg: false,
			hasBillingHistory: false,
			devPlan: "none" as const,
			devPlanPendingTier: null,
			devPlanCycle: "monthly" as const,
			devPlanCreditsUsed: "0",
			devPlanCreditsLimit: "0",
			devPlanCreditsRemaining: "0",
			devPlanRenewalRollover: "0",
			devPlanPremiumWeeklyLimit: "0",
			devPlanPremiumCreditsUsed: "0",
			devPlanPremiumWeekResetsAt: null,
			devPlanDailyLimit: "0",
			devPlanDailyCreditsUsed: "0",
			devPlanDayResetsAt: null,
			devPlanResetPasses: 0,
			devPlanIncludedResetPasses: 0,
			devPlanIncludedResetPassesRemaining: 0,
			devPlanResetPassPrice: null,
			devPlanBillingCycleStart: null,
			devPlanCancelled: false,
			devPlanExpiresAt: null,
			subscriptionPaymentStatus: "current" as const,
			regularCredits: "0",
			devPlanPaygEnabled: false,
			autoTopUpEnabled: false,
			autoTopUpThreshold: null,
			autoTopUpAmount: null,
			organizationId: null,
			projectId: null,
			apiKey: null,
			devPlanServiceTier: "default" as const,
			defaultRoutingStrategy: "auto" as const,
			providerCacheControlMode: "auto" as const,
			providerCacheAutoTtl: "5m" as const,
			zeroDataRetentionEnabled: false,
			blockApiTraining: false,
		});
	}

	const creditsUsed = parseFloat(personalOrg.devPlanCreditsUsed);
	const creditsLimit = parseFloat(personalOrg.devPlanCreditsLimit);
	const creditsRemaining = Math.max(0, creditsLimit - creditsUsed);
	const renewalRollover =
		personalOrg.devPlan !== "none"
			? getDevPlanRenewalCredits(
					personalOrg.devPlanPendingTier ?? personalOrg.devPlan,
					personalOrg.devPlanCreditsUsed,
					personalOrg.devPlanCreditsLimit,
				).rolloverCredits
			: 0;

	// Ending a dev plan clears every devPlan* column on the org, so the billing
	// transactions are the only lasting record that the user was ever a
	// subscriber — and the dashboard needs it to keep the billing page reachable.
	// The legacy `subscription_*` rows predate the DevPass rename and mean a dev
	// plan only on a devpass-kind org, which `personalOrg` always is. Status is
	// deliberately not filtered: this mirrors the invoice list, which also
	// renders pending and failed charges.
	const billingTransaction = await db.query.transaction.findFirst({
		where: {
			organizationId: { eq: personalOrg.id },
			type: { in: [...DEV_PLAN_INVOICE_TYPES, ...LEGACY_DEV_PLAN_TX_TYPES] },
		},
		columns: { id: true },
	});

	// Weekly premium fair-use allowance, computed with the same helpers the
	// gateway uses for enforcement. An expired window reports zero usage and no
	// reset date — the full allowance is already available again.
	const premiumWeeklyLimit =
		personalOrg.devPlan !== "none"
			? getDevPlanPremiumWeeklyLimit(
					personalOrg.devPlan,
					personalOrg.devPlanCreditsLimit,
				)
			: 0;
	const premiumWeekExpired = isPremiumWeekExpired(
		personalOrg.devPlanPremiumWeekStart,
	);
	const premiumCreditsUsed = premiumWeekExpired
		? 0
		: parseFloat(personalOrg.devPlanPremiumCreditsUsed ?? "0");
	const premiumWeekResetsAt =
		!premiumWeekExpired && personalOrg.devPlanPremiumWeekStart
			? new Date(
					personalOrg.devPlanPremiumWeekStart.getTime() +
						DEV_PLAN_PREMIUM_WEEK_LENGTH_MS,
				).toISOString()
			: null;

	// Daily pacing allowance, same semantics as the weekly window above.
	const dailyLimit =
		personalOrg.devPlan !== "none"
			? getDevPlanDailyLimit(
					personalOrg.devPlan,
					personalOrg.devPlanCreditsLimit,
				)
			: 0;
	const dayExpired = isDailyWindowExpired(personalOrg.devPlanDayStart);
	const dailyCreditsUsed = dayExpired
		? 0
		: parseFloat(personalOrg.devPlanDailyCreditsUsed ?? "0");
	const dayResetsAt =
		!dayExpired && personalOrg.devPlanDayStart
			? new Date(
					personalOrg.devPlanDayStart.getTime() + DEV_PLAN_DAY_LENGTH_MS,
				).toISOString()
			: null;

	// Get API key and project if user has an active dev plan
	let apiKey: { id: string; maskedToken: string } | null = null;
	let projectId: string | null = null;
	let defaultRoutingStrategy: "auto" | "price" | "throughput" | "latency" =
		"auto";
	let providerCacheControlMode: ProviderCacheControlMode = "auto";
	let providerCacheAutoTtl: "5m" | "1h" = "5m";
	if (personalOrg.devPlan !== "none") {
		// Find the default project for this org. Order by createdAt asc so we
		// always return the original "Default Project" rather than whichever
		// row Postgres happens to surface first.
		const project = await db.query.project.findFirst({
			where: {
				organizationId: {
					eq: personalOrg.id,
				},
			},
			orderBy: {
				createdAt: "asc",
			},
		});

		if (project) {
			projectId = project.id;
			defaultRoutingStrategy = project.defaultRoutingStrategy;
			providerCacheControlMode = project.providerCacheControlMode;
			providerCacheAutoTtl = project.providerCacheAutoTtl;
			apiKey = await getOrCreatePersonalOrgApiKey(project.id, user.id);
		}
	}

	return c.json({
		hasPersonalOrg: true,
		hasBillingHistory: Boolean(billingTransaction),
		devPlan: personalOrg.devPlan,
		devPlanPendingTier: personalOrg.devPlanPendingTier,
		devPlanCycle: personalOrg.devPlanCycle,
		devPlanCreditsUsed: personalOrg.devPlanCreditsUsed,
		devPlanCreditsLimit: personalOrg.devPlanCreditsLimit,
		devPlanCreditsRemaining: creditsRemaining.toFixed(2),
		devPlanRenewalRollover: renewalRollover.toFixed(2),
		devPlanPremiumWeeklyLimit: premiumWeeklyLimit.toFixed(2),
		devPlanPremiumCreditsUsed: premiumCreditsUsed.toFixed(2),
		devPlanPremiumWeekResetsAt: premiumWeekResetsAt,
		devPlanDailyLimit: dailyLimit.toFixed(2),
		devPlanDailyCreditsUsed: dailyCreditsUsed.toFixed(2),
		devPlanDayResetsAt: dayResetsAt,
		devPlanResetPasses:
			personalOrg.devPlan !== "none"
				? getPurchasedResetPasses(personalOrg, personalOrg.devPlan)
				: 0,
		devPlanIncludedResetPasses:
			personalOrg.devPlan !== "none"
				? DEV_PLAN_INCLUDED_RESET_PASSES[personalOrg.devPlan]
				: 0,
		devPlanIncludedResetPassesRemaining:
			personalOrg.devPlan !== "none"
				? getIncludedResetPassesRemaining(
						personalOrg.devPlan,
						personalOrg.devPlanIncludedResetPassesUsed,
					)
				: 0,
		devPlanResetPassPrice:
			personalOrg.devPlan !== "none"
				? DEV_PLAN_RESET_PASS_PRICES[personalOrg.devPlan]
				: null,
		devPlanBillingCycleStart:
			personalOrg.devPlanBillingCycleStart?.toISOString() ?? null,
		devPlanCancelled: personalOrg.devPlanCancelled,
		devPlanExpiresAt: personalOrg.devPlanExpiresAt?.toISOString() ?? null,
		subscriptionPaymentStatus: personalOrg.subscriptionPaymentStatus,
		regularCredits: personalOrg.credits,
		devPlanPaygEnabled: personalOrg.devPlanPaygEnabled,
		autoTopUpEnabled: personalOrg.autoTopUpEnabled,
		autoTopUpThreshold: personalOrg.autoTopUpThreshold,
		autoTopUpAmount: personalOrg.autoTopUpAmount,
		organizationId: personalOrg.id,
		projectId,
		apiKey,
		devPlanServiceTier: personalOrg.devPlanServiceTier,
		defaultRoutingStrategy,
		providerCacheControlMode,
		providerCacheAutoTtl,
		zeroDataRetentionEnabled:
			personalOrg.providerCompliancePolicy?.enabled === true &&
			personalOrg.providerCompliancePolicy.zeroDataRetention === true,
		blockApiTraining:
			personalOrg.providerCompliancePolicy?.enabled === true &&
			personalOrg.providerCompliancePolicy.blockApiTraining === true,
	});
});

// Update dev plan settings
const updateSettings = createRoute({
	method: "patch",
	path: "/settings",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// Default processing tier for DevPass routing. "flex" saves
						// plan credits by using cheaper flex processing where the
						// selected provider supports it.
						devPlanServiceTier: z.enum(["default", "flex"]).optional(),
						// Coding plans optimize for prompt caching, so only the
						// default weighted routing or the price strategy are allowed.
						defaultRoutingStrategy: z.enum(["auto", "price"]).optional(),
						// Control upstream prompt-cache writes for coding clients that
						// send cache markers automatically.
						providerCacheControlMode: providerCacheControlModeSchema.optional(),
						providerCacheAutoTtl: providerCacheAutoTtlSchema.optional(),
						blockApiTraining: z.boolean().optional(),
						/** @deprecated use providerCacheControlMode. */
						providerCacheControlEnabled: z.boolean().optional(),
						// Opt-in pay-as-you-go overflow past the monthly allowance.
						devPlanPaygEnabled: z.boolean().optional(),
						// Auto-reload: automatically top up when the credits balance
						// falls below the threshold. Both values in whole USD.
						autoTopUpEnabled: z.boolean().optional(),
						autoTopUpThreshold: z.number().min(5).max(1000).optional(),
						autoTopUpAmount: z
							.number()
							.min(CREDIT_TOP_UP_MIN_AMOUNT)
							.max(CREDIT_TOP_UP_MAX_AMOUNT)
							.optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						devPlanServiceTier: z.enum(["default", "flex"]),
						defaultRoutingStrategy: z.enum([
							"auto",
							"price",
							"throughput",
							"latency",
						]),
						providerCacheControlMode: providerCacheControlModeSchema,
						providerCacheAutoTtl: providerCacheAutoTtlSchema,
						blockApiTraining: z.boolean(),
						zeroDataRetentionEnabled: z.boolean(),
						devPlanPaygEnabled: z.boolean(),
						autoTopUpEnabled: z.boolean(),
						autoTopUpThreshold: z.string().nullable(),
						autoTopUpAmount: z.string().nullable(),
					}),
				},
			},
			description: "Dev plan settings updated successfully",
		},
	},
});

devPlans.openapi(updateSettings, async (c) => {
	const user = c.get("user");
	const {
		devPlanServiceTier,
		providerCacheAutoTtl,
		defaultRoutingStrategy,
		blockApiTraining,
		devPlanPaygEnabled,
		autoTopUpEnabled,
		autoTopUpThreshold,
		autoTopUpAmount,
	} = c.req.valid("json");
	const providerCacheControlMode = resolveProviderCacheControlMode(
		c.req.valid("json"),
	);

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const updateData: {
		devPlanServiceTier?: "default" | "flex";
		providerCompliancePolicy?: ProviderCompliancePolicy | null;
		devPlanPaygEnabled?: boolean;
		autoTopUpEnabled?: boolean;
		autoTopUpThreshold?: string;
		autoTopUpAmount?: string;
	} = {};

	if (devPlanServiceTier !== undefined) {
		updateData.devPlanServiceTier = devPlanServiceTier;
	}

	if (blockApiTraining !== undefined) {
		// This toggle only owns the blockApiTraining requirement. The API never
		// writes fuller policies to devpass orgs, but one reaching the org
		// out-of-band must not have its other settings wiped by a toggle flip.
		const existingPolicy = personalOrg.providerCompliancePolicy;
		const hasOtherSettings = existingPolicy
			? Object.entries(existingPolicy).some(
					([key, value]) =>
						key !== "enabled" &&
						key !== "blockApiTraining" &&
						(Array.isArray(value) ? value.length > 0 : Boolean(value)),
				)
			: false;
		updateData.providerCompliancePolicy =
			hasOtherSettings && existingPolicy
				? { ...existingPolicy, enabled: true, blockApiTraining }
				: blockApiTraining
					? { enabled: true, blockApiTraining: true }
					: null;
	}

	if (devPlanPaygEnabled !== undefined) {
		updateData.devPlanPaygEnabled = devPlanPaygEnabled;
		// Auto-reload without overflow would charge money for credits the org
		// cannot spend, so disabling overflow always disables auto-reload too.
		if (!devPlanPaygEnabled && autoTopUpEnabled === undefined) {
			updateData.autoTopUpEnabled = false;
		}
	}

	if (autoTopUpEnabled !== undefined) {
		updateData.autoTopUpEnabled = autoTopUpEnabled;
	}

	if (autoTopUpThreshold !== undefined) {
		updateData.autoTopUpThreshold = autoTopUpThreshold.toString();
	}

	if (autoTopUpAmount !== undefined) {
		updateData.autoTopUpAmount = autoTopUpAmount.toString();
	}

	const changes: Record<string, { old: unknown; new: unknown }> = {};

	if (Object.keys(updateData).length > 0) {
		// Cached client so gateway billing and compliance gates update immediately.
		await cdb
			.update(tables.organization)
			.set(updateData)
			.where(eq(tables.organization.id, personalOrg.id));

		if (
			devPlanServiceTier !== undefined &&
			devPlanServiceTier !== personalOrg.devPlanServiceTier
		) {
			changes.devPlanServiceTier = {
				old: personalOrg.devPlanServiceTier,
				new: devPlanServiceTier,
			};
		}

		const previousBlockApiTraining =
			personalOrg.providerCompliancePolicy?.enabled === true &&
			personalOrg.providerCompliancePolicy.blockApiTraining === true;
		if (
			blockApiTraining !== undefined &&
			blockApiTraining !== previousBlockApiTraining
		) {
			changes.blockApiTraining = {
				old: previousBlockApiTraining,
				new: blockApiTraining,
			};
		}

		if (
			devPlanPaygEnabled !== undefined &&
			devPlanPaygEnabled !== personalOrg.devPlanPaygEnabled
		) {
			changes.devPlanPaygEnabled = {
				old: personalOrg.devPlanPaygEnabled,
				new: devPlanPaygEnabled,
			};
		}

		if (
			updateData.autoTopUpEnabled !== undefined &&
			updateData.autoTopUpEnabled !== personalOrg.autoTopUpEnabled
		) {
			changes.autoTopUpEnabled = {
				old: personalOrg.autoTopUpEnabled,
				new: updateData.autoTopUpEnabled,
			};
		}

		if (
			updateData.autoTopUpThreshold !== undefined &&
			updateData.autoTopUpThreshold !== personalOrg.autoTopUpThreshold
		) {
			changes.autoTopUpThreshold = {
				old: personalOrg.autoTopUpThreshold,
				new: updateData.autoTopUpThreshold,
			};
		}

		if (
			updateData.autoTopUpAmount !== undefined &&
			updateData.autoTopUpAmount !== personalOrg.autoTopUpAmount
		) {
			changes.autoTopUpAmount = {
				old: personalOrg.autoTopUpAmount,
				new: updateData.autoTopUpAmount,
			};
		}
	}

	// Project-scoped settings apply to the default project surfaced by status.
	let effectiveRoutingStrategy: "auto" | "price" | "throughput" | "latency" =
		"auto";
	let effectiveProviderCacheControlMode: ProviderCacheControlMode = "auto";
	let effectiveProviderCacheAutoTtl: "5m" | "1h" = "5m";
	const defaultProject = await db.query.project.findFirst({
		where: {
			organizationId: {
				eq: personalOrg.id,
			},
		},
		orderBy: {
			createdAt: "asc",
		},
	});
	if (defaultProject) {
		effectiveRoutingStrategy = defaultProject.defaultRoutingStrategy;
		effectiveProviderCacheControlMode = defaultProject.providerCacheControlMode;
		effectiveProviderCacheAutoTtl = defaultProject.providerCacheAutoTtl;
		const projectUpdateData: Partial<typeof tables.project.$inferInsert> = {};
		if (
			defaultRoutingStrategy !== undefined &&
			defaultRoutingStrategy !== defaultProject.defaultRoutingStrategy
		) {
			projectUpdateData.defaultRoutingStrategy = defaultRoutingStrategy;
		}
		if (
			providerCacheControlMode !== undefined &&
			providerCacheControlMode !== defaultProject.providerCacheControlMode
		) {
			projectUpdateData.providerCacheControlMode = providerCacheControlMode;
		}
		if (
			providerCacheAutoTtl !== undefined &&
			providerCacheAutoTtl !== defaultProject.providerCacheAutoTtl
		) {
			projectUpdateData.providerCacheAutoTtl = providerCacheAutoTtl;
			changes.providerCacheAutoTtl = {
				old: defaultProject.providerCacheAutoTtl,
				new: providerCacheAutoTtl,
			};
			effectiveProviderCacheAutoTtl = providerCacheAutoTtl;
		}
		if (Object.keys(projectUpdateData).length > 0) {
			// Cached client so the gateway's project-cache invalidates and the new
			// settings take effect immediately (see projects.ts).
			await cdb
				.update(tables.project)
				.set(projectUpdateData)
				.where(eq(tables.project.id, defaultProject.id));
		}
		if (
			defaultRoutingStrategy !== undefined &&
			defaultRoutingStrategy !== defaultProject.defaultRoutingStrategy
		) {
			changes.defaultRoutingStrategy = {
				old: defaultProject.defaultRoutingStrategy,
				new: defaultRoutingStrategy,
			};
		}
		if (
			providerCacheControlMode !== undefined &&
			providerCacheControlMode !== defaultProject.providerCacheControlMode
		) {
			changes.providerCacheControlMode = {
				old: defaultProject.providerCacheControlMode,
				new: providerCacheControlMode,
			};
		}
		effectiveRoutingStrategy =
			defaultRoutingStrategy ?? effectiveRoutingStrategy;
		effectiveProviderCacheControlMode =
			providerCacheControlMode ?? effectiveProviderCacheControlMode;
	}

	if (Object.keys(changes).length > 0) {
		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.update_settings",
			resourceType: "dev_plan",
			metadata: { changes },
		});
	}

	return c.json({
		success: true,
		devPlanServiceTier: devPlanServiceTier ?? personalOrg.devPlanServiceTier,
		defaultRoutingStrategy: effectiveRoutingStrategy,
		providerCacheControlMode: effectiveProviderCacheControlMode,
		providerCacheAutoTtl: effectiveProviderCacheAutoTtl,
		zeroDataRetentionEnabled:
			personalOrg.providerCompliancePolicy?.enabled === true &&
			personalOrg.providerCompliancePolicy.zeroDataRetention === true,
		blockApiTraining:
			blockApiTraining ??
			(personalOrg.providerCompliancePolicy?.enabled === true &&
				personalOrg.providerCompliancePolicy.blockApiTraining === true),
		devPlanPaygEnabled: devPlanPaygEnabled ?? personalOrg.devPlanPaygEnabled,
		autoTopUpEnabled:
			updateData.autoTopUpEnabled ?? personalOrg.autoTopUpEnabled,
		autoTopUpThreshold:
			updateData.autoTopUpThreshold ?? personalOrg.autoTopUpThreshold,
		autoTopUpAmount: updateData.autoTopUpAmount ?? personalOrg.autoTopUpAmount,
	});
});

// Billing details used on DevPass invoices. By default these mirror the owner's
// default LLM Gateway org; they can be overridden with DevPass-specific values.
const billingFieldsSchema = z.object({
	billingEmail: z.string(),
	billingCompany: z.string().nullable(),
	billingAddress: z.string().nullable(),
	billingTaxId: z.string().nullable(),
	billingNotes: z.string().nullable(),
});

function pickBillingFields(org: {
	billingEmail: string;
	billingCompany: string | null;
	billingAddress: string | null;
	billingTaxId: string | null;
	billingNotes: string | null;
}) {
	return {
		billingEmail: org.billingEmail,
		billingCompany: org.billingCompany,
		billingAddress: org.billingAddress,
		billingTaxId: org.billingTaxId,
		billingNotes: org.billingNotes,
	};
}

const getBillingDetails = createRoute({
	method: "get",
	path: "/billing-details",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						devPlanBillingOverride: z.boolean(),
						own: billingFieldsSchema,
						default: billingFieldsSchema,
					}),
				},
			},
			description: "DevPass billing details retrieved successfully",
		},
	},
});

devPlans.openapi(getBillingDetails, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const personalOrg = await findPersonalOrg(user.id);
	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	const defaultOrg = await findDefaultOrganization(user.id, user.email);

	return c.json({
		devPlanBillingOverride: personalOrg.devPlanBillingOverride,
		own: pickBillingFields(personalOrg),
		default: pickBillingFields(defaultOrg ?? personalOrg),
	});
});

const updateBillingDetails = createRoute({
	method: "patch",
	path: "/billing-details",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						devPlanBillingOverride: z.boolean().optional(),
						billingEmail: z.string().email().optional(),
						billingCompany: z.string().optional(),
						billingAddress: z.string().optional(),
						billingTaxId: z.string().optional(),
						billingNotes: z.string().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						devPlanBillingOverride: z.boolean(),
						own: billingFieldsSchema,
						default: billingFieldsSchema,
					}),
				},
			},
			description: "DevPass billing details updated successfully",
		},
	},
});

devPlans.openapi(updateBillingDetails, async (c) => {
	const user = c.get("user");
	const {
		devPlanBillingOverride,
		billingEmail,
		billingCompany,
		billingAddress,
		billingTaxId,
		billingNotes,
	} = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const personalOrg = await findPersonalOrg(user.id);
	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	const updateData: {
		devPlanBillingOverride?: boolean;
		billingEmail?: string;
		billingCompany?: string;
		billingAddress?: string;
		billingTaxId?: string;
		billingNotes?: string;
	} = {};

	if (devPlanBillingOverride !== undefined) {
		updateData.devPlanBillingOverride = devPlanBillingOverride;
	}
	if (billingEmail !== undefined) {
		updateData.billingEmail = billingEmail;
	}
	if (billingCompany !== undefined) {
		updateData.billingCompany = billingCompany;
	}
	if (billingAddress !== undefined) {
		updateData.billingAddress = billingAddress;
	}
	if (billingTaxId !== undefined) {
		updateData.billingTaxId = billingTaxId;
	}
	if (billingNotes !== undefined) {
		updateData.billingNotes = billingNotes;
	}

	let updatedOrg = personalOrg;
	if (Object.keys(updateData).length > 0) {
		const [updated] = await db
			.update(tables.organization)
			.set(updateData)
			.where(eq(tables.organization.id, personalOrg.id))
			.returning();
		updatedOrg = updated;

		const changes: Record<string, { old: unknown; new: unknown }> = {};
		for (const [field, value] of Object.entries(updateData)) {
			const previous = personalOrg[field as keyof typeof updateData];
			if (previous !== value) {
				changes[field] = { old: previous ?? null, new: value };
			}
		}

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "dev_plan.update_billing_details",
			resourceType: "dev_plan",
			metadata: { fields: Object.keys(updateData), changes },
		});
	}

	const defaultOrg = await findDefaultOrganization(user.id, user.email);

	return c.json({
		devPlanBillingOverride: updatedOrg.devPlanBillingOverride,
		own: pickBillingFields(updatedOrg),
		default: pickBillingFields(defaultOrg ?? updatedOrg),
	});
});

// List the full DevPass billing history — charges (plan start, renewals,
// upgrades, Reset Passes, PAYG top-ups), refunds and the plan lifecycle events
// in between — with the amount charged and the virtual credits granted.
const getInvoices = createRoute({
	method: "get",
	path: "/invoices",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						invoices: z.array(
							z.object({
								id: z.string(),
								type: z.enum(DEV_PLAN_HISTORY_TYPES),
								date: z.string(),
								amount: z.string().nullable(),
								creditAmount: z.string().nullable(),
								currency: z.string(),
								status: z.enum(["pending", "completed", "failed"]),
								description: z.string().nullable(),
								refund: z
									.object({
										eligible: z.boolean(),
										reason: z
											.enum([
												"unsupported_type",
												"not_completed",
												"already_refunded",
												"window_expired",
												"not_owner",
												"not_latest_purchase",
												"plan_inactive",
												"usage_exceeded",
												"pass_already_used",
											])
											.optional(),
									})
									.optional(),
							}),
						),
					}),
				},
			},
			description: "DevPass invoices retrieved successfully",
		},
	},
});

devPlans.openapi(getInvoices, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const personalMembership = await findPersonalMembership(user.id);
	if (!personalMembership) {
		return c.json({ invoices: [] });
	}
	const { organization: personalOrg, role } = personalMembership;

	// Eligibility needs the full transaction list (refund rows, ordering across
	// types); the dev-plan billing events are filtered out of it for display.
	const transactions = await db.query.transaction.findMany({
		where: {
			organizationId: { eq: personalOrg.id },
		},
		orderBy: {
			createdAt: "desc",
		},
	});

	const transactionsById = new Map(transactions.map((t) => [t.id, t]));

	const invoices = transactions
		.filter(
			(t) =>
				(DEV_PLAN_HISTORY_TYPES as readonly string[]).includes(t.type) &&
				// Negative `credit_topup` rows are reversal bookkeeping for a refund
				// that already has its own row; showing both double-counts the money.
				!(
					t.type === "credit_topup" &&
					(t.amount === null || parseFloat(t.amount) <= 0)
				),
		)
		.map((t) => ({
			id: t.id,
			type: t.type as DevPlanHistoryType,
			date: t.createdAt.toISOString(),
			amount: t.amount,
			creditAmount: t.creditAmount,
			currency: t.currency,
			status: t.status,
			// Refund rows stored before buildRefundDescription existed read
			// "Credit refund: …" whatever was refunded — rebuild the text from the
			// refunded original rather than trusting the stored wording.
			description:
				t.type === "credit_refund" || t.type === "subscription_refund"
					? buildRefundDescription(
							t.amount ?? "0",
							t.relatedTransactionId
								? transactionsById.get(t.relatedTransactionId)
								: null,
							t.description,
						)
					: t.description,
			refund: hasRefundAction(t)
				? computeSelfRefundEligibility({
						organization: personalOrg,
						role,
						transactions,
						transaction: t,
					})
				: undefined,
		}));

	return c.json({ invoices });
});

// Self-service refund for a DevPass billing event. Only the first (or latest)
// barely-used payment qualifies; refunding a plan payment also cancels the
// DevPass immediately, while refunding an unused Reset Pass just returns the
// pass and leaves the plan running. See lib/self-refund.ts for the
// eligibility rules.
const selfRefundInvoice = createRoute({
	method: "post",
	path: "/invoices/{invoiceId}/refund",
	request: {
		params: z.object({
			invoiceId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: refundFeedbackBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						status: z.literal("refund_processing"),
						stripeRefundId: z.string(),
					}),
				},
			},
			description:
				"Refund created; bookkeeping is applied when Stripe confirms via webhook. A plan-payment refund cancels the DevPass immediately, a Reset Pass refund removes the unused pass and leaves the plan running",
		},
	},
});

devPlans.openapi(selfRefundInvoice, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { invoiceId } = c.req.param();
	const { reason, comments } = c.req.valid("json");

	const personalMembership = await findPersonalMembership(user.id);
	if (!personalMembership) {
		throw new HTTPException(404, { message: "No DevPass organization found" });
	}
	const { organization: personalOrg, role } = personalMembership;

	const transactions = await db.query.transaction.findMany({
		where: {
			organizationId: { eq: personalOrg.id },
		},
	});
	const transaction = transactions.find((t) => t.id === invoiceId);
	if (!transaction) {
		throw new HTTPException(404, { message: "Invoice not found" });
	}

	const eligibility = computeSelfRefundEligibility({
		organization: personalOrg,
		role,
		transactions,
		transaction,
	});
	if (!eligibility.eligible) {
		throw new HTTPException(400, {
			message: `This payment is not eligible for a self-service refund: ${eligibility.reason}`,
		});
	}

	const { stripeRefundId } = await executeSelfRefund({
		organization: personalOrg,
		transaction,
		userId: user.id,
		reason,
		comments,
	});

	return c.json({
		status: "refund_processing" as const,
		stripeRefundId,
	});
});

// Download a PDF invoice for a single DevPass billing event. Billing details
// mirror the invoice originally emailed at purchase time (see stripe.ts).
const downloadInvoice = createRoute({
	method: "get",
	path: "/invoices/{invoiceId}/pdf",
	request: {
		params: z.object({
			invoiceId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/pdf": {
					schema: z.any().openapi({ type: "string", format: "binary" }),
				},
			},
			description: "PDF invoice for the specified DevPass billing event",
		},
	},
});

devPlans.openapi(downloadInvoice, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { invoiceId } = c.req.param();

	const personalOrg = await findPersonalOrg(user.id);
	if (!personalOrg) {
		throw new HTTPException(404, { message: "Invoice not found" });
	}

	const transaction = await db.query.transaction.findFirst({
		where: {
			id: { eq: invoiceId },
			organizationId: { eq: personalOrg.id },
		},
	});
	if (!transaction || !isInvoiceableTransaction(transaction)) {
		throw new HTTPException(404, { message: "Invoice not found" });
	}

	const billingDetails = await resolveDevPassBillingDetails(personalOrg);

	const originalTransaction =
		isRefundTransaction(transaction.type) && transaction.relatedTransactionId
			? await db.query.transaction.findFirst({
					where: {
						id: { eq: transaction.relatedTransactionId },
						organizationId: { eq: personalOrg.id },
					},
				})
			: null;

	const pdf = await generateInvoicePDF(
		buildInvoiceDataForTransaction(
			transaction,
			{
				id: personalOrg.id,
				name: personalOrg.name,
				...billingDetails,
			},
			originalTransaction,
		),
	);

	const prefix = isRefundTransaction(transaction.type)
		? "credit-note"
		: "invoice";
	c.header("Content-Type", "application/pdf");
	c.header(
		"Content-Disposition",
		`attachment; filename="${prefix}-${transaction.id}.pdf"`,
	);
	return c.body(new Uint8Array(pdf));
});

// Rotate the dev-plan API key — invalidates the current key and issues a new one
const rotateApiKey = createRoute({
	method: "post",
	path: "/rotate-api-key",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ apiKeyId: z.string() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKey: z.string(),
						apiKeyId: z.string(),
					}),
				},
			},
			description: "API key rotated successfully",
		},
	},
});

async function rotateDevPassApiKey(userId: string, apiKeyId: string) {
	const personalOrg = await findPersonalOrg(userId);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const project = await db.query.project.findFirst({
		where: {
			organizationId: {
				eq: personalOrg.id,
			},
		},
		orderBy: {
			createdAt: "asc",
		},
	});

	if (!project) {
		throw new HTTPException(404, {
			message: "Default project not found",
		});
	}

	const newToken = newDevPassToken();

	const newApiKeyId = await cdb.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT ${tables.project.id} FROM ${tables.project} WHERE ${tables.project.id} = ${project.id} FOR UPDATE`,
		);
		const activeRows = await tx.execute<{
			id: string;
			tokenMasked: string | null;
		}>(selectActiveDevPassKey(project.id));
		const activeKey = activeRows.rows[0];
		if (activeKey?.id !== apiKeyId) {
			throw new HTTPException(409, {
				message: "The API key was already rotated. Try again.",
			});
		}

		// Revoke every active developer key, so rolling also collapses keys left
		// over from before DevPass was limited to one.
		await tx
			.update(tables.apiKey)
			.set({ status: "deleted" })
			.where(activeDevPassKeyFilter(project.id));

		const [newApiKey] = await tx
			.insert(tables.apiKey)
			.values({
				...hashApiKeyForStorage(newToken),
				projectId: project.id,
				description: "Dev Plan API Key",
				createdBy: userId,
			})
			.returning({ id: tables.apiKey.id });

		return newApiKey.id;
	});

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId,
		action: "dev_plan.rotate_api_key",
		resourceType: "api_key",
		resourceId: project.id,
	});

	return { token: newToken, apiKeyId: newApiKeyId };
}

devPlans.openapi(rotateApiKey, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}
	const { token, apiKeyId } = await rotateDevPassApiKey(
		user.id,
		c.req.valid("json").apiKeyId,
	);

	return c.json({ apiKey: token, apiKeyId });
});

// Roll the dev-plan API key for a coding CLI's browser login. The response
// carries a one-time code, not the key; the CLI redeems it at
// /public/cli-auth/token.
const rotateApiKeyCliCode = createRoute({
	method: "post",
	path: "/rotate-api-key/cli-code",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeyId: z.string(),
						codeChallenge: z.string().regex(CLI_CODE_CHALLENGE_PATTERN),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeyId: z.string(),
						code: z.string(),
					}),
				},
			},
			description: "API key rotated; redeem the code from the CLI.",
		},
	},
});

devPlans.openapi(rotateApiKeyCliCode, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}
	const body = c.req.valid("json");
	const { token, apiKeyId } = await rotateDevPassApiKey(user.id, body.apiKeyId);
	const code = await issueCliAuthCode({
		token,
		codeChallenge: body.codeChallenge,
		expiresAt: null,
	});

	return c.json({ apiKeyId, code });
});

const removableDevPlanSubscriptionStatuses =
	new Set<Stripe.Subscription.Status>([
		"canceled",
		"incomplete",
		"incomplete_expired",
		"paused",
		"unpaid",
	]);

function canRemoveDevPlanPaymentMethod(
	subscription: Stripe.Subscription | null,
): boolean {
	return (
		!subscription ||
		subscription.cancel_at_period_end ||
		removableDevPlanSubscriptionStatuses.has(subscription.status)
	);
}

async function listDevPlanCards(
	stripe: Stripe,
	stripeCustomerId: string,
): Promise<Stripe.PaymentMethod[]> {
	const paymentMethods: Stripe.PaymentMethod[] = [];
	let startingAfter: string | undefined;

	while (true) {
		const page = await stripe.paymentMethods.list({
			customer: stripeCustomerId,
			type: "card",
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {}),
		});
		paymentMethods.push(...page.data);

		if (!page.has_more || page.data.length === 0) {
			return paymentMethods;
		}
		startingAfter = page.data[page.data.length - 1]?.id;
	}
}

async function getDevPlanCardState(personalOrg: {
	stripeCustomerId: string | null;
	devPlanStripeSubscriptionId: string | null;
}) {
	const stripe = getStripe();
	const subscription = personalOrg.devPlanStripeSubscriptionId
		? await stripe.subscriptions.retrieve(
				personalOrg.devPlanStripeSubscriptionId,
				{ expand: ["default_payment_method"] },
			)
		: null;
	const stripeCustomerId =
		personalOrg.stripeCustomerId ?? getStripeId(subscription?.customer);
	const paymentMethods = new Map<string, Stripe.PaymentMethod>();
	const subscriptionPaymentMethod = subscription?.default_payment_method;

	if (typeof subscriptionPaymentMethod === "string") {
		const paymentMethod = await stripe.paymentMethods.retrieve(
			subscriptionPaymentMethod,
		);
		paymentMethods.set(paymentMethod.id, paymentMethod);
	} else if (subscriptionPaymentMethod) {
		paymentMethods.set(subscriptionPaymentMethod.id, subscriptionPaymentMethod);
	}

	if (stripeCustomerId) {
		for (const paymentMethod of await listDevPlanCards(
			stripe,
			stripeCustomerId,
		)) {
			paymentMethods.set(paymentMethod.id, paymentMethod);
		}
	}

	return {
		stripe,
		subscription,
		stripeCustomerId,
		paymentMethods: [...paymentMethods.values()],
	};
}

// Get the card currently backing the DevPass subscription or retained on its
// Stripe customer after an inactive setup.
const getPaymentMethod = createRoute({
	method: "get",
	path: "/payment-method",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						card: z
							.object({
								brand: z.string(),
								last4: z.string(),
								expiryMonth: z.number(),
								expiryYear: z.number(),
							})
							.nullable(),
						canRemove: z.boolean(),
					}),
				},
			},
			description: "Current DevPass payment method retrieved",
		},
	},
});

devPlans.openapi(getPaymentMethod, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		return c.json({ card: null, canRemove: false });
	}

	const state = await getDevPlanCardState(personalOrg);
	const defaultPaymentMethodId = getStripeId(
		state.subscription?.default_payment_method,
	);
	const paymentMethod =
		state.paymentMethods.find(
			(candidate) => candidate.id === defaultPaymentMethodId,
		) ?? state.paymentMethods[0];

	if (!paymentMethod?.card) {
		return c.json({ card: null, canRemove: false });
	}

	return c.json({
		card: {
			brand: paymentMethod.card.brand,
			last4: paymentMethod.card.last4,
			expiryMonth: paymentMethod.card.exp_month,
			expiryYear: paymentMethod.card.exp_year,
		},
		canRemove: canRemoveDevPlanPaymentMethod(state.subscription),
	});
});

const getOutstandingInvoice = createRoute({
	method: "get",
	path: "/outstanding-invoice",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						invoice: z.object({ url: z.string().nullable() }).nullable(),
					}),
				},
			},
			description: "Outstanding DevPass renewal invoice",
		},
	},
});

devPlans.openapi(getOutstandingInvoice, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const personalOrg = await findPersonalOrg(user.id);
	if (!personalOrg?.devPlanStripeSubscriptionId) {
		return c.json({ invoice: null });
	}

	const stripe = getStripe();
	const subscription = await stripe.subscriptions.retrieve(
		personalOrg.devPlanStripeSubscriptionId,
	);
	if (!["active", "past_due", "unpaid"].includes(subscription.status)) {
		return c.json({ invoice: null });
	}
	let startingAfter: string | undefined;
	while (true) {
		const page = await stripe.invoices.list({
			subscription: subscription.id,
			status: "open",
			limit: 100,
			...(startingAfter ? { starting_after: startingAfter } : {}),
		});
		for (const invoice of page.data) {
			if (
				invoice.status !== "open" ||
				!invoice.attempted ||
				invoice.amount_remaining <= 0 ||
				invoice.billing_reason !== "subscription_cycle"
			) {
				continue;
			}
			const { paymentIntent } = await getSubscriptionPaymentConfirmation({
				...subscription,
				latest_invoice: invoice,
			});
			if (
				paymentIntent?.status === "processing" ||
				paymentIntent?.status === "succeeded"
			) {
				continue;
			}
			return c.json({ invoice: { url: invoice.hosted_invoice_url ?? null } });
		}
		if (!page.has_more || page.data.length === 0) {
			return c.json({ invoice: null });
		}
		startingAfter = page.data[page.data.length - 1]?.id;
	}
});

const removePaymentMethod = createRoute({
	method: "delete",
	path: "/payment-method",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "DevPass payment method removed successfully",
		},
		409: {
			description: "The active subscription must be cancelled first",
		},
	},
});

devPlans.openapi(removePaymentMethod, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const personalOrg = await findPersonalOrg(user.id);
	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	const state = await getDevPlanCardState(personalOrg);
	if (!canRemoveDevPlanPaymentMethod(state.subscription)) {
		throw new HTTPException(409, {
			message: "Cancel your subscription before removing its payment method.",
		});
	}

	await rememberDevPlanCardFingerprints(personalOrg.id, [
		personalOrg.devPlanCardFingerprint,
		...state.paymentMethods.map(
			(paymentMethod) => paymentMethod.card?.fingerprint,
		),
	]);

	if (state.subscription) {
		await state.stripe.subscriptions.update(state.subscription.id, {
			default_payment_method: "",
		});
	}
	if (state.stripeCustomerId) {
		await state.stripe.customers.update(state.stripeCustomerId, {
			invoice_settings: { default_payment_method: "" },
		});
	}
	for (const paymentMethod of state.paymentMethods) {
		if (
			!state.stripeCustomerId ||
			getStripeId(paymentMethod.customer) === state.stripeCustomerId
		) {
			try {
				await state.stripe.paymentMethods.detach(paymentMethod.id);
			} catch (err) {
				logger.warn(`Failed to detach dev plan card ${paymentMethod.id}`, {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	const removedPaymentMethodIds = state.paymentMethods.map(
		(paymentMethod) => paymentMethod.id,
	);
	await db.transaction(async (tx) => {
		await tx
			.update(tables.organization)
			.set({ autoTopUpEnabled: false })
			.where(eq(tables.organization.id, personalOrg.id));
		if (removedPaymentMethodIds.length > 0) {
			await tx
				.delete(tables.paymentMethod)
				.where(
					and(
						eq(tables.paymentMethod.organizationId, personalOrg.id),
						inArray(
							tables.paymentMethod.stripePaymentMethodId,
							removedPaymentMethodIds,
						),
					),
				);
		}
	});

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "dev_plan.remove_payment_method",
		resourceType: "dev_plan",
		resourceId: personalOrg.devPlanStripeSubscriptionId ?? undefined,
		metadata: {
			removedPaymentMethodCount: state.paymentMethods.length,
			autoTopUpDisabled: personalOrg.autoTopUpEnabled,
		},
	});

	return c.json({ success: true });
});

// The Stripe customer the DevPass subscription renews against: the org's
// customer, or an older duplicate customer of the org for some subscriptions.
// A new card must be attached to this customer to become the subscription's
// default.
async function resolveDevPassBillingCustomerId(
	personalOrg: { id: string; devPlanStripeSubscriptionId: string | null },
	stripeCustomerId: string,
): Promise<string> {
	if (!personalOrg.devPlanStripeSubscriptionId) {
		return stripeCustomerId;
	}
	try {
		const subscription = await getStripe().subscriptions.retrieve(
			personalOrg.devPlanStripeSubscriptionId,
		);
		return getStripeId(subscription.customer) ?? stripeCustomerId;
	} catch (err) {
		logger.warn("Could not read DevPass subscription customer", {
			organizationId: personalOrg.id,
			error: err instanceof Error ? err.message : String(err),
		});
		return stripeCustomerId;
	}
}

// Create a SetupIntent to collect a new card for the DevPass subscription. The
// card is confirmed client-side via Stripe Elements, then attached to the
// subscription through /dev-plans/update-payment-method.
const createSetupIntent = createRoute({
	method: "post",
	path: "/create-setup-intent",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						clientSecret: z.string(),
					}),
				},
			},
			description: "SetupIntent created successfully",
		},
	},
});

devPlans.openapi(createSetupIntent, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const stripeCustomerId = await resolveDevPassBillingCustomerId(
		personalOrg,
		await ensureStripeCustomer(personalOrg.id),
	);

	const setupIntent = await getStripe().setupIntents.create({
		customer: stripeCustomerId,
		payment_method_types: ["card"],
		usage: "off_session",
		...(await forcedDevPlanThreeDSecureOptions()),
		metadata: {
			organizationId: personalOrg.id,
			subscriptionType: "dev_plan_update",
		},
	});

	if (!setupIntent.client_secret) {
		throw new HTTPException(500, {
			message: "Failed to create setup intent",
		});
	}

	return c.json({
		clientSecret: setupIntent.client_secret,
	});
});

// Attach a newly confirmed card as the DevPass subscription's payment method.
// Rejects with 409 if the card is already used by another DevPass account, to
// preserve the one-card-per-account guarantee enforced at signup.
const updatePaymentMethod = createRoute({
	method: "post",
	path: "/update-payment-method",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						paymentMethodId: z.string().min(1),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						renewalPayment: renewalPaymentResultSchema,
					}),
				},
			},
			description: "Payment method updated successfully",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.literal("duplicate_card"),
						message: z.string(),
					}),
				},
			},
			description: "Card already in use by another DevPass account",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						error: z.literal("invalid_payment_method"),
						message: z.string(),
					}),
				},
			},
			description: "Payment method is not a card with a fingerprint",
		},
	},
});

devPlans.openapi(updatePaymentMethod, async (c) => {
	const user = c.get("user");
	const { paymentMethodId } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.devPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active dev plan subscription found",
		});
	}

	const stripeCustomerId = await resolveDevPassBillingCustomerId(
		personalOrg,
		await ensureStripeCustomer(personalOrg.id),
	);

	const paymentMethod =
		await getStripe().paymentMethods.retrieve(paymentMethodId);

	// Only card payment methods carry the fingerprint we rely on to enforce the
	// one-card-per-account rule. Reject anything else up front so we never store
	// a null fingerprint or point the subscription at an unverifiable method.
	const fingerprint =
		paymentMethod.type === "card"
			? (paymentMethod.card?.fingerprint ?? null)
			: null;

	if (!fingerprint) {
		return c.json(
			{
				error: "invalid_payment_method" as const,
				message: "Payment method must be a card with a fingerprint.",
			},
			400,
		);
	}

	// Enforce one card per DevPass account: reject a card already linked to a
	// different org and detach it so it isn't silently left on this customer.
	// Skipped in local development so the same Stripe test card can be reused.
	if (isDevPlanCardDedupeEnforced()) {
		const conflictingOrg = await claimDevPlanCardFingerprint(
			personalOrg.id,
			fingerprint,
		);
		if (conflictingOrg) {
			try {
				await getStripe().paymentMethods.detach(paymentMethodId);
			} catch (err) {
				logger.warn(
					`Failed to detach duplicate dev plan card ${paymentMethodId}`,
					{ error: err instanceof Error ? err.message : String(err) },
				);
			}
			return c.json(
				{
					error: "duplicate_card" as const,
					message:
						"This card is already associated with another DevPass account. Please use a different payment method.",
				},
				409,
			);
		}
	}

	// confirmCardSetup already attaches the card to the customer; attach again
	// defensively in case it isn't, ignoring the already-attached error.
	try {
		await getStripe().paymentMethods.attach(paymentMethodId, {
			customer: stripeCustomerId,
		});
	} catch (err) {
		logger.warn(
			`Attach dev plan card ${paymentMethodId} (likely already attached)`,
			{
				error: err instanceof Error ? err.message : String(err),
			},
		);
	}

	await getStripe().customers.update(stripeCustomerId, {
		invoice_settings: { default_payment_method: paymentMethodId },
	});

	const subscription = await getStripe().subscriptions.update(
		personalOrg.devPlanStripeSubscriptionId,
		{ default_payment_method: paymentMethodId },
	);

	await db
		.update(tables.organization)
		.set({ devPlanCardFingerprint: fingerprint })
		.where(eq(tables.organization.id, personalOrg.id));
	await rememberDevPlanCardFingerprint(personalOrg.id, fingerprint);

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "dev_plan.update_payment_method",
		resourceType: "dev_plan",
		resourceId: personalOrg.devPlanStripeSubscriptionId,
		metadata: {
			cardLast4:
				paymentMethod.type === "card" ? paymentMethod.card?.last4 : undefined,
		},
	});

	return c.json(
		{
			success: true,
			renewalPayment: await retryDevPlanRenewal(subscription, paymentMethodId),
		},
		200,
	);
});

interface DevPassChargeTarget {
	customerId: string;
	paymentMethodId: string;
	isInternational: boolean;
	// India-issued: RBI rules require an e-mandate for off-session card
	// payments, which a DevPass card does not carry, so Stripe refuses them.
	needsCardholder: boolean;
}

/**
 * Charges a DevPass card for a purchase the member just confirmed in the
 * dashboard. It runs off-session first, so the card's earlier authentication
 * lets Stripe skip a challenge. When the card needs its holder anyway (an
 * India-issued card, or a bank that asks for authentication), it runs
 * on-session instead: Stripe then returns `requires_action`, and the
 * dashboard completes the challenge with Stripe.js.
 */
async function createDevPassCharge(
	params: Omit<
		Stripe.PaymentIntentCreateParams,
		"confirm" | "off_session" | "payment_method_types"
	>,
	idempotencyKey: string,
	needsCardholder: boolean,
): Promise<Stripe.PaymentIntent> {
	const create = async (onSession: boolean) =>
		await getStripe().paymentIntents.create(
			{
				...params,
				confirm: true,
				...(onSession
					? { payment_method_types: ["card"] }
					: { off_session: true }),
				// Lets the failure webhook tell a probe that goes on-session next
				// from a charge that really failed.
				metadata: {
					...params.metadata,
					chargeMode: onSession
						? DEVPASS_CHARGE_MODE.onSession
						: DEVPASS_CHARGE_MODE.offSession,
				},
			},
			{
				idempotencyKey: onSession
					? `${idempotencyKey}:on-session`
					: idempotencyKey,
			},
		);
	// The mode an attempt took is kept for as long as Stripe keeps its keys, so
	// a retry of the same purchase reaches the same Stripe request even if the
	// default card changed meanwhile (Stripe then refuses the changed details
	// instead of charging twice under the other key).
	// The first request of a purchase claims its mode atomically; concurrent
	// and later requests use the claimed one.
	const modeKey = `devpass_charge_mode:${idempotencyKey}`;
	const wanted = needsCardholder ? "on" : "off";
	let mode: string = wanted;
	try {
		const claimed = await redisClient.set(
			modeKey,
			wanted,
			"EX",
			DEVPASS_CHARGE_MODE_TTL_SECONDS,
			"NX",
		);
		if (claimed !== "OK") {
			mode = (await redisClient.get(modeKey)) ?? wanted;
		}
	} catch {
		// Without Redis a retry decides from the current card again.
	}
	if (mode === "on") {
		return await create(true);
	}
	try {
		return await create(false);
	} catch (err) {
		if ((err as { code?: string })?.code !== "authentication_required") {
			throw err;
		}
		// Every request of this purchase gets the same answer for the
		// off-session key, so they all move on-session together.
		try {
			await redisClient.set(
				modeKey,
				"on",
				"EX",
				DEVPASS_CHARGE_MODE_TTL_SECONDS,
			);
		} catch {
			// The off-session key replays the same refusal on a retry anyway.
		}
		return await create(true);
	}
}

// An off-session attempt that needed the cardholder: the purchase went on to
// an on-session intent, so this one is no outcome of its own.
function isDevPassProbe(intent: Stripe.PaymentIntent): boolean {
	return (
		intent.metadata?.chargeMode === DEVPASS_CHARGE_MODE.offSession &&
		intent.status === "requires_payment_method" &&
		intent.last_payment_error?.code === "authentication_required"
	);
}

// Resolves the card for off-session DevPass charges and the Stripe customer
// that owns it: the subscription's default first, then the org customer's
// default. A subscription can live on an older duplicate customer of the org,
// and Stripe rejects a card charged under any customer but its own, so the
// charge goes to the customer the subscription already renews against.
// DevPass subscriptions are card-only, so this is always a card.
async function resolveDevPassChargeTarget(
	personalOrg: { id: string; devPlanStripeSubscriptionId: string | null },
	stripeCustomerId: string,
): Promise<DevPassChargeTarget> {
	const stripe = getStripe();
	const toTarget = async (
		candidate: string | Stripe.PaymentMethod | null | undefined,
		allowedCustomerId: string,
	): Promise<DevPassChargeTarget | null> => {
		if (!candidate) {
			return null;
		}
		const paymentMethod =
			typeof candidate === "string"
				? await stripe.paymentMethods.retrieve(candidate)
				: candidate;
		const paymentMethodId = paymentMethod.id ?? getStripeId(candidate);
		if (!paymentMethodId) {
			return null;
		}
		const ownerId = getStripeId(paymentMethod.customer);
		if (ownerId !== allowedCustomerId) {
			return null;
		}
		if (ownerId !== stripeCustomerId) {
			logger.warn("DevPass card belongs to another Stripe customer", {
				organizationId: personalOrg.id,
				paymentMethodId,
			});
		}
		const country = paymentMethod.card?.country;
		return {
			customerId: ownerId,
			paymentMethodId,
			isInternational: Boolean(country) && country !== "US",
			needsCardholder: country === "IN",
		};
	};

	if (personalOrg.devPlanStripeSubscriptionId) {
		let subscription: Stripe.Subscription | null = null;
		try {
			subscription = await stripe.subscriptions.retrieve(
				personalOrg.devPlanStripeSubscriptionId,
				{ expand: ["default_payment_method"] },
			);
		} catch (err) {
			logger.warn("Could not read subscription payment method", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		const subscriptionCustomerId = getStripeId(subscription?.customer);
		const target = subscriptionCustomerId
			? await toTarget(
					subscription?.default_payment_method,
					subscriptionCustomerId,
				)
			: null;
		if (target) {
			return target;
		}
	}

	const customer = await stripe.customers.retrieve(stripeCustomerId, {
		expand: ["invoice_settings.default_payment_method"],
	});
	const target = customer.deleted
		? null
		: await toTarget(
				customer.invoice_settings?.default_payment_method,
				stripeCustomerId,
			);
	if (!target) {
		throw new HTTPException(400, {
			message:
				"No saved payment method found. Update your payment method on the billing page and try again.",
		});
	}
	return target;
}

// Finds the PaymentIntent a Reset Pass purchase attempt created under any of
// the given customers, if any. Listing is strongly consistent (unlike search);
// every page is read so an old attempt is still found.
async function findResetPassPaymentIntent(
	customerIds: string[],
	organizationId: string,
	purchaseId: string,
): Promise<Stripe.PaymentIntent | null> {
	// One attempt can leave two intents (an off-session one that needed the
	// cardholder, then the on-session one). The first is skipped, and the most
	// advanced of the rest wins.
	const order = ["succeeded", "processing", "requires_action"];
	const rank = (intent: Stripe.PaymentIntent) => {
		const index = order.indexOf(intent.status);
		return index === -1 ? order.length : index;
	};
	let best: Stripe.PaymentIntent | null = null;
	for (const customerId of new Set(customerIds)) {
		let startingAfter: string | undefined;
		for (;;) {
			const page = await getStripe().paymentIntents.list({
				customer: customerId,
				limit: 100,
				...(startingAfter && { starting_after: startingAfter }),
			});
			for (const intent of page.data) {
				if (
					intent.metadata?.kind === "dev_plan_reset_pass" &&
					intent.metadata.organizationId === organizationId &&
					intent.metadata.purchaseId === purchaseId &&
					!isDevPassProbe(intent) &&
					(!best || rank(intent) < rank(best))
				) {
					best = intent;
				}
			}
			if (best?.status === "succeeded") {
				return best;
			}
			const last = page.data.at(-1);
			if (!page.has_more || !last) {
				break;
			}
			startingAfter = last.id;
		}
	}
	return best;
}

// The customers a Reset Pass can be charged under (resolveDevPassChargeTarget):
// the org's own and the one its DevPass subscription renews against.
async function resetPassCustomerIds(personalOrg: {
	id: string;
	stripeCustomerId: string | null;
	devPlanStripeSubscriptionId: string | null;
}): Promise<string[]> {
	const customerIds = personalOrg.stripeCustomerId
		? [personalOrg.stripeCustomerId]
		: [];
	if (personalOrg.devPlanStripeSubscriptionId) {
		try {
			const subscription = await getStripe().subscriptions.retrieve(
				personalOrg.devPlanStripeSubscriptionId,
			);
			const subscriptionCustomerId = getStripeId(subscription.customer);
			if (subscriptionCustomerId) {
				customerIds.push(subscriptionCustomerId);
			}
		} catch (err) {
			// The charge then falls back to the org customer too; an attempt
			// left on another customer fails Stripe's key check instead.
			logger.warn("Could not read subscription customer for Reset Pass", {
				organizationId: personalOrg.id,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return [...new Set(customerIds)];
}

// Stripe forgets idempotency keys after 24 hours. An attempt older than this
// that left no PaymentIntent is never re-sent: Stripe could still reconcile
// the original, and a request with the expired key would charge again.
const RESET_PASS_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const RESET_PASS_ATTEMPT_TTL_SECONDS = 30 * 24 * 60 * 60;
const RESET_PASS_ATTEMPT_EXPIRED_MESSAGE =
	"This purchase attempt is more than a day old and no charge was found for it, so it can't be retried safely. Start a new purchase; if you were charged for this one, contact support.";

function resetPassAttemptKey(organizationId: string, purchaseId: string) {
	return `dev-plan-reset-pass:attempt:${organizationId}:${purchaseId}`;
}

// When the server first saw a purchase attempt.
async function resetPassAttemptStartedAt(
	organizationId: string,
	purchaseId: string,
): Promise<number> {
	const now = Date.now();
	const key = resetPassAttemptKey(organizationId, purchaseId);
	try {
		await redisClient.set(
			key,
			String(now),
			"EX",
			RESET_PASS_ATTEMPT_TTL_SECONDS,
			"NX",
		);
		const startedAt = Number(await redisClient.get(key));
		return Number.isFinite(startedAt) && startedAt > 0 ? startedAt : now;
	} catch (err) {
		// Without Redis the attempt counts as new; Stripe's own key window
		// still covers retries within 24 hours.
		logger.warn("Could not read Reset Pass attempt start", {
			organizationId,
			error: err instanceof Error ? err.message : String(err),
		});
		return now;
	}
}

async function chargeResetPass(
	personalOrg: NonNullable<Awaited<ReturnType<typeof findPersonalOrg>>>,
	user: { id: string; email: string },
	purchaseId: string,
	lookupCustomerIds: string[],
): Promise<Stripe.PaymentIntent> {
	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "An active dev plan is required to buy a Reset Pass.",
		});
	}

	// A pass lifts the weekly premium cap, but the unlocked spend still draws
	// from the monthly credit pool — selling one against a nearly exhausted
	// pool would only confuse buyers, so the purchase waits for the renewal.
	// (At 100% the dashboard replaces the pass card with an upgrade/PAYG
	// promo; this gate is the server-side backstop for that state too.)
	if (
		getDevPlanCycleUsageFraction(
			personalOrg.devPlanCreditsUsed,
			personalOrg.devPlanCreditsLimit,
		) > DEV_PLAN_RESET_PASS_PURCHASE_MAX_CYCLE_USAGE
	) {
		throw new HTTPException(400, {
			message:
				"You've used more than 95% of this cycle's credit allowance, so a Reset Pass would give you almost nothing to use right now. You can buy one again when your credits renew.",
		});
	}

	const tier = personalOrg.devPlan;
	const price = DEV_PLAN_RESET_PASS_PRICES[tier];
	const stripeCustomerId = await ensureStripeCustomer(personalOrg.id);
	const { customerId, paymentMethodId, needsCardholder } =
		await resolveDevPassChargeTarget(personalOrg, stripeCustomerId);

	// `kind` (not `baseAmount`) in the metadata keeps this PaymentIntent out
	// of handlePaymentIntentSucceeded's credit top-up path and routes it to
	// the Reset Pass fulfilment recovery branch instead.
	try {
		return await createDevPassCharge(
			{
				amount: Math.round(price * 100),
				currency: "usd",
				customer: customerId,
				payment_method: paymentMethodId,
				description: `DevPass Reset Pass (${tier.toUpperCase()})`,
				metadata: {
					organizationId: personalOrg.id,
					kind: "dev_plan_reset_pass",
					devPlan: tier,
					purchaseId,
					userEmail: user.email,
					userId: user.id,
				},
			},
			`dev-plan-reset-pass:${personalOrg.id}:${purchaseId}`,
			needsCardholder,
		);
	} catch (err) {
		// Stripe raises StripeCardError when the saved card can't be charged
		// (declined, expired, insufficient funds, 3DS required off-session) —
		// an expected user-facing outcome surfaced as 402, mirroring the
		// tier-change handler.
		const stripeErr = err as {
			type?: string;
			code?: string;
			statusCode?: number;
		};
		const cardErrorMessage = getStripeCardErrorMessage(err);
		if (cardErrorMessage || stripeErr?.code === "card_declined") {
			logger.warn("Reset Pass charge declined", { code: stripeErr.code });
			throw new HTTPException(402, {
				message: `${cardErrorMessage ?? "Your card was declined."} Update your payment method on the billing page and try again.`,
			});
		}
		// A parameter mismatch means an earlier request with this key already
		// completed with other details (the plan changed since), and Stripe
		// replays a 5xx to every retry of the key. Either way, report what
		// that attempt left behind. Without a PaymentIntent the outcome stays
		// unconfirmed, since Stripe can still create it during reconciliation.
		// Anything else (configuration, outage, programming errors) is
		// rethrown to the global error handler.
		const idempotencyMismatch =
			stripeErr?.type === "StripeIdempotencyError" ||
			stripeErr?.code === "idempotency_error";
		const stripeServerError = (stripeErr?.statusCode ?? 0) >= 500;
		// Stripe refused the request itself (a card it can't charge this way,
		// a detached card): no money moved, and the member can act on it.
		if (
			!idempotencyMismatch &&
			stripeErr?.type === "StripeInvalidRequestError" &&
			stripeErr.statusCode === 400
		) {
			logger.error(
				"Reset Pass charge refused by Stripe",
				err instanceof Error ? err : new Error(String(err)),
				{ organizationId: personalOrg.id, code: stripeErr.code },
			);
			throw new HTTPException(402, {
				message:
					"Your card can't be charged for this pass. Update your payment method on the billing page and try again.",
			});
		}
		if (!idempotencyMismatch && !stripeServerError) {
			throw err;
		}
		const original = await findResetPassPaymentIntent(
			[customerId, stripeCustomerId, ...lookupCustomerIds],
			personalOrg.id,
			purchaseId,
		);
		if (original) {
			return original;
		}
		logger.warn("Reset Pass attempt left no payment intent", {
			idempotencyMismatch,
			statusCode: stripeErr?.statusCode,
		});
		throw new HTTPException(409, {
			message:
				"We couldn't confirm this purchase yet. Retry in a few minutes; you won't be charged twice.",
		});
	}
}

// Buy a Reset Pass — charges the saved payment method directly (the dashboard
// shows a confirmation dialog first), so there is no Stripe Checkout redirect.
// The charge and the fulfilment are synchronous: on success one pass is added
// to the tier-bound inventory for the org's current tier.
const purchaseResetPass = createRoute({
	method: "post",
	path: "/reset-pass/purchase",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// Client-generated purchase attempt id. It is the Stripe
						// idempotency key and is stamped on the PaymentIntent, so a
						// retry reports the original charge instead of creating another.
						purchaseId: z.string().min(8).max(64),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.union([
						z.object({
							success: z.literal(true),
							status: z.literal("succeeded"),
							// Purchased passes now redeemable on the current tier.
							devPlanResetPasses: z.number(),
							amount: z.number(),
						}),
						// The bank wants the cardholder to authenticate: confirm with
						// Stripe.js, then repeat the request with the same purchaseId
						// to collect the pass.
						z.object({
							success: z.literal(false),
							status: z.literal("requires_action"),
							clientSecret: z.string(),
							amount: z.number(),
						}),
					]),
				},
			},
			description: "Reset Pass purchased successfully",
		},
	},
});

devPlans.openapi(purchaseResetPass, async (c) => {
	const user = c.get("user");
	const { purchaseId } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	if (!user.emailVerified) {
		throw new HTTPException(403, {
			message: "Email verification required",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	// A retry of an attempt that already reached Stripe reports that attempt's
	// outcome, even if the plan or usage changed since; the gates and charge
	// parameters in chargeResetPass apply only to a new charge.
	const lookupCustomerIds = await resetPassCustomerIds(personalOrg);
	let paymentIntent = await findResetPassPaymentIntent(
		lookupCustomerIds,
		personalOrg.id,
		purchaseId,
	);
	if (!paymentIntent) {
		const startedAt = await resetPassAttemptStartedAt(
			personalOrg.id,
			purchaseId,
		);
		if (Date.now() - startedAt >= RESET_PASS_RETRY_WINDOW_MS) {
			logger.warn("Refused to retry an expired Reset Pass attempt", {
				organizationId: personalOrg.id,
			});
			throw new HTTPException(409, {
				message: RESET_PASS_ATTEMPT_EXPIRED_MESSAGE,
			});
		}
		paymentIntent = await chargeResetPass(
			personalOrg,
			user,
			purchaseId,
			lookupCustomerIds,
		);
	}

	if (paymentIntent.status === "processing") {
		throw new HTTPException(409, {
			message:
				"Your payment is still processing. Check again in a moment; you won't be charged twice.",
		});
	}

	if (
		paymentIntent.status === "requires_action" &&
		paymentIntent.client_secret
	) {
		return c.json({
			success: false as const,
			status: "requires_action" as const,
			clientSecret: paymentIntent.client_secret,
			amount: new Decimal(paymentIntent.amount).div(100).toNumber(),
		});
	}

	if (paymentIntent.status !== "succeeded") {
		throw new HTTPException(402, {
			message:
				"The payment could not be completed. Update your payment method on the billing page and try again.",
		});
	}

	// Fulfilment is shared with the `payment_intent.succeeded` webhook, which
	// re-runs it as the recovery path if this request dies right here — the
	// charge can never be lost, and the dedup inside makes reruns no-ops.
	await fulfillResetPassPurchase(paymentIntent);

	const updatedOrg = await db.query.organization.findFirst({
		where: { id: { eq: personalOrg.id } },
	});
	const amount = new Decimal(
		paymentIntent.amount_received || paymentIntent.amount,
	)
		.div(100)
		.toNumber();

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "dev_plan.reset_pass_purchase",
		resourceType: "dev_plan",
		resourceId: paymentIntent.id,
		metadata: {
			tier: paymentIntent.metadata.devPlan,
			price: amount,
		},
	});

	return c.json({
		success: true as const,
		status: "succeeded" as const,
		devPlanResetPasses:
			updatedOrg && updatedOrg.devPlan !== "none"
				? getPurchasedResetPasses(updatedOrg, updatedOrg.devPlan)
				: 0,
		amount,
	});
});

// Top up pay-as-you-go credits on the DevPass personal org — charges the
// saved payment method directly, like the Reset Pass purchase. Fulfilment
// (credits + transaction + invoice) happens in the payment_intent.succeeded
// webhook, the same path every other credit top-up uses; the dashboard's
// status poll picks up the new balance.
const topUpCredits = createRoute({
	method: "post",
	path: "/topup",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						amount: z
							.number()
							.min(
								CREDIT_TOP_UP_MIN_AMOUNT,
								`Minimum top-up amount is $${CREDIT_TOP_UP_MIN_AMOUNT}.`,
							)
							.max(
								CREDIT_TOP_UP_MAX_AMOUNT,
								`Maximum top-up amount is $${CREDIT_TOP_UP_MAX_AMOUNT}.`,
							),
						// Client-generated purchase attempt id, forwarded to Stripe as
						// the idempotency key so a resubmitted request (double-click,
						// network retry, lost response) reuses the same PaymentIntent
						// instead of charging twice. Required: every charge must be
						// idempotent, including raw API callers.
						purchaseId: z.string().min(8).max(64),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.union([
						z.object({
							success: z.literal(true),
							status: z.literal("succeeded"),
							// Total charged including fees.
							totalAmount: z.number(),
						}),
						// The bank wants the cardholder to authenticate (3DS, or an
						// India-issued card): confirm with Stripe.js, then the
						// payment_intent.succeeded webhook credits the balance.
						z.object({
							success: z.literal(false),
							status: z.literal("requires_action"),
							clientSecret: z.string(),
							totalAmount: z.number(),
						}),
					]),
				},
			},
			description: "Credits topped up, or authentication required",
		},
	},
});

devPlans.openapi(topUpCredits, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	if (!user.emailVerified) {
		throw new HTTPException(403, {
			message: "Email verification required",
		});
	}

	const { amount, purchaseId } = c.req.valid("json");

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "An active dev plan is required to top up credits.",
		});
	}

	await assertCreditPurchaseAllowed(personalOrg.id);
	await assertOrganizationNotHighRisk(personalOrg.id);

	// DevPass PAYG top-ups land in organization.credits like dashboard top-ups,
	// so they get the same tier-based velocity gate — before any Stripe
	// interaction, reserving the worst-case (international-fee) gross.
	const gateGrossUsd = devPassTopUpGateGrossUsd(amount);

	// Client retries reuse the same purchaseId, and the Stripe idempotency key
	// below collapses them into ONE PaymentIntent — so the gate and its
	// reservation must also run once per purchase, or every retry would
	// double-count the same attempt and can 429 legitimate resubmissions. The
	// NX marker makes the gate idempotent: it is "pending" while the gate runs
	// and "passed" once it reserved, and only a passed marker lets a retry skip
	// the gate (the original attempt's reservation still covers the amount).
	// A rejected attempt clears its marker, and on a later failure the marker
	// is cleared with the reservation, so a fresh retry re-gates. A short
	// pending TTL frees the purchaseId if this request dies mid-gate.
	const gateMarkerKey = devPassTopUpGateKey(personalOrg.id, purchaseId);
	let firstGateAttempt = true;
	try {
		firstGateAttempt =
			(await redisClient.set(
				gateMarkerKey,
				"pending",
				"EX",
				DEVPASS_GATE_PENDING_TTL_SECONDS,
				"NX",
			)) === "OK";
	} catch {
		// Redis unavailable: gate normally (the reservation path degrades to
		// DB-only inside the check anyway).
		firstGateAttempt = true;
	}
	if (firstGateAttempt) {
		try {
			await assertTopUpVelocityAllowed(personalOrg, gateGrossUsd, { user });
		} catch (err) {
			// Rejected, so nothing is reserved: a retry must gate again.
			await redisClient.del(gateMarkerKey).catch((error: unknown) => {
				logger.warn("Could not clear a DevPass top-up gate marker", {
					organizationId: personalOrg.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
			throw err;
		}
		// XX: never create a marker this request could not claim.
		await redisClient
			.set(
				gateMarkerKey,
				"passed",
				"EX",
				TOPUP_VELOCITY_RESERVATION_TTL_SECONDS,
				"XX",
			)
			.catch((error: unknown) => {
				// Duplicates then get a retryable 409 until the marker expires.
				logger.warn("Could not mark a DevPass top-up gate as passed", {
					organizationId: personalOrg.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	} else if ((await redisClient.get(gateMarkerKey)) !== "passed") {
		// A concurrent duplicate is still inside the gate (or was just
		// rejected): charging now would skip the gate it may fail.
		throw new HTTPException(409, {
			message:
				"This payment is still being processed. Retry in a moment with the same amount.",
		});
	}
	// Whoever clears the marker releases the reservation (this route or the
	// payment-failure webhook), so it is never released twice.
	const releaseGate = async () => {
		if (!firstGateAttempt) {
			return;
		}
		await releaseDevPassTopUpGate(personalOrg.id, purchaseId, amount);
	};

	// A failure before the charge means no money moved — free the reservation.
	let chargeTarget: DevPassChargeTarget;
	try {
		chargeTarget = await resolveDevPassChargeTarget(
			personalOrg,
			await ensureStripeCustomer(personalOrg.id),
		);
	} catch (err) {
		await releaseGate();
		throw err;
	}
	const { customerId, paymentMethodId, isInternational, needsCardholder } =
		chargeTarget;
	const feeBreakdown = calculateFees({ amount, isInternational });

	// `baseAmount` in the metadata routes this PaymentIntent through
	// handlePaymentIntentSucceeded's credit top-up path — the same
	// fulfilment (dedup, bonus, invoice, analytics) as dashboard top-ups.
	// The org-scoped idempotency key makes Stripe collapse resubmissions of
	// the same purchase attempt into one PaymentIntent; the webhook's
	// transaction dedup (keyed on the PaymentIntent id) then guarantees the
	// collapsed charge is only credited once.
	let paymentIntent: Stripe.PaymentIntent;
	try {
		paymentIntent = await createDevPassCharge(
			{
				amount: Math.round(feeBreakdown.totalAmount * 100),
				currency: "usd",
				customer: customerId,
				payment_method: paymentMethodId,
				description: `Credit purchase for ${amount} USD (including fees)`,
				metadata: {
					organizationId: personalOrg.id,
					baseAmount: amount.toString(),
					platformFee: feeBreakdown.platformFee.toString(),
					internationalFee: feeBreakdown.internationalFee.toString(),
					isInternational: isInternational.toString(),
					userEmail: user.email,
					userId: user.id,
					// Frees the velocity reservation if the cardholder fails the
					// bank's challenge (handlePaymentIntentFailed).
					purchaseId,
				},
			},
			`dev-plan-topup:${personalOrg.id}:${purchaseId}`,
			needsCardholder,
		);
	} catch (err) {
		// The charge did not go through — free the velocity reservation.
		await releaseGate();
		const stripeErr = err as {
			type?: string;
			code?: string;
			statusCode?: number;
		};
		const cardErrorMessage = getStripeCardErrorMessage(err);
		if (cardErrorMessage || stripeErr?.code === "card_declined") {
			logger.warn("DevPass credit top-up declined", { code: stripeErr.code });
			throw new HTTPException(402, {
				message: `${cardErrorMessage ?? "Your card was declined."} Update your payment method on the billing page and try again.`,
			});
		}
		// Reusing a purchaseId with different parameters (amount, card) is a
		// client bug, but Stripe's idempotency conflict must not surface as a
		// 500 — it is a definitive, retryable client outcome.
		if (
			stripeErr?.type === "StripeIdempotencyError" ||
			stripeErr?.code === "idempotency_error"
		) {
			throw new HTTPException(409, {
				message:
					"This purchase attempt was already submitted with different details. Start a new attempt and try again.",
			});
		}
		// Stripe refused the request itself (a card it can't charge this way,
		// a detached card): no money moved, and the member can act on it. A
		// 409 (the key is still in use) is no refusal, so it is not answered
		// as one.
		if (
			stripeErr?.type === "StripeInvalidRequestError" &&
			stripeErr.statusCode === 400
		) {
			logger.error(
				"DevPass credit top-up refused by Stripe",
				err instanceof Error ? err : new Error(String(err)),
				{ organizationId: personalOrg.id, code: stripeErr.code },
			);
			throw new HTTPException(402, {
				message:
					"Your card can't be charged for this top-up. Update your payment method on the billing page and try again.",
			});
		}
		throw err;
	}

	if (
		paymentIntent.status === "requires_action" &&
		paymentIntent.client_secret
	) {
		// The reservation stays: the charge can still succeed once the member
		// authenticates, and the webhook credits it then.
		return c.json({
			success: false as const,
			status: "requires_action" as const,
			clientSecret: paymentIntent.client_secret,
			totalAmount: feeBreakdown.totalAmount,
		});
	}

	if (paymentIntent.status !== "succeeded") {
		throw new HTTPException(402, {
			message:
				"The payment could not be completed. Update your payment method on the billing page and try again.",
		});
	}

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "payment.credit_topup",
		resourceType: "payment",
		resourceId: paymentIntent.id,
		metadata: {
			amount,
			paymentMethodId,
		},
	});

	return c.json({
		success: true as const,
		status: "succeeded" as const,
		totalAmount: feeBreakdown.totalAmount,
	});
});

// Redeem a Reset Pass: zero the weekly premium usage and clear the window so
// a fresh 7-day window starts with the next premium request (the same state a
// naturally expired week resolves to). Included (plan-granted) passes are
// consumed before purchased ones since they expire with the billing cycle.
const redeemResetPass = createRoute({
	method: "post",
	path: "/reset-pass/redeem",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						confirmHighCycleUsage: z.boolean().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						source: z.enum(["included", "purchased"]),
						devPlanResetPasses: z.number(),
						devPlanIncludedResetPassesRemaining: z.number(),
					}),
				},
			},
			description: "Reset Pass redeemed successfully",
		},
	},
});

devPlans.openapi(redeemResetPass, async (c) => {
	const user = c.get("user");
	const { confirmHighCycleUsage = false } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	if (!user.emailVerified) {
		throw new HTTPException(403, {
			message: "Email verification required",
		});
	}

	const personalOrg = await findPersonalOrg(user.id);

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (personalOrg.devPlan === "none") {
		throw new HTTPException(400, {
			message: "An active dev plan is required to redeem a Reset Pass.",
		});
	}

	const cycleUsage = getDevPlanCycleUsageFraction(
		personalOrg.devPlanCreditsUsed,
		personalOrg.devPlanCreditsLimit,
	);
	if (cycleUsage >= 1) {
		throw new HTTPException(400, {
			message:
				"Your monthly credit allowance is fully used, so a Reset Pass cannot unlock any remaining plan usage.",
		});
	}

	// A reset remains available late in the cycle, but the caller must affirm
	// that it understands the pass unlocks only the remaining monthly credits.
	if (
		cycleUsage > DEV_PLAN_RESET_PASS_REDEEM_MAX_CYCLE_USAGE &&
		!confirmHighCycleUsage
	) {
		throw new HTTPException(400, {
			message:
				"You've used more than 90% of this cycle's credit allowance. Confirm that you want to use a Reset Pass with the remaining monthly allowance.",
		});
	}

	const tier = personalOrg.devPlan;
	const weeklyLimit = getDevPlanPremiumWeeklyLimit(
		tier,
		personalOrg.devPlanCreditsLimit,
	);
	const remaining = getRemainingPremiumWeeklyAllowance(
		tier,
		personalOrg.devPlanCreditsLimit,
		personalOrg.devPlanPremiumCreditsUsed,
		personalOrg.devPlanPremiumWeekStart,
	);

	// Redeeming with an untouched allowance would burn the pass for nothing.
	// A partially-used allowance implies an active (unexpired) window, so the
	// stored week start is necessarily set — the null check narrows the type
	// for the compare-and-swap below.
	const observedPremiumWeekStart = personalOrg.devPlanPremiumWeekStart;
	if (remaining >= weeklyLimit || !observedPremiumWeekStart) {
		throw new HTTPException(400, {
			message:
				"Your weekly premium allowance is already at its full limit — nothing to reset.",
		});
	}

	const includedRemaining = getIncludedResetPassesRemaining(
		tier,
		personalOrg.devPlanIncludedResetPassesUsed,
	);
	const source: "included" | "purchased" | null =
		includedRemaining > 0
			? "included"
			: getPurchasedResetPasses(personalOrg, tier) > 0
				? "purchased"
				: null;

	if (!source) {
		throw new HTTPException(400, {
			message:
				"No Reset Passes available. Buy one to reset your premium allowance now.",
		});
	}

	// Purchased inventory is tier-bound, so the decrement targets the column
	// for the org's current tier.
	const purchasedColumn =
		tier === "lite"
			? tables.organization.devPlanResetPassesLite
			: tier === "pro"
				? tables.organization.devPlanResetPassesPro
				: tables.organization.devPlanResetPassesMax;
	const purchasedDecrement =
		tier === "lite"
			? {
					devPlanResetPassesLite: sql`${tables.organization.devPlanResetPassesLite} - 1`,
				}
			: tier === "pro"
				? {
						devPlanResetPassesPro: sql`${tables.organization.devPlanResetPassesPro} - 1`,
					}
				: {
						devPlanResetPassesMax: sql`${tables.organization.devPlanResetPassesMax} - 1`,
					};

	// The WHERE clause makes the redeem atomic in two ways. The counter guard
	// stops a concurrent redeem that already consumed the last pass from
	// driving the inventory negative. The compare-and-swap on the observed
	// premium usage and week start stops two concurrent redeems (with enough
	// inventory for both) from each burning a pass to reset the same
	// allowance: the first reset rewrites both fields, so the loser's
	// predicates match zero rows.
	const updated = await db
		.update(tables.organization)
		.set({
			devPlanPremiumCreditsUsed: "0",
			devPlanPremiumWeekStart: null,
			...(source === "included"
				? {
						devPlanIncludedResetPassesUsed: sql`${tables.organization.devPlanIncludedResetPassesUsed} + 1`,
					}
				: purchasedDecrement),
		})
		.where(
			and(
				eq(tables.organization.id, personalOrg.id),
				eq(
					tables.organization.devPlanPremiumCreditsUsed,
					personalOrg.devPlanPremiumCreditsUsed,
				),
				eq(
					tables.organization.devPlanPremiumWeekStart,
					observedPremiumWeekStart,
				),
				source === "included"
					? lt(
							tables.organization.devPlanIncludedResetPassesUsed,
							DEV_PLAN_INCLUDED_RESET_PASSES[tier],
						)
					: gte(purchasedColumn, 1),
			),
		)
		.returning({
			devPlanResetPassesLite: tables.organization.devPlanResetPassesLite,
			devPlanResetPassesPro: tables.organization.devPlanResetPassesPro,
			devPlanResetPassesMax: tables.organization.devPlanResetPassesMax,
			devPlanIncludedResetPassesUsed:
				tables.organization.devPlanIncludedResetPassesUsed,
		});

	if (updated.length === 0) {
		throw new HTTPException(409, {
			message:
				"The pass was redeemed by another request. Refresh to see your current allowance.",
		});
	}

	await logAuditEvent({
		organizationId: personalOrg.id,
		userId: user.id,
		action: "dev_plan.reset_pass_redeem",
		resourceType: "dev_plan",
		metadata: {
			tier,
			source,
			premiumCreditsUsedBeforeReset: personalOrg.devPlanPremiumCreditsUsed,
		},
	});

	posthog.capture({
		distinctId: user.id,
		event: "reset_pass_redeemed",
		groups: { organization: personalOrg.id },
		properties: {
			devPlan: tier,
			source,
			organization: personalOrg.id,
		},
	});

	return c.json({
		success: true,
		source,
		devPlanResetPasses: getPurchasedResetPasses(updated[0], tier),
		devPlanIncludedResetPassesRemaining: getIncludedResetPassesRemaining(
			tier,
			updated[0].devPlanIncludedResetPassesUsed,
		),
	});
});
