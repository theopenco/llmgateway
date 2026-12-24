import { changeWalletHolds } from "@llmgateway/actions";
import { db } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { isCappedOrg, isSpendCapEnabled } from "@llmgateway/shared";

/**
 * Tells the gateway's spend holds what a wallet has after a top-up, a grant or a
 * refund has committed, so that the part its organization covers follows at
 * once. The money has moved, so do not wait for this: Redis may not answer. An
 * error is only logged.
 */
export async function updateWalletHolds(walletId: string): Promise<void> {
	if (!isSpendCapEnabled()) {
		return;
	}
	try {
		const wallet = await db.query.wallet.findFirst({
			where: { id: { eq: walletId } },
			columns: { balance: true, updatedAt: true, organizationId: true },
			with: { organization: { columns: { kind: true, plan: true } } },
		});
		if (wallet?.organization && isCappedOrg(wallet.organization)) {
			const { organizationId } = wallet;
			await changeWalletHolds({ walletId, organizationId }, { wallet });
		}
	} catch (error) {
		logger.error("Error updating wallet holds:", error as Error);
	}
}
