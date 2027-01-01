import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, eq, sql, tables } from "@llmgateway/db";
import {
	AIRSIDE_ACCOUNT_NUMBER_KINDS,
	AIRSIDE_ACCOUNT_TYPES,
	AIRSIDE_BANK_LOCATIONS,
	AIRSIDE_PAYMENT_METHODS,
	isSameBank,
	type AirsideBillingDetailsInput,
} from "@llmgateway/shared/airside-billing-details";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

export const BILLING_DETAILS_OWNERS_ONLY =
	"Only company owners can view or change the billing details.";

type BillingDetailsRow =
	typeof tables.providerCompanyBillingDetails.$inferSelect;

// Stands in for the provider-key row id in the ciphertext's AAD, so an account
// number only decrypts as the billing details of the company it was saved for.
const CIPHERTEXT_SCOPE = "airside_billing_details";

/** Billing details without the account number, of which only the last 4 leave. */
export const airsideBillingDetailsSchema = z.object({
	legalName: z.string(),
	addressLine1: z.string(),
	addressLine2: z.string().nullable(),
	city: z.string(),
	state: z.string().nullable(),
	postalCode: z.string().nullable(),
	country: z.string(),
	paymentMethod: z.enum(AIRSIDE_PAYMENT_METHODS),
	bankLocation: z.enum(AIRSIDE_BANK_LOCATIONS),
	accountHolderName: z.string(),
	bankName: z.string(),
	accountType: z.enum(AIRSIDE_ACCOUNT_TYPES).nullable(),
	routingNumber: z.string().nullable(),
	swiftBic: z.string().nullable(),
	bankAddress: z.string().nullable(),
	intermediaryBankName: z.string().nullable(),
	intermediarySwiftBic: z.string().nullable(),
	accountNumberKind: z.enum(AIRSIDE_ACCOUNT_NUMBER_KINDS),
	accountNumberLast4: z.string(),
	updatedAt: z.string(),
});

export function serializeBillingDetails(
	row: BillingDetailsRow,
): z.infer<typeof airsideBillingDetailsSchema> {
	return {
		legalName: row.legalName,
		addressLine1: row.addressLine1,
		addressLine2: row.addressLine2,
		city: row.city,
		state: row.state,
		postalCode: row.postalCode,
		country: row.country,
		paymentMethod: row.paymentMethod,
		bankLocation: row.bankLocation,
		accountHolderName: row.accountHolderName,
		bankName: row.bankName,
		accountType: row.accountType,
		routingNumber: row.routingNumber,
		swiftBic: row.swiftBic,
		bankAddress: row.bankAddress,
		intermediaryBankName: row.intermediaryBankName,
		intermediarySwiftBic: row.intermediarySwiftBic,
		accountNumberKind: row.accountNumberKind,
		accountNumberLast4: row.accountNumberLast4,
		updatedAt: row.updatedAt.toISOString(),
	};
}

export function decryptAccountNumber(row: BillingDetailsRow): string {
	return decryptProviderKey(
		row.accountNumberCiphertext,
		CIPHERTEXT_SCOPE,
		row.providerCompanyId,
	);
}

/** Drops fields of the other payment method, so none of them linger. */
function detailColumns(input: AirsideBillingDetailsInput) {
	const international = input.bankLocation === "international";
	return {
		legalName: input.legalName,
		addressLine1: input.addressLine1,
		addressLine2: input.addressLine2 || null,
		city: input.city,
		state: input.state || null,
		postalCode: input.postalCode || null,
		country: input.country,
		paymentMethod: input.paymentMethod,
		bankLocation: input.bankLocation,
		accountHolderName: input.accountHolderName,
		bankName: input.bankName,
		accountType:
			input.paymentMethod === "ach" ? (input.accountType ?? null) : null,
		routingNumber: international ? null : (input.routingNumber ?? null),
		swiftBic: international ? (input.swiftBic ?? null) : null,
		bankAddress: international ? (input.bankAddress ?? null) : null,
		intermediaryBankName: international
			? input.intermediaryBankName || null
			: null,
		intermediarySwiftBic: international
			? input.intermediarySwiftBic || null
			: null,
	};
}

function accountNumberColumns(
	input: AirsideBillingDetailsInput,
	providerCompanyId: string,
) {
	const value = input.iban || input.accountNumber;
	if (!value) {
		return null;
	}
	return {
		accountNumberKind: input.iban
			? ("iban" as const)
			: ("account_number" as const),
		accountNumberCiphertext: encryptProviderKey(
			value,
			CIPHERTEXT_SCOPE,
			providerCompanyId,
		),
		accountNumberLast4: value.slice(-4),
	};
}

/**
 * Saves a company's billing details. Refuses an edit that started from an older
 * record: it could pair one bank's fields with another bank's account number.
 * Without a new account number the one on file stays, but only at the same bank.
 * The owner row stays locked until the commit, so an ownership transfer either
 * lands first and refuses the save, or waits for it.
 */
export async function saveBillingDetails(
	providerCompanyId: string,
	userId: string,
	input: AirsideBillingDetailsInput,
): Promise<BillingDetailsRow> {
	const details = { ...detailColumns(input), updatedBy: userId };
	const accountNumber = accountNumberColumns(input, providerCompanyId);
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`airside-billing-details:${providerCompanyId}`}))`,
		);
		const member = tables.providerCompanyMember;
		const [owner] = await tx
			.select({ id: member.id })
			.from(member)
			.where(
				and(
					eq(member.providerCompanyId, providerCompanyId),
					eq(member.userId, userId),
					eq(member.role, "owner"),
				),
			)
			.for("share");
		if (!owner) {
			throw new HTTPException(403, { message: BILLING_DETAILS_OWNERS_ONLY });
		}
		const existing = await tx.query.providerCompanyBillingDetails.findFirst({
			where: { providerCompanyId: { eq: providerCompanyId } },
			columns: {
				bankLocation: true,
				routingNumber: true,
				swiftBic: true,
				updatedAt: true,
			},
		});
		if (
			(existing?.updatedAt.toISOString() ?? null) !== input.expectedUpdatedAt
		) {
			throw new HTTPException(409, {
				message:
					"The billing details changed since you opened them. Check the current ones, then edit again.",
			});
		}
		if (!accountNumber && !(existing && isSameBank(existing, input))) {
			throw new HTTPException(400, {
				message: "Enter the account number or IBAN of this bank account.",
			});
		}
		const [saved] =
			accountNumber && !existing
				? await tx
						.insert(tables.providerCompanyBillingDetails)
						.values({ providerCompanyId, ...details, ...accountNumber })
						.returning()
				: await tx
						.update(tables.providerCompanyBillingDetails)
						.set({ ...details, ...accountNumber })
						.where(
							eq(
								tables.providerCompanyBillingDetails.providerCompanyId,
								providerCompanyId,
							),
						)
						.returning();
		return saved;
	});
}
