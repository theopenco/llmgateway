import { describe, expect, it } from "vitest";

import {
	airsideBillingDetailsInputSchema,
	isValidIban,
	isValidRoutingNumber,
	isValidSwiftBic,
} from "./airside-billing-details.js";

const base = {
	expectedUpdatedAt: null,
	legalName: "Example Carrier Inc.",
	addressLine1: "1 Example Street",
	city: "Springfield",
	state: "IL",
	postalCode: "62701",
	country: "US",
	accountHolderName: "Example Carrier Inc.",
	bankName: "Example Bank",
};
const ach = {
	...base,
	paymentMethod: "ach",
	bankLocation: "us",
	accountType: "checking",
	routingNumber: "110000000",
	accountNumber: "000123456789",
};
const usWire = { ...ach, paymentMethod: "wire", accountType: null };
const internationalWire = {
	...base,
	paymentMethod: "wire",
	bankLocation: "international",
	swiftBic: "ABCDDEFFXXX",
	bankAddress: "2 Example Allee, Berlin",
	iban: "DE89 3704 0044 0532 0130 00",
};

function failures(input: unknown): string[] {
	const result = airsideBillingDetailsInputSchema.safeParse(input);
	return result.error?.issues.map((issue) => String(issue.path[0])) ?? [];
}

describe("bank code checks", () => {
	it("checks the ABA range and checksum", () => {
		expect(isValidRoutingNumber("110000000")).toBe(true);
		expect(isValidRoutingNumber("110000001")).toBe(false);
		expect(isValidRoutingNumber("000000000")).toBe(false);
		expect(isValidRoutingNumber("990000009")).toBe(false);
		expect(isValidRoutingNumber("11000000")).toBe(false);
	});

	it("checks the SWIFT/BIC shape and country", () => {
		expect(isValidSwiftBic("ABCDDEFF")).toBe(true);
		expect(isValidSwiftBic("ABCDDEFFXXX")).toBe(true);
		expect(isValidSwiftBic("ABCDZZFF")).toBe(false);
		expect(isValidSwiftBic("ABCDDEFFX")).toBe(false);
	});

	it("checks the IBAN check digits", () => {
		expect(isValidIban("DE89370400440532013000")).toBe(true);
		expect(isValidIban("GB82WEST12345698765432")).toBe(true);
		expect(isValidIban("DE88370400440532013000")).toBe(false);
		expect(isValidIban("DE890370400440532013000")).toBe(false);
		expect(isValidIban("US89370400440532013000")).toBe(false);
	});
});

describe("airsideBillingDetailsInputSchema", () => {
	it("accepts each payment route and normalizes bank codes", () => {
		expect(failures(ach)).toEqual([]);
		expect(failures(usWire)).toEqual([]);
		const parsed = airsideBillingDetailsInputSchema.parse(internationalWire);
		expect(parsed.iban).toBe("DE89370400440532013000");
	});

	it("accepts details without a new account number", () => {
		expect(failures({ ...ach, accountNumber: undefined })).toEqual([]);
		expect(failures({ ...ach, accountNumber: "" })).toEqual([]);
	});

	it.each([
		["accountType", { ...ach, accountType: null }],
		["routingNumber", { ...ach, routingNumber: "110000001" }],
		["routingNumber", { ...usWire, routingNumber: null }],
		["accountNumber", { ...ach, accountNumber: "12AB5678" }],
		["bankLocation", { ...internationalWire, paymentMethod: "ach" }],
		["iban", { ...usWire, iban: "DE89370400440532013000" }],
		["swiftBic", { ...internationalWire, swiftBic: "ABC" }],
		["bankAddress", { ...internationalWire, bankAddress: " " }],
		["iban", { ...internationalWire, iban: "DE88370400440532013000" }],
		["iban", { ...internationalWire, accountNumber: "12345678" }],
		[
			"accountNumber",
			{
				...internationalWire,
				iban: null,
				accountNumber: "DE88370400440532013000",
			},
		],
		[
			"intermediarySwiftBic",
			{ ...internationalWire, intermediaryBankName: "Example Correspondent" },
		],
		[
			"intermediaryBankName",
			{ ...internationalWire, intermediarySwiftBic: "ABCDUSFF" },
		],
		["state", { ...ach, state: "" }],
		["postalCode", { ...ach, postalCode: null }],
		["country", { ...ach, country: "XX" }],
	])("rejects a bad %s", (field, input) => {
		expect(failures(input)).toContain(field);
	});

	it("does not require a state or postal code outside the US", () => {
		expect(
			failures({ ...ach, country: "HK", state: null, postalCode: null }),
		).toEqual([]);
	});
});
