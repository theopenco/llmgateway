import { describe, expect, it } from "vitest";

import {
	activeRoute,
	checkBillingForm,
	initialBillingForm,
	switchPaymentRoute,
	type BillingDetails,
	type BillingForm,
} from "./billing-details-form";

const savedAch: BillingDetails = {
	legalName: "Example Carrier Inc.",
	addressLine1: "1 Example Street",
	addressLine2: null,
	city: "Springfield",
	state: "IL",
	postalCode: "62701",
	country: "US",
	paymentMethod: "ach",
	bankLocation: "us",
	accountHolderName: "Example Carrier Inc.",
	bankName: "Example Bank",
	accountType: "checking",
	routingNumber: "110000000",
	swiftBic: null,
	bankAddress: null,
	intermediaryBankName: null,
	intermediarySwiftBic: null,
	accountNumberKind: "account_number",
	accountNumberLast4: "6789",
	updatedAt: "2026-12-01T00:00:00.000Z",
};
const savedUsWire: BillingDetails = {
	...savedAch,
	paymentMethod: "wire",
	accountType: null,
};
const savedAbroad: BillingDetails = {
	...savedUsWire,
	bankLocation: "international",
	routingNumber: null,
	swiftBic: "ABCDDEFFXXX",
	bankAddress: "2 Example Allee, Berlin",
	accountNumberKind: "account_number",
};

const ACH = { paymentMethod: "ach" } as const;
const US_WIRE = { paymentMethod: "wire", wireLocation: "us" } as const;
const ABROAD = {
	paymentMethod: "wire",
	wireLocation: "international",
	numberKind: "account_number",
} as const;

/** Every bank field filled in, so only the account number can be missing. */
function filled(saved: BillingDetails): BillingForm {
	const form = initialBillingForm(saved);
	return {
		...form,
		accountType: "checking",
		text: {
			...form.text,
			routingNumber: form.text.routingNumber || "110000000",
			swiftBic: form.text.swiftBic || "ABCDDEFFXXX",
			bankAddress: form.text.bankAddress || "2 Example Allee, Berlin",
		},
	};
}

describe("billing details form", () => {
	it.each([
		["ACH", "a US wire", savedAch, US_WIRE],
		["ACH", "a non-US wire", savedAch, ABROAD],
		["a US wire", "ACH", savedUsWire, ACH],
		["a US wire", "a non-US wire", savedUsWire, ABROAD],
		["a non-US wire", "ACH", savedAbroad, ACH],
		["a non-US wire", "a US wire", savedAbroad, US_WIRE],
	])(
		"drops a number typed for %s when switching to %s",
		(_from, _to, saved, route) => {
			const typed = { ...filled(saved), accountNumber: "000987654321" };
			expect(checkBillingForm(typed, saved).input?.accountNumber).toBe(
				"000987654321",
			);
			const switched = switchPaymentRoute(typed, route);
			expect(switched.accountNumber).toBe("");
			expect(
				checkBillingForm(switched, saved).input?.accountNumber,
			).toBeUndefined();
		},
	);

	it("drops a typed number when switching between IBAN and account number", () => {
		const typed = { ...filled(savedAbroad), accountNumber: "000987654321" };
		expect(
			switchPaymentRoute(typed, { numberKind: "iban" }).accountNumber,
		).toBe("");
	});

	it.each([
		["ACH", "a non-US wire", savedAch, ABROAD],
		["a US wire", "a non-US wire", savedUsWire, ABROAD],
		["a non-US wire", "ACH", savedAbroad, ACH],
		["a non-US wire", "a US wire", savedAbroad, US_WIRE],
	])(
		"does not keep the number on file from %s for %s",
		(_from, _to, saved, route) => {
			const { input, errors } = checkBillingForm(
				switchPaymentRoute(filled(saved), route),
				saved,
			);
			expect(input).toBeNull();
			expect(errors).toEqual({ accountNumber: "Required" });
		},
	);

	it.each([
		["ACH", "a US wire", savedAch, US_WIRE],
		["a US wire", "ACH", savedUsWire, ACH],
	])(
		"keeps the number on file from %s to %s only at the same bank",
		(_from, _to, saved, route) => {
			const sameBank = switchPaymentRoute(filled(saved), route);
			expect(checkBillingForm(sameBank, saved).input).not.toBeNull();
			const otherBank = {
				...sameBank,
				text: { ...sameBank.text, routingNumber: "120000003" },
			};
			expect(activeRoute(otherBank, saved).numberOnFile).toBe(false);
			expect(checkBillingForm(otherBank, saved).errors).toEqual({
				accountNumber: "Required",
			});
		},
	);

	it("ignores fields of a route that is not shown", () => {
		const form = switchPaymentRoute(
			{
				...filled(savedAbroad),
				accountType: "checking",
				text: {
					...filled(savedAbroad).text,
					bankAddress: "x".repeat(301),
					intermediaryBankName: "y".repeat(201),
				},
			},
			ACH,
		);
		const { input, errors } = checkBillingForm(
			{ ...form, accountNumber: "000987654321" },
			savedAbroad,
		);
		expect(errors).toEqual({});
		expect(input).toMatchObject({ paymentMethod: "ach" });
		expect(input).not.toHaveProperty("bankAddress");

		const abroad = switchPaymentRoute(
			{
				...filled(savedAch),
				text: { ...filled(savedAch).text, routingNumber: "9".repeat(65) },
			},
			ABROAD,
		);
		expect(
			checkBillingForm({ ...abroad, accountNumber: "12345678" }, savedAch)
				.errors,
		).toEqual({});
	});

	it("reports every problem of a shown field", () => {
		const form = filled(savedAbroad);
		expect(
			checkBillingForm(
				{ ...form, text: { ...form.text, bankAddress: "x".repeat(301) } },
				savedAbroad,
			).errors,
		).toHaveProperty("bankAddress");
	});
});
