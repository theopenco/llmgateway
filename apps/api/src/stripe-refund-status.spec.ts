import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, eq, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import { app } from "./index.js";
import {
	handleChargeRefunded,
	handleChargeRefundUpdated,
	handleEndUserTopUpSucceeded,
	stripeRoutes,
} from "./stripe.js";
import {
	createTestUser,
	deleteAll,
	holdWalletVideoForTests,
} from "./testing.js";
import { buildInvoiceDataForTransaction } from "./utils/invoice.js";

import type * as PaymentsModule from "./routes/payments.js";
import type * as DiscordModule from "./utils/discord.js";
import type Stripe from "stripe";

const stripeMock = vi.hoisted(() => ({
	refunds: { list: vi.fn() },
	invoicePayments: { list: vi.fn() },
	webhooks: { constructEvent: vi.fn() },
	subscriptions: { cancel: vi.fn() },
}));

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return { ...original, getStripe: () => stripeMock };
});

// Importing the app loads payments.js through other module paths that the
// mock above does not reliably intercept; mocking the `stripe` package hands
// every real getStripe() this client too.
vi.mock("stripe", () => ({
	default: function MockStripe() {
		return stripeMock;
	},
}));
process.env.STRIPE_SECRET_KEY ||= "sk_test_mock";
process.env.STRIPE_SECRET_KEY_TEST ||= "sk_test_mock";

vi.mock("./posthog.js", () => ({
	posthog: { capture: vi.fn(), groupIdentify: vi.fn() },
}));

// Keep refund notifications off the real Discord webhook.
vi.mock("./utils/discord.js", async (importOriginal) => ({
	...(await importOriginal<typeof DiscordModule>()),
	notifyRefund: vi.fn(),
}));

const ORG_ID = "refund-status-org";
const REFERRER_ID = "refund-status-referrer";
const PI = "pi_refund_status";
const REFUND_ID = "re_refund_status";

type RefundUpdateType =
	"charge.refund.updated" | "refund.updated" | "refund.failed";

function chargeRefunded(): Stripe.ChargeRefundedEvent {
	return {
		id: "evt_charge_refunded",
		type: "charge.refunded",
		data: {
			object: {
				id: "ch_refund_status",
				payment_intent: PI,
				customer: "cus_refund_status",
				refunded: true,
				amount: 2625,
				amount_captured: 2625,
				invoice: null,
				metadata: { type: "credit_topup", organizationId: ORG_ID },
			},
		},
	} as unknown as Stripe.ChargeRefundedEvent;
}

function refundUpdated(
	status: Stripe.Refund["status"],
	failureReason?: string,
	type: RefundUpdateType = "charge.refund.updated",
): Stripe.ChargeRefundUpdatedEvent {
	return {
		id: `evt_${type}`,
		type,
		data: {
			object: {
				id: REFUND_ID,
				status,
				failure_reason: failureReason ?? null,
			},
		},
	} as unknown as Stripe.ChargeRefundUpdatedEvent;
}

function listedRefund(status: Stripe.Refund["status"]) {
	return {
		data: [
			{
				id: REFUND_ID,
				amount: 2625,
				currency: "usd",
				reason: "requested_by_customer",
				status,
			},
		],
		has_more: false,
	};
}

async function seedTopUp(status: "completed" | "pending" | "failed") {
	await db.insert(tables.transaction).values({
		organizationId: ORG_ID,
		type: "credit_topup",
		amount: "26.25",
		creditAmount: "25",
		currency: "USD",
		status,
		stripePaymentIntentId: PI,
	});
}

async function org(id = ORG_ID) {
	return await db.query.organization.findFirst({ where: { id: { eq: id } } });
}

async function refundRows() {
	return await db.query.transaction.findMany({
		where: {
			organizationId: { eq: ORG_ID },
			type: { in: ["credit_refund", "subscription_refund"] },
		},
	});
}

// Book the refund through charge.refunded, as Stripe would first.
async function bookRefund() {
	await seedTopUp("completed");
	await handleChargeRefunded(chargeRefunded());
	expect((await org())?.credits).toBe("0");
}

describe("credit top-up refund status", () => {
	// The admin session reads the gross revenue figures.
	let cookie: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		cookie = await createTestUser();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Refund Org",
			billingEmail: "billing@refund.test",
			credits: "25",
		});
		stripeMock.invoicePayments.list.mockResolvedValue({ data: [] });
		stripeMock.refunds.list.mockResolvedValue(listedRefund("pending"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test.each(["failed", "canceled"] as const)(
		"a refund that is %s later is marked failed and its credits come back",
		async (status) => {
			await bookRefund();

			await handleChargeRefundUpdated(
				refundUpdated(status, "expired_or_canceled_card"),
			);
			// refund.failed reports the same change; it must not restore twice.
			await handleChargeRefundUpdated(
				refundUpdated(status, "expired_or_canceled_card", "refund.failed"),
			);

			const [refund] = await refundRows();
			expect(refund?.status).toBe("failed");
			expect((await org())?.credits).toBe("25");
		},
	);

	test("concurrent deliveries of the failure restore the credits once", async () => {
		await bookRefund();

		await Promise.all(
			(
				["charge.refund.updated", "refund.updated", "refund.failed"] as const
			).map((type) =>
				handleChargeRefundUpdated(
					refundUpdated("failed", "lost_or_stolen_card", type),
				),
			),
		);

		expect((await org())?.credits).toBe("25");
	});

	test("a refund failed by a dispute stays booked for manual settlement", async () => {
		await bookRefund();

		await handleChargeRefundUpdated(
			refundUpdated("failed", "charge_for_pending_refund_disputed"),
		);

		const [refund] = await refundRows();
		expect(refund?.status).toBe("completed");
		expect((await org())?.credits).toBe("0");
	});

	test("a succeeded refund update changes nothing", async () => {
		await bookRefund();

		await handleChargeRefundUpdated(refundUpdated("succeeded"));

		const [refund] = await refundRows();
		expect(refund?.status).toBe("completed");
		expect((await org())?.credits).toBe("0");
	});

	test("a refund that fails while charge.refunded is booking it is reversed", async () => {
		await seedTopUp("completed");
		// Pending when the handler reads the refunds; failed by the time the
		// row is committed, after refund.failed found nothing to reverse.
		stripeMock.refunds.list
			.mockResolvedValueOnce(listedRefund("pending"))
			.mockResolvedValueOnce(listedRefund("failed"));
		await handleChargeRefundUpdated(
			refundUpdated("failed", "expired_or_canceled_card", "refund.failed"),
		);

		await handleChargeRefunded(chargeRefunded());

		const [refund] = await refundRows();
		expect(refund?.status).toBe("failed");
		expect((await org())?.credits).toBe("25");
	});

	test("a failed re-check after booking still finishes the delivery", async () => {
		await seedTopUp("completed");
		stripeMock.refunds.list
			.mockResolvedValueOnce(listedRefund("succeeded"))
			.mockRejectedValueOnce(new Error("Stripe unavailable"));

		await handleChargeRefunded(chargeRefunded());

		const [refund] = await refundRows();
		expect(refund?.status).toBe("completed");
		expect((await org())?.credits).toBe("0");
	});

	test("a redelivered charge.refunded settles a refund that failed after booking", async () => {
		await bookRefund();
		stripeMock.refunds.list.mockResolvedValue(listedRefund("failed"));

		await handleChargeRefunded(chargeRefunded());

		const [refund] = await refundRows();
		expect(refund?.status).toBe("failed");
		expect((await org())?.credits).toBe("25");
	});

	describe("plan refunds next to a failed refund", () => {
		const PLAN_PI = "pi_plan_refund";

		async function seedPlan() {
			await db
				.update(tables.organization)
				.set({
					devPlan: "pro",
					devPlanCreditsLimit: "237",
					devPlanStripeSubscriptionId: "sub_plan_refund",
				})
				.where(eq(tables.organization.id, ORG_ID));
			await db.insert(tables.transaction).values({
				organizationId: ORG_ID,
				type: "dev_plan_start",
				amount: "26.25",
				currency: "USD",
				status: "completed",
				stripePaymentIntentId: PLAN_PI,
			});
		}

		// The event still says `refunded: true` from the $15 refund that failed.
		function planChargeRefunded(): Stripe.ChargeRefundedEvent {
			return {
				id: "evt_plan_refunded",
				type: "charge.refunded",
				data: {
					object: {
						id: "ch_plan_refund",
						payment_intent: PLAN_PI,
						refunded: true,
						amount: 2625,
						amount_captured: 2625,
						invoice: null,
						metadata: {},
					},
				},
			} as unknown as Stripe.ChargeRefundedEvent;
		}

		function planRefunds(succeededAmount: number) {
			return {
				data: [
					{
						id: "re_plan_ok",
						amount: succeededAmount,
						currency: "usd",
						status: "succeeded",
					},
					{
						id: "re_plan_failed",
						amount: 1500,
						currency: "usd",
						status: "failed",
					},
				],
				has_more: false,
			};
		}

		test("a partial refund next to a failed one does not cancel the plan", async () => {
			await seedPlan();
			stripeMock.refunds.list.mockResolvedValue(planRefunds(1125));

			await handleChargeRefunded(planChargeRefunded());

			const [refund] = await refundRows();
			expect(refund?.stripeRefundId).toBe("re_plan_ok");
			expect(refund?.type).toBe("subscription_refund");
			expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
		});

		test("a full refund next to a failed one still cancels the plan", async () => {
			await seedPlan();
			stripeMock.refunds.list.mockResolvedValue(planRefunds(2625));

			await handleChargeRefunded(planChargeRefunded());

			expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith(
				"sub_plan_refund",
			);
		});
	});

	test("a failed refund gives back the referrer's clawed-back earnings", async () => {
		await db.insert(tables.organization).values({
			id: REFERRER_ID,
			name: "Referrer",
			billingEmail: "referrer@refund.test",
			credits: "10",
			referralEarnings: "1",
		});
		await db.insert(tables.referral).values({
			referrerOrganizationId: REFERRER_ID,
			referredOrganizationId: ORG_ID,
		});

		await bookRefund();
		const [booked] = await refundRows();
		expect(Number(booked?.referralClawback)).toBe(0.2625);
		expect(Number((await org(REFERRER_ID))?.credits)).toBe(9.7375);

		await handleChargeRefundUpdated(refundUpdated("failed", "declined"));
		await handleChargeRefundUpdated(
			refundUpdated("failed", "declined", "refund.failed"),
		);

		const referrer = await org(REFERRER_ID);
		expect(Number(referrer?.credits)).toBe(10);
		expect(Number(referrer?.referralEarnings)).toBe(1);
	});

	test("a failed DevPass refund raises an alert after the side effects ran", async () => {
		const errorSpy = vi.spyOn(logger, "error");
		const [plan] = await db
			.insert(tables.transaction)
			.values({
				organizationId: ORG_ID,
				type: "dev_plan_start",
				amount: "79",
				currency: "USD",
				status: "completed",
			})
			.returning();
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "subscription_refund",
			amount: "79",
			creditAmount: "0",
			currency: "USD",
			status: "completed",
			stripeRefundId: REFUND_ID,
			relatedTransactionId: plan.id,
		});

		await handleChargeRefundUpdated(refundUpdated("failed", "declined"));

		const [refund] = await refundRows();
		expect(refund?.status).toBe("failed");
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Plan refund failed"),
			expect.objectContaining({ originalType: "dev_plan_start" }),
		);
	});

	test("a failed wallet refund booked before clawback amounts were stored raises an alert", async () => {
		const errorSpy = vi.spyOn(logger, "error");
		await db.insert(tables.project).values({
			id: "refund-status-project",
			name: "Wallet Project",
			organizationId: ORG_ID,
			endUserEnabled: true,
		});
		await db.insert(tables.endCustomer).values({
			id: "refund-status-customer",
			organizationId: ORG_ID,
			projectId: "refund-status-project",
			externalId: "ext-refund",
			mode: "live",
		});
		await db.insert(tables.wallet).values({
			id: "refund-status-wallet",
			endCustomerId: "refund-status-customer",
			projectId: "refund-status-project",
			organizationId: ORG_ID,
			mode: "live",
			balance: "0",
		});
		await db.insert(tables.walletLedger).values({
			walletId: "refund-status-wallet",
			endCustomerId: "refund-status-customer",
			organizationId: ORG_ID,
			type: "reversal",
			amount: "-10",
			balanceAfter: "0",
			stripePaymentIntentId: PI,
			stripeRefundId: REFUND_ID,
		});

		await handleChargeRefundUpdated(refundUpdated("failed", "declined"));

		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("predates stored clawback amounts"),
			expect.objectContaining({ walletId: "refund-status-wallet" }),
		);
	});

	test("a dashboard refund that beats the top-up webhook is booked on retry", async () => {
		// Refunded in the Stripe dashboard before checkout.session.completed
		// recorded the purchase: throw so Stripe redelivers the event.
		await expect(handleChargeRefunded(chargeRefunded())).rejects.toThrow(
			"not booked yet",
		);
		expect(await refundRows()).toHaveLength(0);

		await seedTopUp("completed");
		await handleChargeRefunded(chargeRefunded());

		const [refund] = await refundRows();
		expect(refund?.stripeRefundId).toBe(REFUND_ID);
		expect(refund?.creditAmount).toBe("-25");
		expect((await org())?.credits).toBe("0");
	});

	test.each(["pending", "failed"] as const)(
		"a refund while the top-up row is still %s is retried, not dropped",
		async (status) => {
			// An auto top-up row stays pending until payment_intent.succeeded,
			// and a declined attempt on the same PaymentIntent leaves a failed one.
			await seedTopUp(status);

			await expect(handleChargeRefunded(chargeRefunded())).rejects.toThrow(
				"not booked yet",
			);
			expect(await refundRows()).toHaveLength(0);
		},
	);

	describe("end-user wallet refunds", () => {
		const WALLET_PI = "pi_wallet_refund";

		function walletChargeRefunded(): Stripe.ChargeRefundedEvent {
			return {
				id: "evt_wallet_refunded",
				type: "charge.refunded",
				data: {
					object: {
						id: "ch_wallet_refund",
						payment_intent: WALLET_PI,
						amount: 1200,
						amount_refunded: 1200,
						currency: "usd",
					},
				},
			} as unknown as Stripe.ChargeRefundedEvent;
		}

		function walletRefundList(status: Stripe.Refund["status"]) {
			return {
				data: [{ id: REFUND_ID, amount: 1200, currency: "usd", status }],
				has_more: false,
			};
		}

		// Top up $10 (+$2 margin, +$5 developer-funded bonus), then spend $3 of
		// the $15, so the refund's reversal is clamped.
		async function seedWalletTopUp(mode: "live" | "test") {
			await db.insert(tables.project).values({
				id: "refund-status-project",
				name: "Wallet Project",
				organizationId: ORG_ID,
				endUserEnabled: true,
				endUserTopUpBonusPercent: "50",
			});
			await db.insert(tables.endCustomer).values({
				id: "refund-status-customer",
				organizationId: ORG_ID,
				projectId: "refund-status-project",
				externalId: "ext-refund",
				mode,
			});
			await db.insert(tables.wallet).values({
				id: "refund-status-wallet",
				endCustomerId: "refund-status-customer",
				projectId: "refund-status-project",
				organizationId: ORG_ID,
				mode,
				balance: "0",
			});
			await handleEndUserTopUpSucceeded(
				{
					id: WALLET_PI,
					amount: 1200,
					metadata: {
						kind: "end_user_topup",
						walletId: "refund-status-wallet",
						netCredited: "10",
						developerMargin: "2",
						bonusCredited: "5",
					},
				} as unknown as Stripe.PaymentIntent,
				mode,
			);
			await db
				.update(tables.wallet)
				.set({ balance: sql`${tables.wallet.balance} - 3` });
		}

		beforeEach(() => {
			vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "admin@example.com");
		});

		// Every balance and ledger total the refund and its undo touch, and the
		// admin gross revenue figures, which count only positive rows.
		async function snapshot() {
			const res = await app.request("/admin/metrics", {
				headers: { Cookie: cookie },
			});
			expect(res.status).toBe(200);
			const metrics = (await res.json()) as {
				grossCreditsRevenue: number;
				grossSdkPaymentsRevenue: number;
			};
			const [wallet] = await db.select().from(tables.wallet);
			const owner = await org();
			const rows = await db.query.transaction.findMany({
				where: { organizationId: { eq: ORG_ID } },
			});
			const total = (type: string) =>
				rows
					.filter((t) => t.type === type && t.status === "completed")
					.reduce((sum, t) => sum + Number(t.amount), 0)
					.toFixed(6);
			return {
				grossCredits: metrics.grossCreditsRevenue,
				grossSdk: metrics.grossSdkPaymentsRevenue,
				wallet: Number(wallet.balance),
				credits: Number(owner?.credits),
				margin: Number(owner?.endUserMarginBalance),
				topups: total("end_user_topup"),
				marginRefunds: total("end_user_refund"),
				bonuses: total("end_user_bonus"),
			};
		}

		test.each(["live", "test"] as const)(
			"a failed %s wallet refund is undone exactly once",
			async (mode) => {
				await seedWalletTopUp(mode);
				vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
				const orgPart = await holdWalletVideoForTests(
					ORG_ID,
					"refund-status-wallet",
				);
				const before = await snapshot();
				const endUserOnly = mode === "test";
				// The $12 live charge is SDK revenue; sandbox money is not.
				expect(before.grossSdk).toBe(endUserOnly ? 0 : 12);
				stripeMock.refunds.list.mockResolvedValue(
					walletRefundList("succeeded"),
				);

				await handleChargeRefunded(walletChargeRefunded(), { endUserOnly });
				const [reversal] = await db.query.walletLedger.findMany({
					where: { type: { eq: "reversal" } },
				});
				// Live: $12 left, all $10 paid plus $2 of the $5 bonus. Sandbox
				// top-ups get no bonus, so $7 is left.
				expect(Number(reversal?.amount)).toBe(endUserOnly ? -7 : -12);
				expect(Number(reversal?.bonusClawback)).toBe(endUserOnly ? 0 : 2);
				expect(Number(reversal?.marginClawback)).toBe(endUserOnly ? 0 : 2);
				expect(await snapshot()).not.toEqual(before);
				await vi.waitFor(async () => expect(await orgPart()).toBe(20));

				await Promise.all(
					(["charge.refund.updated", "refund.failed"] as const).map((type) =>
						handleChargeRefundUpdated(
							refundUpdated("failed", "declined", type),
							{ endUserOnly },
						),
					),
				);
				await handleChargeRefundUpdated(
					refundUpdated("failed", "declined", "refund.updated"),
					{ endUserOnly },
				);

				expect(await snapshot()).toEqual(before);
				await vi.waitFor(async () =>
					expect(await orgPart()).toBe(20 - before.wallet),
				);
				const adjustments = await db.query.walletLedger.findMany({
					where: { type: { eq: "adjustment" } },
				});
				expect(adjustments).toHaveLength(1);
				// Only the rows the refund wrote were marked failed.
				const failed = await db.query.transaction.findMany({
					where: { status: { eq: "failed" } },
				});
				expect(failed.map((t) => t.type).sort()).toEqual(
					endUserOnly
						? []
						: ["end_user_bonus", "end_user_refund", "end_user_topup"],
				);
			},
		);

		test("the margin claw-back's credit note shows the accrued margin", async () => {
			await seedWalletTopUp("live");
			stripeMock.refunds.list.mockResolvedValue(walletRefundList("succeeded"));
			await handleChargeRefunded(walletChargeRefunded());

			const clawback = await db.query.transaction.findFirst({
				where: { type: { eq: "end_user_refund" } },
			});
			// Resolved the way the invoice route resolves it.
			const original = clawback?.relatedTransactionId
				? await db.query.transaction.findFirst({
						where: { id: { eq: clawback.relatedTransactionId } },
					})
				: null;
			const note = buildInvoiceDataForTransaction(
				clawback!,
				{
					id: ORG_ID,
					name: "Refund Org",
					billingEmail: "billing@refund.test",
					billingCompany: null,
					billingAddress: null,
					billingTaxId: null,
					billingNotes: null,
				},
				original,
			);

			// A full refund takes back all $2 of the margin the top-up accrued.
			expect(note.documentType).toBe("credit_note");
			expect(note.originalAmount).toBe(2);
			expect(note.refundPercentage).toBe(100);
			expect(note.lineItems).toEqual([
				{
					description:
						"Refund — End-user top-up margin (wallet refund-status-wallet)",
					amount: -2,
				},
			]);
		});

		test("a live refund.failed never undoes a sandbox wallet reversal", async () => {
			await seedWalletTopUp("test");
			stripeMock.refunds.list.mockResolvedValue(walletRefundList("succeeded"));
			await handleChargeRefunded(walletChargeRefunded(), { endUserOnly: true });
			const reversed = await snapshot();

			await handleChargeRefundUpdated(refundUpdated("failed", "declined"));

			expect(await snapshot()).toEqual(reversed);
		});

		test("a wallet refund that fails while it is being reversed is undone", async () => {
			await seedWalletTopUp("live");
			const before = await snapshot();
			// Neither the refund nor its undoing waits for Redis.
			vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
			vi.spyOn(redisClient, "sendCommand").mockReturnValue(
				new Promise(() => undefined),
			);
			// Succeeded when the handler reads the refunds; failed by the time the
			// reversal is committed, after refund.failed found nothing to undo.
			stripeMock.refunds.list
				.mockResolvedValueOnce(walletRefundList("succeeded"))
				.mockResolvedValueOnce(walletRefundList("failed"));
			await handleChargeRefundUpdated(
				refundUpdated("failed", "declined", "refund.failed"),
			);

			await handleChargeRefunded(walletChargeRefunded());

			expect(await snapshot()).toEqual(before);
		});

		test("a failed wallet re-check throws, and the redelivery undoes the refund", async () => {
			await seedWalletTopUp("live");
			const before = await snapshot();
			stripeMock.refunds.list
				.mockResolvedValueOnce(walletRefundList("succeeded"))
				.mockRejectedValueOnce(new Error("Stripe unavailable"));
			await expect(
				handleChargeRefunded(walletChargeRefunded()),
			).rejects.toThrow("Stripe unavailable");

			stripeMock.refunds.list.mockResolvedValue(walletRefundList("failed"));
			await handleChargeRefunded(walletChargeRefunded());

			expect(await snapshot()).toEqual(before);
		});

		test("a wallet refund failed by a dispute stays reversed", async () => {
			await seedWalletTopUp("live");
			stripeMock.refunds.list.mockResolvedValue(walletRefundList("succeeded"));
			await handleChargeRefunded(walletChargeRefunded());
			const reversed = await snapshot();

			await handleChargeRefundUpdated(
				refundUpdated("failed", "charge_for_pending_refund_disputed"),
			);

			expect(await snapshot()).toEqual(reversed);
		});
	});

	describe("webhook routing", () => {
		const header = `t=1,v1=${"a".repeat(64)}`;

		function routeAs(mode: "live" | "test", event: unknown) {
			vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_live");
			vi.stubEnv("STRIPE_WEBHOOK_SECRET_TEST", "whsec_test");
			stripeMock.webhooks.constructEvent.mockImplementation(
				(_body: string, _sig: string, secret: string) => {
					if (secret !== `whsec_${mode}`) {
						throw new Error("wrong secret");
					}
					return event;
				},
			);
		}

		async function deliver() {
			return await stripeRoutes.request("/webhook", {
				method: "POST",
				headers: { "stripe-signature": header },
				body: "{}",
			});
		}

		test.each([
			"charge.refund.updated",
			"refund.updated",
			"refund.failed",
		] as const)("a live %s event reverses the failed refund", async (type) => {
			await bookRefund();
			routeAs("live", refundUpdated("failed", "declined", type));

			expect((await deliver()).status).toBe(200);

			const [refund] = await refundRows();
			expect(refund?.status).toBe("failed");
			expect((await org())?.credits).toBe("25");
		});

		test("a test-mode refund.failed never touches live org refunds", async () => {
			await bookRefund();
			routeAs("test", refundUpdated("failed", "declined", "refund.failed"));

			expect((await deliver()).status).toBe(200);

			const [refund] = await refundRows();
			expect(refund?.status).toBe("completed");
			expect((await org())?.credits).toBe("0");
		});
	});
});
