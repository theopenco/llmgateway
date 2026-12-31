import { z } from "zod";

import {
	getActiveClaimedProviderIds,
	isUniqueViolation,
} from "@/lib/airside-access.js";
import {
	type AirsideRequester,
	requesterFields,
} from "@/lib/airside-approval-records.js";
import { AirsideError } from "@/lib/airside-errors.js";
import {
	applyRoutingFiling,
	claimAutoApproves,
	lockAirsideFares,
} from "@/lib/airside-fares.js";
import {
	routingFilingSchema,
	serializeRoutingFiling,
} from "@/lib/airside-filings.js";
import { notifyAirsideFiling } from "@/utils/discord.js";

import { autoApprovedFilingFields } from "@llmgateway/actions";
import {
	AIRSIDE_BASELINE_MARGIN,
	AIRSIDE_DISCOUNT_MAX,
	AIRSIDE_MARGIN_MAX,
	AIRSIDE_MARGIN_MIN,
	and,
	cdb,
	computeAirsideAdjustment,
	db,
	eq,
	isNull,
	or,
	tables,
} from "@llmgateway/db";

import type { CatalogueTransaction } from "@llmgateway/actions";

export const routingSettingsSchema = z.object({
	providerId: z.string(),
	providerCompanyId: z.string(),
	discountPercent: z.number(),
	marginPercent: z.number(),
	// The signed routing-price adjustment the carrier's settings produce
	// (negative = boosted, i.e. routed as if cheaper). The gateway applies it
	// directly; admin provider prioritization is a separate internal knob.
	routingAdjustment: z.number(),
	updatedAt: z.string().nullable(),
	// The fare change awaiting admin approval, if any.
	pendingFiling: routingFilingSchema.nullable(),
	modelOverrides: z.array(
		z.object({
			modelId: z.string(),
			displayName: z.string().nullable(),
			discountPercent: z.number(),
			marginPercent: z.number(),
			routingAdjustment: z.number(),
			overridden: z.boolean(),
			updatedAt: z.string().nullable(),
			pendingFiling: routingFilingSchema.nullable(),
		}),
	),
});

export const routingChangeSchema = z.object({
	modelId: z.string().min(1).max(200).nullable().optional(),
	discountPercent: z.number().min(0).max(AIRSIDE_DISCOUNT_MAX),
	marginPercent: z.number().min(AIRSIDE_MARGIN_MIN).max(AIRSIDE_MARGIN_MAX),
});

/** Live fares, landing fees and open changes of the company's active providers. */
export async function queryRoutingSettings(providerCompanyId: string) {
	const providerIds = await getActiveClaimedProviderIds(providerCompanyId);
	const [rows, pendingFilings, models] = providerIds.length
		? await Promise.all([
				db.query.providerRoutingSettings.findMany({
					where: {
						providerCompanyId: { eq: providerCompanyId },
						providerId: { in: providerIds },
					},
				}),
				db.query.providerRoutingFiling.findMany({
					where: {
						providerCompanyId: { eq: providerCompanyId },
						providerId: { in: providerIds },
						status: { eq: "pending" },
					},
				}),
				db.query.providerDraftModel.findMany({
					where: {
						providerCompanyId: { eq: providerCompanyId },
						providerId: { in: providerIds },
						status: { eq: "active" },
					},
					columns: {
						providerId: true,
						modelName: true,
						displayName: true,
					},
					orderBy: { modelName: "asc" },
				}),
			])
		: [[], [], []];
	const scopeKey = (providerId: string, modelId: string | null) =>
		JSON.stringify([providerId, modelId]);
	const rowByScope = new Map(
		rows.map((row) => [scopeKey(row.providerId, row.modelId), row]),
	);
	const pendingByScope = new Map(
		pendingFilings.map((filing) => [
			scopeKey(filing.providerId, filing.modelId),
			filing,
		]),
	);
	return {
		baselineMargin: AIRSIDE_BASELINE_MARGIN,
		settings: providerIds.map((providerId) => {
			const row = rowByScope.get(scopeKey(providerId, null));
			const pending = pendingByScope.get(scopeKey(providerId, null));
			const discountPercent = row ? Number(row.discountPercent) : 0;
			const marginPercent = row
				? Number(row.marginPercent)
				: AIRSIDE_BASELINE_MARGIN;
			return {
				providerId,
				providerCompanyId,
				discountPercent,
				marginPercent,
				routingAdjustment: computeAirsideAdjustment(
					discountPercent,
					marginPercent,
				),
				updatedAt: row ? row.updatedAt.toISOString() : null,
				pendingFiling: pending ? serializeRoutingFiling(pending) : null,
				modelOverrides: models
					.filter((model) => model.providerId === providerId)
					.map((model) => {
						const override = rowByScope.get(
							scopeKey(providerId, model.modelName),
						);
						const modelPending = pendingByScope.get(
							scopeKey(providerId, model.modelName),
						);
						const modelDiscount = override
							? Number(override.discountPercent)
							: discountPercent;
						const modelMargin = override
							? Number(override.marginPercent)
							: marginPercent;
						return {
							modelId: model.modelName,
							displayName: model.displayName,
							discountPercent: modelDiscount,
							marginPercent: modelMargin,
							routingAdjustment: computeAirsideAdjustment(
								modelDiscount,
								modelMargin,
							),
							overridden: Boolean(override),
							updatedAt: override ? override.updatedAt.toISOString() : null,
							pendingFiling: modelPending
								? serializeRoutingFiling(modelPending)
								: null,
						};
					}),
			};
		}),
	};
}

/**
 * Files a fare or landing fee change. It reaches routing once an admin approves
 * it, or at once for a carrier with automatic fare approval; with an API key only
 * if that covers the API too.
 */
export async function fileRoutingChange(
	requester: AirsideRequester,
	providerId: string,
	body: z.infer<typeof routingChangeSchema> & { providerCompanyId: string },
	beforeFile?: (
		tx: CatalogueTransaction,
		state: {
			autoApprovesApiPrices: boolean;
			currentFees: { landingFee: number; trafficDiscount: number };
		},
	) => Promise<void>,
) {
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new AirsideError(
			"provider_not_active",
			"Your company does not run this provider at the moment.",
			"This provider is not claimed by the company.",
		);
	}
	const modelId = body.modelId ?? null;
	const model = modelId
		? await db.query.providerDraftModel.findFirst({
				where: {
					providerCompanyId: { eq: body.providerCompanyId },
					providerId: { eq: providerId },
					modelName: { eq: modelId },
					status: { eq: "active" },
				},
				columns: { id: true },
			})
		: undefined;
	if (modelId && !model) {
		throw new AirsideError(
			"not_found",
			"The provider has no active model with this ID.",
			"Active model not found.",
		);
	}

	try {
		// Fare changes are filings: nothing reaches the routing election until an
		// admin approves them, so a carrier cannot move its knobs invisibly. A
		// carrier approved for automatic fare changes files one born approved.
		// cdb: the gateway prices the routing election from provider_routing_settings.
		const filing = await cdb.transaction(async (tx) => {
			await lockAirsideFares(tx, providerId);
			const active = tx
				.select({
					autoApproveFares: tables.providerClaim.autoApproveFares,
					autoApproveApiFares: tables.providerClaim.autoApproveApiFares,
				})
				.from(tables.providerClaim)
				.where(
					and(
						eq(tables.providerClaim.id, claim.id),
						eq(tables.providerClaim.status, "active"),
					),
				)
				.limit(1);
			const [activeClaim] = await (
				beforeFile ? active.for("share") : active
			).$withCache(false);
			if (!activeClaim && beforeFile) {
				throw new AirsideError(
					"conflict",
					"The provider changed. Preview again before filing.",
				);
			}
			if (!activeClaim) {
				throw new AirsideError(
					"provider_not_active",
					"Your company does not run this provider at the moment.",
					"This provider is not claimed by the company.",
				);
			}
			if (beforeFile && model) {
				const listing = tables.providerDraftModel;
				const [activeModel] = await tx
					.select({ id: listing.id })
					.from(listing)
					.where(and(eq(listing.id, model.id), eq(listing.status, "active")))
					.for("share")
					.$withCache(false);
				if (!activeModel) {
					throw new AirsideError(
						"conflict",
						"The model changed. Preview again before filing.",
					);
				}
			}
			const autoApprove = claimAutoApproves(activeClaim, requester);
			const t = tables.providerRoutingSettings;
			const settings = await tx
				.select({
					modelId: t.modelId,
					marginPercent: t.marginPercent,
					discountPercent: t.discountPercent,
				})
				.from(t)
				.where(
					and(
						eq(t.providerCompanyId, body.providerCompanyId),
						eq(t.providerId, providerId),
						modelId
							? or(eq(t.modelId, modelId), isNull(t.modelId))
							: isNull(t.modelId),
					),
				)
				.$withCache(false);
			const current =
				settings.find((row) => row.modelId === modelId) ??
				settings.find((row) => row.modelId === null);
			const currentMargin =
				current?.marginPercent ?? String(AIRSIDE_BASELINE_MARGIN);
			await beforeFile?.(tx, {
				autoApprovesApiPrices: autoApprove,
				currentFees: {
					landingFee: Number(currentMargin),
					trafficDiscount: Number(current?.discountPercent ?? 0),
				},
			});
			if (
				body.discountPercent === Number(current?.discountPercent ?? 0) &&
				body.marginPercent === Number(currentMargin)
			) {
				throw new AirsideError(
					"no_change",
					"These are already the live values.",
					"These are already your live fares.",
				);
			}
			if (autoApprove) {
				// A filing still awaiting review would overwrite this one once
				// approved, so it has to be decided first.
				const f = tables.providerRoutingFiling;
				const [pending] = await tx
					.select({ id: f.id })
					.from(f)
					.where(
						and(
							eq(f.providerId, providerId),
							eq(f.status, "pending"),
							modelId ? eq(f.modelId, modelId) : isNull(f.modelId),
						),
					)
					.limit(1)
					.$withCache(false);
				if (pending) {
					throw new AirsideError(
						"filing_pending",
						`A landing fee filing for this ${modelId ? "model" : "provider"} is already under review. Wait for our decision.`,
						modelId
							? "A fare change for this model is already awaiting approval."
							: "A fare change for this carrier is already awaiting approval.",
					);
				}
			}
			const [created] = await tx
				.insert(tables.providerRoutingFiling)
				.values({
					providerCompanyId: body.providerCompanyId,
					providerId,
					modelId,
					discountPercent: String(body.discountPercent),
					marginPercent: String(body.marginPercent),
					previousMarginPercent: currentMargin,
					previousDiscountPercent: current?.discountPercent ?? "0",
					...(await requesterFields(tx, requester)),
					...(autoApprove ? autoApprovedFilingFields() : {}),
				})
				.returning();
			if (created.autoApproved) {
				await applyRoutingFiling(tx, created);
			}
			return created;
		});
		if (filing.status === "pending") {
			await notifyAirsideFiling({
				kind: "routing",
				id: filing.id,
				providerId,
				modelName: modelId,
			});
		}
		return serializeRoutingFiling(filing);
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new AirsideError(
				"filing_pending",
				`A landing fee filing for this ${modelId ? "model" : "provider"} is already under review. Wait for our decision.`,
				modelId
					? "A fare change for this model is already awaiting approval."
					: "A fare change for this carrier is already awaiting approval.",
			);
		}
		throw err;
	}
}
