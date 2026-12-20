import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { app } from "@/index.js";
import { createTestUser, deleteAll } from "@/testing.js";

import { db, eq, tables } from "@llmgateway/db";
import { DEV_PLAN_RESET_PASS_PRICES } from "@llmgateway/shared";

import {
	computeSelfRefundEligibility,
	hasRefundAction,
} from "./self-refund.js";

import type * as PaymentsModule from "@/routes/payments.js";

const stripeMock = vi.hoisted(() => ({
	refunds: { create: vi.fn(), list: vi.fn() },
	subscriptions: { cancel: vi.fn() },
	invoices: { retrieve: vi.fn() },
	invoicePayments: { list: vi.fn() },
	paymentIntents: { retrieve: vi.fn() },
}));

vi.mock("@/routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

const ORG_ID = "test-org-id";

const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
});

afterEach(() => {
	vi.useRealTimers();
});

function daysAgo(days: number): Date {
	const offsetMs = days * DAY_MS;
	return new Date(Date.now() - offsetMs);
}

async function seedOrg(overrides: Record<string, unknown> = {}) {
	await db.insert(tables.organization).values({
		id: ORG_ID,
		name: "Test Organization",
		billingEmail: "test@example.com",
		...overrides,
	});
	await db.insert(tables.userOrganization).values({
		userId: "test-user-id",
		organizationId: ORG_ID,
		role: "owner",
	});
}

async function seedTransaction(overrides: Record<string, unknown> = {}) {
	const [row] = await db
		.insert(tables.transaction)
		.values({
			organizationId: ORG_ID,
			type: "credit_topup",
			amount: "100",
			creditAmount: "100",
			stripePaymentIntentId: "pi_test_1",
			createdAt: new Date(),
			...overrides,
		} as typeof tables.transaction.$inferInsert)
		.returning();
	return row;
}

async function getEligibility(transactionId: string, role = "owner") {
	const organization = await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
	const transactions = await db.query.transaction.findMany({
		where: { organizationId: { eq: ORG_ID } },
	});
	const transaction = transactions.find((t) => t.id === transactionId);
	return computeSelfRefundEligibility({
		organization: organization!,
		role,
		transactions,
		transaction: transaction!,
	});
}

describe("computeSelfRefundEligibility", () => {
	beforeEach(async () => {
		await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("first credit top-up with no usage is eligible", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("first credit top-up with usage just under 10% is eligible", async () => {
		await seedOrg({ credits: "91" });
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("first credit top-up with 10% usage is not eligible", async () => {
		await seedOrg({ credits: "90" });
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("gift credit consumption counts against the first top-up threshold", async () => {
		// 20 gift + 100 purchased, 25 consumed (the gift plus a little): still
		// ineligible because all consumption counts, not just the paid part.
		await seedOrg({ credits: "95" });
		await seedTransaction({
			type: "credit_gift",
			amount: null,
			creditAmount: "20",
			stripePaymentIntentId: null,
			stripeInvoiceId: null,
		});
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("a clawed-back end-user bonus does not hide first top-up usage", async () => {
		// 60 funded into an end-user wallet, then returned by an end-user refund;
		// all 100 purchased credits were consumed.
		await seedOrg({ credits: "0" });
		const tx = await seedTransaction();
		for (const creditAmount of ["-60", "60"]) {
			await seedTransaction({
				type: "end_user_bonus",
				amount: "60",
				creditAmount,
				status: "completed",
				stripePaymentIntentId: null,
			});
		}

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("credits moved into an end-user wallet count as first top-up usage", async () => {
		// The whole top-up was granted to an end-user wallet and spent there.
		await seedOrg({ credits: "0" });
		const tx = await seedTransaction();
		await seedTransaction({
			type: "end_user_bonus",
			amount: "100",
			creditAmount: "-100",
			status: "completed",
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("negative balance disqualifies the first top-up", async () => {
		await seedOrg({ credits: "-5" });
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("repeat top-up: only the latest purchase is refundable", async () => {
		await seedOrg({ credits: "150" });
		const older = await seedTransaction({
			createdAt: daysAgo(5),
		});
		const latest = await seedTransaction({
			amount: "50",
			creditAmount: "50",
			stripePaymentIntentId: "pi_test_2",
		});

		expect(await getEligibility(older.id)).toEqual({
			eligible: false,
			reason: "not_latest_purchase",
		});
		expect(await getEligibility(latest.id)).toEqual({ eligible: true });
	});

	test("repeat top-up: balance at or below 90% of the purchase is not eligible", async () => {
		await seedOrg({ credits: "39" });
		await seedTransaction({
			createdAt: daysAgo(5),
		});
		const latest = await seedTransaction({
			amount: "50",
			creditAmount: "50",
			stripePaymentIntentId: "pi_test_2",
		});

		expect(await getEligibility(latest.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("purchases older than 14 days are not eligible", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction({
			createdAt: daysAgo(15),
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "window_expired",
		});
	});

	test("already refunded transactions are not eligible", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();
		await seedTransaction({
			type: "credit_refund",
			amount: "100",
			creditAmount: "-100",
			stripeRefundId: "re_test_1",
			relatedTransactionId: tx.id,
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "already_refunded",
		});
	});

	test("plan payments refunded as subscription_refund are not eligible", async () => {
		await seedOrg({
			devPlan: "pro",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		const tx = await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "0",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
		});
		await seedTransaction({
			type: "subscription_refund",
			amount: "79",
			creditAmount: "0",
			stripeRefundId: "re_test_2",
			relatedTransactionId: tx.id,
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "already_refunded",
		});
	});

	test("non-owners are not eligible", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		expect(await getEligibility(tx.id, "admin")).toEqual({
			eligible: false,
			reason: "not_owner",
		});
	});

	test("unsupported transaction types are not eligible", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction({
			type: "credit_manual_payment",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_manual",
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "unsupported_type",
		});
	});

	test("a dev plan upgrade under 10% of the new allowance is eligible", async () => {
		await seedOrg({
			devPlan: "max",
			devPlanCreditsUsed: "47",
			devPlanCreditsLimit: "601.57",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		await seedTransaction({
			type: "dev_plan_renewal",
			amount: "29",
			creditAmount: "87",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
			createdAt: daysAgo(10),
		});
		const upgrade = await seedTransaction({
			type: "dev_plan_upgrade",
			amount: "179",
			creditAmount: "601.57",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_2",
		});

		expect(await getEligibility(upgrade.id)).toEqual({ eligible: true });
	});

	test("first dev plan purchase under 10% of the credit allowance is eligible", async () => {
		await seedOrg({
			devPlan: "pro",
			devPlanCreditsUsed: "23",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		const tx = await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
		});

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("first dev plan purchase at 10% of the allowance is not eligible", async () => {
		await seedOrg({
			devPlan: "pro",
			devPlanCreditsUsed: "23.7",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		const tx = await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test("dev plan renewal at 10% of the allowance is not eligible", async () => {
		await seedOrg({
			devPlan: "pro",
			devPlanCreditsUsed: "23.7",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
			createdAt: daysAgo(10),
		});
		const renewal = await seedTransaction({
			type: "dev_plan_renewal",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_2",
		});

		expect(await getEligibility(renewal.id)).toEqual({
			eligible: false,
			reason: "usage_exceeded",
		});
	});

	test.each([
		"dev_plan_start",
		"dev_plan_renewal",
		"dev_plan_upgrade",
	] as const)(
		"repeat %s under 10% of the allowance is eligible; the older payment is not",
		async (type) => {
			await seedOrg({
				devPlan: "pro",
				devPlanCreditsUsed: "23",
				devPlanCreditsLimit: "237",
				devPlanStripeSubscriptionId: "sub_test_1",
			});
			const start = await seedTransaction({
				type: "dev_plan_start",
				amount: "79",
				creditAmount: "237",
				stripePaymentIntentId: null,
				stripeInvoiceId: "in_test_1",
				createdAt: daysAgo(10),
			});
			const renewal = await seedTransaction({
				type,
				amount: "79",
				creditAmount: "237",
				stripePaymentIntentId: null,
				stripeInvoiceId: "in_test_2",
			});

			expect(await getEligibility(renewal.id)).toEqual({ eligible: true });
			expect(await getEligibility(start.id)).toEqual({
				eligible: false,
				reason: "not_latest_purchase",
			});
		},
	);

	test("plan payments are not eligible once the plan is inactive", async () => {
		await seedOrg({
			devPlan: "none",
			devPlanCreditsUsed: "0",
			devPlanCreditsLimit: "0",
		});
		const tx = await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "plan_inactive",
		});
	});

	test("first chat plan purchase under 10% of the allowance is eligible", async () => {
		await seedOrg({
			kind: "chat",
			chatPlan: "plus",
			chatPlanCreditsUsed: "4.5",
			chatPlanCreditsLimit: "47.5",
			chatPlanStripeSubscriptionId: "sub_test_chat",
		});
		const tx = await seedTransaction({
			type: "chat_plan_start",
			amount: "19",
			creditAmount: "47.5",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_chat",
		});

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	describe.each([
		"chat_plan_start",
		"chat_plan_renewal",
		"chat_plan_upgrade",
	] as const)("repeat %s", (type) => {
		test.each([
			{ used: "4.5", limit: "47.5", eligible: true },
			{ used: "4.75", limit: "47.5", eligible: false },
			{ used: "0", limit: "0", eligible: false },
		])(
			"usage $used of $limit: eligible=$eligible",
			async ({ used, limit, eligible }) => {
				await seedOrg({
					kind: "chat",
					chatPlan: "plus",
					chatPlanCreditsUsed: used,
					chatPlanCreditsLimit: limit,
					chatPlanStripeSubscriptionId: "sub_test_chat",
				});
				await seedTransaction({
					type: "chat_plan_start",
					amount: "19",
					creditAmount: "47.5",
					createdAt: daysAgo(30),
				});
				const tx = await seedTransaction({
					type,
					amount: "19",
					creditAmount: "47.5",
				});

				expect(await getEligibility(tx.id)).toEqual(
					eligible
						? { eligible: true }
						: { eligible: false, reason: "usage_exceeded" },
				);
			},
		);
	});

	test.each([
		"credit_topup",
		"dev_plan_start",
		"dev_plan_renewal",
		"dev_plan_upgrade",
		"chat_plan_start",
		"chat_plan_renewal",
		"chat_plan_upgrade",
	] as const)(
		"%s honors the payment date and strict usage boundary",
		async (type) => {
			await seedOrg({
				devPlan: "pro",
				devPlanStripeSubscriptionId: "sub_test_1",
				devPlanCreditsLimit: "100",
				chatPlan: "plus",
				chatPlanStripeSubscriptionId: "sub_test_chat",
				chatPlanCreditsLimit: "100",
			});
			const organization = await db.query.organization.findFirst({
				where: { id: { eq: ORG_ID } },
			});
			const row = await seedTransaction({ type });
			for (const { date, used, eligible } of [
				{ date: "2026-10-14T23:59:59.999Z", used: 15, eligible: true },
				{ date: "2026-10-14T23:59:59.999Z", used: 20, eligible: false },
				{ date: "2026-10-15T00:00:00Z", used: 9.99, eligible: true },
				{ date: "2026-10-15T00:00:00Z", used: 10, eligible: false },
				{ date: "2026-10-15T00:00:00Z", used: 15, eligible: false },
			]) {
				const transaction = { ...row, createdAt: new Date(date) };
				expect(
					computeSelfRefundEligibility({
						organization: {
							...organization!,
							credits: String(100 - used),
							devPlanCreditsUsed: String(used),
							chatPlanCreditsUsed: String(used),
						},
						role: "owner",
						transactions: [transaction],
						transaction,
					}),
					`${type}: ${date}, ${used}% usage`,
				).toEqual(
					eligible
						? { eligible: true }
						: { eligible: false, reason: "usage_exceeded" },
				);
			}
		},
	);

	test.each([
		{ credits: "90.01", eligible: true },
		{ credits: "90", eligible: false },
		{ credits: "89.99", eligible: false },
	])(
		"repeat top-up boundary with $credits remaining",
		async ({ credits, eligible }) => {
			await seedOrg({ credits });
			// A repeat top-up is a separate payment, so it has its own intent.
			await seedTransaction({
				createdAt: daysAgo(5),
				stripePaymentIntentId: "pi_test_previous",
			});
			const latest = await seedTransaction();
			expect(await getEligibility(latest.id)).toEqual(
				eligible
					? { eligible: true }
					: { eligible: false, reason: "usage_exceeded" },
			);
		},
	);

	test("unused reset pass within 7 days is eligible", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(6),
		});

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("reset pass older than 7 days is not eligible despite the 14-day default", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(8),
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "window_expired",
		});
	});

	test("redeemed reset pass is not eligible", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 0,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "pass_already_used",
		});
	});

	test("with one pass redeemed, only the newest of two purchases is refundable", async () => {
		// Two pro passes bought, one redeemed → inventory 1. The remaining pass
		// is attributed to the newest purchase; the older one counts as redeemed
		// and must not be refundable against the newer purchase's pass.
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const older = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(2),
			stripePaymentIntentId: "pi_test_older",
		});
		const newer = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(1),
			stripePaymentIntentId: "pi_test_newer",
		});

		expect(await getEligibility(newer.id)).toEqual({ eligible: true });
		expect(await getEligibility(older.id)).toEqual({
			eligible: false,
			reason: "pass_already_used",
		});
	});

	test("both purchases are refundable while inventory covers both", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 2,
		});
		const older = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(2),
			stripePaymentIntentId: "pi_test_older",
		});
		const newer = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(1),
			stripePaymentIntentId: "pi_test_newer",
		});

		expect(await getEligibility(newer.id)).toEqual({ eligible: true });
		expect(await getEligibility(older.id)).toEqual({ eligible: true });
	});

	test("a refunded newer purchase no longer blocks the older one", async () => {
		// The newer purchase was refunded (clawback already applied → inventory
		// back to 1); the older purchase's pass is genuinely unredeemed.
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const older = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(2),
			stripePaymentIntentId: "pi_test_older",
		});
		const newer = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(1),
			stripePaymentIntentId: "pi_test_newer",
		});
		// Reset Pass refunds are recorded as subscription_refund by the webhook.
		await seedTransaction({
			type: "subscription_refund",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: "0",
			stripeRefundId: "re_test_newer",
			relatedTransactionId: newer.id,
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(older.id)).toEqual({ eligible: true });
	});

	test("a redeemed lite pass can't be refunded against pro inventory", async () => {
		// The attribution count is tier-bound both ways: a lite purchase whose
		// pass was redeemed stays ineligible even with unrelated pro passes and
		// a newer pro purchase present.
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesLite: 0,
			devPlanResetPassesPro: 1,
		});
		const lite = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.lite),
			creditAmount: null,
			createdAt: daysAgo(2),
			stripePaymentIntentId: "pi_test_lite",
		});
		const pro = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
			createdAt: daysAgo(1),
			stripePaymentIntentId: "pi_test_pro",
		});

		expect(await getEligibility(lite.id)).toEqual({
			eligible: false,
			reason: "pass_already_used",
		});
		expect(await getEligibility(pro.id)).toEqual({ eligible: true });
	});

	test("reset pass inventory is tier-bound: a lite purchase can't ride on pro passes", async () => {
		// $9 maps to a lite pass; the held inventory is pro-only, so the lite
		// purchase itself has already been redeemed.
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 3,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.lite),
			creditAmount: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "pass_already_used",
		});
	});

	test("reset pass with an amount matching no tier price is unsupported", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: "10",
			creditAmount: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "unsupported_type",
		});
	});

	test("reset pass stays refundable after the plan itself ended", async () => {
		// Purchased passes survive a cancelled plan, so the return window does
		// not depend on an active subscription.
		await seedOrg({
			kind: "devpass",
			devPlan: "none",
			devPlanResetPassesPro: 1,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
		});

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("already refunded reset pass is not eligible", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const tx = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
		});
		await seedTransaction({
			type: "credit_refund",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: "0",
			stripeRefundId: "re_test_pass",
			relatedTransactionId: tx.id,
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(tx.id)).toEqual({
			eligible: false,
			reason: "already_refunded",
		});
	});
});

describe("hasRefundAction", () => {
	const row = (type: string, amount: string | null) =>
		({ type, amount }) as Parameters<typeof hasRefundAction>[0];

	test("refund rows never get a refund control", () => {
		expect(hasRefundAction(row("credit_refund", "10"))).toBe(false);
		expect(hasRefundAction(row("subscription_refund", "29"))).toBe(false);
	});

	test("paid charges get a refund control", () => {
		expect(hasRefundAction(row("dev_plan_start", "29"))).toBe(true);
		expect(hasRefundAction(row("credit_topup", "10"))).toBe(true);
		expect(hasRefundAction(row("dev_plan_cancel", null))).toBe(false);
	});
});

describe("failed refunds and eligibility", () => {
	beforeEach(async () => {
		await createTestUser();
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("a failed top-up refund does not block a new request", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();
		await seedTransaction({
			type: "credit_refund",
			amount: "100",
			creditAmount: "-100",
			status: "failed",
			relatedTransactionId: tx.id,
		});

		expect(await getEligibility(tx.id)).toEqual({ eligible: true });
	});

	test("a failed Reset Pass refund still blocks: its pass clawback stands", async () => {
		await seedOrg({
			kind: "devpass",
			devPlan: "pro",
			devPlanResetPassesPro: 1,
		});
		const pass = await seedTransaction({
			type: "dev_plan_reset_pass",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: null,
		});
		await seedTransaction({
			type: "credit_refund",
			amount: String(DEV_PLAN_RESET_PASS_PRICES.pro),
			creditAmount: "0",
			status: "failed",
			relatedTransactionId: pass.id,
			stripePaymentIntentId: null,
		});

		expect(await getEligibility(pass.id)).toMatchObject({
			eligible: false,
			reason: "already_refunded",
		});
	});
});

describe("self-refund endpoints", () => {
	let token: string;

	beforeEach(async () => {
		token = await createTestUser();
		stripeMock.refunds.create.mockReset();
		stripeMock.subscriptions.cancel.mockReset();
		stripeMock.invoices.retrieve.mockReset();
		stripeMock.invoicePayments.list.mockReset();
		stripeMock.refunds.create.mockResolvedValue({ id: "re_new_1" });
		stripeMock.refunds.list.mockResolvedValue({ data: [] });
		stripeMock.subscriptions.cancel.mockResolvedValue({});
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("a top-up whose earlier refund failed can be refunded again", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();
		await seedTransaction({
			type: "credit_refund",
			amount: "100",
			creditAmount: "-100",
			status: "failed",
			stripeRefundId: "re_test_failed",
			relatedTransactionId: tx.id,
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_test_failed", status: "failed" }],
		});

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({ reason: "too_expensive", comments: "retry" }),
			},
		);

		expect(response.status).toBe(200);
		// Its own key, so Stripe doesn't replay the failed refund.
		expect(stripeMock.refunds.create).toHaveBeenCalledWith(
			{ payment_intent: "pi_test_1", reason: "requested_by_customer" },
			{ idempotencyKey: `self-refund-${tx.id}-f1` },
		);
	});

	test("refunds an eligible credit top-up without touching subscriptions", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					reason: "too_expensive",
					comments: "A flat $10 tier would have worked",
				}),
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			status: "refund_processing",
			stripeRefundId: "re_new_1",
		});
		expect(stripeMock.refunds.create).toHaveBeenCalledWith(
			{ payment_intent: "pi_test_1", reason: "requested_by_customer" },
			{ idempotencyKey: `self-refund-${tx.id}` },
		);
		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();

		const auditLogs = await db.query.auditLog.findMany({
			where: {
				organizationId: { eq: ORG_ID },
				action: { eq: "payment.self_refund" },
			},
		});
		expect(auditLogs).toHaveLength(1);
		expect(auditLogs[0]?.resourceId).toBe(tx.id);

		const feedback = await db.query.refundFeedback.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(feedback).toHaveLength(1);
		expect(feedback[0]).toMatchObject({
			transactionId: tx.id,
			userId: "test-user-id",
			kind: "credits",
			reason: "too_expensive",
			comments: "A flat $10 tier would have worked",
		});
	});

	test("rejects a missing or unknown reason without calling Stripe", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		const missing = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({}),
			},
		);
		expect(missing.status).toBe(400);

		const unknown = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({ reason: "just because" }),
			},
		);
		expect(unknown.status).toBe(400);

		expect(stripeMock.refunds.create).not.toHaveBeenCalled();
		expect(
			await db.query.refundFeedback.findMany({
				where: { organizationId: { eq: ORG_ID } },
			}),
		).toHaveLength(0);
	});

	// "Something else" says nothing on its own, so the endpoint enforces the
	// follow-up the dialog asks for rather than trusting the client gate.
	test("rejects reason 'other' with no comments without calling Stripe", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({ reason: "other" }),
			},
		);
		expect(response.status).toBe(400);

		expect(stripeMock.refunds.create).not.toHaveBeenCalled();
		expect(
			await db.query.refundFeedback.findMany({
				where: { organizationId: { eq: ORG_ID } },
			}),
		).toHaveLength(0);
	});

	// The category is required, the detail is not — a one-click answer must
	// still go through.
	test("accepts a reason with no comments", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({ reason: "bought_by_mistake" }),
			},
		);
		expect(response.status).toBe(200);

		const feedback = await db.query.refundFeedback.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(feedback).toHaveLength(1);
		expect(feedback[0]).toMatchObject({
			reason: "bought_by_mistake",
			comments: null,
		});
	});

	// The whole point of writing feedback before calling Stripe: a refund that
	// blows up at the payment provider must not also lose the answer, or the
	// only people we hear from are the ones whose refunds worked.
	test("keeps the feedback when Stripe rejects the refund", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();
		stripeMock.refunds.create.mockRejectedValueOnce(new Error("card_declined"));

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					reason: "not_working",
					comments: "Every request 500s on gpt-5.6",
				}),
			},
		);
		expect(response.status).toBe(500);

		const feedback = await db.query.refundFeedback.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(feedback).toHaveLength(1);
		expect(feedback[0]).toMatchObject({
			transactionId: tx.id,
			userId: "test-user-id",
			kind: "credits",
			reason: "not_working",
			comments: "Every request 500s on gpt-5.6",
		});
	});

	test("refunding a dev plan resolves the invoice payment and issues the refund", async () => {
		await seedOrg({
			devPlan: "pro",
			devPlanCreditsUsed: "0",
			devPlanCreditsLimit: "237",
			devPlanStripeSubscriptionId: "sub_test_1",
		});
		const tx = await seedTransaction({
			type: "dev_plan_start",
			amount: "79",
			creditAmount: "237",
			stripePaymentIntentId: null,
			stripeInvoiceId: "in_test_1",
		});
		stripeMock.invoices.retrieve.mockResolvedValue({
			id: "in_test_1",
			payments: {
				data: [
					{
						payment: {
							payment_intent: {
								id: "pi_from_invoice",
								object: "payment_intent",
							},
						},
					},
				],
			},
		});

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					reason: "too_expensive",
					comments: "A flat $10 tier would have worked",
				}),
			},
		);

		expect(response.status).toBe(200);
		expect(stripeMock.refunds.create).toHaveBeenCalledWith(
			{ payment_intent: "pi_from_invoice", reason: "requested_by_customer" },
			{ idempotencyKey: `self-refund-${tx.id}` },
		);
		// The endpoint only issues the refund; the subscription is cancelled by the
		// charge.refunded webhook (handleChargeRefunded), covering every refund
		// source, not just this endpoint.
		expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();

		const feedback = await db.query.refundFeedback.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(feedback).toHaveLength(1);
		expect(feedback[0]?.kind).toBe("devpass");
	});

	describe.each([
		"dev_plan_start",
		"dev_plan_renewal",
		"dev_plan_upgrade",
	] as const)("repeat DevPass %s", (type) => {
		test.each([
			{ used: "8", eligible: true },
			{ used: "8.7", eligible: false },
		])(
			"billing and refund enforce the credit threshold at $used used",
			async ({ used, eligible }) => {
				await seedOrg({
					kind: "devpass",
					devPlan: "lite",
					devPlanCreditsUsed: used,
					devPlanCreditsLimit: "87",
					devPlanStripeSubscriptionId: "sub_test_1",
					devPlanCancelled: true,
				});
				await seedTransaction({
					type: "dev_plan_start",
					amount: "79",
					creditAmount: "237",
					createdAt: daysAgo(30),
				});
				const tx = await seedTransaction({
					type,
					amount: "29",
					creditAmount: "87",
				});

				const invoices = await app.request("/dev-plans/invoices", {
					headers: { Cookie: token },
				});
				expect(invoices.status).toBe(200);
				expect(await invoices.json()).toMatchObject({
					invoices: expect.arrayContaining([
						expect.objectContaining({
							id: tx.id,
							refund: eligible
								? { eligible: true }
								: { eligible: false, reason: "usage_exceeded" },
						}),
					]),
				});

				const response = await app.request(
					`/dev-plans/invoices/${tx.id}/refund`,
					{
						method: "POST",
						headers: { Cookie: token, "Content-Type": "application/json" },
						body: JSON.stringify({ reason: "too_expensive" }),
					},
				);
				expect(response.status).toBe(eligible ? 200 : 400);
				if (eligible) {
					expect(stripeMock.refunds.create).toHaveBeenCalledWith(
						{ payment_intent: "pi_test_1", reason: "requested_by_customer" },
						{ idempotencyKey: `self-refund-${tx.id}` },
					);
				} else {
					expect(stripeMock.refunds.create).not.toHaveBeenCalled();
				}
			},
		);
	});

	test.each([
		{ date: "2026-10-14T23:59:59.999Z", eligible: true },
		{ date: "2026-10-15T00:00:00Z", eligible: false },
	])(
		"billing and refund honor the cutoff for $date payments",
		async ({ date, eligible }) => {
			await seedOrg({
				kind: "devpass",
				devPlan: "pro",
				devPlanCreditsUsed: "15",
				devPlanCreditsLimit: "100",
				devPlanStripeSubscriptionId: "sub_test_1",
			});
			await seedTransaction({ type: "dev_plan_start", createdAt: daysAgo(30) });
			const tx = await seedTransaction({
				type: "dev_plan_renewal",
				createdAt: new Date(date),
			});
			for (const path of [
				"/dev-plans/invoices",
				`/orgs/${ORG_ID}/transactions`,
			]) {
				const list = await app.request(path, { headers: { Cookie: token } });
				expect(list.status).toBe(200);
				const key =
					path === "/dev-plans/invoices" ? "invoices" : "transactions";
				expect(await list.json()).toMatchObject({
					[key]: expect.arrayContaining([
						expect.objectContaining({
							id: tx.id,
							refund: eligible
								? { eligible: true }
								: { eligible: false, reason: "usage_exceeded" },
						}),
					]),
				});
				const response = await app.request(`${path}/${tx.id}/refund`, {
					method: "POST",
					headers: { Cookie: token, "Content-Type": "application/json" },
					body: JSON.stringify({ reason: "too_expensive" }),
				});
				expect(response.status).toBe(eligible ? 200 : 400);
			}
			expect(stripeMock.refunds.create).toHaveBeenCalledTimes(eligible ? 2 : 0);
		},
	);

	// Every charge must carry an eligibility verdict so the billing history can
	// render a disabled refund button with a reason, rather than nothing at all.
	test("charges that are not refundable still report an eligibility verdict", async () => {
		await seedOrg({ kind: "devpass", credits: "0" });
		const manual = await seedTransaction({
			type: "credit_manual_payment",
			amount: "500",
			creditAmount: "500",
			stripePaymentIntentId: null,
		});
		const lifecycle = await seedTransaction({
			type: "dev_plan_cancel",
			amount: null,
			creditAmount: null,
			stripePaymentIntentId: null,
		});

		const invoices = await app.request("/dev-plans/invoices", {
			headers: { Cookie: token },
		});
		expect(invoices.status).toBe(200);
		const body = (await invoices.json()) as {
			invoices: { id: string; refund?: unknown }[];
		};
		expect(body.invoices.find((i) => i.id === manual.id)?.refund).toEqual({
			eligible: false,
			reason: "unsupported_type",
		});
		expect(
			body.invoices.find((i) => i.id === lifecycle.id)?.refund,
		).toBeUndefined();
	});

	test("rejects ineligible transactions with 400 and does not call Stripe", async () => {
		await seedOrg({ credits: "50" });
		const tx = await seedTransaction();

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					reason: "too_expensive",
					comments: "A flat $10 tier would have worked",
				}),
			},
		);

		expect(response.status).toBe(400);
		expect(stripeMock.refunds.create).not.toHaveBeenCalled();
	});

	test("rejects non-owners with 403", async () => {
		await seedOrg({ credits: "100" });
		await db
			.update(tables.userOrganization)
			.set({ role: "admin" })
			.where(eq(tables.userOrganization.userId, "test-user-id"));
		const tx = await seedTransaction();

		const response = await app.request(
			`/orgs/${ORG_ID}/transactions/${tx.id}/refund`,
			{
				method: "POST",
				headers: { Cookie: token, "Content-Type": "application/json" },
				body: JSON.stringify({
					reason: "too_expensive",
					comments: "A flat $10 tier would have worked",
				}),
			},
		);

		expect(response.status).toBe(403);
		expect(stripeMock.refunds.create).not.toHaveBeenCalled();
	});

	test("GET /orgs/{id}/transactions annotates refund candidates", async () => {
		await seedOrg({ credits: "100" });
		const tx = await seedTransaction();

		const response = await app.request(`/orgs/${ORG_ID}/transactions`, {
			headers: { Cookie: token },
		});

		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			transactions: { id: string; refund?: { eligible: boolean } }[];
		};
		const annotated = body.transactions.find((t) => t.id === tx.id);
		expect(annotated?.refund).toEqual({ eligible: true });
	});
});
