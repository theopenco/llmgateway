import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/index.js";
import {
	fulfillResetPassPurchase,
	handleChargeRefunded,
	handleSubscriptionDeleted,
} from "@/stripe.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { redisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import {
	DEV_PLAN_INCLUDED_RESET_PASSES,
	DEV_PLAN_RESET_PASS_PRICES,
} from "@llmgateway/shared";

import type Stripe from "stripe";

const stripeMock = vi.hoisted(() => ({
	subscriptions: {
		retrieve: vi.fn(),
		cancel: vi.fn(),
	},
	customers: {
		retrieve: vi.fn(),
		// ensureStripeCustomer refreshes the customer email on every call for
		// an org that already has a Stripe customer.
		update: vi.fn(),
	},
	paymentIntents: {
		create: vi.fn(),
		retrieve: vi.fn(),
		list: vi.fn(),
	},
	paymentMethods: {
		retrieve: vi.fn(),
	},
	refunds: {
		list: vi.fn(),
	},
}));

// The purchase route reaches Stripe through two module paths: dev-plans.ts
// imports getStripe from payments.js directly, while ensureStripeCustomer
// lives in stripe.ts with its own payments.js import that a vi.mock of
// payments.js does not reliably intercept. Mocking the `stripe` package
// itself catches every consumer: the real getStripe constructs `new Stripe()`
// and receives this mock client no matter which module calls it.
vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripeMock;
	},
}));

// getStripe() lazily reads the secret before constructing the (mocked)
// client; make sure the guard passes even when no .env is loaded.
process.env.STRIPE_SECRET_KEY ??= "sk_test_mock";

const ORG_ID = "test-reset-pass-org";
const SUBSCRIPTION_ID = "sub_reset_pass";
const originalMultiplier = process.env.DEV_PLAN_CREDITS_MULTIPLIER;
const PRO_PASS_CENTS = DEV_PLAN_RESET_PASS_PRICES.pro * 100;
const PURCHASE_ID = "reset-pass-attempt-original";
const attemptMetadata = {
	organizationId: ORG_ID,
	kind: "dev_plan_reset_pass",
	devPlan: "pro",
	purchaseId: PURCHASE_ID,
};

// With multiplier 3 the pro weekly premium limit is 79 * 3 * 0.12 = $28.44, so
// a partially-used week (e.g. $5) is always strictly below the limit.
const WEEK_AGO_MS = 8 * 24 * 60 * 60 * 1000;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

interface OrgOverrides {
	devPlan?: "none" | "lite" | "pro" | "max";
	devPlanCreditsUsed?: string;
	devPlanCreditsLimit?: string;
	devPlanPremiumCreditsUsed?: string;
	devPlanPremiumWeekStart?: Date | null;
	devPlanIncludedResetPassesUsed?: number;
	devPlanResetPassesLite?: number;
	devPlanResetPassesPro?: number;
	devPlanResetPassesMax?: number;
}

async function insertOrg(overrides: OrgOverrides = {}) {
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Personal Org",
		billingEmail: "admin@example.com",
		stripeCustomerId: "cus_reset_pass",
		kind: "devpass",
		devPlan: "pro",
		devPlanCreditsUsed: "20",
		devPlanCreditsLimit: "237",
		devPlanStripeSubscriptionId: SUBSCRIPTION_ID,
		devPlanCycle: "monthly",
		...overrides,
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: ORG_ID,
		role: "owner",
	});
}

async function getOrg() {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
	if (!org) {
		throw new Error("test org disappeared");
	}
	return org;
}

function redeemRequest(
	token?: string,
	body: { confirmHighCycleUsage?: boolean } = {},
) {
	return app.request("/dev-plans/reset-pass/redeem", {
		method: "POST",
		headers: {
			...(token ? { Cookie: token } : {}),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

function purchaseRequest(
	token?: string,
	purchaseId: string = crypto.randomUUID(),
) {
	return app.request("/dev-plans/reset-pass/purchase", {
		method: "POST",
		headers: {
			...(token ? { Cookie: token } : {}),
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ purchaseId }),
	});
}

function attemptKey(purchaseId: string) {
	return `dev-plan-reset-pass:attempt:${ORG_ID}:${purchaseId}`;
}

function paymentIntentFixture(
	overrides: Partial<{
		id: string;
		amount: number;
		metadata: Record<string, string>;
	}> = {},
): Stripe.PaymentIntent {
	const amount = overrides.amount ?? PRO_PASS_CENTS;
	return {
		id: overrides.id ?? "pi_reset_fixture",
		status: "succeeded",
		amount,
		amount_received: amount,
		metadata: overrides.metadata ?? attemptMetadata,
	} as unknown as Stripe.PaymentIntent;
}

describe("reset pass redeem", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env.DEV_PLAN_CREDITS_MULTIPLIER = "3";
		token = await createTestUser();
	});

	afterEach(async () => {
		if (originalMultiplier === undefined) {
			delete process.env.DEV_PLAN_CREDITS_MULTIPLIER;
		} else {
			process.env.DEV_PLAN_CREDITS_MULTIPLIER = originalMultiplier;
		}
		await db.delete(tables.transaction);
		await deleteAll();
	});

	it("rejects unauthenticated requests", async () => {
		await insertOrg();
		const res = await redeemRequest();
		expect(res.status).toBe(401);
	});

	it("rejects users without a verified email", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanResetPassesPro: 1,
		});
		await db
			.update(tables.user)
			.set({ emailVerified: false })
			.where(eq(tables.user.id, "test-user-id"));

		const res = await redeemRequest(token);
		expect(res.status).toBe(403);
	});

	it("rejects redeem without an active dev plan", async () => {
		await insertOrg({ devPlan: "none", devPlanResetPassesPro: 2 });
		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
	});

	it("rejects redeem when the allowance is untouched", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "0",
			devPlanPremiumWeekStart: null,
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
		// The pass must not be burned for a no-op reset.
		expect((await getOrg()).devPlanResetPassesPro).toBe(2);
	});

	it("rejects redeem when the weekly window already expired naturally", async () => {
		// Usage from a window that lapsed >7 days ago: the full allowance is
		// available again, so a redeem would waste the pass.
		await insertOrg({
			devPlanPremiumCreditsUsed: "30",
			devPlanPremiumWeekStart: new Date(Date.now() - WEEK_AGO_MS),
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
		expect((await getOrg()).devPlanResetPassesPro).toBe(2);
	});

	it("requires confirmation above 90% of the monthly cycle allowance", async () => {
		await insertOrg({
			devPlanCreditsUsed: "91",
			devPlanCreditsLimit: "100",
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.message).toContain("90%");
		expect((await getOrg()).devPlanResetPassesPro).toBe(2);
	});

	it("allows a confirmed redeem above 90% of the monthly cycle allowance", async () => {
		await insertOrg({
			devPlanCreditsUsed: "91",
			devPlanCreditsLimit: "100",
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token, { confirmHighCycleUsage: true });
		expect(res.status).toBe(200);
		const org = await getOrg();
		// Pro includes no passes, so the redeem burns a purchased one.
		expect(org.devPlanIncludedResetPassesUsed).toBe(0);
		expect(org.devPlanResetPassesPro).toBe(1);
	});

	it("rejects a confirmed redeem when the monthly cycle is exhausted", async () => {
		await insertOrg({
			devPlanCreditsUsed: "100",
			devPlanCreditsLimit: "100",
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token, { confirmHighCycleUsage: true });
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.message).toContain("fully used");
		expect((await getOrg()).devPlanResetPassesPro).toBe(2);
	});

	it("allows redeem at exactly 90% of the monthly cycle allowance", async () => {
		await insertOrg({
			devPlanCreditsUsed: "90",
			devPlanCreditsLimit: "100",
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanIncludedResetPassesUsed: 1,
			devPlanResetPassesPro: 1,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(200);
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("rejects redeem with no passes available", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			// Pro includes no passes and none were purchased.
			devPlanIncludedResetPassesUsed: 0,
			devPlanResetPassesPro: 0,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.message).toContain("No Reset Passes");
	});

	it("ignores passes bought for a different tier", async () => {
		// Purchased inventory is tier-bound: lite passes can't reset the larger
		// pro allowance.
		await insertOrg({
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanIncludedResetPassesUsed: 1,
			devPlanResetPassesLite: 3,
			devPlanResetPassesPro: 0,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(400);
		expect((await getOrg()).devPlanResetPassesLite).toBe(3);
	});

	it("consumes the included pass first and restores the allowance", async () => {
		// Max is the tier that ships with included passes.
		const weekStart = new Date(Date.now() - TWO_DAYS_MS);
		await insertOrg({
			devPlan: "max",
			devPlanPremiumCreditsUsed: "17.42",
			devPlanPremiumWeekStart: weekStart,
			devPlanIncludedResetPassesUsed: 0,
			devPlanResetPassesMax: 2,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({
			success: true,
			source: "included",
			devPlanResetPasses: 2,
			devPlanIncludedResetPassesRemaining:
				DEV_PLAN_INCLUDED_RESET_PASSES.max - 1,
		});

		const org = await getOrg();
		expect(org.devPlanPremiumCreditsUsed).toBe("0");
		expect(org.devPlanPremiumWeekStart).toBeNull();
		expect(org.devPlanIncludedResetPassesUsed).toBe(1);
		// Purchased inventory is untouched while an included pass is available.
		expect(org.devPlanResetPassesMax).toBe(2);
	});

	it("falls back to purchased passes once included ones are used", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanIncludedResetPassesUsed: 1,
			devPlanResetPassesPro: 2,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.source).toBe("purchased");
		expect(body.devPlanResetPasses).toBe(1);

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		expect(org.devPlanPremiumCreditsUsed).toBe("0");
	});

	it("redeems purchased passes directly on lite (no included passes)", async () => {
		await insertOrg({
			devPlan: "lite",
			devPlanPremiumCreditsUsed: "3",
			devPlanPremiumWeekStart: new Date(),
			devPlanResetPassesLite: 1,
		});

		const res = await redeemRequest(token);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.source).toBe("purchased");
		expect(body.devPlanResetPasses).toBe(0);
		expect((await getOrg()).devPlanResetPassesLite).toBe(0);
	});

	it("burns exactly one pass when two redeems race", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "5",
			devPlanPremiumWeekStart: new Date(),
			devPlanIncludedResetPassesUsed: 0,
			devPlanResetPassesPro: 3,
		});

		const [a, b] = await Promise.all([
			redeemRequest(token),
			redeemRequest(token),
		]);
		const statuses = [a.status, b.status].sort();

		// Exactly one redeem wins. The loser sees either the CAS conflict (409)
		// or, if it read after the winner committed, an already-full allowance
		// (400) — never a second consumed pass.
		expect(statuses[0]).toBe(200);
		expect([400, 409]).toContain(statuses[1]);

		const org = await getOrg();
		expect(org.devPlanPremiumCreditsUsed).toBe("0");
		expect(org.devPlanIncludedResetPassesUsed).toBe(0);
		expect(org.devPlanResetPassesPro).toBe(2);
	});
});

describe("reset pass purchase", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env.DEV_PLAN_CREDITS_MULTIPLIER = "3";
		token = await createTestUser();

		stripeMock.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_reset_pass",
			default_payment_method: "pm_from_subscription",
		});
		stripeMock.customers.retrieve.mockResolvedValue({
			deleted: false,
			invoice_settings: { default_payment_method: "pm_from_customer" },
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_reset_pass",
			card: { country: "US" },
		});
		stripeMock.paymentIntents.create.mockImplementation(
			async (params: { amount: number; metadata: Record<string, string> }) => ({
				id: "pi_reset_live",
				status: "succeeded",
				amount: params.amount,
				amount_received: params.amount,
				metadata: params.metadata,
			}),
		);
		stripeMock.paymentIntents.list.mockResolvedValue({ data: [] });
		const attemptKeys = [
			...(await redisClient.keys(attemptKey("*"))),
			...(await redisClient.keys("devpass_charge_mode:*")),
		];
		if (attemptKeys.length) {
			await redisClient.del(...attemptKeys);
		}
	});

	afterEach(async () => {
		if (originalMultiplier === undefined) {
			delete process.env.DEV_PLAN_CREDITS_MULTIPLIER;
		} else {
			process.env.DEV_PLAN_CREDITS_MULTIPLIER = originalMultiplier;
		}
		await db.delete(tables.auditLog);
		await db.delete(tables.transaction);
		await deleteAll();
	});

	it("rejects purchase without an active dev plan", async () => {
		await insertOrg({ devPlan: "none" });
		const res = await purchaseRequest(token);
		expect(res.status).toBe(400);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("rejects purchase above 95% of the monthly cycle allowance", async () => {
		// A pass sold against an almost-exhausted credit pool would be unusable
		// this cycle — the card is never charged.
		await insertOrg({
			devPlanCreditsUsed: "96",
			devPlanCreditsLimit: "100",
		});

		const res = await purchaseRequest(token);
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.message).toContain("95%");
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("rejects purchase when the allowance is fully exhausted", async () => {
		// The 100% boundary: the dashboard swaps the pass card for the
		// upgrade/PAYG promo here, and the same server gate backstops it.
		await insertOrg({ devPlanCreditsUsed: "237" });

		const res = await purchaseRequest(token);
		expect(res.status).toBe(400);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("allows purchase at exactly 95% of the monthly cycle allowance", async () => {
		await insertOrg({
			devPlanCreditsUsed: "95",
			devPlanCreditsLimit: "100",
		});

		const res = await purchaseRequest(token);
		expect(res.status).toBe(200);
		expect((await getOrg()).devPlanResetPassesPro).toBe(1);
	});

	it("charges an India-issued card on-session, then grants the pass once it is authenticated", async () => {
		await insertOrg();
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_reset_pass",
			card: { country: "IN" },
		});
		stripeMock.paymentIntents.create.mockImplementation(
			async (params: {
				amount: number;
				off_session?: boolean;
				metadata: Record<string, string>;
			}) => {
				if (params.off_session) {
					throw Object.assign(
						new Error(
							"You must provide a mandate for off-session card payments made with cards issued in India.",
						),
						{ type: "StripeInvalidRequestError", statusCode: 400 },
					);
				}
				return {
					id: "pi_reset_on_session",
					status: "requires_action",
					client_secret: "pi_reset_on_session_secret",
					amount: params.amount,
					amount_received: 0,
					metadata: params.metadata,
				};
			},
		);

		const purchaseId = "attempt-india-1";
		const first = await purchaseRequest(token, purchaseId);
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({
			success: false,
			status: "requires_action",
			clientSecret: "pi_reset_on_session_secret",
			amount: DEV_PLAN_RESET_PASS_PRICES.pro,
		});
		const [params, options] = stripeMock.paymentIntents.create.mock.calls[0];
		expect(params.off_session).toBeUndefined();
		expect(params.payment_method_types).toEqual(["card"]);
		expect(options.idempotencyKey).toBe(
			`dev-plan-reset-pass:${ORG_ID}:${purchaseId}:on-session`,
		);
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);

		// The member passed the bank's challenge; the dashboard repeats the
		// purchase with the same id and collects the pass.
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				{
					id: "pi_reset_on_session",
					status: "succeeded",
					amount: PRO_PASS_CENTS,
					amount_received: PRO_PASS_CENTS,
					customer: "cus_reset_pass",
					metadata: params.metadata,
				},
			],
		});
		const second = await purchaseRequest(token, purchaseId);
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({
			success: true,
			status: "succeeded",
			devPlanResetPasses: 1,
		});
		expect(stripeMock.paymentIntents.create).toHaveBeenCalledTimes(1);
	});

	it("charges on-session when the attempt only left an off-session probe", async () => {
		await insertOrg();
		const purchaseId = "attempt-probe-only";
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				{
					id: "pi_probe",
					status: "requires_payment_method",
					amount: PRO_PASS_CENTS,
					amount_received: 0,
					customer: "cus_reset_pass",
					last_payment_error: { code: "authentication_required" },
					metadata: {
						kind: "dev_plan_reset_pass",
						organizationId: ORG_ID,
						devPlan: "pro",
						purchaseId,
						chargeMode: "devpass_off_session",
					},
				},
			],
		});

		const res = await purchaseRequest(token, purchaseId);
		// The probe is no outcome: the purchase is charged, not refused as 402.
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.create).toHaveBeenCalledTimes(1);
	});

	it("reports the on-session intent of an attempt that also left a failed off-session one", async () => {
		await insertOrg();
		const purchaseId = "attempt-two-intents";
		const metadata = {
			kind: "dev_plan_reset_pass",
			organizationId: ORG_ID,
			devPlan: "pro",
			purchaseId,
		};
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				{
					id: "pi_off_session_failed",
					status: "requires_payment_method",
					amount: PRO_PASS_CENTS,
					amount_received: 0,
					customer: "cus_reset_pass",
					metadata,
				},
				{
					id: "pi_on_session_paid",
					status: "succeeded",
					amount: PRO_PASS_CENTS,
					amount_received: PRO_PASS_CENTS,
					customer: "cus_reset_pass",
					metadata,
				},
			],
		});

		const res = await purchaseRequest(token, purchaseId);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			status: "succeeded",
			devPlanResetPasses: 1,
		});
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("charges a subscription card under the subscription's duplicate customer", async () => {
		await insertOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_reset_pass_duplicate",
			default_payment_method: "pm_from_subscription",
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_reset_pass_duplicate",
			card: { country: "US" },
		});

		const res = await purchaseRequest(token);
		expect(res.status).toBe(200);
		const params = stripeMock.paymentIntents.create.mock.calls[0][0];
		expect(params.customer).toBe("cus_reset_pass_duplicate");
		expect(params.payment_method).toBe("pm_from_subscription");
	});

	it("rejects purchase when no payment method is on file", async () => {
		await insertOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			default_payment_method: null,
		});
		stripeMock.customers.retrieve.mockResolvedValue({
			deleted: false,
			invoice_settings: {},
		});

		const res = await purchaseRequest(token);
		expect(res.status).toBe(400);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("surfaces a declined card as 402 without granting a pass", async () => {
		await insertOrg();
		stripeMock.paymentIntents.create.mockRejectedValue(
			Object.assign(new Error("Your card was declined."), {
				type: "StripeCardError",
				code: "card_declined",
			}),
		);

		const res = await purchaseRequest(token);
		expect(res.status).toBe(402);
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("treats a non-succeeded intent as a failed payment", async () => {
		await insertOrg();
		stripeMock.paymentIntents.create.mockResolvedValue({
			id: "pi_requires_action",
			status: "requires_action",
			amount: PRO_PASS_CENTS,
			amount_received: 0,
			metadata: {},
		});

		const res = await purchaseRequest(token);
		expect(res.status).toBe(402);
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("charges the tier price and grants a tier-bound pass", async () => {
		await insertOrg();

		const res = await purchaseRequest(token);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({
			success: true,
			status: "succeeded",
			devPlanResetPasses: 1,
			amount: DEV_PLAN_RESET_PASS_PRICES.pro,
		});

		// The server derives the price from the org's tier; nothing in the
		// request body can influence the charge.
		expect(stripeMock.paymentIntents.create).toHaveBeenCalledWith(
			expect.objectContaining({
				amount: PRO_PASS_CENTS,
				currency: "usd",
				customer: "cus_reset_pass",
				payment_method: "pm_from_subscription",
				off_session: true,
				confirm: true,
				metadata: expect.objectContaining({
					organizationId: ORG_ID,
					kind: "dev_plan_reset_pass",
					devPlan: "pro",
				}),
			}),
			expect.objectContaining({
				idempotencyKey: expect.stringMatching(
					new RegExp(`^dev-plan-reset-pass:${ORG_ID}:`),
				),
			}),
		);

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		expect(org.devPlanResetPassesLite).toBe(0);
		expect(org.devPlanResetPassesMax).toBe(0);

		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
		expect(txs[0].type).toBe("dev_plan_reset_pass");
		expect(parseFloat(txs[0].amount ?? "0")).toBe(
			DEV_PLAN_RESET_PASS_PRICES.pro,
		);
		expect(txs[0].stripePaymentIntentId).toBe("pi_reset_live");
	});

	it("forwards the purchaseId to Stripe as an org-scoped idempotency key", async () => {
		await insertOrg();

		const purchaseId = "reset-pass-attempt-1";
		const first = await purchaseRequest(token, purchaseId);
		expect(first.status).toBe(200);
		const second = await purchaseRequest(token, purchaseId);
		expect(second.status).toBe(200);

		expect(stripeMock.paymentIntents.create).toHaveBeenCalledTimes(2);
		for (const call of stripeMock.paymentIntents.create.mock.calls) {
			expect(call[1]).toEqual({
				idempotencyKey: `dev-plan-reset-pass:${ORG_ID}:${purchaseId}`,
			});
		}

		// Stripe collapses both requests into the same PaymentIntent, so the
		// pass is granted once.
		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
	});

	it("rejects a purchase without a purchaseId", async () => {
		await insertOrg();

		const res = await app.request("/dev-plans/reset-pass/purchase", {
			method: "POST",
			headers: { Cookie: token, "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(400);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("rejects a bodyless purchase instead of charging with a fallback key", async () => {
		await insertOrg();

		const res = await app.request("/dev-plans/reset-pass/purchase", {
			method: "POST",
			headers: { Cookie: token },
		});
		expect(res.status).toBe(400);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("stamps the purchaseId on the PaymentIntent metadata", async () => {
		await insertOrg();

		const res = await purchaseRequest(token, "reset-pass-attempt-meta");
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.create).toHaveBeenCalledWith(
			expect.objectContaining({
				metadata: expect.objectContaining({
					purchaseId: "reset-pass-attempt-meta",
				}),
			}),
			expect.anything(),
		);
	});

	it("reports the original charge on retry instead of charging again after a plan change", async () => {
		// The first attempt charged on Pro, then its response was lost and
		// the org moved to Lite. The retry must not charge the Lite price.
		await insertOrg({ devPlan: "lite" });
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				paymentIntentFixture({
					id: "pi_other_attempt",
					metadata: { ...attemptMetadata, purchaseId: "other-attempt" },
				}),
				paymentIntentFixture({ id: "pi_original" }),
			],
		});

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			success: true,
			amount: DEV_PLAN_RESET_PASS_PRICES.pro,
		});
		expect(stripeMock.paymentIntents.list).toHaveBeenCalledWith(
			expect.objectContaining({ customer: "cus_reset_pass" }),
		);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		expect(org.devPlanResetPassesLite).toBe(0);
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
		expect(txs[0].stripePaymentIntentId).toBe("pi_original");
	});

	it("replays a declined original attempt as 402 without charging", async () => {
		await insertOrg();
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				{
					...paymentIntentFixture({ id: "pi_declined" }),
					status: "requires_payment_method",
					amount_received: 0,
				},
			],
		});

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(402);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("keeps the attempt pending while the original charge is processing", async () => {
		await insertOrg();
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [
				{
					...paymentIntentFixture({ id: "pi_processing" }),
					status: "processing",
				},
			],
		});

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(409);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("resolves an idempotency parameter mismatch to the original charge", async () => {
		await insertOrg();
		stripeMock.paymentIntents.list
			.mockResolvedValueOnce({ data: [] })
			.mockResolvedValueOnce({
				data: [paymentIntentFixture({ id: "pi_original" })],
			});
		stripeMock.paymentIntents.create.mockRejectedValueOnce(
			Object.assign(new Error("Keys for idempotent requests"), {
				type: "StripeIdempotencyError",
				code: "idempotency_error",
				statusCode: 400,
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
		expect(txs[0].stripePaymentIntentId).toBe("pi_original");
	});

	it("keeps the outcome unconfirmed when a mismatched key left no PaymentIntent", async () => {
		await insertOrg();
		stripeMock.paymentIntents.create.mockRejectedValueOnce(
			Object.assign(new Error("Keys for idempotent requests"), {
				type: "StripeIdempotencyError",
				code: "idempotency_error",
				statusCode: 400,
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain("couldn't confirm");
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("finds the original attempt beyond the first page of intents", async () => {
		await insertOrg();
		stripeMock.paymentIntents.list
			.mockResolvedValueOnce({
				data: [
					paymentIntentFixture({
						id: "pi_newer",
						metadata: { ...attemptMetadata, purchaseId: "other-attempt" },
					}),
				],
				has_more: true,
			})
			.mockResolvedValueOnce({
				data: [paymentIntentFixture({ id: "pi_original_page_2" })],
				has_more: false,
			});

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.list).toHaveBeenLastCalledWith(
			expect.objectContaining({ starting_after: "pi_newer" }),
		);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
	});

	it("recovers a charge behind a cached Stripe 500", async () => {
		await insertOrg();
		stripeMock.paymentIntents.list
			.mockResolvedValueOnce({ data: [] })
			.mockResolvedValueOnce({
				data: [paymentIntentFixture({ id: "pi_behind_500" })],
			});
		stripeMock.paymentIntents.create.mockRejectedValueOnce(
			Object.assign(new Error("An unknown error occurred"), {
				type: "StripeAPIError",
				statusCode: 500,
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect((await getOrg()).devPlanResetPassesPro).toBe(1);
	});

	it("keeps the attempt unconfirmed after a cached Stripe 500 with no intent", async () => {
		await insertOrg();
		stripeMock.paymentIntents.create.mockRejectedValue(
			Object.assign(new Error("An unknown error occurred"), {
				type: "StripeAPIError",
				statusCode: 500,
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain("couldn't confirm");
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("finds a retried charge under the subscription's duplicate customer", async () => {
		await insertOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_reset_pass_duplicate",
			default_payment_method: "pm_from_subscription",
		});
		stripeMock.paymentIntents.list.mockImplementation(
			async ({ customer }: { customer: string }) => ({
				data:
					customer === "cus_reset_pass_duplicate"
						? [paymentIntentFixture({ id: "pi_on_duplicate" })]
						: [],
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.list).toHaveBeenCalledWith(
			expect.objectContaining({ customer: "cus_reset_pass_duplicate" }),
		);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
		expect(txs[0].stripePaymentIntentId).toBe("pi_on_duplicate");
	});

	it("recovers a cached Stripe 500 under the duplicate customer", async () => {
		await insertOrg();
		stripeMock.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_reset_pass_duplicate",
			default_payment_method: "pm_from_subscription",
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_reset_pass_duplicate",
			card: { country: "US" },
		});
		stripeMock.paymentIntents.create.mockRejectedValueOnce(
			Object.assign(new Error("An unknown error occurred"), {
				type: "StripeAPIError",
				statusCode: 500,
			}),
		);
		// Stripe created the intent behind the 500; it is listed only once the
		// charge was attempted.
		stripeMock.paymentIntents.list.mockImplementation(
			async ({ customer }: { customer: string }) => ({
				data:
					customer === "cus_reset_pass_duplicate" &&
					stripeMock.paymentIntents.create.mock.calls.length > 0
						? [paymentIntentFixture({ id: "pi_duplicate_behind_500" })]
						: [],
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.create.mock.calls[0][0].customer).toBe(
			"cus_reset_pass_duplicate",
		);
		expect((await getOrg()).devPlanResetPassesPro).toBe(1);
	});

	it("refuses to retry an attempt older than Stripe's key window", async () => {
		await insertOrg();
		await redisClient.set(
			attemptKey(PURCHASE_ID),
			String(Date.now() - ONE_DAY_MS),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain("more than a day old");
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("still reports the charge of an attempt older than the key window", async () => {
		await insertOrg();
		await redisClient.set(
			attemptKey(PURCHASE_ID),
			String(Date.now() - ONE_DAY_MS),
		);
		stripeMock.paymentIntents.list.mockResolvedValue({
			data: [paymentIntentFixture({ id: "pi_old_attempt" })],
		});

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
		expect((await getOrg()).devPlanResetPassesPro).toBe(1);
	});

	it("keeps the outcome unknown when Stripe is unreachable", async () => {
		await insertOrg();
		stripeMock.paymentIntents.create.mockRejectedValueOnce(
			Object.assign(new Error("Connection reset"), {
				type: "StripeConnectionError",
			}),
		);

		const res = await purchaseRequest(token, PURCHASE_ID);
		expect(res.status).toBe(500);
		expect(stripeMock.paymentIntents.list).toHaveBeenCalledTimes(1);
	});

	it("falls back to the customer's default payment method", async () => {
		await insertOrg();
		stripeMock.subscriptions.retrieve.mockRejectedValue(
			new Error("No such subscription"),
		);

		const res = await purchaseRequest(token);
		expect(res.status).toBe(200);
		expect(stripeMock.paymentIntents.create).toHaveBeenCalledWith(
			expect.objectContaining({ payment_method: "pm_from_customer" }),
			expect.objectContaining({ idempotencyKey: expect.any(String) }),
		);
	});

	it("is idempotent when the webhook re-delivers the same payment intent", async () => {
		await insertOrg();

		const res = await purchaseRequest(token);
		expect(res.status).toBe(200);

		// Simulate `payment_intent.succeeded` arriving after the synchronous
		// fulfilment already ran (or the route being retried).
		await fulfillResetPassPurchase(
			paymentIntentFixture({ id: "pi_reset_live" }),
		);
		await fulfillResetPassPurchase(
			paymentIntentFixture({ id: "pi_reset_live" }),
		);

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(1);
	});

	it("fulfils a webhook-only delivery exactly once (crash recovery)", async () => {
		await insertOrg();

		// No route call: the API died after the charge. The webhook alone must
		// deliver the pass, once.
		await fulfillResetPassPurchase(paymentIntentFixture({ id: "pi_lost" }));
		await fulfillResetPassPurchase(paymentIntentFixture({ id: "pi_lost" }));

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
	});

	it("refuses fulfilment when the charged amount does not match the tier price", async () => {
		await insertOrg();

		await fulfillResetPassPurchase(
			paymentIntentFixture({ id: "pi_wrong_amount", amount: 100 }),
		);

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(0);
		const txs = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(txs).toHaveLength(0);
	});

	it("refuses fulfilment for an unknown tier in the metadata", async () => {
		await insertOrg();

		await fulfillResetPassPurchase(
			paymentIntentFixture({
				id: "pi_bad_tier",
				metadata: {
					organizationId: ORG_ID,
					kind: "dev_plan_reset_pass",
					devPlan: "enterprise",
				},
			}),
		);

		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("ignores payment intents of a different kind", async () => {
		await insertOrg();

		await fulfillResetPassPurchase(
			paymentIntentFixture({
				id: "pi_other_kind",
				metadata: { organizationId: ORG_ID, kind: "top_up", devPlan: "pro" },
			}),
		);

		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});
});

describe("reset pass lifecycle and status", () => {
	let token: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env.DEV_PLAN_CREDITS_MULTIPLIER = "3";
		token = await createTestUser();
	});

	afterEach(async () => {
		if (originalMultiplier === undefined) {
			delete process.env.DEV_PLAN_CREDITS_MULTIPLIER;
		} else {
			process.env.DEV_PLAN_CREDITS_MULTIPLIER = originalMultiplier;
		}
		await db.delete(tables.transaction);
		await deleteAll();
	});

	async function insertPassPurchaseTransaction(paymentIntentId: string) {
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "dev_plan_reset_pass",
			amount: DEV_PLAN_RESET_PASS_PRICES.pro.toString(),
			currency: "USD",
			status: "completed",
			stripePaymentIntentId: paymentIntentId,
			description: "DevPass Reset Pass (PRO)",
		});
	}

	function chargeRefundedEvent(paymentIntentId: string, refunded = true) {
		return {
			data: {
				object: {
					id: "ch_reset_pass",
					payment_intent: paymentIntentId,
					refunded,
				},
			},
		} as unknown as Stripe.ChargeRefundedEvent;
	}

	it("claws back an unredeemed pass on a full refund without cancelling the plan", async () => {
		await insertOrg({ devPlanResetPassesPro: 2 });
		await insertPassPurchaseTransaction("pi_refund_full");
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{
					id: "re_full",
					amount: PRO_PASS_CENTS,
					reason: "requested_by_customer",
				},
			],
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: "pi_refund_full",
			metadata: {
				organizationId: ORG_ID,
				kind: "dev_plan_reset_pass",
				devPlan: "pro",
			},
		});

		await handleChargeRefunded(chargeRefundedEvent("pi_refund_full"));

		const org = await getOrg();
		expect(org.devPlanResetPassesPro).toBe(1);
		// A one-off pass refund must never tear down the whole subscription.
		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();

		const refundRows = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "subscription_refund" },
			},
		});
		expect(refundRows).toHaveLength(1);
		expect(refundRows[0].stripeRefundId).toBe("re_full");
		// Named after the refunded purchase, not a generic "Credit refund".
		expect(refundRows[0].description).toBe("Refund: DevPass Reset Pass (PRO)");
	});

	it("names the refunded purchase in the invoices list", async () => {
		await insertOrg({ devPlanResetPassesPro: 2 });
		await insertPassPurchaseTransaction("pi_refund_listed");
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_listed", amount: PRO_PASS_CENTS, reason: null }],
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: "pi_refund_listed",
			metadata: {
				organizationId: ORG_ID,
				kind: "dev_plan_reset_pass",
				devPlan: "pro",
			},
		});

		await handleChargeRefunded(chargeRefundedEvent("pi_refund_listed"));
		// Rows stored before buildRefundDescription carry the generic wording;
		// the list must rebuild the name from the original, not echo the column.
		await db
			.update(tables.transaction)
			.set({
				description: `Credit refund: $${DEV_PLAN_RESET_PASS_PRICES.pro.toFixed(2)} (100.0% of original purchase)`,
			})
			.where(eq(tables.transaction.stripeRefundId, "re_listed"));

		const res = await app.request("/dev-plans/invoices", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		const body = await res.json();

		const refundRow = body.invoices.find(
			(i: { type: string }) => i.type === "subscription_refund",
		);
		expect(refundRow).toBeDefined();
		expect(refundRow.description).toBe("Refund: DevPass Reset Pass (PRO)");
	});

	it("clamps the claw-back at zero when the pass was already redeemed", async () => {
		await insertOrg({ devPlanResetPassesPro: 0 });
		await insertPassPurchaseTransaction("pi_refund_redeemed");
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_redeemed", amount: PRO_PASS_CENTS, reason: null }],
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: "pi_refund_redeemed",
			metadata: {
				organizationId: ORG_ID,
				kind: "dev_plan_reset_pass",
				devPlan: "pro",
			},
		});

		await handleChargeRefunded(chargeRefundedEvent("pi_refund_redeemed"));

		expect((await getOrg()).devPlanResetPassesPro).toBe(0);
	});

	it("keeps the pass on a partial refund", async () => {
		await insertOrg({ devPlanResetPassesPro: 1 });
		await insertPassPurchaseTransaction("pi_refund_partial");
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_partial", amount: 1000, reason: null }],
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: "pi_refund_partial",
			metadata: {
				organizationId: ORG_ID,
				kind: "dev_plan_reset_pass",
				devPlan: "pro",
			},
		});

		await handleChargeRefunded(chargeRefundedEvent("pi_refund_partial", false));

		expect((await getOrg()).devPlanResetPassesPro).toBe(1);
	});

	it("keeps purchased passes but expires included ones when the plan ends", async () => {
		await insertOrg({
			devPlanIncludedResetPassesUsed: 1,
			devPlanResetPassesPro: 2,
			devPlanResetPassesMax: 1,
		});

		await handleSubscriptionDeleted({
			data: {
				object: {
					id: SUBSCRIPTION_ID,
					customer: "cus_reset_pass",
					metadata: {
						organizationId: ORG_ID,
						subscriptionType: "dev_plan",
					},
				},
			},
		} as unknown as Stripe.CustomerSubscriptionDeletedEvent);

		const org = await getOrg();
		expect(org.devPlan).toBe("none");
		// The included-pass counter clears so a future resubscribe starts with
		// the full per-cycle grant.
		expect(org.devPlanIncludedResetPassesUsed).toBe(0);
		// Paid inventory survives the plan ending.
		expect(org.devPlanResetPassesPro).toBe(2);
		expect(org.devPlanResetPassesMax).toBe(1);
	});

	it("reports tier-bound inventory and pricing in the status endpoint", async () => {
		await insertOrg({
			devPlanPremiumCreditsUsed: "12.30",
			devPlanPremiumWeekStart: new Date(),
			devPlanIncludedResetPassesUsed: 1,
			devPlanResetPassesLite: 5,
			devPlanResetPassesPro: 3,
		});

		const res = await app.request("/dev-plans/status", {
			headers: { Cookie: token },
		});
		expect(res.status).toBe(200);
		const body = await res.json();

		// Only the pro inventory counts while the org is on pro.
		expect(body.devPlanResetPasses).toBe(3);
		expect(body.devPlanIncludedResetPasses).toBe(
			DEV_PLAN_INCLUDED_RESET_PASSES.pro,
		);
		expect(body.devPlanIncludedResetPassesRemaining).toBe(0);
		expect(body.devPlanResetPassPrice).toBe(DEV_PLAN_RESET_PASS_PRICES.pro);
		expect(body.devPlanPremiumCreditsUsed).toBe("12.30");
		expect(body.devPlanPremiumWeekResetsAt).not.toBeNull();
	});
});
