import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	getActiveClaimedProviderIds,
	isUniqueViolation,
} from "@/lib/airside-access.js";
import { applyRoutingFiling } from "@/lib/airside-fares.js";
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
	tables,
} from "@llmgateway/db";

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
 * it, or at once for a carrier with automatic fare approval.
 */
export async function fileRoutingChange(
	userId: string,
	providerId: string,
	body: z.infer<typeof routingChangeSchema> & { providerCompanyId: string },
) {
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new HTTPException(403, {
			message: "This provider is not claimed by the company.",
		});
	}
	const modelId = body.modelId ?? null;
	if (modelId) {
		const model = await db.query.providerDraftModel.findFirst({
			where: {
				providerCompanyId: { eq: body.providerCompanyId },
				providerId: { eq: providerId },
				modelName: { eq: modelId },
				status: { eq: "active" },
			},
			columns: { id: true },
		});
		if (!model) {
			throw new HTTPException(404, { message: "Active model not found." });
		}
	}

	const existing = await db.query.providerRoutingSettings.findFirst({
		where: {
			providerId: { eq: providerId },
			modelId: modelId ? { eq: modelId } : { isNull: true },
		},
	});
	const inherited = modelId
		? await db.query.providerRoutingSettings.findFirst({
				where: {
					providerId: { eq: providerId },
					modelId: { isNull: true },
				},
			})
		: undefined;
	const currentDiscount = Number(
		existing?.discountPercent ?? inherited?.discountPercent ?? 0,
	);
	const currentMargin = Number(
		existing?.marginPercent ??
			inherited?.marginPercent ??
			AIRSIDE_BASELINE_MARGIN,
	);
	if (
		body.discountPercent === currentDiscount &&
		body.marginPercent === currentMargin
	) {
		throw new HTTPException(400, {
			message: "These are already your live fares.",
		});
	}
	// Fare changes are filings: nothing reaches the routing election until an
	// admin approves them, so a carrier cannot move its knobs invisibly. A
	// carrier approved for automatic fare changes files one born approved.
	const values = {
		providerCompanyId: body.providerCompanyId,
		providerId,
		modelId,
		discountPercent: String(body.discountPercent),
		marginPercent: String(body.marginPercent),
		requestedBy: userId,
	};
	try {
		if (claim.autoApproveFares) {
			// cdb: the gateway prices the routing election from provider_routing_settings.
			const filing = await cdb.transaction(async (tx) => {
				// A filing still awaiting review would overwrite this one once
				// approved, so it has to be decided first.
				const pending = await tx
					.select({ id: tables.providerRoutingFiling.id })
					.from(tables.providerRoutingFiling)
					.where(
						and(
							eq(tables.providerRoutingFiling.providerId, providerId),
							eq(tables.providerRoutingFiling.status, "pending"),
							modelId
								? eq(tables.providerRoutingFiling.modelId, modelId)
								: isNull(tables.providerRoutingFiling.modelId),
						),
					)
					.limit(1)
					.$withCache(false);
				if (pending.length > 0) {
					throw new HTTPException(409, {
						message: modelId
							? "A fare change for this model is already awaiting approval."
							: "A fare change for this carrier is already awaiting approval.",
					});
				}
				const [created] = await tx
					.insert(tables.providerRoutingFiling)
					.values({ ...values, ...autoApprovedFilingFields() })
					.returning();
				await applyRoutingFiling(tx, created);
				return created;
			});
			return serializeRoutingFiling(filing);
		}
		const [filing] = await db
			.insert(tables.providerRoutingFiling)
			.values(values)
			.returning();
		await notifyAirsideFiling({
			kind: "routing",
			id: filing.id,
			providerId,
			modelName: modelId,
		});
		return serializeRoutingFiling(filing);
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new HTTPException(409, {
				message: modelId
					? "A fare change for this model is already awaiting approval."
					: "A fare change for this carrier is already awaiting approval.",
			});
		}
		throw err;
	}
}
