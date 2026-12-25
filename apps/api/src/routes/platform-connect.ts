import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { platformSecretAuth } from "@/lib/platform-secret-auth.js";
import { assertKeyCreatorMayAct } from "@/lib/unverified-account-gate.js";
import { getStripe } from "@/routes/payments.js";
import { createRoute } from "@/utils/create-route.js";

import { reserveMarginPayout, sendMarginPayout } from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

import type { ServerTypes } from "@/vars.js";

/**
 * LLM SDK — developer margin payouts via Stripe Connect.
 *
 * End-user top-ups are collected on LLM Gateway's Stripe account; the developer's
 * markup accrues to `organization.endUserMarginBalance`. These endpoints let the
 * developer onboard an Express connected account and transfer their accrued
 * margin out. Authenticated with the platform secret key.
 *
 * NOTE: live operation requires Stripe Connect enabled on the platform account.
 */
export const platformConnect = new OpenAPIHono<ServerTypes>();

platformConnect.use("*", platformSecretAuth);

// Connect onboarding and payouts move real money on the live platform account,
// and test-mode top-ups never accrue payable margin. Reject test keys outright
// so a sandbox key can't touch live Connect state or payouts.
platformConnect.use("*", async (c, next) => {
	const platformKey = c.get("platformKey");
	if (platformKey) {
		await assertKeyCreatorMayAct(c, platformKey);
	}
	if (platformKey?.mode === "test") {
		throw new HTTPException(403, {
			message:
				"Connect onboarding and payouts are not available in test mode. Use a live secret key.",
		});
	}
	await next();
});

// The payout destination and the accrued margin belong to the organization,
// while platform keys are project-scoped. Require the key's creator to still be
// an organization owner or admin, matching org billing access.
platformConnect.use("*", async (c, next) => {
	const platformKey = c.get("platformKey");
	if (!platformKey) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: platformKey.createdBy },
			organizationId: { eq: platformKey.organizationId },
		},
	});
	if (!isOrganizationAdmin(membership?.role)) {
		throw new HTTPException(403, {
			message:
				"Connect onboarding and payouts require a secret key created by an organization owner or admin.",
		});
	}
	await next();
});

/** Minimum balance (USD) before a payout can be requested. */
const MIN_PAYOUT_AMOUNT = 1;

async function getOrg(organizationId: string) {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	return org;
}

const onboard = createRoute({
	method: "post",
	path: "/onboard",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						refreshUrl: z.string().url(),
						returnUrl: z.string().url(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ accountId: z.string(), url: z.string() }),
				},
			},
			description:
				"A Stripe Connect onboarding link. Redirect the developer to `url`.",
		},
	},
});

platformConnect.openapi(onboard, async (c) => {
	const platformKey = c.get("platformKey");
	if (!platformKey) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { refreshUrl, returnUrl } = c.req.valid("json");

	const org = await getOrg(platformKey.organizationId);

	let accountId = org.stripeConnectAccountId;
	if (!accountId) {
		const account = await getStripe().accounts.create({
			type: "express",
			metadata: { organizationId: org.id },
		});
		accountId = account.id;
		await db
			.update(tables.organization)
			.set({ stripeConnectAccountId: accountId })
			.where(eq(tables.organization.id, org.id));
	}

	const link = await getStripe().accountLinks.create({
		account: accountId,
		refresh_url: refreshUrl,
		return_url: returnUrl,
		type: "account_onboarding",
	});

	return c.json({ accountId, url: link.url });
});

const status = createRoute({
	method: "get",
	path: "/status",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						accountId: z.string().nullable(),
						onboarded: z.boolean(),
						payoutsEnabled: z.boolean(),
						marginBalance: z.string(),
					}),
				},
			},
			description: "Connect onboarding status and the payable margin balance.",
		},
	},
});

platformConnect.openapi(status, async (c) => {
	const platformKey = c.get("platformKey");
	if (!platformKey) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const org = await getOrg(platformKey.organizationId);

	let payoutsEnabled = false;
	if (org.stripeConnectAccountId) {
		const account = await getStripe().accounts.retrieve(
			org.stripeConnectAccountId,
		);
		payoutsEnabled = Boolean(account.payouts_enabled);

		// Keep the cached onboarded flag in sync.
		if (payoutsEnabled !== org.stripeConnectOnboarded) {
			await db
				.update(tables.organization)
				.set({ stripeConnectOnboarded: payoutsEnabled })
				.where(eq(tables.organization.id, org.id));
		}
	}

	return c.json({
		accountId: org.stripeConnectAccountId,
		onboarded: payoutsEnabled,
		payoutsEnabled,
		marginBalance: org.endUserMarginBalance,
	});
});

const createPayout = createRoute({
	method: "post",
	path: "/payouts",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						transferId: z.string(),
						amount: z.string(),
						marginBalance: z.string(),
					}),
				},
			},
			description:
				"Transferred the accrued end-user margin to the connected account.",
		},
	},
});

platformConnect.openapi(createPayout, async (c) => {
	const platformKey = c.get("platformKey");
	if (!platformKey) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const org = await getOrg(platformKey.organizationId);

	if (org.riskFlagged) {
		throw new HTTPException(403, { message: "Organization is under review" });
	}

	if (!org.stripeConnectAccountId || !org.stripeConnectOnboarded) {
		throw new HTTPException(400, {
			message:
				"Connect onboarding is not complete. Call /v1/connect/onboard first.",
		});
	}

	const marginBalance = new Decimal(org.endUserMarginBalance ?? "0");
	if (marginBalance.lt(MIN_PAYOUT_AMOUNT)) {
		throw new HTTPException(400, {
			message: `Nothing to pay out (minimum $${MIN_PAYOUT_AMOUNT}).`,
		});
	}

	// Transfer whole cents; decrement the balance by exactly what we move. The
	// reservation can't race the auto-payout worker or a concurrent request into
	// an overpayment.
	const payout = await reserveMarginPayout(
		org.id,
		marginBalance.mul(100).floor().div(100),
		"End-user margin payout",
	);

	if (!payout) {
		throw new HTTPException(409, {
			message: "Margin balance changed; please retry.",
		});
	}

	const result = await sendMarginPayout(
		getStripe(),
		payout,
		org.stripeConnectAccountId,
	);
	if (result.status === "unknown") {
		throw new HTTPException(502, {
			message:
				"The payout is not confirmed yet. Its amount stays reserved, and the payout is completed or returned to the margin balance automatically.",
		});
	}
	if (result.status === "failed") {
		throw result.error;
	}

	const amount = payout.amount.toFixed(2);
	logger.info(`Paid out ${amount} end-user margin for organization ${org.id}`);

	const updated = await getOrg(org.id);

	return c.json({
		transferId: result.transferId,
		amount,
		marginBalance: updated.endUserMarginBalance,
	});
});

export default platformConnect;
