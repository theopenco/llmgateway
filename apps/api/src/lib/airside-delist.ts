import { dematerializeAirsideModel } from "@llmgateway/actions";
import { and, eq, tables } from "@llmgateway/db";

import {
	recordApproval,
	platformActor,
	settleApprovalHistory,
} from "./airside-approval-records.js";
import { AirsideError } from "./airside-errors.js";

import type { CatalogueTransaction } from "@llmgateway/actions";

/**
 * Takes an active listing out of service: it stops routing, its pending
 * filings are rejected and its fare override is dropped. The carrier can
 * relist it after a passing preflight.
 */
export async function delistAirsideListing(
	tx: CatalogueTransaction,
	model: {
		id: string;
		providerCompanyId: string;
		providerId: string;
		modelName: string;
	},
	reason: "removed" | "admin",
	reviewedBy: string | null = null,
	apiKeyId: string | null = null,
	beforeRemove?: (
		tx: CatalogueTransaction,
		status: string | null,
	) => Promise<void>,
): Promise<void> {
	const reviewNote =
		reason === "admin" ? "Model delisted by LLM Gateway" : "Model delisted";
	const listing = tables.providerDraftModel;
	const [current] = await tx
		.select({ status: listing.status })
		.from(listing)
		.where(eq(listing.id, model.id))
		.for("update")
		.$withCache(false);
	await beforeRemove?.(tx, current?.status ?? null);
	if (reason === "removed" && current?.status === "delisted") {
		return;
	}
	if (current?.status !== "active") {
		throw new AirsideError(
			"model_not_active",
			"Only an active model can be delisted.",
			"Only listings in service can be delisted.",
		);
	}
	await settleApprovalHistory(tx, {
		providerCompanyId: model.providerCompanyId,
		type: "relisting",
		subjectId: model.id,
	});
	const now = new Date();
	await tx
		.update(listing)
		.set({
			status: "delisted",
			delistedAt: now,
			delistReason: reason,
			pausedAt: null,
		})
		.where(eq(listing.id, model.id));
	const staff = reason === "admin" || (await platformActor(tx, reviewedBy));
	const carrierWithdrawal =
		reason === "removed"
			? { userId: reviewedBy, platform: staff, apiKeyId }
			: null;
	await recordApproval(tx, {
		providerCompanyId: model.providerCompanyId,
		providerId: model.providerId,
		modelName: model.modelName,
		subjectId: model.id,
		type: "delisting",
		status: "approved",
		requestedByPlatform: staff,
		requestedBy: reason === "removed" ? reviewedBy : null,
		requestedViaApiKeyId: apiKeyId,
		requestedAt: reason === "removed" ? now : null,
		decidedAt: now,
		decisionMode: reason === "admin" ? "manual" : "automatic",
		oldValue: { status: "active" },
		newValue: { status: "delisted" },
	});
	// A delisted model's pending filing would otherwise linger in the admin
	// queue and approve as a silent no-op.
	await tx
		.update(tables.providerPriceFiling)
		.set({
			status: "rejected",
			reviewedBy,
			reviewNote,
			reviewedAt: now,
			carrierWithdrawal,
		})
		.where(
			and(
				eq(tables.providerPriceFiling.draftModelId, model.id),
				eq(tables.providerPriceFiling.status, "pending"),
			),
		);
	await tx
		.delete(tables.providerRoutingSettings)
		.where(
			and(
				eq(tables.providerRoutingSettings.providerId, model.providerId),
				eq(tables.providerRoutingSettings.modelId, model.modelName),
			),
		);
	await tx
		.update(tables.providerRoutingFiling)
		.set({
			status: "rejected",
			reviewedBy,
			reviewNote,
			reviewedAt: now,
			carrierWithdrawal,
		})
		.where(
			and(
				eq(
					tables.providerRoutingFiling.providerCompanyId,
					model.providerCompanyId,
				),
				eq(tables.providerRoutingFiling.providerId, model.providerId),
				eq(tables.providerRoutingFiling.modelId, model.modelName),
				eq(tables.providerRoutingFiling.status, "pending"),
			),
		);
	await dematerializeAirsideModel(model.providerId, model.modelName, tx);
}
