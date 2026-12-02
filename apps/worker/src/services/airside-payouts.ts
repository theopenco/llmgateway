import {
	and,
	db,
	eq,
	isPayoutClaimLiveDuring,
	sumAirsideCarrierTraffic,
	tables,
} from "@llmgateway/db";
import {
	AIRSIDE_STATEMENT_BILLING_MODES,
	previousUtcMonth,
} from "@llmgateway/shared/airside-billing";

/**
 * Opens last month's statement for every postpaid or payout carrier, then refreshes
 * each draft from the daily rollups so late-aggregated traffic lands before an
 * admin approves it. Approved and paid statements are never recomputed.
 * Earlier months are opened by an admin backfill. Returns the number of
 * drafts refreshed.
 */
export async function refreshAirsidePayoutStatements(
	now: Date = new Date(),
): Promise<number> {
	const { start, end } = previousUtcMonth(now);
	const claims = await db.query.providerClaim.findMany({
		where: {
			billingMode: { in: [...AIRSIDE_STATEMENT_BILLING_MODES] },
			status: { in: ["active", "revoked"] },
		},
		columns: {
			providerId: true,
			providerCompanyId: true,
			status: true,
			createdAt: true,
			reviewedAt: true,
			revokedAt: true,
			billingMode: true,
		},
	});
	// Active claims first, so they win a provider that was re-claimed.
	claims.sort(
		(a, b) => Number(b.status === "active") - Number(a.status === "active"),
	);
	const eligible = claims.filter((claim) =>
		isPayoutClaimLiveDuring(claim, start, end),
	);
	for (const claim of eligible) {
		await db
			.insert(tables.airsidePayoutStatement)
			.values({
				providerCompanyId: claim.providerCompanyId,
				providerId: claim.providerId,
				periodStart: start,
				periodEnd: end,
			})
			.onConflictDoNothing();
	}

	// Each carrier's current mode: postpaid statements carry no fee.
	const modes = new Map<string, (typeof claims)[number]["billingMode"]>();
	for (const claim of claims) {
		if (!modes.has(claim.providerId)) {
			modes.set(claim.providerId, claim.billingMode);
		}
	}

	const drafts = await db.query.airsidePayoutStatement.findMany({
		where: { status: { eq: "draft" } },
		columns: { id: true, providerId: true, periodStart: true, periodEnd: true },
	});
	for (const draft of drafts) {
		const totals = await sumAirsideCarrierTraffic(
			draft.providerId,
			draft.periodStart,
			draft.periodEnd,
			modes.get(draft.providerId) ?? "payout",
		);
		await db
			.update(tables.airsidePayoutStatement)
			.set({ ...totals, computedAt: new Date() })
			.where(
				and(
					eq(tables.airsidePayoutStatement.id, draft.id),
					// An approval between the read and this write wins.
					eq(tables.airsidePayoutStatement.status, "draft"),
				),
			);
	}
	return drafts.length;
}
