import { createHash } from "node:crypto";

import { isAdminAllowlistedEmail } from "@/middleware/admin.js";

import { and, db, desc, eq, tables, sql } from "@llmgateway/db";
import { getProviderDefinition } from "@llmgateway/models";

import {
	legacyListingEventId,
	staleApprovalHistory,
	legacyBrandingEventId,
} from "./airside-approval-state.js";
import { listingMetadataSnapshot } from "./airside-metadata.js";

import type { CatalogueTransaction } from "@llmgateway/actions";
import type { AirsidePendingBranding } from "@llmgateway/db";

type HistoryWrite = Pick<
	CatalogueTransaction,
	"execute" | "insert" | "select" | "update"
>;
type RecordInput = typeof tables.providerApprovalHistory.$inferInsert;
type Subject = Pick<
	RecordInput,
	"providerCompanyId" | "providerId" | "modelName" | "subjectId" | "type"
>;
type Snapshot = NonNullable<RecordInput["newValue"]>;
interface Outcome {
	status: "approved" | "rejected" | "withdrawn" | "revoked";
	decidedAt: Date;
	decisionMode: "manual" | "automatic" | "withdrawn";
	note?: string | null;
	withdrawnBy?: string;
	withdrawnViaApiKeyId?: string | null;
}

/** Whoever files or takes back something: a member, maybe through an API key. */
export interface AirsideRequester {
	userId: string;
	apiKeyId?: string | null;
}

export async function platformActor(
	tx: Pick<HistoryWrite, "select">,
	id?: string | null,
) {
	if (!id) {
		return false;
	}
	const [actor] = await tx
		.select({ email: tables.user.email })
		.from(tables.user)
		.where(eq(tables.user.id, id))
		.limit(1)
		.$withCache(false);
	return Boolean(actor && isAdminAllowlistedEmail(actor.email));
}

/** The requester columns every filing carries. */
export async function requesterFields(
	tx: Pick<HistoryWrite, "select">,
	{ userId, apiKeyId = null }: AirsideRequester,
) {
	return {
		requestedBy: userId,
		requestedByPlatform: await platformActor(tx, userId),
		requestedViaApiKeyId: apiKeyId,
	};
}

export async function recordApproval(
	tx: HistoryWrite,
	entry: RecordInput,
	preserveExisting = false,
) {
	const write = tx.insert(tables.providerApprovalHistory).values({
		...entry,
		requestedByPlatform:
			entry.requestedByPlatform ?? (await platformActor(tx, entry.requestedBy)),
		withdrawnByPlatform:
			entry.withdrawnByPlatform ?? (await platformActor(tx, entry.withdrawnBy)),
	});
	if (preserveExisting) {
		const inserted = await write
			.onConflictDoNothing({ target: tables.providerApprovalHistory.id })
			.returning({ id: tables.providerApprovalHistory.id });
		return inserted.length > 0;
	}
	await write;
	return true;
}

/** A report may predate upload history. Preserve it once, before replacement or review. */
export async function recordAuditUpload(
	tx: HistoryWrite,
	claim: Pick<
		typeof tables.providerClaim.$inferSelect,
		"providerCompanyId" | "providerId"
	>,
	report: Pick<
		typeof tables.providerAuditReport.$inferSelect,
		"id" | "kind" | "createdAt" | "uploadedBy"
	>,
) {
	await recordApproval(
		tx,
		{
			id: `audit:${createHash("sha256").update(report.id).digest("hex")}`,
			providerCompanyId: claim.providerCompanyId,
			providerId: claim.providerId,
			subjectId: report.id,
			type: "audit_report",
			status: "uploaded",
			requestedAt: report.createdAt,
			requestedBy: report.uploadedBy,
			newValue: { reportType: report.kind },
		},
		true,
	);
}

export async function settleApprovalHistory(
	tx: HistoryWrite,
	subject: Pick<Subject, "providerCompanyId" | "type" | "subjectId">,
) {
	await tx.execute(sql`
		UPDATE provider_approval_history h
		SET status = stale.status, decided_at = NULL, note = NULL,
			decision_mode = CASE WHEN stale.status = 'approved' THEN 'manual' END
		FROM (${staleApprovalHistory(subject.providerCompanyId, subject)}) stale
		WHERE h.id = stale.id AND h.status = 'pending'
	`);
}

export async function settleLinkedKeyHistory(
	tx: HistoryWrite,
	claim: Pick<
		typeof tables.providerClaim.$inferSelect,
		"providerCompanyId" | "providerKeyId"
	>,
) {
	if (claim.providerKeyId) {
		await settleApprovalHistory(tx, {
			providerCompanyId: claim.providerCompanyId,
			type: "provider_key",
			subjectId: claim.providerKeyId,
		});
	}
}

export async function finishApproval(
	tx: HistoryWrite,
	subject: Subject,
	outcome: Outcome,
	prior?: Pick<
		RecordInput,
		"requestedAt" | "requestedBy" | "oldValue" | "newValue"
	>,
) {
	const t = tables.providerApprovalHistory;
	const decision = {
		...outcome,
		withdrawnByPlatform: await platformActor(tx, outcome.withdrawnBy),
	};
	const rows = await tx
		.update(t)
		.set(decision)
		.where(
			and(
				eq(t.providerCompanyId, subject.providerCompanyId),
				eq(t.type, subject.type),
				eq(t.subjectId, subject.subjectId),
				eq(t.status, "pending"),
				subject.type === "relisting" && prior?.requestedAt
					? eq(t.requestedAt, prior.requestedAt)
					: undefined,
				subject.type === "branding" && prior?.newValue
					? eq(t.newValue, prior.newValue)
					: undefined,
			),
		)
		.returning({ id: t.id });
	if (rows.length === 0 && prior) {
		const id =
			subject.type === "relisting" && prior.requestedAt
				? legacyListingEventId("relist", subject.subjectId, prior.requestedAt)
				: subject.type === "provider_key"
					? `key:${subject.subjectId}`
					: subject.type === "branding" && prior.newValue
						? (
								await tx.execute<{ id: string }>(
									sql`SELECT ${legacyBrandingEventId(sql`${subject.providerCompanyId}::text`, sql`${subject.subjectId}::text`, sql`${JSON.stringify(prior.newValue)}::jsonb`)} AS id`,
								)
							).rows[0]?.id
						: undefined;
		const entry = { ...subject, ...decision, ...prior, requestedBy: null };
		const inserted = await recordApproval(tx, { ...entry, id }, Boolean(id));
		if (!inserted && subject.type === "branding") {
			await recordApproval(tx, entry);
		}
	}
}

export async function recordAdminChange(
	tx: HistoryWrite,
	subject: Subject,
	oldValue: Snapshot,
	newValue: Snapshot,
	decidedByUserId: string | null = null,
) {
	const changes = Object.keys(newValue).filter(
		(key) => JSON.stringify(oldValue[key]) !== JSON.stringify(newValue[key]),
	);
	if (changes.length === 0) {
		return;
	}
	await recordApproval(tx, {
		...subject,
		status: "approved",
		requestedByPlatform: true,
		decidedAt: new Date(),
		decidedByUserId,
		decisionMode: "manual",
		oldValue: Object.fromEntries(changes.map((key) => [key, oldValue[key]])),
		newValue: Object.fromEntries(changes.map((key) => [key, newValue[key]])),
	});
}

export function brandingSnapshot(branding: AirsidePendingBranding) {
	return {
		...(branding.name !== undefined ? { name: branding.name } : {}),
		...(branding.logoUrl !== undefined
			? { logo: imageReference(branding.logoUrl) }
			: {}),
		...(branding.iconUrl !== undefined
			? { icon: imageReference(branding.iconUrl) }
			: {}),
	};
}

function imageReference(data: string | null) {
	return data
		? `Image ${createHash("sha256").update(data).digest("hex").slice(0, 12)}`
		: null;
}

export function carrierBrandName(
	claim: Pick<
		typeof tables.providerClaim.$inferSelect,
		"customName" | "providerId"
	>,
) {
	return (
		claim.customName ??
		getProviderDefinition(claim.providerId)?.name ??
		claim.providerId
	);
}

export function brandingHistory(
	claim: Pick<
		typeof tables.providerClaim.$inferSelect,
		| "id"
		| "providerCompanyId"
		| "providerId"
		| "customName"
		| "logoUrl"
		| "iconUrl"
	>,
	pending: AirsidePendingBranding,
) {
	return {
		subject: {
			providerCompanyId: claim.providerCompanyId,
			providerId: claim.providerId,
			subjectId: claim.id,
			type: "branding" as const,
		},
		oldValue: brandingSnapshot({
			...(pending.name !== undefined ? { name: carrierBrandName(claim) } : {}),
			...(pending.logoUrl !== undefined ? { logoUrl: claim.logoUrl } : {}),
			...(pending.iconUrl !== undefined ? { iconUrl: claim.iconUrl } : {}),
		}),
		newValue: brandingSnapshot(pending),
	};
}

export function relistHistory(
	model: Pick<
		typeof tables.providerDraftModel.$inferSelect,
		| "id"
		| "providerCompanyId"
		| "providerId"
		| "modelName"
		| "relistRequestedAt"
		| "relistRequestedBy"
	>,
) {
	return {
		subject: {
			providerCompanyId: model.providerCompanyId,
			providerId: model.providerId,
			modelName: model.modelName,
			subjectId: model.id,
			type: "relisting" as const,
		},
		prior: {
			requestedAt: model.relistRequestedAt,
			requestedBy: model.relistRequestedBy,
			oldValue: { status: "delisted" },
			newValue: { status: "active" },
		},
	};
}

export function priceSnapshot(
	filing: Pick<
		typeof tables.providerPriceFiling.$inferSelect,
		| "inputPrice"
		| "outputPrice"
		| "cachedInputPrice"
		| "requestPrice"
		| "regionPrices"
	>,
) {
	return {
		inputPrice: filing.inputPrice,
		outputPrice: filing.outputPrice,
		cachedInputPrice: filing.cachedInputPrice,
		requestPrice: filing.requestPrice,
		regionPrices: filing.regionPrices,
	};
}

export async function archivePriceFiling(
	tx: HistoryWrite,
	model: Pick<
		typeof tables.providerDraftModel.$inferSelect,
		"providerId" | "modelName"
	>,
	filing: typeof tables.providerPriceFiling.$inferSelect,
	requester: AirsideRequester,
) {
	const withdrawing = filing.status === "pending";
	await recordApproval(tx, {
		id: `price:${filing.id}`,
		providerCompanyId: filing.providerCompanyId,
		providerId: model.providerId,
		modelName: model.modelName,
		subjectId: filing.id,
		listingId: filing.draftModelId,
		type:
			filing.kind === "initial"
				? "listing"
				: filing.kind === "metadata"
					? "metadata"
					: "price",
		status: withdrawing ? "withdrawn" : filing.status,
		requestedAt: filing.createdAt,
		requestedBy:
			filing.requestedByPlatform === false ? filing.requestedBy : null,
		requestedByPlatform: filing.requestedByPlatform ?? false,
		requestedViaApiKeyId: filing.requestedViaApiKeyId,
		withdrawnBy: withdrawing ? requester.userId : null,
		withdrawnViaApiKeyId: withdrawing ? requester.apiKeyId : null,
		decidedAt: withdrawing ? new Date() : filing.reviewedAt,
		decisionMode: withdrawing
			? "withdrawn"
			: filing.autoApproved
				? "automatic"
				: "manual",
		oldValue: filing.historyOldValue,
		newValue:
			filing.kind === "metadata"
				? { ...filing.metadata }
				: { ...priceSnapshot(filing), ...filing.metadata },
		note: filing.reviewNote,
		requestNote: filing.note,
	});
}

export async function preserveListingHistory(
	tx: CatalogueTransaction,
	model: typeof tables.providerDraftModel.$inferSelect,
	type: "delisting" | "relisting",
) {
	const decidedAt =
		type === "delisting" ? model.delistedAt : model.relistReviewedAt;
	if (!decidedAt) {
		return;
	}
	const t = tables.providerApprovalHistory;
	const [recorded] = await tx
		.select({ id: t.id })
		.from(t)
		.where(
			and(
				eq(t.providerCompanyId, model.providerCompanyId),
				eq(t.type, type),
				eq(t.subjectId, model.id),
				sql`date_trunc('milliseconds', ${t.decidedAt}) = ${decidedAt.toISOString()}::timestamp`,
			),
		)
		.limit(1)
		.$withCache(false);
	if (recorded) {
		return;
	}
	const relist = type === "relisting";
	await recordApproval(
		tx,
		{
			id: legacyListingEventId(
				relist ? "relist" : "delist",
				model.id,
				decidedAt,
			),
			providerCompanyId: model.providerCompanyId,
			providerId: model.providerId,
			modelName: model.modelName,
			subjectId: model.id,
			type,
			status: relist ? "rejected" : "approved",
			decidedAt,
			decisionMode:
				!relist && model.delistReason === "removed" ? "automatic" : "manual",
			requestedByPlatform: !relist && model.delistReason !== "removed",
			oldValue: relist ? { status: "delisted" } : null,
			newValue: { status: relist ? "active" : "delisted" },
			note: relist ? model.relistReviewNote : null,
		},
		true,
	);
}

export async function recordBrandingRequest(
	tx: CatalogueTransaction,
	claim: typeof tables.providerClaim.$inferSelect,
	pendingBranding: AirsidePendingBranding,
	requestedBy: string,
) {
	const now = new Date();
	const { subject, oldValue, newValue } = brandingHistory(
		claim,
		pendingBranding,
	);
	await settleApprovalHistory(tx, subject);
	if (claim.pendingBranding) {
		const prior = brandingHistory(claim, claim.pendingBranding);
		await finishApproval(
			tx,
			subject,
			{
				status: "withdrawn",
				decidedAt: now,
				decisionMode: "withdrawn",
				withdrawnBy: requestedBy,
			},
			{ oldValue: prior.oldValue, newValue: prior.newValue },
		);
	}
	await recordApproval(tx, {
		...subject,
		status: "pending",
		requestedAt: now,
		requestedBy,
		oldValue,
		newValue,
	});
}

export async function recordRelistRequest(
	tx: CatalogueTransaction,
	model: typeof tables.providerDraftModel.$inferSelect,
	requester: AirsideRequester,
) {
	const { subject, prior } = relistHistory(model);
	await recordApproval(tx, {
		...subject,
		...prior,
		...(await requesterFields(tx, requester)),
		status: "pending",
	});
}

export async function archiveListingFilings(
	tx: CatalogueTransaction,
	model: typeof tables.providerDraftModel.$inferSelect,
	requester: AirsideRequester,
) {
	const filings = await tx
		.select()
		.from(tables.providerPriceFiling)
		.where(eq(tables.providerPriceFiling.draftModelId, model.id))
		.for("update")
		.$withCache(false);
	for (const filing of filings) {
		await archivePriceFiling(tx, model, filing, requester);
	}
}

export async function syncInitialFilingMetadata(
	tx: CatalogueTransaction,
	model: typeof tables.providerDraftModel.$inferSelect,
) {
	const filing = tables.providerPriceFiling;
	await tx
		.update(filing)
		.set({ metadata: listingMetadataSnapshot(model) })
		.where(
			and(
				eq(filing.draftModelId, model.id),
				eq(filing.kind, "initial"),
				eq(filing.status, "pending"),
			),
		);
}

/** Who of us last changed whether a carrier's fares skip review. Admins only. */
export async function latestApprovalChange(
	providerCompanyId: string,
	claimId: string,
) {
	const t = tables.providerApprovalHistory;
	const [row] = await db
		.select({ email: tables.user.email, createdAt: t.createdAt })
		.from(t)
		.leftJoin(tables.user, eq(tables.user.id, t.decidedByUserId))
		.where(
			and(
				eq(t.providerCompanyId, providerCompanyId),
				eq(t.type, "carrier_settings"),
				eq(t.subjectId, claimId),
				sql`${t.newValue} ?| array['automaticFareApproval', 'automaticApiFareApproval']`,
			),
		)
		.orderBy(desc(t.createdAt))
		.limit(1);
	return row
		? { email: row.email, changedAt: row.createdAt.toISOString() }
		: null;
}
