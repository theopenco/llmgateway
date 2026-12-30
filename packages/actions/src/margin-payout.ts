import {
	and,
	db,
	eq,
	isNull,
	or,
	organization,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import type { Decimal } from "decimal.js";

/** Part of the ledger description until the outcome is known. */
const PENDING_NOTE = "(pending transfer)";

export interface MarginPayout {
	/** Ledger row, also the transfer's `payoutRef` and idempotency key. */
	id: string;
	organizationId: string;
	amount: Decimal;
}

interface TransferClient {
	transfers: {
		create: (
			params: {
				amount: number;
				currency: string;
				destination: string;
				metadata: Record<string, string>;
			},
			options: { idempotencyKey: string },
		) => Promise<{ id: string }>;
	};
}

export type MarginPayoutResult =
	| { status: "completed"; transferId: string }
	| { status: "failed"; error: unknown }
	| { status: "unknown"; error: unknown };

/** Margin is paid to active organizations that are not under review. */
export function isPayableOrganization() {
	return and(
		or(isNull(organization.status), eq(organization.status, "active")),
		eq(organization.riskFlagged, false),
	);
}

/**
 * Rate limit, authentication and permission errors are raised before Stripe
 * consults the idempotency key, so they say nothing about an earlier attempt.
 */
const PRE_EXECUTION_STRIPE_STATUSES = new Set([401, 403, 409, 429]);

/**
 * Stripe answered with a 4xx that replays or reflects the keyed request itself,
 * so the transfer definitely was not created. Pre-execution and idempotency
 * errors, timeouts, connection errors and 5xx responses leave it unknown.
 */
function isDefinitiveStripeFailure(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false;
	}
	const statusCode = "statusCode" in error ? error.statusCode : undefined;
	const type = "type" in error ? error.type : undefined;
	return (
		typeof statusCode === "number" &&
		statusCode >= 400 &&
		statusCode < 500 &&
		!PRE_EXECUTION_STRIPE_STATUSES.has(statusCode) &&
		type !== "StripeIdempotencyError"
	);
}

/**
 * Takes the amount off the margin balance and records the payout as pending, in
 * one transaction. Undefined when the organization is not payable or the
 * balance is lower by now.
 */
export async function reserveMarginPayout(
	organizationId: string,
	amount: Decimal,
	title: string,
): Promise<MarginPayout | undefined> {
	return await db.transaction(async (tx) => {
		const reserved = await tx
			.update(organization)
			.set({
				endUserMarginBalance: sql`${organization.endUserMarginBalance} - ${amount.toFixed(2)}`,
			})
			.where(
				and(
					eq(organization.id, organizationId),
					isPayableOrganization(),
					sql`${organization.endUserMarginBalance} >= ${amount.toFixed(2)}`,
				),
			)
			.returning({ id: organization.id });
		if (reserved.length === 0) {
			return undefined;
		}
		const [payout] = await tx
			.insert(tables.transaction)
			.values({
				organizationId,
				type: "end_user_margin_payout",
				amount: amount.toFixed(2),
				creditAmount: amount.toFixed(2),
				status: "pending",
				description: `${title} ${PENDING_NOTE}`,
			})
			.returning({ id: tables.transaction.id });
		return { id: payout.id, organizationId, amount };
	});
}

function settledRow(status: "completed" | "failed", note: string) {
	return {
		status,
		description: sql`replace(${tables.transaction.description}, ${PENDING_NOTE}, ${note})`,
	};
}

function pendingRow(payoutId: string) {
	return and(
		eq(tables.transaction.id, payoutId),
		eq(tables.transaction.status, "pending"),
	);
}

export async function completeMarginPayout(
	payoutId: string,
	transferId: string,
): Promise<void> {
	await db
		.update(tables.transaction)
		.set(settledRow("completed", `(transfer ${transferId})`))
		.where(pendingRow(payoutId));
}

/** Returns the amount to the balance. Only for a transfer that does not exist. */
export async function returnMarginPayout(
	payout: MarginPayout,
	reason: string,
): Promise<void> {
	await db.transaction(async (tx) => {
		const failed = await tx
			.update(tables.transaction)
			.set(settledRow("failed", `failed: ${reason}`))
			.where(pendingRow(payout.id))
			.returning({ id: tables.transaction.id });
		if (failed.length === 0) {
			return;
		}
		await tx
			.update(organization)
			.set({
				endUserMarginBalance: sql`${organization.endUserMarginBalance} + ${payout.amount.toFixed(2)}`,
			})
			.where(eq(organization.id, payout.organizationId));
	});
}

/**
 * Sends a reserved payout. Every attempt uses the payout's own idempotency key,
 * so Stripe replays a transfer it already created. The key must not depend on
 * the amount: two payouts of the same amount are two transfers. An unknown
 * outcome leaves the payout pending for the worker.
 */
export async function sendMarginPayout(
	stripe: TransferClient,
	payout: MarginPayout,
	destination: string,
): Promise<MarginPayoutResult> {
	const { id, organizationId, amount } = payout;
	let transferId: string;
	try {
		const transfer = await stripe.transfers.create(
			{
				amount: amount.mul(100).toNumber(),
				currency: "usd",
				destination,
				metadata: {
					organizationId,
					kind: "end_user_margin_payout",
					payoutRef: id,
				},
			},
			{ idempotencyKey: `margin_payout_${organizationId}_${id}` },
		);
		transferId = transfer.id;
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));
		if (!isDefinitiveStripeFailure(error)) {
			logger.error(
				`Margin payout ${id} for organization ${organizationId} has an unknown outcome; it stays pending and the worker settles it`,
				cause,
			);
			return { status: "unknown", error };
		}
		await returnMarginPayout(payout, cause.message);
		return { status: "failed", error };
	}

	try {
		await completeMarginPayout(id, transferId);
	} catch (error) {
		logger.error(
			`Failed to record margin payout ${id} for organization ${organizationId} (amount ${amount.toFixed(2)}, transfer ${transferId}); it stays pending and the worker settles it`,
			error instanceof Error ? error : new Error(String(error)),
		);
	}
	return { status: "completed", transferId };
}
