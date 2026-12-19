import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { cancelPlanSubscription } from "@/lib/cancel-plan-subscription.js";
import { voidPendingCycleRenewalInvoices } from "@/lib/pending-renewal.js";
import { requirePriceId } from "@/lib/required-price-id.js";
import { getStripeCardErrorMessage } from "@/lib/stripe-card-error.js";
import { forcedThreeDSecureOptions } from "@/lib/three-d-secure.js";
import { ensureStripeCustomer } from "@/stripe.js";
import { createRoute } from "@/utils/create-route.js";
import { getOrCreateChatOrg } from "@/utils/personal-org.js";

import { logAuditEvent } from "@llmgateway/audit";
import { publishCreditChanges } from "@llmgateway/cache";
import { db, tables, eq, and } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	CHAT_PLAN_PRICES,
	getChatPlanCreditsLimit,
	type ChatPlanTier,
} from "@llmgateway/shared";

import { getStripe } from "./payments.js";

import type { ServerTypes } from "@/vars.js";

export const chatPlans = new OpenAPIHono<ServerTypes>();

const CHAT_PLAN_PRICE_ENV_KEYS: Record<ChatPlanTier, string> = {
	starter: "STRIPE_CHAT_PLAN_STARTER_PRICE_ID",
	plus: "STRIPE_CHAT_PLAN_PLUS_PRICE_ID",
	pro: "STRIPE_CHAT_PLAN_PRO_PRICE_ID",
};

function requireChatPlanPriceId(tier: ChatPlanTier): string {
	return requirePriceId(CHAT_PLAN_PRICE_ENV_KEYS[tier]);
}

const subscribe = createRoute({
	method: "post",
	path: "/subscribe",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						tier: z.enum(["starter", "plus", "pro"]),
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

chatPlans.openapi(subscribe, async (c) => {
	const user = c.get("user");
	const { tier } = c.req.valid("json");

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

	const personalOrg = await getOrCreateChatOrg(user);

	if (
		personalOrg.chatPlan !== "none" &&
		personalOrg.chatPlanStripeSubscriptionId
	) {
		throw new HTTPException(400, {
			message:
				"Already have an active Lounge membership. Please upgrade or cancel first.",
		});
	}

	const priceId = requireChatPlanPriceId(tier);

	const stripeCustomerId = await ensureStripeCustomer(personalOrg.id);

	let session;
	try {
		session = await getStripe().checkout.sessions.create({
			customer: stripeCustomerId,
			mode: "subscription",
			line_items: [
				{
					price: priceId,
					quantity: 1,
				},
			],
			allow_promotion_codes: true,
			...(await forcedThreeDSecureOptions()),
			success_url: `${process.env.PLAYGROUND_URL ?? "http://localhost:3003"}/?chat_plan_success=true`,
			cancel_url: `${process.env.PLAYGROUND_URL ?? "http://localhost:3003"}/pricing?canceled=true`,
			metadata: {
				organizationId: personalOrg.id,
				subscriptionType: "chat_plan",
				chatPlan: tier,
				chatPlanCycle: "monthly",
				userEmail: user.email,
			},
			subscription_data: {
				metadata: {
					organizationId: personalOrg.id,
					subscriptionType: "chat_plan",
					chatPlan: tier,
					chatPlanCycle: "monthly",
					userEmail: user.email,
				},
			},
		});
	} catch (error) {
		// Only Stripe's checkout call is wrapped: log the upstream failure and
		// surface a generic message rather than echoing the raw error to the
		// client. HTTPExceptions raised below propagate to the global handler.
		logger.error(
			"Stripe checkout session error for chat plan",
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
		action: "chat_plan.subscribe",
		resourceType: "chat_plan",
		metadata: {
			tier,
		},
	});

	return c.json({
		checkoutUrl: session.url,
	});
});

const cancel = createRoute({
	method: "post",
	path: "/cancel",
	request: {},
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
			description: "Lounge membership cancelled successfully",
		},
	},
});

chatPlans.openapi(cancel, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const personalOrg = userOrgs.find(
		(uo) => uo.organization?.kind === "chat",
	)?.organization;

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.chatPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active Lounge membership found",
		});
	}

	try {
		const { immediate } = await cancelPlanSubscription(
			personalOrg.chatPlanStripeSubscriptionId,
		);
		if (immediate) {
			const cancelled = await db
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
					chatPlanCardFingerprint: null,
				})
				.where(
					and(
						eq(tables.organization.id, personalOrg.id),
						eq(
							tables.organization.chatPlanStripeSubscriptionId,
							personalOrg.chatPlanStripeSubscriptionId,
						),
					),
				)
				.returning({ id: tables.organization.id });
			if (cancelled.length) {
				void publishCreditChanges([personalOrg.id]);
			}
		}

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "chat_plan.cancel",
			resourceType: "chat_plan",
			resourceId: personalOrg.chatPlanStripeSubscriptionId,
			metadata: {
				tier: personalOrg.chatPlan,
				immediate,
			},
		});

		if (!immediate) {
			await new Promise((resolve) => setTimeout(resolve, 3000));
		}

		return c.json({
			success: true,
			immediate,
		});
	} catch (error) {
		logger.error(
			"Stripe chat plan cancellation error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to cancel Lounge membership",
		});
	}
});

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
					}),
				},
			},
			description: "Lounge membership resumed successfully",
		},
	},
});

chatPlans.openapi(resume, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const personalOrg = userOrgs.find(
		(uo) => uo.organization?.kind === "chat",
	)?.organization;

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.chatPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No Lounge membership found",
		});
	}

	try {
		const subscription = await getStripe().subscriptions.retrieve(
			personalOrg.chatPlanStripeSubscriptionId,
		);

		if (!subscription.cancel_at_period_end) {
			throw new HTTPException(400, {
				message: "Subscription is not cancelled",
			});
		}

		await getStripe().subscriptions.update(
			personalOrg.chatPlanStripeSubscriptionId,
			{
				cancel_at_period_end: false,
			},
		);

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "chat_plan.resume",
			resourceType: "chat_plan",
			resourceId: personalOrg.chatPlanStripeSubscriptionId,
			metadata: {
				tier: personalOrg.chatPlan,
			},
		});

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
			"Stripe chat plan resume error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to resume Lounge membership",
		});
	}
});

const changeTier = createRoute({
	method: "post",
	path: "/change-tier",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						newTier: z.enum(["starter", "plus", "pro"]),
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
					}),
				},
			},
			description: "Lounge membership tier changed successfully",
		},
	},
});

chatPlans.openapi(changeTier, async (c) => {
	const user = c.get("user");
	const { newTier } = c.req.valid("json");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const personalOrg = userOrgs.find(
		(uo) => uo.organization?.kind === "chat",
	)?.organization;

	if (!personalOrg) {
		throw new HTTPException(404, {
			message: "Personal organization not found",
		});
	}

	if (!personalOrg.chatPlanStripeSubscriptionId) {
		throw new HTTPException(400, {
			message: "No active Lounge membership found",
		});
	}

	if (personalOrg.chatPlan === newTier) {
		throw new HTTPException(400, {
			message: `Already on ${newTier} plan`,
		});
	}

	const newPriceId = requireChatPlanPriceId(newTier);

	const isUpgrade =
		CHAT_PLAN_PRICES[newTier] >
		CHAT_PLAN_PRICES[personalOrg.chatPlan as ChatPlanTier];

	try {
		const subscription = await getStripe().subscriptions.retrieve(
			personalOrg.chatPlanStripeSubscriptionId,
		);
		const subscriptionItemId = subscription.items.data[0].id;
		const newCreditsLimit = getChatPlanCreditsLimit(newTier);

		if (isUpgrade) {
			// If the previous cycle just ended, its renewal invoice may still be
			// pending (Stripe drafts it at the period boundary and charges ~an hour
			// later). Void it before re-anchoring — otherwise it would later charge
			// for a cycle this upgrade replaces and its webhook would clobber the
			// fresh allowance granted below.
			await voidPendingCycleRenewalInvoices(
				personalOrg.chatPlanStripeSubscriptionId,
			);

			// Charge the full new-tier price today and start a fresh billing cycle
			// (`billing_cycle_anchor: "now"`) with no proration
			// (`proration_behavior: "none"`). `error_if_incomplete` makes the update
			// atomic, so a declined card leaves the subscription on the old tier.
			const updated = await getStripe().subscriptions.update(
				personalOrg.chatPlanStripeSubscriptionId,
				{
					items: [{ id: subscriptionItemId, price: newPriceId }],
					proration_behavior: "none",
					billing_cycle_anchor: "now",
					payment_behavior: "error_if_incomplete",
					metadata: {
						...subscription.metadata,
						chatPlan: newTier,
						chatPlanCycle: "monthly",
					},
				},
			);

			if (updated.status !== "active" && updated.status !== "trialing") {
				throw new HTTPException(402, {
					message:
						"Upgrade payment could not be collected. Update your payment method and try again.",
				});
			}

			// Fresh billing cycle: reset credits to the new tier's full allowance,
			// zero out usage, and advance the cycle start. The resulting
			// `subscription_update` invoice is recorded and emailed by the webhook
			// (handleInvoicePaymentSucceeded), keyed on its unique stripeInvoiceId, so
			// we don't insert an upgrade transaction here.
			await db
				.update(tables.organization)
				.set({
					chatPlan: newTier,
					chatPlanCreditsLimit: newCreditsLimit.toString(),
					chatPlanCreditsUsed: "0",
					chatPlanBillingCycleStart: new Date(),
					chatPlanExpiresAt: updated.items.data[0]?.current_period_end
						? new Date(updated.items.data[0].current_period_end * 1000)
						: undefined,
					subscriptionPaymentStatus: "current",
				})
				.where(eq(tables.organization.id, personalOrg.id));
			void publishCreditChanges([personalOrg.id]);
		} else {
			// Downgrade: takes effect immediately with no proration. The allowance
			// is granted up front, so crediting unused time would refund credits
			// that may already be spent; the next renewal bills the lower price.
			await getStripe().subscriptions.update(
				personalOrg.chatPlanStripeSubscriptionId,
				{
					items: [{ id: subscriptionItemId, price: newPriceId }],
					proration_behavior: "none",
					payment_behavior: "allow_incomplete",
					metadata: {
						...subscription.metadata,
						chatPlan: newTier,
						chatPlanCycle: "monthly",
					},
				},
			);

			await db
				.update(tables.organization)
				.set({
					chatPlan: newTier,
					chatPlanCreditsLimit: newCreditsLimit.toString(),
				})
				.where(eq(tables.organization.id, personalOrg.id));
			void publishCreditChanges([personalOrg.id]);

			await db.insert(tables.transaction).values({
				organizationId: personalOrg.id,
				type: "chat_plan_downgrade",
				description: `Changed Lounge membership from ${personalOrg.chatPlan} to ${newTier}`,
				status: "completed",
			});
		}

		await logAuditEvent({
			organizationId: personalOrg.id,
			userId: user.id,
			action: "chat_plan.change_tier",
			resourceType: "chat_plan",
			resourceId: personalOrg.chatPlanStripeSubscriptionId,
			metadata: {
				changes: {
					tier: { old: personalOrg.chatPlan, new: newTier },
				},
			},
		});

		return c.json({
			success: true,
		});
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		// A declined card / required invoice payment is an expected user-facing
		// outcome, not a server fault: surface it as a 402 and log at warn — never
		// error — to avoid noisy alerts for declined cards.
		const errCode =
			typeof error === "object" && error !== null && "code" in error
				? String((error as { code?: unknown }).code)
				: undefined;
		const cardErrorMessage = getStripeCardErrorMessage(error);
		if (cardErrorMessage) {
			// Any card error (incorrect CVC, expired card, insufficient funds, plain
			// decline, ...) carries Stripe's user-facing explanation — pass it
			// through so the user learns what to fix instead of a generic failure.
			logger.warn("Chat plan tier change payment declined", {
				code: errCode,
			});
			throw new HTTPException(402, {
				message: `${cardErrorMessage} Update your payment method and try again.`,
			});
		}
		if (errCode === "card_declined" || errCode === "invoice_payment_required") {
			logger.warn("Chat plan tier change payment declined", {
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
			logger.warn("Chat plan tier change requires payment authentication", {
				code: errCode,
			});
			throw new HTTPException(402, {
				message:
					"Your bank requires additional verification to complete this payment. Update or re-add your payment method and try again.",
			});
		}
		logger.error(
			"Stripe chat plan tier change error",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw new HTTPException(500, {
			message: "Failed to change Lounge membership tier",
		});
	}
});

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
						chatPlan: z.enum(["none", "starter", "plus", "pro"]),
						chatPlanCycle: z.enum(["monthly"]),
						chatPlanCreditsUsed: z.string(),
						chatPlanCreditsLimit: z.string(),
						chatPlanCreditsRemaining: z.string(),
						chatPlanBillingCycleStart: z.string().nullable(),
						chatPlanCancelled: z.boolean(),
						chatPlanExpiresAt: z.string().nullable(),
						subscriptionPaymentStatus: z.enum(["current", "past_due"]),
						regularCredits: z.string(),
						organizationId: z.string().nullable(),
						organizationUpdatedAt: z.string().nullable(),
					}),
				},
			},
			description: "Lounge membership status retrieved successfully",
		},
	},
});

chatPlans.openapi(getStatus, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: user.id,
		},
		with: {
			organization: true,
		},
	});

	const personalOrg = userOrgs.find(
		(uo) => uo.organization?.kind === "chat",
	)?.organization;

	if (!personalOrg) {
		return c.json({
			hasPersonalOrg: false,
			chatPlan: "none" as const,
			chatPlanCycle: "monthly" as const,
			chatPlanCreditsUsed: "0",
			chatPlanCreditsLimit: "0",
			chatPlanCreditsRemaining: "0",
			chatPlanBillingCycleStart: null,
			chatPlanCancelled: false,
			chatPlanExpiresAt: null,
			subscriptionPaymentStatus: "current" as const,
			regularCredits: "0",
			organizationId: null,
			organizationUpdatedAt: null,
		});
	}

	const creditsRemaining = Decimal.max(
		0,
		new Decimal(personalOrg.chatPlanCreditsLimit).minus(
			personalOrg.chatPlanCreditsUsed,
		),
	);

	return c.json({
		hasPersonalOrg: true,
		chatPlan: personalOrg.chatPlan,
		chatPlanCycle: personalOrg.chatPlanCycle,
		chatPlanCreditsUsed: personalOrg.chatPlanCreditsUsed,
		chatPlanCreditsLimit: personalOrg.chatPlanCreditsLimit,
		chatPlanCreditsRemaining: creditsRemaining.toFixed(
			Math.max(2, creditsRemaining.decimalPlaces()),
		),
		chatPlanBillingCycleStart:
			personalOrg.chatPlanBillingCycleStart?.toISOString() ?? null,
		chatPlanCancelled: personalOrg.chatPlanCancelled,
		chatPlanExpiresAt: personalOrg.chatPlanExpiresAt?.toISOString() ?? null,
		subscriptionPaymentStatus: personalOrg.subscriptionPaymentStatus,
		regularCredits: personalOrg.credits,
		organizationId: personalOrg.id,
		organizationUpdatedAt: personalOrg.updatedAt.toISOString(),
	});
});
