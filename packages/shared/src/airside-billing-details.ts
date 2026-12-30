import { z } from "zod";

/** How an Airside carrier is paid out. USD only. */
export const AIRSIDE_PAYMENT_METHODS = ["ach", "wire"] as const;

export type AirsidePaymentMethod = (typeof AIRSIDE_PAYMENT_METHODS)[number];

export const AIRSIDE_PAYMENT_METHOD_LABELS: Record<
	AirsidePaymentMethod,
	string
> = {
	ach: "ACH",
	wire: "Wire",
};

/** Where the receiving bank is: decides routing number or SWIFT/BIC. */
export const AIRSIDE_BANK_LOCATIONS = ["us", "international"] as const;

export type AirsideBankLocation = (typeof AIRSIDE_BANK_LOCATIONS)[number];

export const AIRSIDE_ACCOUNT_TYPES = ["checking", "savings"] as const;

export type AirsideAccountType = (typeof AIRSIDE_ACCOUNT_TYPES)[number];

export const AIRSIDE_ACCOUNT_NUMBER_KINDS = ["account_number", "iban"] as const;

export type AirsideAccountNumberKind =
	(typeof AIRSIDE_ACCOUNT_NUMBER_KINDS)[number];

export const AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS: Record<
	AirsideAccountNumberKind,
	string
> = {
	account_number: "Account number",
	iban: "IBAN",
};

/** ISO 3166-1 alpha-2 codes, plus XK, which Kosovo's banks use. */
export const COUNTRY_CODES: ReadonlySet<string> = new Set(
	(
		"AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
		"CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
		"GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
		"KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
		"NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
		"SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
		"UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW"
	).split(" "),
);

const countryNames = new Intl.DisplayNames(["en"], { type: "region" });

export function countryName(code: string): string {
	return COUNTRY_CODES.has(code) ? (countryNames.of(code) ?? code) : code;
}

/**
 * Bank codes are often pasted in groups split by spaces or single dashes. Other
 * dashes stay and fail validation, since they can stand for hidden digits.
 */
function normalizeBankCode(value: string): string {
	return value
		.replace(/\s+/g, "")
		.replace(/(?<=[a-z0-9])-(?=[a-z0-9])/gi, "")
		.toUpperCase();
}

/**
 * ABA routing number: nine digits in a Federal Reserve range whose
 * 3-7-1 weighted sum is a multiple of ten.
 */
export function isValidRoutingNumber(value: string): boolean {
	if (!/^(0[1-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)\d{7}$/.test(value)) {
		return false;
	}
	const weights = [3, 7, 1];
	const sum = Array.from(value, Number).reduce((total, digit, index) => {
		const weighted = digit * weights[index % 3];
		return total + weighted;
	}, 0);
	return sum % 10 === 0;
}

/** SWIFT/BIC: bank, country, location and an optional branch. */
export function isValidSwiftBic(value: string): boolean {
	return (
		/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(value) &&
		COUNTRY_CODES.has(value.slice(4, 6))
	);
}

function withoutBranch(swiftBic: string | null | undefined): string {
	return normalizeBankCode(swiftBic ?? "").replace(/^(.{8})XXX$/, "$1");
}

/** The fields that say which bank an account number belongs to. */
export interface AirsideBankIdentity {
	bankLocation: AirsideBankLocation;
	routingNumber?: string | null;
	swiftBic?: string | null;
}

/** Whether an account number on file for `a` is still right for `b`. */
export function isSameBank(
	a: AirsideBankIdentity,
	b: AirsideBankIdentity,
): boolean {
	if (a.bankLocation !== b.bankLocation) {
		return false;
	}
	return a.bankLocation === "us"
		? normalizeBankCode(a.routingNumber ?? "") ===
				normalizeBankCode(b.routingNumber ?? "")
		: withoutBranch(a.swiftBic) === withoutBranch(b.swiftBic);
}

/**
 * An account number masked with X, such as XXXX6789 or 1234XX6789. Every other
 * mask character already fails the letters-and-digits check.
 */
function isMaskedAccountNumber(value: string): boolean {
	const visible = value.replaceAll("X", "").length;
	return value.includes("XX") || (value.includes("X") && visible <= 4);
}

const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

// Total length per country, from the SWIFT IBAN registry. The check digits alone
// miss an inserted or dropped zero.
const IBAN_LENGTHS = new Map(
	(
		"AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 " +
		"FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 " +
		"LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 " +
		"RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30"
	)
		.split(" ")
		.map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);

/**
 * IBAN of its country's length with ISO 7064 mod-97 check digits. Those run from
 * 02 to 98: 00, 01 and 99 leave the same remainder as 97, 98 and 02.
 */
export function isValidIban(value: string): boolean {
	const checkDigits = Number(value.slice(2, 4));
	if (
		!IBAN_SHAPE.test(value) ||
		value.length !== IBAN_LENGTHS.get(value.slice(0, 2)) ||
		checkDigits < 2 ||
		checkDigits > 98
	) {
		return false;
	}
	let remainder = 0;
	for (const char of value.slice(4) + value.slice(0, 4)) {
		for (const digit of parseInt(char, 36).toString()) {
			const shifted = remainder * 10;
			remainder = (shifted + Number(digit)) % 97;
		}
	}
	return remainder === 1;
}

const requiredText = (max: number) =>
	z.string().trim().min(1, "Required").max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullish();
const bankCode = () =>
	z.string().max(64).overwrite(normalizeBankCode).nullish();

/**
 * Billing details as an owner submits them. `accountNumber` and `iban` are
 * write-only: leaving both out keeps the number already on file.
 * `expectedUpdatedAt` is the `updatedAt` of the record the edit started from,
 * null when there was none. Messages never quote a value, since they reach API
 * errors.
 */
export const airsideBillingDetailsInputSchema = z
	.object({
		expectedUpdatedAt: z.string().max(40).nullable(),
		legalName: requiredText(200),
		addressLine1: requiredText(200),
		addressLine2: optionalText(200),
		city: requiredText(120),
		state: optionalText(120),
		postalCode: optionalText(20),
		country: z
			.string()
			.refine((value) => COUNTRY_CODES.has(value), "Choose a country"),
		paymentMethod: z.enum(AIRSIDE_PAYMENT_METHODS),
		bankLocation: z.enum(AIRSIDE_BANK_LOCATIONS),
		accountHolderName: requiredText(200),
		bankName: requiredText(200),
		accountType: z.enum(AIRSIDE_ACCOUNT_TYPES).nullish(),
		routingNumber: bankCode(),
		swiftBic: bankCode(),
		bankAddress: optionalText(300),
		intermediaryBankName: optionalText(200),
		intermediarySwiftBic: bankCode(),
		accountNumber: bankCode(),
		iban: bankCode(),
	})
	.strict()
	.superRefine((input, ctx) => {
		const fail = (path: string, message: string) => {
			ctx.addIssue({ code: "custom", path: [path], message });
		};
		// Not every country has states or postal codes.
		if (input.country === "US") {
			if (!input.state) {
				fail("state", "Required");
			}
			if (!input.postalCode) {
				fail("postalCode", "Required");
			}
		}
		if (input.paymentMethod === "ach") {
			if (input.bankLocation !== "us") {
				fail("bankLocation", "ACH pays US bank accounts only");
			}
			if (!input.accountType) {
				fail("accountType", "Choose checking or savings");
			}
		}
		if (input.bankLocation === "us") {
			if (!isValidRoutingNumber(input.routingNumber ?? "")) {
				fail("routingNumber", "Enter a valid 9-digit US routing number");
			}
			if (input.iban) {
				fail("iban", "US accounts use an account number");
			}
			if (input.accountNumber && !/^\d{5,17}$/.test(input.accountNumber)) {
				fail("accountNumber", "Enter 5 to 17 digits");
			}
			return;
		}
		if (!isValidSwiftBic(input.swiftBic ?? "")) {
			fail("swiftBic", "Enter a valid 8 or 11 character SWIFT/BIC");
		}
		if (!input.bankAddress) {
			fail("bankAddress", "Required");
		}
		if (input.iban && input.accountNumber) {
			fail("iban", "Enter an IBAN or an account number, not both");
		}
		if (input.iban && /X{4}/.test(input.iban)) {
			fail("iban", "Enter the full IBAN, not a masked one");
		} else if (input.iban && !isValidIban(input.iban)) {
			fail("iban", "This IBAN is not valid. Check for a typo");
		}
		if (input.accountNumber) {
			if (isMaskedAccountNumber(input.accountNumber)) {
				fail("accountNumber", "Enter the full number, not a masked one");
			} else if (IBAN_SHAPE.test(input.accountNumber)) {
				fail("accountNumber", "This looks like an IBAN. Choose IBAN instead");
			} else if (!/^[A-Z0-9]{5,34}$/.test(input.accountNumber)) {
				fail("accountNumber", "Enter 5 to 34 letters or digits");
			}
		}
		if (input.intermediaryBankName && !input.intermediarySwiftBic) {
			fail("intermediarySwiftBic", "Required with an intermediary bank");
		}
		if (input.intermediarySwiftBic) {
			if (!isValidSwiftBic(input.intermediarySwiftBic)) {
				fail(
					"intermediarySwiftBic",
					"Enter a valid 8 or 11 character SWIFT/BIC",
				);
			}
			if (!input.intermediaryBankName) {
				fail("intermediaryBankName", "Required with an intermediary SWIFT/BIC");
			}
		}
	});

export type AirsideBillingDetailsInput = z.infer<
	typeof airsideBillingDetailsInputSchema
>;
