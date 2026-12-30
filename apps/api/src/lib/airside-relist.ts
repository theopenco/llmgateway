import { materializeAirsideModel } from "@llmgateway/actions";
import { and, desc, eq, ne, tables } from "@llmgateway/db";
import { getVirtualModelTarget } from "@llmgateway/models";

import {
	finishApproval,
	relistHistory,
	preserveListingHistory,
	settleApprovalHistory,
} from "./airside-approval-records.js";
import {
	assertActivationKind,
	assertListingKind,
} from "./airside-decisions.js";
import { AirsideError } from "./airside-errors.js";

import type { CatalogueTransaction } from "@llmgateway/actions";

type DraftModelRow = typeof tables.providerDraftModel.$inferSelect;

/** Postgres unique-constraint violation. */
function isUniqueViolation(err: unknown): boolean {
	const code =
		(err as { code?: string; cause?: { code?: string } })?.code ??
		(err as { cause?: { code?: string } })?.cause?.code;
	return code === "23505";
}

/**
 * Locks the active claim and the delisted listing in the revoker's
 * claim-then-model order, so a concurrent revocation cannot commit between
 * these checks and the relist, and returns the listing with the fare it
 * would serve at.
 */
export async function lockRelistableListing(
	tx: CatalogueTransaction,
	model: { id: string; providerCompanyId: string; providerId: string },
	verify?: (locked: DraftModelRow) => Promise<void>,
	{ activate = false }: { activate?: boolean } = {},
) {
	const [claim] = await tx
		.select({ id: tables.providerClaim.id })
		.from(tables.providerClaim)
		.where(
			and(
				eq(tables.providerClaim.providerCompanyId, model.providerCompanyId),
				eq(tables.providerClaim.providerId, model.providerId),
				eq(tables.providerClaim.status, "active"),
			),
		)
		.for("update")
		.$withCache(false);
	if (!claim) {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"The company no longer holds an active claim on this provider, so its models cannot be relisted.",
		);
	}
	// Only an activation locks the other carriers' rows under the name; a
	// relist request activates nothing and is checked again on approval.
	if (activate) {
		await assertActivationKind(tx, model.id);
	}
	const [locked] = await tx
		.select()
		.from(tables.providerDraftModel)
		.where(eq(tables.providerDraftModel.id, model.id))
		.for("update")
		.$withCache(false);
	if (!locked || locked.status !== "delisted") {
		throw new AirsideError(
			"model_not_delisted",
			"Only a delisted model can be relisted.",
			"Only delisted models can be relisted.",
		);
	}
	if (getVirtualModelTarget(locked.modelName)) {
		throw new AirsideError(
			"model_not_allowed",
			"This model ID is an alias and cannot be listed.",
			"Virtual model aliases cannot be listed.",
		);
	}
	await verify?.(locked);
	if (!activate) {
		await assertListingKind(locked.modelName, locked.decisions);
	}
	const [fare] = await tx
		.select()
		.from(tables.providerPriceFiling)
		.where(
			and(
				eq(tables.providerPriceFiling.draftModelId, model.id),
				eq(tables.providerPriceFiling.status, "approved"),
			),
		)
		.orderBy(desc(tables.providerPriceFiling.createdAt))
		.limit(1)
		.$withCache(false);
	if (!fare) {
		throw new AirsideError(
			"no_approved_prices",
			"This model has no approved prices to return with.",
			"This model has no approved fares to relist at.",
		);
	}
	const [live] = await tx
		.select({ id: tables.providerDraftModel.id })
		.from(tables.providerDraftModel)
		.where(
			and(
				eq(tables.providerDraftModel.providerId, locked.providerId),
				eq(tables.providerDraftModel.modelName, locked.modelName),
				ne(tables.providerDraftModel.status, "delisted"),
			),
		)
		.limit(1)
		.$withCache(false);
	if (live) {
		throw new AirsideError(
			"model_exists",
			"A model with this ID is already listed for the provider.",
			"Another model with this name is already listed for the provider.",
		);
	}
	return { locked, fare };
}

/**
 * Puts an approved relist request into effect: the listing goes back into
 * service at its last approved fare.
 */
export async function relistAirsideListing(
	tx: CatalogueTransaction,
	model: { id: string; providerCompanyId: string; providerId: string },
): Promise<DraftModelRow> {
	// Re-checked under the row lock: the carrier may have withdrawn the
	// request since the caller read it.
	const { locked, fare } = await lockRelistableListing(
		tx,
		model,
		async (locked) => {
			if (!locked.relistRequestedAt) {
				throw new AirsideError(
					"no_relist_request",
					"This model has no relist request under review.",
					"This listing has no relist request under review.",
				);
			}
		},
		{ activate: true },
	);
	const { subject, prior } = relistHistory(locked);
	await settleApprovalHistory(tx, subject);
	try {
		const [relisted] = await tx
			.update(tables.providerDraftModel)
			.set({
				status: "active",
				delistedAt: null,
				delistReason: null,
				pausedAt: null,
				relistRequestedAt: null,
				relistRequestedBy: null,
				relistReviewedAt: null,
				relistReviewNote: null,
			})
			.where(eq(tables.providerDraftModel.id, model.id))
			.returning();
		await preserveListingHistory(tx, locked, "delisting");
		await finishApproval(
			tx,
			subject,
			{ status: "approved", decidedAt: new Date(), decisionMode: "manual" },
			prior,
		);
		await materializeAirsideModel(relisted, fare, tx);
		return relisted;
	} catch (err) {
		// The partial unique index on live (provider, model) rows rejects a
		// relist while another listing holds the name.
		if (isUniqueViolation(err)) {
			throw new AirsideError(
				"model_exists",
				"A model with this ID is already listed for the provider.",
				"Another model with this name is already listed for the provider.",
			);
		}
		throw err;
	}
}
