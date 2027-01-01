import { AirsideError } from "@/lib/airside-errors.js";

import { and, eq, sql, tables } from "@llmgateway/db";

import type { AirsideRequester } from "./airside-approval-records.js";
import type { CatalogueTransaction } from "@llmgateway/actions";

type RoutingFilingRow = typeof tables.providerRoutingFiling.$inferSelect;

/**
 * Whether a claim lets a fare change skip review. One filed with an API key
 * needs its own consent: a leaked key must not move live prices.
 */
export function claimAutoApproves(
	claim: Pick<
		typeof tables.providerClaim.$inferSelect,
		"autoApproveFares" | "autoApproveApiFares"
	>,
	{ apiKeyId }: Pick<AirsideRequester, "apiKeyId">,
): boolean {
	return claim.autoApproveFares && (!apiKeyId || claim.autoApproveApiFares);
}

/** Whether the carrier's active claim lets this requester's change skip review. */
export async function carrierAutoApprovesFares(
	tx: CatalogueTransaction,
	providerCompanyId: string,
	providerId: string,
	requester: AirsideRequester,
	lockClaim = false,
): Promise<boolean> {
	const active = tx
		.select({
			autoApproveFares: tables.providerClaim.autoApproveFares,
			autoApproveApiFares: tables.providerClaim.autoApproveApiFares,
		})
		.from(tables.providerClaim)
		.where(
			and(
				eq(tables.providerClaim.providerCompanyId, providerCompanyId),
				eq(tables.providerClaim.providerId, providerId),
				eq(tables.providerClaim.status, "active"),
			),
		)
		.limit(1);
	const [claim] = await (lockClaim ? active.for("share") : active).$withCache(
		false,
	);
	if (lockClaim && !claim) {
		throw new AirsideError(
			"conflict",
			"The provider changed. Preview again before filing.",
		);
	}
	return Boolean(claim && claimAutoApproves(claim, requester));
}

/** Write an approved fare change into the carrier's live routing settings. */
export async function applyRoutingFiling(
	tx: CatalogueTransaction,
	filing: Pick<
		RoutingFilingRow,
		| "providerId"
		| "modelId"
		| "providerCompanyId"
		| "discountPercent"
		| "marginPercent"
	>,
): Promise<void> {
	const [current] = await tx
		.select()
		.from(tables.providerRoutingSettings)
		.where(
			and(
				eq(tables.providerRoutingSettings.providerId, filing.providerId),
				filing.modelId
					? eq(tables.providerRoutingSettings.modelId, filing.modelId)
					: sql`${tables.providerRoutingSettings.modelId} IS NULL`,
			),
		)
		.limit(1)
		.$withCache(false);
	if (current) {
		await tx
			.update(tables.providerRoutingSettings)
			.set({
				providerCompanyId: filing.providerCompanyId,
				discountPercent: filing.discountPercent,
				marginPercent: filing.marginPercent,
			})
			.where(eq(tables.providerRoutingSettings.id, current.id));
		return;
	}
	await tx.insert(tables.providerRoutingSettings).values({
		providerId: filing.providerId,
		modelId: filing.modelId,
		providerCompanyId: filing.providerCompanyId,
		discountPercent: filing.discountPercent,
		marginPercent: filing.marginPercent,
	});
}

export async function lockAirsideFares(
	tx: CatalogueTransaction,
	providerId: string,
): Promise<void> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext(${`airside-fares:${providerId}`}))`,
	);
}
