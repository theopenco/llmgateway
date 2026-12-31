import { z } from "zod";

import {
	type AirsideRequester,
	priceSnapshot,
	requesterFields,
} from "@/lib/airside-approval-records.js";
import { assertDecisionPricing } from "@/lib/airside-decisions.js";
import { AirsideError } from "@/lib/airside-errors.js";
import { carrierAutoApprovesFares } from "@/lib/airside-fares.js";
import {
	airsideModelMetadataSchema,
	type AirsideModelMetadataInput,
	listingMetadataSnapshot,
} from "@/lib/airside-metadata.js";
import { notifyAirsideFiling } from "@/utils/discord.js";

import {
	autoApprovedFilingFields,
	updateAirsideMappingPrices,
} from "@llmgateway/actions";
import {
	and,
	cdb,
	computeAirsideAdjustment,
	desc,
	eq,
	isNotNull,
	isNull,
	not,
	or,
	sql,
	tables,
} from "@llmgateway/db";

import type { CatalogueTransaction } from "@llmgateway/actions";

// Plain decimal or scientific notation only — Number("") and Number("0x1F")
// would otherwise slip through as 0 / 31. The exponent is short, so no price
// takes long to write out in full. The worker's price sync has the same limits.
const PRICE_PATTERN = /^\d+(\.\d+)?([eE][+-]?\d{1,2})?$/;
const PRICE_MAX_LENGTH = 40;

/** The one rule for a filed price: the console, the API and new listings. */
export const priceValue = z
	.string()
	.max(PRICE_MAX_LENGTH, `Price must be at most ${PRICE_MAX_LENGTH} characters`)
	.regex(
		PRICE_PATTERN,
		"Price must be a non-negative decimal number string with an exponent of at most two digits",
	);

// Region ids surface after ":" in "provider/model:region" requests and in the
// mapping's region column — lowercase slugs only, none of the parser's
// separators.
const REGION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AIRSIDE_REGION_PRICES_MAX = 10;

export const regionPriceSchema = z.object({
	region: z
		.string()
		.regex(
			REGION_ID_PATTERN,
			"Region must be a lowercase slug (e.g. 'au', 'eu-frankfurt')",
		),
	inputPrice: priceValue,
	outputPrice: priceValue,
	// Missing optional prices inherit the filing's default-region values.
	cachedInputPrice: priceValue.optional(),
	requestPrice: priceValue.optional(),
});

export function uniqueRegions<T extends z.ZodType<{ region: string }>>(
	entry: T,
) {
	return z
		.array(entry)
		.max(AIRSIDE_REGION_PRICES_MAX)
		.refine(
			(entries) =>
				new Set(entries.map((e) => e.region)).size === entries.length,
			{ message: "Region ids must be unique" },
		);
}

const regionPricesValue = uniqueRegions(regionPriceSchema);

export const pricingSchema = z.object({
	inputPrice: priceValue,
	outputPrice: priceValue,
	cachedInputPrice: priceValue.optional(),
	requestPrice: priceValue.optional(),
	// Per-region overrides. Each filing's set fully replaces the listing's
	// regional pricing; omitted/empty keeps default-region pricing only.
	regionPrices: regionPricesValue.optional(),
});

export const filingSchema = z.object({
	id: z.string(),
	draftModelId: z.string(),
	providerCompanyId: z.string(),
	kind: z.enum(["initial", "update", "metadata"]),
	inputPrice: z.string(),
	outputPrice: z.string(),
	cachedInputPrice: z.string().nullable(),
	requestPrice: z.string().nullable(),
	regionPrices: z
		.array(
			z.object({
				region: z.string(),
				inputPrice: z.string(),
				outputPrice: z.string(),
				cachedInputPrice: z.string().nullable(),
				requestPrice: z.string().nullable(),
			}),
		)
		.nullable(),
	// Proposed non-price changes; set on "metadata" filings only.
	metadata: airsideModelMetadataSchema.nullable(),
	status: z.enum(["pending", "approved", "rejected"]),
	note: z.string().nullable(),
	// Approved without review under the carrier's automatic fare approval.
	autoApproved: z.boolean(),
	reviewNote: z.string().nullable(),
	reviewedAt: z.string().nullable(),
	createdAt: z.string(),
});

export const routingFilingSchema = z.object({
	id: z.string(),
	providerCompanyId: z.string(),
	providerId: z.string(),
	modelId: z.string().nullable(),
	discountPercent: z.number(),
	marginPercent: z.number(),
	routingAdjustment: z.number(),
	status: z.enum(["pending", "approved", "rejected"]),
	// "admin" = set directly by LLMGateway, not filed by the carrier.
	initiatedBy: z.enum(["carrier", "admin"]),
	clearsOverride: z.boolean(),
	autoApproved: z.boolean(),
	reviewNote: z.string().nullable(),
	reviewedAt: z.string().nullable(),
	createdAt: z.string(),
});

export type RoutingFilingRow = typeof tables.providerRoutingFiling.$inferSelect;

export function serializeRoutingFiling(row: RoutingFilingRow) {
	const discountPercent = Number(row.discountPercent);
	const marginPercent = Number(row.marginPercent);
	return {
		id: row.id,
		providerCompanyId: row.providerCompanyId,
		providerId: row.providerId,
		modelId: row.modelId,
		discountPercent,
		marginPercent,
		routingAdjustment: computeAirsideAdjustment(discountPercent, marginPercent),
		status: row.status,
		initiatedBy: row.initiatedBy,
		clearsOverride: row.clearsOverride,
		autoApproved: row.autoApproved,
		reviewNote: row.reviewNote,
		reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
		createdAt: row.createdAt.toISOString(),
	};
}

export type PriceFilingRow = typeof tables.providerPriceFiling.$inferSelect;

export function serializeFiling(row: PriceFilingRow) {
	return {
		id: row.id,
		draftModelId: row.draftModelId,
		providerCompanyId: row.providerCompanyId,
		kind: row.kind,
		inputPrice: row.inputPrice,
		outputPrice: row.outputPrice,
		cachedInputPrice: row.cachedInputPrice,
		requestPrice: row.requestPrice,
		regionPrices: row.regionPrices
			? row.regionPrices.map((entry) => ({
					region: entry.region,
					inputPrice: entry.inputPrice,
					outputPrice: entry.outputPrice,
					cachedInputPrice: entry.cachedInputPrice ?? null,
					requestPrice: entry.requestPrice ?? null,
				}))
			: null,
		metadata: (row.metadata ?? null) as AirsideModelMetadataInput | null,
		status: row.status,
		note: row.note,
		autoApproved: row.autoApproved,
		reviewNote: row.reviewNote,
		reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
		createdAt: row.createdAt.toISOString(),
	};
}

type Filings =
	typeof tables.providerPriceFiling | typeof tables.providerRoutingFiling;

export type FilingOutcome = "pending" | "approved" | "rejected" | "withdrawn";

// Written by delisting before `carrierWithdrawal` existed.
const DELISTED_NOTE = "Model delisted";

/**
 * What became of a filing. Taking a listing off the board stores its open
 * filings as rejected, although the carrier withdrew them.
 */
export function filingOutcome(
	row: Pick<
		PriceFilingRow | RoutingFilingRow,
		"status" | "carrierWithdrawal" | "reviewNote" | "reviewedBy"
	>,
): FilingOutcome {
	return row.status === "rejected" &&
		(row.carrierWithdrawal !== null ||
			(row.reviewNote === DELISTED_NOTE && row.reviewedBy === null))
		? "withdrawn"
		: row.status;
}

/** The rows `filingOutcome` gives `outcome`. */
export function hasFilingOutcome(filing: Filings, outcome: FilingOutcome) {
	if (outcome === "pending" || outcome === "approved") {
		return eq(filing.status, outcome);
	}
	const withdrawn = or(
		isNotNull(filing.carrierWithdrawal),
		and(
			sql`${filing.reviewNote} IS NOT DISTINCT FROM ${DELISTED_NOTE}`,
			isNull(filing.reviewedBy),
		),
	)!;
	return and(
		eq(filing.status, "rejected"),
		outcome === "withdrawn" ? withdrawn : not(withdrawn),
	);
}

/**
 * Files new prices for a listing. They apply once an admin approves them, or at
 * once on a live listing whose carrier has automatic fare approval; with an API
 * key only if that covers the API too.
 */
export async function fileListingPrices(
	requester: AirsideRequester,
	model: Pick<
		typeof tables.providerDraftModel.$inferSelect,
		"id" | "providerCompanyId" | "providerId" | "modelName"
	>,
	body: z.infer<typeof pricingSchema> & { note?: string },
	preview?: {
		status: string;
		beforeFile: (
			tx: CatalogueTransaction,
			state: {
				status: string;
				current: PriceFilingRow | undefined;
				autoApprovesApiPrices: boolean;
			},
		) => Promise<void>;
	},
) {
	const { id } = model;
	// The model row lock serializes filing creation against a concurrent
	// region removal, whose auto-approved write must not interleave with a
	// new filing's pending check.
	const filing = await cdb.transaction(async (tx) => {
		const approval = preview
			? await carrierAutoApprovesFares(
					tx,
					model.providerCompanyId,
					model.providerId,
					requester,
					true,
				)
			: undefined;
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			// A cached read would skip the row lock entirely.
			.$withCache(false);
		if (preview && locked?.status !== preview.status) {
			throw new AirsideError(
				"conflict",
				"The listing changed. Preview again before filing.",
			);
		}
		if (!locked || locked.status === "delisted") {
			throw new AirsideError(
				"model_delisted",
				"A delisted model cannot be changed. Request a relist first.",
				"Delisted models cannot receive price filings.",
			);
		}
		assertDecisionPricing(locked.decisions, body);
		const pending = await tx
			.select({ id: tables.providerPriceFiling.id })
			.from(tables.providerPriceFiling)
			.where(
				and(
					eq(tables.providerPriceFiling.draftModelId, id),
					eq(tables.providerPriceFiling.status, "pending"),
				),
			)
			.limit(1)
			.$withCache(false);
		if (pending.length > 0) {
			throw new AirsideError(
				"filing_pending",
				"A filing for this model is already under review. Wait for our decision.",
				"A filing for this model is already pending review.",
			);
		}
		const kind = locked.status === "active" ? "update" : "initial";
		const [current] =
			kind === "update" || preview
				? await tx
						.select()
						.from(tables.providerPriceFiling)
						.where(
							and(
								eq(tables.providerPriceFiling.draftModelId, id),
								eq(tables.providerPriceFiling.status, "approved"),
							),
						)
						.orderBy(
							desc(tables.providerPriceFiling.createdAt),
							desc(tables.providerPriceFiling.id),
						)
						.limit(1)
						.$withCache(false)
				: [];
		// New listings always go through review; only price updates on a live
		// listing can skip it.
		const autoApprove =
			kind === "update" &&
			(approval ??
				(await carrierAutoApprovesFares(
					tx,
					locked.providerCompanyId,
					locked.providerId,
					requester,
				)));
		await preview?.beforeFile(tx, {
			status: locked.status,
			current,
			autoApprovesApiPrices: approval ?? false,
		});
		if (locked.status === "rejected") {
			await tx
				.update(tables.providerDraftModel)
				.set({ status: "draft" })
				.where(eq(tables.providerDraftModel.id, id));
		}
		const [created] = await tx
			.insert(tables.providerPriceFiling)
			.values({
				draftModelId: id,
				providerCompanyId: locked.providerCompanyId,
				kind,
				metadata: kind === "initial" ? listingMetadataSnapshot(locked) : null,
				inputPrice: body.inputPrice,
				outputPrice: body.outputPrice,
				cachedInputPrice: body.cachedInputPrice ?? null,
				requestPrice: body.requestPrice ?? null,
				regionPrices: body.regionPrices?.length ? body.regionPrices : null,
				historyOldValue:
					kind === "update" && current ? priceSnapshot(current) : null,
				...(await requesterFields(tx, requester)),
				note: body.note ?? null,
				...(autoApprove ? autoApprovedFilingFields() : {}),
			})
			.returning();
		if (autoApprove) {
			await updateAirsideMappingPrices(locked, created, tx);
		}
		return created;
	});
	if (filing.status === "pending") {
		await notifyAirsideFiling({
			kind: filing.kind,
			id: filing.id,
			providerId: model.providerId,
			modelName: model.modelName,
		});
	}
	return serializeFiling(filing);
}
