import { Decimal } from "decimal.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, sql, tables } from "@llmgateway/db";

import {
	handleChargeRefunded,
	handleEndUserTopUpRefunded,
	handleEndUserTopUpSucceeded,
} from "./stripe.js";
import { deleteAll, holdWalletVideoForTests } from "./testing.js";

import type * as PaymentsModule from "./routes/payments.js";
import type Stripe from "stripe";

const stripeMock = vi.hoisted(() => ({
	refunds: { list: vi.fn() },
}));
const getStripeMock = vi.hoisted(() => vi.fn());

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: getStripeMock,
	};
});

const ORG_ID = "bonus-org-id";
const PROJECT_ID = "bonus-project-id";

interface TopUpMetadata {
	walletId: string;
	netCredited: string;
	developerMargin?: string;
	platformFee?: string;
	bonusCredited?: string;
}

function makeTopUpIntent(
	id: string,
	amount: number,
	metadata: TopUpMetadata,
): Stripe.PaymentIntent {
	return {
		id,
		amount,
		metadata: {
			kind: "end_user_topup",
			...metadata,
		},
	} as unknown as Stripe.PaymentIntent;
}

async function seedWallet(opts: {
	walletId: string;
	customerId: string;
	externalId: string;
	mode: "live" | "test";
}) {
	await db.insert(tables.endCustomer).values({
		id: opts.customerId,
		organizationId: ORG_ID,
		projectId: PROJECT_ID,
		externalId: opts.externalId,
		mode: opts.mode,
	});

	await db.insert(tables.wallet).values({
		id: opts.walletId,
		endCustomerId: opts.customerId,
		projectId: PROJECT_ID,
		organizationId: ORG_ID,
		mode: opts.mode,
		balance: "0",
	});
}

async function getOrgCredits(): Promise<number> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
	return Number(org?.credits ?? "0");
}

async function getWalletBalance(walletId: string): Promise<number> {
	const wallet = await db.query.wallet.findFirst({
		where: { id: { eq: walletId } },
	});
	return Number(wallet?.balance ?? "0");
}

async function getMarginBalance(): Promise<string> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
	return new Decimal(org?.endUserMarginBalance ?? 0).toString();
}

/** Refunds on the charge, newest first, as Stripe lists them. */
function mockChargeRefunds(refunds: { id: string; amount: number }[]) {
	stripeMock.refunds.list.mockResolvedValue({
		data: refunds.map((refund) => ({
			...refund,
			currency: "usd",
			status: "succeeded",
		})),
		has_more: false,
	});
}

function chargeRefundedEvent(
	paymentIntentId: string,
	amount: number,
	amountRefunded: number,
): Stripe.ChargeRefundedEvent {
	return {
		data: {
			object: {
				id: `ch_${paymentIntentId}`,
				payment_intent: paymentIntentId,
				amount,
				amount_refunded: amountRefunded,
				currency: "usd",
			},
		},
	} as unknown as Stripe.ChargeRefundedEvent;
}

describe("end-user top-up bonus", () => {
	beforeEach(async () => {
		stripeMock.refunds.list.mockReset();
		getStripeMock.mockReset();
		getStripeMock.mockReturnValue(stripeMock);

		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Bonus Org",
			billingEmail: "bonus@example.com",
			credits: "100",
		});

		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "Bonus Project",
			organizationId: ORG_ID,
			endUserEnabled: true,
			endUserTopUpBonusPercent: "50",
		});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await deleteAll();
	});

	test("credits the bonus and debits the developer org credits (live wallet)", async () => {
		await seedWallet({
			walletId: "wallet-live",
			customerId: "cust-live",
			externalId: "ext-live",
			mode: "live",
		});

		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_bonus_live", 1000, {
				walletId: "wallet-live",
				netCredited: "10",
				bonusCredited: "5",
			}),
		);

		// $10 paid + $5 bonus of spend power.
		expect(await getWalletBalance("wallet-live")).toBe(15);
		// The $5 bonus is funded from the org's credit balance.
		expect(await getOrgCredits()).toBe(95);

		const ledger = await db.query.walletLedger.findMany({
			where: { walletId: { eq: "wallet-live" } },
		});
		const topup = ledger.find((r) => r.type === "topup");
		const bonus = ledger.find((r) => r.type === "bonus");
		expect(Number(topup?.amount)).toBe(10);
		expect(Number(bonus?.amount)).toBe(5);

		const bonusTxn = await db.query.transaction.findFirst({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "end_user_bonus" },
			},
		});
		expect(Number(bonusTxn?.creditAmount)).toBe(-5);
	});

	test("caps the bonus at the org's available credits", async () => {
		await db
			.update(tables.organization)
			.set({ credits: "3" })
			.where(eq(tables.organization.id, ORG_ID));

		await seedWallet({
			walletId: "wallet-cap",
			customerId: "cust-cap",
			externalId: "ext-cap",
			mode: "live",
		});

		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_bonus_cap", 1000, {
				walletId: "wallet-cap",
				netCredited: "10",
				bonusCredited: "5",
			}),
		);

		// Only $3 of bonus could be funded, so the wallet gets $10 + $3.
		expect(await getWalletBalance("wallet-cap")).toBe(13);
		expect(await getOrgCredits()).toBe(0);
	});

	test("never applies a bonus to a test-mode wallet", async () => {
		await seedWallet({
			walletId: "wallet-test",
			customerId: "cust-test",
			externalId: "ext-test",
			mode: "test",
		});

		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_bonus_test", 1000, {
				walletId: "wallet-test",
				netCredited: "10",
				bonusCredited: "5",
			}),
			"test",
		);

		expect(await getWalletBalance("wallet-test")).toBe(10);
		// Org credits are untouched for sandbox top-ups.
		expect(await getOrgCredits()).toBe(100);

		const bonus = await db.query.walletLedger.findFirst({
			where: { walletId: { eq: "wallet-test" }, type: { eq: "bonus" } },
		});
		expect(bonus).toBeUndefined();
	});

	test("ignores a sandbox top-up that names a live wallet", async () => {
		await seedWallet({
			walletId: "wallet-live-sandbox",
			customerId: "cust-live-sandbox",
			externalId: "ext-live-sandbox",
			mode: "live",
		});

		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_sandbox_live", 1000, {
				walletId: "wallet-live-sandbox",
				netCredited: "10",
				bonusCredited: "5",
			}),
			"test",
		);

		expect(await getWalletBalance("wallet-live-sandbox")).toBe(0);
		expect(await getOrgCredits()).toBe(100);
	});

	test("ignores a sandbox refund of a live top-up", async () => {
		await seedWallet({
			walletId: "wallet-live-refund",
			customerId: "cust-live-refund",
			externalId: "ext-live-refund",
			mode: "live",
		});
		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_live_refund", 1000, {
				walletId: "wallet-live-refund",
				netCredited: "10",
			}),
		);

		await handleChargeRefunded(
			{
				data: {
					object: {
						id: "ch_live_refund",
						payment_intent: "pi_live_refund",
						amount: 1000,
						amount_refunded: 1000,
						refunds: { data: [{ amount: 1000 }] },
					},
				},
			} as unknown as Stripe.ChargeRefundedEvent,
			{ endUserOnly: true },
		);

		expect(await getWalletBalance("wallet-live-refund")).toBe(10);
	});

	test("claws back the bonus and restores org credits on refund", async () => {
		vi.stubEnv("GATEWAY_SPEND_CAPS_ENABLED", "true");
		await seedWallet({
			walletId: "wallet-refund",
			customerId: "cust-refund",
			externalId: "ext-refund",
			mode: "live",
		});
		const orgPart = await holdWalletVideoForTests(ORG_ID, "wallet-refund");
		expect(await orgPart()).toBe(20);

		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_bonus_refund", 1000, {
				walletId: "wallet-refund",
				netCredited: "10",
				bonusCredited: "5",
			}),
		);
		expect(await getWalletBalance("wallet-refund")).toBe(15);
		await vi.waitFor(async () => expect(await orgPart()).toBe(5));
		expect(await getOrgCredits()).toBe(95);

		const topUpRow = await db.query.walletLedger.findFirst({
			where: {
				stripePaymentIntentId: { eq: "pi_bonus_refund" },
				type: { eq: "topup" },
			},
		});
		expect(topUpRow).toBeDefined();

		await handleEndUserTopUpRefunded(topUpRow!, {
			id: "re_bonus_refund",
			amount: new Decimal(10),
		});

		// Both the paid top-up and the developer-funded bonus are pulled back.
		expect(await getWalletBalance("wallet-refund")).toBe(0);
		await vi.waitFor(async () => expect(await orgPart()).toBe(20));
		// The $5 bonus is returned to the org's credit balance.
		expect(await getOrgCredits()).toBe(100);
	});

	test("a partial refund reverses only its share, and later refunds the rest", async () => {
		await seedWallet({
			walletId: "wallet-partial",
			customerId: "cust-partial",
			externalId: "ext-partial",
			mode: "live",
		});

		// $12 paid: $10 credited, $1.50 developer margin, $0.50 platform fee, plus
		// a $5 developer-funded bonus.
		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_partial", 1200, {
				walletId: "wallet-partial",
				netCredited: "10",
				developerMargin: "1.5",
				platformFee: "0.5",
				bonusCredited: "5",
			}),
		);
		expect(await getWalletBalance("wallet-partial")).toBe(15);
		expect(await getOrgCredits()).toBe(95);
		expect(await getMarginBalance()).toBe("1.5");

		// A quarter of the payment is refunded.
		mockChargeRefunds([{ id: "re_partial_1", amount: 300 }]);
		await handleChargeRefunded(chargeRefundedEvent("pi_partial", 1200, 300));

		// A quarter of the credited amount and of the bonus comes back out.
		expect(await getWalletBalance("wallet-partial")).toBe(11.25);
		expect(await getOrgCredits()).toBe(96.25);
		expect(await getMarginBalance()).toBe("1.125");

		const revenueRows = await db.query.transaction.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				type: { eq: "end_user_topup" },
			},
		});
		const revenueReversal = revenueRows.find((row) =>
			new Decimal(row.amount ?? 0).isNeg(),
		);
		expect(revenueReversal?.amount).toBe("-3");
		expect(revenueReversal?.creditAmount).toBe("-2.5");

		// The rest is refunded; the redelivered first refund books nothing.
		mockChargeRefunds([
			{ id: "re_partial_2", amount: 900 },
			{ id: "re_partial_1", amount: 300 },
		]);
		await handleChargeRefunded(chargeRefundedEvent("pi_partial", 1200, 1200));
		await handleChargeRefunded(chargeRefundedEvent("pi_partial", 1200, 1200));

		expect(await getWalletBalance("wallet-partial")).toBe(0);
		expect(await getOrgCredits()).toBe(100);
		expect(await getMarginBalance()).toBe("0");

		const reversals = await db.query.walletLedger.findMany({
			where: { walletId: { eq: "wallet-partial" }, type: { eq: "reversal" } },
		});
		expect(
			reversals.map((row) => [row.stripeRefundId, row.amount]).sort(),
		).toEqual([
			["re_partial_1", "-3.75"],
			["re_partial_2", "-11.25"],
		]);

		// Each reversal records the share of the split its refund returned, so
		// SDK totals can net out partial refunds.
		const splits = reversals
			.map((row) =>
				[
					row.grossPaid,
					row.platformFee,
					row.developerMargin,
					row.netCredited,
				].map((value) => new Decimal(value ?? 0).toNumber()),
			)
			.sort((a, b) => a[0] - b[0]);
		expect(splits).toEqual([
			[3, 0.125, 0.375, 2.5],
			[9, 0.375, 1.125, 7.5],
		]);
	});

	test("partial refunds that add up to the payment reverse it exactly", async () => {
		await seedWallet({
			walletId: "wallet-thirds",
			customerId: "cust-thirds",
			externalId: "ext-thirds",
			mode: "live",
		});
		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_thirds", 300, {
				walletId: "wallet-thirds",
				netCredited: "1",
				developerMargin: "1.9",
				platformFee: "0.1",
				bonusCredited: "1",
			}),
		);
		expect(await getWalletBalance("wallet-thirds")).toBe(2);

		// Three equal refunds, each a third of the payment; rounding each third
		// on its own would leave a remainder behind.
		mockChargeRefunds([
			{ id: "re_thirds_3", amount: 100 },
			{ id: "re_thirds_2", amount: 100 },
			{ id: "re_thirds_1", amount: 100 },
		]);
		await handleChargeRefunded(chargeRefundedEvent("pi_thirds", 300, 300));

		expect(await getWalletBalance("wallet-thirds")).toBe(0);
		expect(await getOrgCredits()).toBe(100);
		expect(await getMarginBalance()).toBe("0");
	});

	test("skips a top-up already reversed in full before per-refund booking", async () => {
		await seedWallet({
			walletId: "wallet-legacy",
			customerId: "cust-legacy",
			externalId: "ext-legacy",
			mode: "live",
		});
		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_legacy", 1000, {
				walletId: "wallet-legacy",
				netCredited: "10",
			}),
		);
		// A reversal booked by the previous release carries no refund id.
		await db.insert(tables.walletLedger).values({
			walletId: "wallet-legacy",
			endCustomerId: "cust-legacy",
			organizationId: ORG_ID,
			type: "reversal",
			amount: "-10",
			balanceAfter: "0",
			stripePaymentIntentId: "pi_legacy",
		});
		await db
			.update(tables.wallet)
			.set({ balance: "4" })
			.where(eq(tables.wallet.id, "wallet-legacy"));

		mockChargeRefunds([{ id: "re_legacy", amount: 1000 }]);
		await handleChargeRefunded(chargeRefundedEvent("pi_legacy", 1000, 1000));

		expect(await getWalletBalance("wallet-legacy")).toBe(4);
	});

	test("lists a sandbox charge's refunds with the sandbox key", async () => {
		await seedWallet({
			walletId: "wallet-sandbox-refund",
			customerId: "cust-sandbox-refund",
			externalId: "ext-sandbox-refund",
			mode: "test",
		});
		await handleEndUserTopUpSucceeded(
			makeTopUpIntent("pi_sandbox_refund", 1000, {
				walletId: "wallet-sandbox-refund",
				netCredited: "10",
			}),
			"test",
		);

		mockChargeRefunds([{ id: "re_sandbox", amount: 400 }]);
		await handleChargeRefunded(
			chargeRefundedEvent("pi_sandbox_refund", 1000, 400),
			{ endUserOnly: true },
		);

		expect(getStripeMock).toHaveBeenCalledWith("test");
		expect(await getWalletBalance("wallet-sandbox-refund")).toBe(6);
	});

	describe("locks the organization before the wallet", () => {
		const waitForLockWait = async () =>
			await vi.waitFor(async () => {
				const waiting = await db
					.select({ pid: sql`pid` })
					.from(sql`pg_stat_activity`)
					.where(
						sql`datname = current_database() and wait_event_type = 'Lock'`,
					);
				expect(waiting.length).toBeGreaterThan(0);
			});

		/** Runs `change` while another transaction holds the organization. */
		const whileOrgIsLocked = async (change: () => Promise<void>) => {
			let running = Promise.resolve();
			await db.transaction(async (tx) => {
				await tx
					.select({ id: tables.organization.id })
					.from(tables.organization)
					.where(eq(tables.organization.id, ORG_ID))
					.for("update");
				running = change();
				await waitForLockWait();
				const [free] = await db
					.select({ id: tables.wallet.id })
					.from(tables.wallet)
					.for("update", { skipLocked: true });
				expect(free?.id).toBe("wallet-lock");
			});
			await running;
		};

		test.each([
			["plain", {}, 10],
			["with a bonus", { bonusCredited: "5" }, 15],
			["with a margin", { developerMargin: "2" }, 10],
		])("%s", async (_name, metadata, balance) => {
			await seedWallet({
				walletId: "wallet-lock",
				customerId: "cust-lock",
				externalId: "ext-lock",
				mode: "live",
			});

			await whileOrgIsLocked(() =>
				handleEndUserTopUpSucceeded(
					makeTopUpIntent("pi_lock", 1000, {
						walletId: "wallet-lock",
						netCredited: "10",
						...metadata,
					}),
				),
			);
			expect(await getWalletBalance("wallet-lock")).toBe(balance);

			const topUp = await db.query.walletLedger.findFirst({
				where: {
					stripePaymentIntentId: { eq: "pi_lock" },
					type: { eq: "topup" },
				},
			});
			await whileOrgIsLocked(() =>
				handleEndUserTopUpRefunded(topUp!, {
					id: "re_lock",
					amount: new Decimal(10),
				}),
			);
			expect(await getWalletBalance("wallet-lock")).toBe(0);
			expect(await getOrgCredits()).toBe(100);
			expect(await getMarginBalance()).toBe("0");
		});
	});
});
