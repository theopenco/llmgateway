import { createHmac } from "node:crypto";

import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";

import {
	and,
	db,
	eq,
	invalidateOrganizationsCache,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import { settlePayment, verifyPayment } from "./facilitator.js";

import type { PaymentPayload } from "./facilitator.js";

export interface PaymentAccount {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
}

const payments = tables.inferencePayment;

function conflict() {
	return new HTTPException(409, {
		message:
			"Payment already used or awaiting reconciliation. Do not sign again.",
	});
}

async function creditConfirmedPayment(
	account: PaymentAccount,
	nonce: string,
	logId: string,
) {
	const result = await db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`x402:${account.organizationId}`}))`,
		);
		const [payment] = await tx
			.update(payments)
			.set({ status: "credited", logId })
			.where(
				and(
					eq(payments.nonce, nonce),
					eq(payments.organizationId, account.organizationId),
					eq(payments.projectId, account.projectId),
					eq(payments.apiKeyId, account.apiKeyId),
					eq(payments.status, "confirmed"),
				),
			)
			.returning();
		if (!payment?.transactionHash) {
			throw conflict();
		}
		const [org] = await tx
			.update(tables.organization)
			.set({ credits: sql`${tables.organization.credits} + ${payment.amount}` })
			.where(eq(tables.organization.id, payment.organizationId))
			.returning({ credits: tables.organization.credits });
		await tx.insert(tables.transaction).values({
			organizationId: payment.organizationId,
			type: "credit_manual_payment",
			paymentMethod: "crypto",
			amount: payment.amount,
			creditAmount: payment.amount,
			externalReference: payment.transactionHash,
			description: "x402 chat inference prepayment",
		});
		return { credits: org.credits, transaction: payment.transactionHash };
	});
	await invalidateOrganizationsCache([account.organizationId]);
	return result;
}

async function recordSettlement(
	nonce: string,
	proofDigest: string,
	result:
		| { status: "failed" | "unsubmitted" }
		| { status: "confirmed"; transactionHash: string },
) {
	const persist = () =>
		db
			.update(payments)
			.set(result)
			.where(
				and(
					eq(payments.nonce, nonce),
					eq(payments.proofDigest, proofDigest),
					eq(payments.status, "pending"),
				),
			);
	try {
		await persist();
	} catch {
		// A lost database acknowledgement is safe to retry; the transfer is not.
		logger.warn("Retrying x402 settlement record", { nonce, ...result });
		await persist();
	}
}

export async function prepareInferenceFunding(
	account: PaymentAccount,
	logId: string,
	baseUrl: string,
	payment: PaymentPayload,
	signal: AbortSignal,
) {
	const { nonce, validBefore, from } = payment.payload.authorization;
	const { amount, network, asset, payTo } = payment.accepted;
	const proofDigest = createHmac("sha256", getApiKeyHashSecret())
		.update("x402-proof:v1:")
		.update(JSON.stringify(payment.payload))
		.digest("hex");
	const existing = await db.query.inferencePayment.findFirst({
		where: { nonce },
		columns: { status: true, proofDigest: true },
	});
	if (existing) {
		if (
			existing.status === "unsubmitted" &&
			existing.proofDigest === proofDigest
		) {
			throw unsubmitted();
		}
		// A crash between confirmation and funding can resume only the local transaction.
		if (
			existing.status !== "confirmed" ||
			existing.proofDigest !== proofDigest
		) {
			throw conflict();
		}
	} else {
		if (Number(validBefore) * 1000 <= Date.now()) {
			throw new HTTPException(402, { message: "Invalid or expired payment" });
		}
		let valid: boolean;
		try {
			valid = await verifyPayment(baseUrl, payment, signal);
		} catch {
			throw new HTTPException(503, {
				message: "Payment verification unavailable",
			});
		}
		if (!valid || Number(validBefore) * 1000 <= Date.now()) {
			throw new HTTPException(402, { message: "Invalid or expired payment" });
		}
		signal.throwIfAborted();
	}
	return async () => {
		signal.throwIfAborted();
		if (!existing) {
			const [claim] = await db
				.insert(payments)
				.values({
					...account,
					logId,
					nonce,
					proofDigest,
					network,
					asset,
					payTo,
					payer: from.toLowerCase(),
					amount: new Decimal(amount).div(1_000_000).toFixed(6),
					expiresAt: new Date(Number(validBefore) * 1000),
				})
				.onConflictDoNothing()
				.returning({ nonce: payments.nonce });
			if (!claim) {
				throw conflict();
			}
			const skipped =
				signal.aborted || Number(validBefore) * 1000 <= Date.now();
			let transaction: string | null = null;
			try {
				if (!skipped) {
					transaction = await settlePayment(baseUrl, payment);
				}
				await recordSettlement(
					nonce,
					proofDigest,
					transaction
						? { status: "confirmed", transactionHash: transaction }
						: { status: skipped ? "unsubmitted" : "failed" },
				);
			} catch {
				// Never resubmit an ambiguous transfer. The durable pending row identifies it by nonce.
				logger.error("x402 settlement requires reconciliation", {
					logId,
					nonce,
					transaction,
				});
				throw new HTTPException(503, {
					message:
						"Payment status unknown. Do not sign again; contact support with the quote nonce.",
				});
			}
			if (skipped) {
				throw unsubmitted();
			}
			if (!transaction) {
				throw new HTTPException(402, { message: "Payment did not settle" });
			}
		}
		try {
			return await creditConfirmedPayment(account, nonce, logId);
		} catch (error) {
			if (error instanceof HTTPException) {
				throw error;
			}
			logger.error("x402 credit requires reconciliation", { logId });
			throw new HTTPException(503, {
				message:
					"Payment confirmed. Retry the same signature; do not sign again.",
			});
		}
	};
}
function unsubmitted() {
	return new HTTPException(402, {
		message: "Payment not submitted. Request a fresh quote.",
	});
}
