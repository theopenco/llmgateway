import { describe, expect, it } from "vitest";

import {
	airsideBillingDetailsInputSchema,
	isSameBank,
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

	it.each([
		["DE97370400440532000052", "DE00370400440532000052"],
		["DE98370400440532000034", "DE01370400440532000034"],
		["DE02370400440532000016", "DE99370400440532000016"],
	])(
		"accepts %s but not %s, which leaves the same remainder",
		(iban, alias) => {
			expect(isValidIban(iban)).toBe(true);
			expect(isValidIban(alias)).toBe(false);
		},
	);

	it.each([
		"AE070331234567890123456",
		"BR1800360305000010009795493C1",
		"CH9300762011623852957",
		"FR1420041010050500013M02606",
		"LC55HEMM000100010012001200023015",
		"MT84MALT011000012345MTLCAST001S",
		"NL91ABNA0417164300",
		"NO9386011117947",
		"PL61109010140000071219812874",
		"SA0380000000608010167519",
	])("accepts the registry example %s", (iban) => {
		expect(failures({ ...internationalWire, iban })).toEqual([]);
	});

	it("tells banks apart by routing number or SWIFT/BIC", () => {
		const us = { bankLocation: "us", routingNumber: "110000000" } as const;
		const abroad = {
			bankLocation: "international",
			swiftBic: "ABCDDEFF",
		} as const;
		expect(isSameBank(us, { ...us, routingNumber: "1100-0000-0" })).toBe(true);
		expect(isSameBank(us, { ...us, routingNumber: "120000003" })).toBe(false);
		expect(isSameBank(us, abroad)).toBe(false);
		expect(isSameBank(abroad, { ...abroad, swiftBic: "abcddeffxxx" })).toBe(
			true,
		);
		expect(isSameBank(abroad, { ...abroad, swiftBic: "ABCDFRPP" })).toBe(false);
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

	const masks = [
		"XXXX6789",
		"xxxx-6789",
		"X X X X 6 7 8 9",
		"XX56789",
		"X6789",
		"1234XXXX6789",
		"****6789",
		"* * * * 6789",
		"••••6789",
		"•••• 56789",
		"....6789",
		". . . . 56789",
		"…56789",
		"####6789",
		"____6789",
		"----56789",
		"- - - - 56789",
		"1234----6789",
	];

	it.each(masks)("refuses the masked number %s on every route", (masked) => {
		expect(failures({ ...ach, accountNumber: masked })).toContain(
			"accountNumber",
		);
		expect(failures({ ...usWire, accountNumber: masked })).toContain(
			"accountNumber",
		);
		expect(
			failures({ ...internationalWire, iban: null, accountNumber: masked }),
		).toContain("accountNumber");
		expect(failures({ ...internationalWire, iban: masked })).toContain("iban");
	});

	it.each([
		"DE89 XXXX XXXX XXXX XXXX 00",
		"DE89 **** **** **** 0130 00",
		"DE•• •••• •••• •••• •••• 00",
		"MT84XXXX011000012345MTLCAST001S",
		// Valid length and check digits: only the mask check refuses it.
		"MT57XXXX011000012345MTLCAST001S",
	])("refuses the masked IBAN %s", (iban) => {
		expect(failures({ ...internationalWire, iban })).toContain("iban");
	});

	it.each(["12-3456-7890", "AB12X34567", "X12345678", "0612 34 567890"])(
		"accepts the account number %s abroad",
		(accountNumber) => {
			expect(
				failures({ ...internationalWire, iban: null, accountNumber }),
			).toEqual([]);
		},
	);

	it("does not require a state or postal code outside the US", () => {
		expect(
			failures({ ...ach, country: "HK", state: null, postalCode: null }),
		).toEqual([]);
	});
});
