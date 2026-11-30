import { releaseTopUpReservation } from "@/lib/topup-velocity.js";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";
import { calculateFees } from "@llmgateway/shared";

/**
 * `metadata.chargeMode` on DevPass top-up and Reset Pass PaymentIntents: the
 * off-session first attempt, or the on-session charge the member
 * authenticates in the dashboard.
 */
export const DEVPASS_CHARGE_MODE = {
	offSession: "devpass_off_session",
	onSession: "devpass_on_session",
} as const;

// Stripe keeps idempotency keys for 24 hours.
export const DEVPASS_CHARGE_MODE_TTL_SECONDS = 24 * 60 * 60;

/** Marks that a top-up purchase attempt passed the velocity gate once. */
export function devPassTopUpGateKey(
	organizationId: string,
	purchaseId: string,
): string {
	return `topup_velocity:devpass_gate:${organizationId}:${purchaseId}`;
}

/** What the gate reserves for a top-up: the worst-case (international) gross. */
export function devPassTopUpGateGrossUsd(amount: number): number {
	return calculateFees({ amount, isInternational: true }).totalAmount;
}

/**
 * Frees a top-up attempt's velocity reservation once its charge has failed.
 * Only the caller that clears the attempt's marker releases, so a reservation
 * is never released twice.
 */
export async function releaseDevPassTopUpGate(
	organizationId: string,
	purchaseId: string,
	amount: number,
): Promise<void> {
	try {
		const cleared = await redisClient.del(
			devPassTopUpGateKey(organizationId, purchaseId),
		);
		if (cleared === 1) {
			await releaseTopUpReservation(
				organizationId,
				devPassTopUpGateGrossUsd(amount),
			);
		}
	} catch (error) {
		// The reservation then expires with its TTL.
		logger.warn("Could not release a DevPass top-up reservation", {
			organizationId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
