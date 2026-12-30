import { HTTPException } from "hono/http-exception";

import { dematerializeAirsideModel } from "@llmgateway/actions";
import { and, eq, tables } from "@llmgateway/db";

import { recordApproval, platformActor } from "./airside-approval-records.js";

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
): Promise<void> {
	const reviewNote =
		reason === "admin" ? "Model delisted by LLM Gateway" : "Model delisted";
	const now = new Date();
	const [delisted] = await tx
		.update(tables.providerDraftModel)
		.set({
			status: "delisted",
			delistedAt: now,
			delistReason: reason,
			pausedAt: null,
		})
		.where(
			and(
				eq(tables.providerDraftModel.id, model.id),
				eq(tables.providerDraftModel.status, "active"),
			),
		)
		.returning({ id: tables.providerDraftModel.id });
	if (!delisted) {
		if (reason === "removed") {
			const [current] = await tx
				.select({ status: tables.providerDraftModel.status })
				.from(tables.providerDraftModel)
				.where(eq(tables.providerDraftModel.id, model.id))
				.$withCache(false);
			if (current?.status === "delisted") {
				return;
			}
		}
		throw new HTTPException(409, {
			message: "Only listings in service can be delisted.",
		});
	}
	const staff = reason === "admin" || (await platformActor(tx, reviewedBy));
	const carrierWithdrawal =
		reason === "removed" ? { userId: reviewedBy, platform: staff } : null;
	await recordApproval(tx, {
		providerCompanyId: model.providerCompanyId,
		providerId: model.providerId,
		modelName: model.modelName,
		subjectId: model.id,
		type: "delisting",
		status: "approved",
		requestedByPlatform: staff,
		requestedBy: reason === "removed" ? reviewedBy : null,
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
