import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, tables } from "@llmgateway/db";

import { handleChargeRefunded, handleChargeRefundUpdated } from "./stripe.js";
import { deleteAll } from "./testing.js";

import type * as PaymentsModule from "./routes/payments.js";
import type Stripe from "stripe";

const stripeMock = vi.hoisted(() => ({
	refunds: { list: vi.fn() },
	invoicePayments: { list: vi.fn() },
}));

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return { ...original, getStripe: () => stripeMock };
});

vi.mock("./posthog.js", () => ({
	posthog: { capture: vi.fn(), groupIdentify: vi.fn() },
}));

const ORG_ID = "refund-status-org";
const PI = "pi_refund_status";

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
	type: "charge.refund.updated" | "refund.failed" = "charge.refund.updated",
): Stripe.ChargeRefundUpdatedEvent {
	return {
		id: "evt_refund_updated",
		type,
		data: {
			object: {
				id: "re_refund_status",
				status,
				failure_reason: failureReason ?? null,
			},
		},
	} as unknown as Stripe.ChargeRefundUpdatedEvent;
}

async function seedTopUp() {
	await db.insert(tables.transaction).values({
		organizationId: ORG_ID,
		type: "credit_topup",
		amount: "26.25",
		creditAmount: "25",
		currency: "USD",
		status: "completed",
		stripePaymentIntentId: PI,
	});
}

async function credits(): Promise<string | undefined> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: ORG_ID } },
	});
	return org?.credits;
}

async function refundRows() {
	return await db.query.transaction.findMany({
		where: { organizationId: { eq: ORG_ID }, type: { eq: "credit_refund" } },
	});
}

describe("credit top-up refund status", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await deleteAll();
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Refund Org",
			billingEmail: "billing@refund.test",
			credits: "25",
		});
		stripeMock.invoicePayments.list.mockResolvedValue({ data: [] });
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{
					id: "re_refund_status",
					amount: 2625,
					currency: "usd",
					reason: "requested_by_customer",
					status: "pending",
				},
			],
			has_more: false,
		});
	});

	afterEach(async () => {
		await db.delete(tables.transaction);
		await deleteAll();
	});

	test("a refund that fails later is marked failed and its credits come back", async () => {
		await seedTopUp();
		await handleChargeRefunded(chargeRefunded());
		expect(await credits()).toBe("0");

		await handleChargeRefundUpdated(
			refundUpdated("failed", "expired_or_canceled_card"),
		);
		// refund.failed reports the same change; it must not restore twice.
		await handleChargeRefundUpdated(
			refundUpdated("failed", "expired_or_canceled_card", "refund.failed"),
		);

		const [refund] = await refundRows();
		expect(refund?.status).toBe("failed");
		expect(await credits()).toBe("25");
	});

	test("a refund failed by a dispute stays booked for manual settlement", async () => {
		await seedTopUp();
		await handleChargeRefunded(chargeRefunded());

		await handleChargeRefundUpdated(
			refundUpdated("failed", "charge_for_pending_refund_disputed"),
		);

		const [refund] = await refundRows();
		expect(refund?.status).toBe("completed");
		expect(await credits()).toBe("0");
	});

	test("a succeeded refund update changes nothing", async () => {
		await seedTopUp();
		await handleChargeRefunded(chargeRefunded());

		await handleChargeRefundUpdated(refundUpdated("succeeded"));

		const [refund] = await refundRows();
		expect(refund?.status).toBe("completed");
		expect(await credits()).toBe("0");
	});

	test("a dashboard refund that beats the top-up webhook is booked on retry", async () => {
		// Refunded in the Stripe dashboard before checkout.session.completed
		// recorded the purchase: throw so Stripe redelivers the event.
		await expect(handleChargeRefunded(chargeRefunded())).rejects.toThrow(
			"not booked yet",
		);
		expect(await refundRows()).toHaveLength(0);

		await seedTopUp();
		await handleChargeRefunded(chargeRefunded());

		const [refund] = await refundRows();
		expect(refund?.stripeRefundId).toBe("re_refund_status");
		expect(refund?.creditAmount).toBe("-25");
		expect(await credits()).toBe("0");
	});

	test("a refund on a top-up that never completed is skipped, not retried", async () => {
		await db.insert(tables.transaction).values({
			organizationId: ORG_ID,
			type: "credit_topup",
			amount: "26.25",
			creditAmount: "25",
			currency: "USD",
			status: "failed",
			stripePaymentIntentId: PI,
		});

		await handleChargeRefunded(chargeRefunded());

		expect(await refundRows()).toHaveLength(0);
		expect(await credits()).toBe("25");
	});
});
