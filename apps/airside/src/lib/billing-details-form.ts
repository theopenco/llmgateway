import {
	airsideBillingDetailsInputSchema,
	isSameBank,
	type AirsideAccountNumberKind,
	type AirsideAccountType,
	type AirsideBankLocation,
	type AirsideBillingDetailsInput,
	type AirsidePaymentMethod,
} from "@llmgateway/shared/airside-billing-details";

import type { paths } from "@/lib/api/v1";

export type BillingDetails = NonNullable<
	paths["/airside/companies/{id}/billing-details"]["get"]["responses"]["200"]["content"]["application/json"]["billingDetails"]
>;

export interface BillingTextFields {
	legalName: string;
	addressLine1: string;
	addressLine2: string;
	city: string;
	state: string;
	postalCode: string;
	accountHolderName: string;
	bankName: string;
	routingNumber: string;
	swiftBic: string;
	bankAddress: string;
	intermediaryBankName: string;
	intermediarySwiftBic: string;
}

/** What picks the bank an account number belongs to. */
interface PaymentRoute {
	paymentMethod: AirsidePaymentMethod;
	/** The location a wire goes to; ACH is always US. */
	wireLocation: AirsideBankLocation;
	/** How an account outside the US is identified. */
	numberKind: AirsideAccountNumberKind;
}

export interface BillingForm extends PaymentRoute {
	text: BillingTextFields;
	country: string;
	accountType: AirsideAccountType | null;
	/** The account number or IBAN being typed, never the one on file. */
	accountNumber: string;
}

export function initialBillingForm(saved: BillingDetails | null): BillingForm {
	return {
		text: {
			legalName: saved?.legalName ?? "",
			addressLine1: saved?.addressLine1 ?? "",
			addressLine2: saved?.addressLine2 ?? "",
			city: saved?.city ?? "",
			state: saved?.state ?? "",
			postalCode: saved?.postalCode ?? "",
			accountHolderName: saved?.accountHolderName ?? "",
			bankName: saved?.bankName ?? "",
			routingNumber: saved?.routingNumber ?? "",
			swiftBic: saved?.swiftBic ?? "",
			bankAddress: saved?.bankAddress ?? "",
			intermediaryBankName: saved?.intermediaryBankName ?? "",
			intermediarySwiftBic: saved?.intermediarySwiftBic ?? "",
		},
		country: saved?.country ?? "",
		paymentMethod: saved?.paymentMethod ?? "ach",
		wireLocation: saved?.bankLocation ?? "us",
		accountType: saved?.accountType ?? null,
		numberKind:
			saved?.bankLocation === "international"
				? saved.accountNumberKind
				: "iban",
		accountNumber: "",
	};
}

/** Drops the typed number: it belongs to the account of the previous route. */
export function switchPaymentRoute(
	form: BillingForm,
	route: Partial<PaymentRoute>,
): BillingForm {
	return { ...form, ...route, accountNumber: "" };
}

/** The payment route on screen, and whether it can keep the number on file. */
export function activeRoute(form: BillingForm, saved: BillingDetails | null) {
	const bankLocation: AirsideBankLocation =
		form.paymentMethod === "ach" ? "us" : form.wireLocation;
	const international = bankLocation === "international";
	const numberKind: AirsideAccountNumberKind = international
		? form.numberKind
		: "account_number";
	return {
		bankLocation,
		international,
		numberKind,
		numberField: numberKind === "iban" ? "iban" : "accountNumber",
		numberOnFile:
			saved?.accountNumberKind === numberKind &&
			isSameBank(saved, {
				bankLocation,
				routingNumber: form.text.routingNumber,
				swiftBic: form.text.swiftBic,
			}),
	} as const;
}

/**
 * Validates only what the active route shows, so a field left behind on another
 * route can neither block the save nor be sent.
 */
export function checkBillingForm(
	form: BillingForm,
	saved: BillingDetails | null,
): {
	input: AirsideBillingDetailsInput | null;
	errors: Record<string, string>;
} {
	const { bankLocation, international, numberField, numberOnFile } =
		activeRoute(form, saved);
	const {
		routingNumber,
		swiftBic,
		bankAddress,
		intermediaryBankName,
		intermediarySwiftBic,
		...shared
	} = form.text;
	const typed = form.accountNumber.trim() !== "";
	const parsed = airsideBillingDetailsInputSchema.safeParse({
		...shared,
		expectedUpdatedAt: saved?.updatedAt ?? null,
		country: form.country,
		paymentMethod: form.paymentMethod,
		bankLocation,
		...(form.paymentMethod === "ach" ? { accountType: form.accountType } : {}),
		...(international
			? { swiftBic, bankAddress, intermediaryBankName, intermediarySwiftBic }
			: { routingNumber }),
		...(typed ? { [numberField]: form.accountNumber } : {}),
	});
	const errors: Record<string, string> = {};
	for (const issue of parsed.error?.issues ?? []) {
		errors[String(issue.path[0])] ??= issue.message;
	}
	if (!typed && !numberOnFile) {
		errors[numberField] = "Required";
	}
	return {
		input:
			parsed.success && Object.keys(errors).length === 0 ? parsed.data : null,
		errors,
	};
}
