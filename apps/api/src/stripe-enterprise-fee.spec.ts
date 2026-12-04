import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	handleChargeRefunded,
	handleInvoicePaymentSucceeded,
} from "./stripe.js";
import { deleteAll } from "./testing.js";

import type * as PaymentsModule from "./routes/payments.js";
import type * as InvoiceModule from "./utils/invoice.js";
import type Stripe from "stripe";

const invoiceMock = vi.hoisted(() => ({
	generateAndEmailInvoice: vi.fn(),
}));

vi.mock("./utils/invoice.js", async (importOriginal) => ({
	...(await importOriginal<typeof InvoiceModule>()),
	generateAndEmailInvoice: invoiceMock.generateAndEmailInvoice,
}));

const stripeMock = vi.hoisted(() => ({
	products: { retrieve: vi.fn() },
	invoices: { listLineItems: vi.fn() },
	invoicePayments: { list: vi.fn() },
	paymentIntents: { retrieve: vi.fn() },
	paymentMethods: { retrieve: vi.fn() },
	refunds: { list: vi.fn() },
	subscriptions: { retrieve: vi.fn() },
}));

vi.mock("./routes/payments.js", async (importOriginal) => {
	const original = await importOriginal<typeof PaymentsModule>();
	return {
		...original,
		getStripe: () => stripeMock,
	};
});

vi.mock("./posthog.js", () => ({
	posthog: { capture: vi.fn(), groupIdentify: vi.fn() },
}));

const ORG_ID = "org-enterprise-fee";
const OWNER_ID = "user-enterprise-fee-owner";
const CUSTOMER_ID = "cus_enterprise_fee";
const PRODUCT_ID = "prod_enterprise";
const INVOICE_ID = "in_enterprise_001";
const PI_ID = "pi_enterprise_001";
const PAID_AT = Date.UTC(2026, 11, 2, 10, 30) / 1000;

function makeInvoice(
	overrides: Partial<Record<string, unknown>> = {},
): Stripe.Invoice {
	return {
		id: INVOICE_ID,
		object: "invoice",
		customer: CUSTOMER_ID,
		status: "paid",
		amount_paid: 210000,
		currency: "usd",
		number: "LLMG-0042",
		description: null,
		metadata: {},
		status_transitions: { paid_at: PAID_AT },
		parent: null,
		lines: {
			data: [
				{
					description: "Enterprise license — December 2026",
					parent: { type: "invoice_item_details" },
					pricing: {
						type: "price_details",
						price_details: { price: "price_inline", product: PRODUCT_ID },
					},
				},
			],
		},
		...overrides,
	} as unknown as Stripe.Invoice;
}

function paidPayments(amountPaid: number) {
	return {
		data: [
			{
				status: "paid",
				amount_paid: amountPaid,
				payment: { type: "payment_intent", payment_intent: PI_ID },
			},
		],
	};
}

function paidEvent(invoice: Stripe.Invoice) {
	return { data: { object: invoice } };
}

describe("handleInvoicePaymentSucceeded — enterprise license fee", () => {
	beforeEach(async () => {
		await deleteAll();
		vi.clearAllMocks();
		await db.insert(tables.user).values({
			id: OWNER_ID,
			name: "Owner",
			email: "owner@enterprise.test",
			emailVerified: true,
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "Enterprise Co",
			billingEmail: "billing@enterprise.test",
			credits: "25",
			stripeCustomerId: CUSTOMER_ID,
		});
		await db.insert(tables.userOrganization).values({
			userId: OWNER_ID,
			organizationId: ORG_ID,
			role: "owner",
		});
		stripeMock.products.retrieve.mockResolvedValue({
			id: PRODUCT_ID,
			metadata: { llmgateway_type: "enterprise_license_fee" },
		});
		stripeMock.paymentIntents.retrieve.mockResolvedValue({
			id: PI_ID,
			object: "payment_intent",
			payment_method: "pm_card_001",
		});
		stripeMock.paymentMethods.retrieve.mockResolvedValue({
			id: "pm_card_001",
			type: "card",
		});
		stripeMock.invoicePayments.list.mockResolvedValue(paidPayments(210000));
	});

	afterEach(async () => {
		await deleteAll();
	});

	test("records a product-tagged invoice once, without credits", async () => {
		const invoice = makeInvoice();

		// Stripe sends both invoice.paid and invoice.payment_succeeded.
		await handleInvoicePaymentSucceeded(paidEvent(invoice));
		await handleInvoicePaymentSucceeded(paidEvent(invoice));

		const rows = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			type: "enterprise_license_fee",
			amount: "2100",
			creditAmount: null,
			currency: "USD",
			status: "completed",
			stripeInvoiceId: INVOICE_ID,
			stripePaymentIntentId: PI_ID,
			paymentMethod: "card",
			externalReference: "LLMG-0042",
			description: "Enterprise license — December 2026",
		});
		expect(rows[0].createdAt.getTime()).toBe(PAID_AT * 1000);
		expect(stripeMock.products.retrieve).toHaveBeenCalledWith(PRODUCT_ID);

		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("25");

		const audits = await db.query.auditLog.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			userId: OWNER_ID,
			action: "enterprise_license_fee.create",
			resourceType: "transaction",
			resourceId: rows[0].id,
		});
		expect(audits[0].metadata).toMatchObject({
			source: "stripe_webhook",
			actorType: "system",
			amount: 2100,
			stripeInvoiceId: INVOICE_ID,
			stripeInvoiceNumber: "LLMG-0042",
			stripeCustomerId: CUSTOMER_ID,
			stripeProductId: PRODUCT_ID,
		});
	});

	test("records concurrent deliveries only once", async () => {
		const invoice = makeInvoice();

		await Promise.all([
			handleInvoicePaymentSucceeded(paidEvent(invoice)),
			handleInvoicePaymentSucceeded(paidEvent(invoice)),
		]);

		const rows = await db.query.transaction.findMany({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(rows).toHaveLength(1);
	});

	test("emails one invoice with the Stripe invoice lines", async () => {
		const line = makeInvoice().lines.data[0];
		const invoice = makeInvoice({
			lines: {
				data: [
					{ ...line, description: "Enterprise subscription", amount: 200000 },
					{ ...line, description: "Card payment fee", amount: 10000 },
				],
			},
		});

		await handleInvoicePaymentSucceeded(paidEvent(invoice));
		await handleInvoicePaymentSucceeded(paidEvent(invoice));

		const row = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(invoiceMock.generateAndEmailInvoice).toHaveBeenCalledTimes(1);
		expect(invoiceMock.generateAndEmailInvoice).toHaveBeenCalledWith(
			expect.objectContaining({
				invoiceNumber: row?.id,
				invoiceDate: new Date(PAID_AT * 1000),
				organizationId: ORG_ID,
				organizationName: "Enterprise Co",
				billingEmail: "billing@enterprise.test",
				currency: "USD",
				lineItems: [
					{ description: "Enterprise subscription", amount: 2000 },
					{ description: "Card payment fee", amount: 100 },
				],
			}),
		);
	});

	test("invoices the amount paid as one line when the Stripe lines do not add up", async () => {
		const line = makeInvoice().lines.data[0];
		await handleInvoicePaymentSucceeded(
			paidEvent(
				makeInvoice({
					lines: {
						data: [{ ...line, description: undefined, amount: 250000 }],
					},
				}),
			),
		);

		expect(invoiceMock.generateAndEmailInvoice).toHaveBeenCalledWith(
			expect.objectContaining({
				lineItems: [
					{
						description: "Enterprise license fee (Stripe invoice)",
						amount: 2100,
					},
				],
			}),
		);
	});

	test("still records the fee when the invoice email fails", async () => {
		invoiceMock.generateAndEmailInvoice.mockRejectedValueOnce(
			new Error("smtp down"),
		);

		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));

		const rows = await db.query.transaction.findMany({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(rows).toHaveLength(1);
	});

	test("detects the fee from invoice metadata and prefers the invoice description", async () => {
		stripeMock.products.retrieve.mockResolvedValue({
			id: PRODUCT_ID,
			metadata: {},
		});

		await handleInvoicePaymentSucceeded(
			paidEvent(
				makeInvoice({
					metadata: { type: "enterprise_license_fee" },
					description: "Enterprise license 2027",
				}),
			),
		);

		const row = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(row?.description).toBe("Enterprise license 2027");
		expect(stripeMock.products.retrieve).not.toHaveBeenCalled();
	});

	test("converts zero-decimal currencies and keeps an unknown channel null", async () => {
		stripeMock.paymentMethods.retrieve.mockRejectedValue(
			new Error("stripe unavailable"),
		);
		stripeMock.invoicePayments.list.mockResolvedValue(paidPayments(300000));

		await handleInvoicePaymentSucceeded(
			paidEvent(makeInvoice({ amount_paid: 300000, currency: "jpy" })),
		);

		const row = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(row).toMatchObject({
			amount: "300000",
			currency: "JPY",
			paymentMethod: null,
		});
	});

	test("sums every paid page and leaves a mixed-channel payment unknown", async () => {
		stripeMock.invoicePayments.list
			.mockResolvedValueOnce({
				has_more: true,
				data: [
					{
						id: "inpay_1",
						status: "paid",
						amount_paid: 60000,
						payment: { type: "payment_intent", payment_intent: PI_ID },
					},
				],
			})
			.mockResolvedValueOnce({
				has_more: false,
				data: [
					{
						id: "inpay_2",
						status: "paid",
						amount_paid: 150000,
						payment: { type: "payment_intent", payment_intent: "pi_bank" },
					},
				],
			});
		stripeMock.paymentIntents.retrieve.mockImplementation(
			async (id: string) => ({
				id,
				object: "payment_intent",
				payment_method: id === PI_ID ? "pm_card_001" : "pm_bank_001",
			}),
		);
		stripeMock.paymentMethods.retrieve.mockImplementation(
			async (id: string) => ({
				id,
				type: id === "pm_card_001" ? "card" : "us_bank_account",
			}),
		);

		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));

		const row = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(row).toMatchObject({
			amount: "2100",
			paymentMethod: null,
			stripePaymentIntentId: PI_ID,
		});
		expect(stripeMock.invoicePayments.list).toHaveBeenLastCalledWith({
			invoice: INVOICE_ID,
			limit: 100,
			starting_after: "inpay_1",
		});
	});

	test("ignores one-off invoices for other products", async () => {
		stripeMock.products.retrieve.mockResolvedValue({
			id: PRODUCT_ID,
			metadata: {},
		});

		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));

		const rows = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(rows).toHaveLength(0);
		expect(stripeMock.invoicePayments.list).not.toHaveBeenCalled();
	});

	test("finds the tagged product on a later page of invoice lines", async () => {
		stripeMock.products.retrieve.mockImplementation(async (id: string) => ({
			id,
			metadata:
				id === PRODUCT_ID ? { llmgateway_type: "enterprise_license_fee" } : {},
		}));
		const otherLine = {
			pricing: { price_details: { price: "price_x", product: "prod_other" } },
		};
		stripeMock.invoices.listLineItems.mockReturnValue(
			(async function* () {
				yield otherLine;
				yield makeInvoice().lines.data[0];
			})(),
		);

		await handleInvoicePaymentSucceeded(
			paidEvent(makeInvoice({ lines: { data: [otherLine], has_more: true } })),
		);

		const row = await db.query.transaction.findFirst({
			where: { stripeInvoiceId: { eq: INVOICE_ID } },
		});
		expect(row?.type).toBe("enterprise_license_fee");
		expect(stripeMock.invoices.listLineItems).toHaveBeenCalledWith(INVOICE_ID, {
			limit: 100,
		});
	});

	test("skips an invoice paid out of band", async () => {
		// The open PaymentIntent from finalization stays attached but never paid.
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [
				{
					status: "canceled",
					amount_paid: 0,
					payment: { type: "payment_intent", payment_intent: PI_ID },
				},
			],
		});

		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));

		const rows = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(rows).toHaveLength(0);
	});

	test("matches a refund on another payment of the fee invoice", async () => {
		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));
		stripeMock.invoicePayments.list.mockResolvedValue({
			data: [{ invoice: INVOICE_ID }],
		});
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_enterprise_002", amount: 50000, reason: null }],
		});
		const warn = vi.spyOn(logger, "warn");
		const error = vi.spyOn(logger, "error");

		await handleChargeRefunded({
			data: {
				object: {
					id: "ch_enterprise_002",
					payment_intent: "pi_second_payment",
					amount: 50000,
					amount_refunded: 50000,
					refunded: true,
				},
			},
		} as unknown as Stripe.ChargeRefundedEvent);

		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("enterprise license fee"),
			expect.objectContaining({ paymentIntentId: "pi_second_payment" }),
		);
		expect(error).not.toHaveBeenCalled();
		const fee = await db.query.transaction.findFirst({
			where: { type: { eq: "enterprise_license_fee" } },
		});
		const refund = await db.query.transaction.findFirst({
			where: { type: { eq: "credit_refund" } },
		});
		expect(refund).toMatchObject({
			organizationId: ORG_ID,
			amount: "500",
			stripeRefundId: "re_enterprise_002",
			stripePaymentIntentId: "pi_second_payment",
			relatedTransactionId: fee?.id,
		});
		warn.mockRestore();
		error.mockRestore();
	});

	test("converts a zero-decimal currency refund with its minor units", async () => {
		await handleInvoicePaymentSucceeded(
			paidEvent(makeInvoice({ currency: "jpy" })),
		);
		stripeMock.refunds.list.mockResolvedValue({
			data: [{ id: "re_enterprise_jpy", amount: 210000, reason: null }],
		});

		await handleChargeRefunded({
			data: {
				object: {
					id: "ch_enterprise_001",
					payment_intent: PI_ID,
					amount: 210000,
					amount_refunded: 210000,
					refunded: true,
				},
			},
		} as unknown as Stripe.ChargeRefundedEvent);

		const refund = await db.query.transaction.findFirst({
			where: { type: { eq: "credit_refund" } },
		});
		expect(refund).toMatchObject({ amount: "210000", currency: "JPY" });
		const creditNote = invoiceMock.generateAndEmailInvoice.mock.calls.find(
			([data]) => data.documentType === "credit_note",
		);
		expect(creditNote?.[0]).toMatchObject({ refundPercentage: 100 });
	});

	test("a refund emails a credit note and leaves credits alone", async () => {
		await handleInvoicePaymentSucceeded(paidEvent(makeInvoice()));
		stripeMock.refunds.list.mockResolvedValue({
			data: [
				{
					id: "re_enterprise_001",
					amount: 210000,
					reason: "requested_by_customer",
				},
			],
		});
		const event = {
			data: {
				object: {
					id: "ch_enterprise_001",
					payment_intent: PI_ID,
					amount: 210000,
					amount_refunded: 210000,
					refunded: true,
				},
			},
		} as unknown as Stripe.ChargeRefundedEvent;

		// A retried webhook must not record or email the refund twice.
		await handleChargeRefunded(event);
		await handleChargeRefunded(event);

		const rows = await db.query.transaction.findMany({
			where: { organizationId: { eq: ORG_ID } },
		});
		expect(rows.map((row) => row.type).sort()).toEqual([
			"credit_refund",
			"enterprise_license_fee",
		]);
		const fee = rows.find((row) => row.type === "enterprise_license_fee");
		const refund = rows.find((row) => row.type === "credit_refund");
		expect(refund).toMatchObject({
			amount: "2100",
			currency: "USD",
			relatedTransactionId: fee?.id,
			refundReason: "requested_by_customer",
		});
		expect(Number(refund?.creditAmount)).toBe(0);
		const org = await db.query.organization.findFirst({
			where: { id: { eq: ORG_ID } },
		});
		expect(org?.credits).toBe("25");

		const creditNotes = invoiceMock.generateAndEmailInvoice.mock.calls.filter(
			([data]) => data.documentType === "credit_note",
		);
		expect(creditNotes).toHaveLength(1);
		expect(creditNotes[0]?.[0]).toMatchObject({
			invoiceNumber: refund?.id,
			organizationId: ORG_ID,
			billingEmail: "billing@enterprise.test",
			currency: "USD",
			originalAmount: 2100,
			refundPercentage: 100,
			lineItems: [
				{
					description: "Refund — Enterprise license — December 2026",
					amount: -2100,
				},
			],
		});
	});
});
