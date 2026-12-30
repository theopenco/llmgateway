import { extractText, getDocumentProxy } from "unpdf";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildInvoiceDataForTransaction,
	generateAndEmailInvoice,
	generateInvoicePDF,
	isInvoiceableTransaction,
	isRefundTransaction,
	manualPaymentLineDescription,
	REFUND_ARRIVAL_NOTICE,
} from "./invoice.js";

import type { InvoiceData } from "./invoice.js";

vi.mock("./email.js", () => ({
	sendTransactionalEmail: vi.fn(),
}));

vi.mock("@llmgateway/logger", () => ({
	logger: {
		info: vi.fn(),
		error: vi.fn(),
	},
}));

async function pdfText(pdf: Buffer): Promise<string> {
	const doc = await getDocumentProxy(new Uint8Array(pdf));
	const { text } = await extractText(doc, { mergePages: true });
	return text;
}

describe("generateInvoicePDF", () => {
	const baseInvoiceData: InvoiceData = {
		invoiceNumber: "INV-2025-001",
		invoiceDate: new Date("2025-01-15"),
		organizationName: "Test Organization",
		organizationId: "org-test-id",
		billingEmail: "billing@example.com",
		lineItems: [
			{ description: "API Usage - January 2025", amount: 100.5 },
			{ description: "Premium Features", amount: 50.0 },
		],
		currency: "USD",
	};

	it("generates a PDF buffer with valid invoice data", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);

		const pdfSignature = pdfBuffer.toString("ascii", 0, 4);
		expect(pdfSignature).toBe("%PDF");
	});

	it("includes all optional billing information when provided", async () => {
		const dataWithOptionalFields: InvoiceData = {
			...baseInvoiceData,
			billingCompany: "Example Corp",
			billingAddress: "123 Main St\nSuite 100\nSan Francisco, CA 94105",
			billingTaxId: "TAX-123456",
			billingNotes: "Custom notes go here.",
		};

		const pdfBuffer = await generateInvoicePDF(dataWithOptionalFields);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("Example Corp");
		expect(pdfContent).toContain("TAX-123456");
		expect(pdfContent).toContain("NOTES Custom notes go here.");
	});

	it("calculates total correctly from multiple line items", async () => {
		const dataWithMultipleItems: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Item 1", amount: 10.25 },
				{ description: "Item 2", amount: 20.5 },
				{ description: "Item 3", amount: 30.75 },
			],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithMultipleItems);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("Total USD 61.50");
	});

	it("handles single line item", async () => {
		const dataWithSingleItem: InvoiceData = {
			...baseInvoiceData,
			lineItems: [{ description: "Single Service", amount: 99.99 }],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithSingleItem);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("Single Service");
		expect(pdfContent).toContain("99.99");
	});

	it("handles different currencies", async () => {
		const eurInvoice: InvoiceData = {
			...baseInvoiceData,
			currency: "EUR",
		};

		const pdfBuffer = await generateInvoicePDF(eurInvoice);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("EUR");
	});

	it("formats amounts with two decimal places", async () => {
		const dataWithDecimals: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Item with decimals", amount: 10.1 },
				{ description: "Item without decimals", amount: 20 },
			],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithDecimals);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("10.10");
		expect(pdfContent).toContain("20.00");
		expect(pdfContent).toContain("Total USD 30.10");
	});

	it("handles multiline addresses correctly", async () => {
		const dataWithMultilineAddress: InvoiceData = {
			...baseInvoiceData,
			billingAddress: "Line 1\nLine 2\nLine 3\nLine 4",
		};

		const pdfBuffer = await generateInvoicePDF(dataWithMultilineAddress);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("handles multiline notes correctly", async () => {
		const dataWithMultilineNotes: InvoiceData = {
			...baseInvoiceData,
			billingNotes: "Note line 1\nNote line 2\nNote line 3",
		};

		const pdfBuffer = await generateInvoicePDF(dataWithMultilineNotes);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("throws error when lineItems array is empty", async () => {
		const invalidData: InvoiceData = {
			...baseInvoiceData,
			lineItems: [],
		};

		await expect(generateInvoicePDF(invalidData)).rejects.toThrow(
			"Invoice must contain at least one line item",
		);
	});

	it("throws error when lineItems is missing", async () => {
		const invalidData = {
			...baseInvoiceData,
			lineItems: undefined,
		} as unknown as InvoiceData;

		await expect(generateInvoicePDF(invalidData)).rejects.toThrow(
			"Invoice must contain at least one line item",
		);
	});

	it("throws error when line item has negative amount", async () => {
		const invalidData: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Valid item", amount: 100 },
				{ description: "Invalid item", amount: -50 },
			],
		};

		await expect(generateInvoicePDF(invalidData)).rejects.toThrow(
			"Line item amounts must be non-negative",
		);
	});

	it("accepts zero amount line items", async () => {
		const dataWithZeroAmount: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Free item", amount: 0 },
				{ description: "Paid item", amount: 50 },
			],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithZeroAmount);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("0.00");
		expect(pdfContent).toContain("50.00");
	});

	it("handles missing optional fields gracefully", async () => {
		const minimalData: InvoiceData = {
			invoiceNumber: "INV-MIN-001",
			invoiceDate: new Date("2025-01-01"),
			organizationName: "Minimal Org",
			organizationId: "org-minimal-id",
			billingEmail: "min@example.com",
			lineItems: [{ description: "Service", amount: 100 }],
			currency: "USD",
		};

		const pdfBuffer = await generateInvoicePDF(minimalData);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("handles empty string optional fields", async () => {
		const dataWithEmptyStrings: InvoiceData = {
			...baseInvoiceData,
			billingCompany: "",
			billingAddress: "",
			billingTaxId: "",
			billingNotes: "",
		};

		const pdfBuffer = await generateInvoicePDF(dataWithEmptyStrings);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("formats invoice date correctly", async () => {
		const dataWithSpecificDate: InvoiceData = {
			...baseInvoiceData,
			invoiceDate: new Date("2025-03-15"),
		};

		const pdfBuffer = await generateInvoicePDF(dataWithSpecificDate);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("March 15, 2025");
	});

	it("includes invoice header information", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("INVOICE");
		expect(pdfContent).toContain("INV-2025-001");
		expect(pdfContent).toContain("Test Organization");
		expect(pdfContent).toContain("billing@example.com");
	});

	it("includes FROM section with default company information", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("FROM Fake Company United States");
		expect(pdfContent).toContain("Fake Company");
		expect(pdfContent).toContain("United States");
	});

	it("names the merchant brand and support email under FROM when supplied", async () => {
		const pdfBuffer = await generateInvoicePDF({
			...baseInvoiceData,
			merchantBrandName: "Acme AI",
			merchantSupportEmail: "support@acme.test",
		});
		const pdfContent = await pdfText(pdfBuffer);

		// We stay the seller; the brand line only tells the payer whose product
		// they bought.
		expect(pdfContent).toContain("Fake Company");
		expect(pdfContent).toContain("On behalf of: Acme AI");
		expect(pdfContent).toContain("Support: support@acme.test");
	});

	it("omits the merchant lines when no brand is supplied", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).not.toContain("On behalf of:");
		expect(pdfContent).not.toContain("Support:");
	});

	it("renders without an organizationId (receipt to a non-member payer)", async () => {
		const { organizationId: _omitted, ...withoutOrg } = baseInvoiceData;
		const pdfBuffer = await generateInvoicePDF(withoutOrg);

		expect(pdfBuffer.toString("ascii", 0, 4)).toBe("%PDF");
	});

	it("includes VAT reverse charge note", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain(
			"If applicable, customer should account for the respective VAT reverse charge.",
		);
	});

	it("includes line item descriptions and amounts", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("API Usage - January 2025");
		expect(pdfContent).toContain("Premium Features");
		expect(pdfContent).toContain("100.50");
		expect(pdfContent).toContain("50.00");
	});

	it("includes total amount", async () => {
		const pdfBuffer = await generateInvoicePDF(baseInvoiceData);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("Total USD 150.50");
	});

	it("handles very long descriptions", async () => {
		const dataWithLongDescription: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{
					description:
						"This is a very long description that might wrap to multiple lines in the PDF document and we want to ensure it's handled correctly",
					amount: 100,
				},
			],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithLongDescription);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("handles large amounts correctly", async () => {
		const dataWithLargeAmounts: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Large service", amount: 999999.99 },
				{ description: "Another service", amount: 1000000.0 },
			],
		};

		const pdfBuffer = await generateInvoicePDF(dataWithLargeAmounts);
		const pdfContent = await pdfText(pdfBuffer);

		expect(pdfContent).toContain("999999.99");
		expect(pdfContent).toContain("1000000.00");
	});

	it("handles many line items", async () => {
		const manyItems = Array.from({ length: 20 }, (_, i) => ({
			description: `Item ${i + 1}`,
			amount: (i + 1) * 10,
		}));

		const dataWithManyItems: InvoiceData = {
			...baseInvoiceData,
			lineItems: manyItems,
		};

		const pdfBuffer = await generateInvoicePDF(dataWithManyItems);

		expect(pdfBuffer).toBeInstanceOf(Buffer);
		expect(pdfBuffer.length).toBeGreaterThan(0);
	});

	it("paginates overflowing line items, repeating the table header", async () => {
		const pdfBuffer = await generateInvoicePDF({
			...baseInvoiceData,
			lineItems: Array.from({ length: 80 }, (_, i) => ({
				description: `Item ${i + 1}`,
				amount: 1,
			})),
		});
		const doc = await getDocumentProxy(new Uint8Array(pdfBuffer));

		const pdfContent = await pdfText(pdfBuffer);

		expect(doc.numPages).toBeGreaterThan(1);
		expect(pdfContent).toContain("Item 80 USD 1.00");
		expect(pdfContent.match(/DESCRIPTION AMOUNT/g)).toHaveLength(doc.numPages);
		expect(pdfContent).toContain(`Page ${doc.numPages} of ${doc.numPages}`);
	});

	it("renders accented billing details", async () => {
		const pdfContent = await pdfText(
			await generateInvoicePDF({
				...baseInvoiceData,
				organizationName: "Müller Gräfin",
				billingAddress: "Łódź, Polska\nZürich, Schweiz",
			}),
		);

		expect(pdfContent).toContain("Müller Gräfin");
		expect(pdfContent).toContain("Łódź, Polska");
		expect(pdfContent).toContain("Zürich, Schweiz");
	});
});

describe("generateAndEmailInvoice", () => {
	const baseInvoiceData: InvoiceData = {
		invoiceNumber: "INV-2025-001",
		invoiceDate: new Date("2025-01-15"),
		organizationName: "Test Organization",
		organizationId: "org-test-id",
		billingEmail: "billing@example.com",
		lineItems: [
			{ description: "API Usage - January 2025", amount: 100.5 },
			{ description: "Premium Features", amount: 50.0 },
		],
		currency: "USD",
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("should not send email when total amount is 0", async () => {
		const { sendTransactionalEmail } = await import("./email.js");
		const { logger } = await import("@llmgateway/logger");

		const zeroAmountData: InvoiceData = {
			...baseInvoiceData,
			lineItems: [
				{ description: "Free item 1", amount: 0 },
				{ description: "Free item 2", amount: 0 },
			],
		};

		await generateAndEmailInvoice(zeroAmountData);

		expect(sendTransactionalEmail).not.toHaveBeenCalled();
		expect(logger.info).toHaveBeenCalledWith(
			"Skipping invoice email for zero amount",
			{
				invoiceNumber: "INV-2025-001",
			},
		);
	});

	it("should send email when total amount is greater than 0", async () => {
		const { sendTransactionalEmail } = await import("./email.js");

		await generateAndEmailInvoice(baseInvoiceData);

		expect(sendTransactionalEmail).toHaveBeenCalledOnce();
		expect(sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				to: "billing@example.com",
				subject: "Invoice INV-2025-001 - LLMGateway",
				attachments: expect.arrayContaining([
					expect.objectContaining({
						filename: "invoice-INV-2025-001.pdf",
						contentType: "application/pdf",
					}),
				]),
			}),
		);
	});

	it("sends a credit note email with the refund arrival notice", async () => {
		const { sendTransactionalEmail } = await import("./email.js");

		await generateAndEmailInvoice({
			...baseInvoiceData,
			documentType: "credit_note",
			lineItems: [{ description: "Refund — Credit Top-up", amount: -50 }],
		});

		expect(sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				subject: "Credit note INV-2025-001 - LLMGateway",
				html: expect.stringContaining(REFUND_ARRIVAL_NOTICE),
				attachments: [
					expect.objectContaining({
						filename: "credit-note-INV-2025-001.pdf",
					}),
				],
			}),
		);
	});

	it("includes the organization ID in the email body", async () => {
		const { sendTransactionalEmail } = await import("./email.js");

		await generateAndEmailInvoice(baseInvoiceData);

		expect(sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				html: expect.stringContaining(
					"<strong>Organization ID:</strong> org-test-id",
				),
			}),
		);
	});

	it("omits the organization ID when there is none", async () => {
		const { sendTransactionalEmail } = await import("./email.js");

		await generateAndEmailInvoice({
			...baseInvoiceData,
			organizationId: undefined,
		});

		expect(sendTransactionalEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				html: expect.not.stringContaining("Organization ID"),
			}),
		);
	});
});

describe("isInvoiceableTransaction", () => {
	it("returns true for a completed, positive-amount charge", async () => {
		expect(
			isInvoiceableTransaction({ status: "completed", amount: "19.00" }),
		).toBe(true);
	});

	it("returns false for non-completed transactions", async () => {
		expect(
			isInvoiceableTransaction({ status: "pending", amount: "19.00" }),
		).toBe(false);
		expect(
			isInvoiceableTransaction({ status: "failed", amount: "19.00" }),
		).toBe(false);
	});

	it("returns false when there is no positive amount", async () => {
		expect(
			isInvoiceableTransaction({ status: "completed", amount: null }),
		).toBe(false);
		expect(isInvoiceableTransaction({ status: "completed", amount: "0" })).toBe(
			false,
		);
		expect(
			isInvoiceableTransaction({ status: "completed", amount: "-5.00" }),
		).toBe(false);
	});
});

describe("buildInvoiceDataForTransaction", () => {
	const org = {
		id: "org-1",
		name: "Test Organization",
		billingEmail: "billing@example.com",
		billingCompany: "Test Co",
		billingAddress: "123 Main St",
		billingTaxId: "TAX-1",
		billingNotes: "note",
	};

	it("uses the transaction id and date as invoice identity", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-1",
				type: "chat_plan_start",
				amount: "19.00",
				currency: "USD",
				description: "Chat Plan PRO started via Stripe Checkout",
				createdAt: new Date("2026-01-15"),
				status: "completed",
			},
			org,
		);

		expect(data.invoiceNumber).toBe("tx-1");
		expect(data.invoiceDate).toEqual(new Date("2026-01-15"));
		expect(data.organizationId).toBe("org-1");
		expect(data.billingCompany).toBe("Test Co");
		expect(data.currency).toBe("USD");
		expect(data.lineItems).toEqual([
			{
				description: "Chat Plan PRO started via Stripe Checkout",
				amount: 19,
			},
		]);
		expect(data.documentType).toBe("invoice");
	});

	it("bills a manual payment by channel and reference, not the admin description", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-manual",
				type: "credit_manual_payment",
				amount: "250",
				currency: "USD",
				description: "Manual payment (wire) credited by Administrator",
				createdAt: new Date("2026-08-10"),
				status: "completed",
				paymentMethod: "wire",
				externalReference: "REF-42",
			},
			org,
		);

		expect(data.documentType).toBe("invoice");
		expect(data.lineItems).toEqual([
			{
				description: "Credit Top-up paid by wire transfer (Ref: REF-42)",
				amount: 250,
			},
		]);
	});

	it("omits unknown channels and missing references from the manual payment line", () => {
		expect(manualPaymentLineDescription({ paymentMethod: "other" })).toBe(
			"Credit Top-up",
		);
		expect(manualPaymentLineDescription({ paymentMethod: "paypal" })).toBe(
			"Credit Top-up paid by PayPal",
		);
	});

	it("marks refunds as a credit note with a negative net total and original context", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-refund",
				type: "credit_refund",
				amount: "50.00",
				currency: "USD",
				description: "Credit refund: $50.00 (25.0% of original purchase)",
				createdAt: new Date("2026-04-01"),
				status: "completed",
				relatedTransactionId: "tx-original",
			},
			org,
			{ amount: "200.00", description: "Credit Top-up" },
		);

		expect(data.documentType).toBe("credit_note");
		expect(data.originalAmount).toBe(200);
		expect(data.refundPercentage).toBe(25);
		expect(data.lineItems).toEqual([
			{ description: "Refund — Credit Top-up", amount: -50 },
		]);
	});

	it("falls back to the refund description when the original is unknown", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-refund-2",
				type: "end_user_refund",
				amount: "5.00",
				currency: "USD",
				description: "End-user top-up refund",
				createdAt: new Date("2026-04-02"),
				status: "completed",
			},
			org,
		);

		expect(data.documentType).toBe("credit_note");
		expect(data.originalAmount).toBeUndefined();
		expect(data.refundPercentage).toBeUndefined();
		expect(data.lineItems).toEqual([
			{ description: "End-user top-up refund", amount: -5 },
		]);
	});

	it("falls back to a type label when the transaction has no description", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-2",
				type: "credit_topup",
				amount: "50.00",
				currency: "USD",
				description: null,
				createdAt: new Date("2026-02-01"),
				status: "completed",
			},
			org,
		);

		expect(data.lineItems).toEqual([
			{ description: "Credit Top-up", amount: 50 },
		]);
	});

	it("produces a renderable PDF", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-3",
				type: "dev_plan_start",
				amount: "25.00",
				currency: "USD",
				description: null,
				createdAt: new Date("2026-03-01"),
				status: "completed",
			},
			org,
		);

		const pdf = await generateInvoicePDF(data);
		expect(pdf).toBeInstanceOf(Buffer);
		expect(pdf.length).toBeGreaterThan(0);
	});

	it("renders a refund as a credit note with original amount and negative total", async () => {
		const data = buildInvoiceDataForTransaction(
			{
				id: "tx-refund-pdf",
				type: "credit_refund",
				amount: "50.00",
				currency: "USD",
				description: "Credit refund",
				createdAt: new Date("2026-05-01"),
				status: "completed",
				relatedTransactionId: "tx-original",
			},
			org,
			{ amount: "200.00", description: "Credit Top-up" },
		);

		const pdfContent = await pdfText(await generateInvoicePDF(data));
		expect(pdfContent).toContain("CREDIT NOTE");
		expect(pdfContent).toContain("Credit Note Number tx-refund-pdf");
		expect(pdfContent).toContain("Original amount USD 200.00");
		expect(pdfContent).toContain("Refunded 25.0% of original purchase");
		expect(pdfContent).toContain("Total USD -50.00");
	});

	it("allows negative line item amounts for credit notes", async () => {
		await expect(
			generateInvoicePDF({
				invoiceNumber: "cn-1",
				invoiceDate: new Date("2026-05-01"),
				organizationName: "Org",
				organizationId: "org-1",
				billingEmail: "b@example.com",
				lineItems: [{ description: "Refund", amount: -10 }],
				currency: "USD",
				documentType: "credit_note",
			}),
		).resolves.toBeInstanceOf(Buffer);
	});
});

describe("isRefundTransaction", () => {
	it("is true for refund transaction types", async () => {
		expect(isRefundTransaction("credit_refund")).toBe(true);
		expect(isRefundTransaction("subscription_refund")).toBe(true);
		expect(isRefundTransaction("end_user_refund")).toBe(true);
	});

	it("is false for charge transaction types", async () => {
		expect(isRefundTransaction("credit_topup")).toBe(false);
		expect(isRefundTransaction("chat_plan_start")).toBe(false);
		expect(isRefundTransaction("dev_plan_start")).toBe(false);
	});
});
