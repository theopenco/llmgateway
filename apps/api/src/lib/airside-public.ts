import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import { payoutStatementSchema } from "@/lib/airside-payouts.js";
import {
	carrierProfileSchema,
	effectiveClaimKind,
	serializeClaimProfile,
} from "@/lib/airside-profile.js";

import { AIRSIDE_BILLING_MODES } from "@llmgateway/shared/airside-billing";
import {
	perMillionToPerToken,
	perTokenToPerMillion,
} from "@llmgateway/shared/airside-billing";

import {
	filingSchema,
	type pricingSchema,
	priceValue,
	regionPriceSchema,
	uniqueRegions,
} from "./airside-filings.js";
import { modelSchema } from "./airside-models.js";
import { modelVerificationSchema } from "./model-verification.js";

import type { routingFilingSchema } from "./airside-filings.js";
import type { PayoutStatement } from "@/lib/airside-payouts.js";
import type { queryRoutingSettings } from "@/lib/airside-routing.js";
import type { tables } from "@llmgateway/db";

/**
 * Shapes of the public Airside API. They are kept apart from the console's, so
 * a console change cannot alter the public contract, and they name no company,
 * member, upstream credential or bank detail.
 */

const PER_MILLION = "USD per 1 million tokens, as a decimal string.";

const priceInput = (description: string) =>
	priceValue.openapi({ description, example: "0.5" });

const regionPriceInput = z.strictObject({
	region: regionPriceSchema.shape.region.openapi({ example: "eu" }),
	inputPerMillion: priceInput(PER_MILLION),
	outputPerMillion: priceInput(PER_MILLION),
	cachedInputPerMillion: priceInput(PER_MILLION).optional(),
	perRequest: priceInput("USD per request.").optional(),
});

export const pricingInputSchema = z.strictObject({
	inputPerMillion: priceInput(PER_MILLION),
	outputPerMillion: priceInput(PER_MILLION),
	cachedInputPerMillion: priceInput(PER_MILLION).optional(),
	perRequest: priceInput("USD per request.").optional(),
	regions: uniqueRegions(regionPriceInput).optional().openapi({
		description:
			"Prices per region. The list replaces the regional prices the model has now; leave it out to offer the default region only.",
	}),
});

type FiledPrices = z.infer<typeof pricingSchema>;

/** Prices as the filing logic stores them: per token. */
export function toFiledPrices(
	input: z.infer<typeof pricingInputSchema>,
): FiledPrices {
	const perToken = (prices: Omit<typeof input, "regions">) => ({
		inputPrice: perMillionToPerToken(prices.inputPerMillion),
		outputPrice: perMillionToPerToken(prices.outputPerMillion),
		...(prices.cachedInputPerMillion === undefined
			? {}
			: {
					cachedInputPrice: perMillionToPerToken(prices.cachedInputPerMillion),
				}),
		...(prices.perRequest === undefined
			? {}
			: { requestPrice: prices.perRequest }),
	});
	return {
		...perToken(input),
		...(input.regions
			? {
					regionPrices: input.regions.map((entry) => ({
						region: entry.region,
						...perToken(entry),
					})),
				}
			: {}),
	};
}

const priceFields = {
	inputPerMillion: z.string().openapi({ description: PER_MILLION }),
	outputPerMillion: z.string().openapi({ description: PER_MILLION }),
	cachedInputPerMillion: z
		.string()
		.nullable()
		.openapi({ description: PER_MILLION }),
	perRequest: z
		.string()
		.nullable()
		.openapi({ description: "USD per request." }),
};

const pricingOutputSchema = z.object({
	...priceFields,
	regions: z.array(z.object({ region: z.string(), ...priceFields })),
});

function perMillion(price: string): string {
	return new Decimal(perTokenToPerMillion(price)).toFixed();
}

function publicPrices(prices: {
	inputPrice: string;
	outputPrice: string;
	cachedInputPrice?: string | null;
	requestPrice?: string | null;
}) {
	return {
		inputPerMillion: perMillion(prices.inputPrice),
		outputPerMillion: perMillion(prices.outputPrice),
		cachedInputPerMillion: prices.cachedInputPrice
			? perMillion(prices.cachedInputPrice)
			: null,
		perRequest: prices.requestPrice
			? new Decimal(prices.requestPrice).toFixed()
			: null,
	};
}

export function publicPricing(
	prices: Omit<
		FiledPrices,
		"cachedInputPrice" | "requestPrice" | "regionPrices"
	> & {
		cachedInputPrice?: string | null;
		requestPrice?: string | null;
		regionPrices?:
			| {
					region: string;
					inputPrice: string;
					outputPrice: string;
					cachedInputPrice?: string | null;
					requestPrice?: string | null;
			  }[]
			| null;
	},
): z.infer<typeof pricingOutputSchema> {
	return {
		...publicPrices(prices),
		regions: (prices.regionPrices ?? []).map((entry) => ({
			region: entry.region,
			...publicPrices(entry),
		})),
	};
}

export const filingTypeSchema = z.enum([
	"new_model",
	"prices",
	"model_details",
	"landing_fee",
]);

const FILING_TYPES = {
	initial: "new_model",
	update: "prices",
	metadata: "model_details",
} as const;

/** The stored kinds behind a public price filing type. */
export function filingKinds(type: z.infer<typeof filingTypeSchema>) {
	return (Object.keys(FILING_TYPES) as (keyof typeof FILING_TYPES)[]).filter(
		(kind) => FILING_TYPES[kind] === type,
	);
}

export const publicFilingSchema = z.object({
	id: z.string(),
	type: filingTypeSchema,
	providerId: z.string(),
	listingId: z.string().nullable().openapi({
		description: "The listing it changes. Null for a landing fee.",
	}),
	modelId: z.string().nullable().openapi({
		description:
			"The public model ID. Null for a landing fee that covers the whole provider.",
	}),
	status: z.enum(["pending", "approved", "rejected"]),
	autoApproved: z.boolean().openapi({
		description: "Applied without review, because the provider is trusted to.",
	}),
	pricing: pricingOutputSchema.nullable().openapi({
		description: "Set on `new_model` and `prices`.",
	}),
	changes: filingSchema.shape.metadata.openapi({
		description: "Set on `model_details`: the fields that change.",
	}),
	landingFee: z.number().nullable().openapi({
		description: "Set on `landing_fee`: a fraction, 0.2 is 20%.",
	}),
	trafficDiscount: z.number().nullable().openapi({
		description: "Set on `landing_fee`: a fraction, 0.1 is 10%.",
	}),
	note: z.string().nullable(),
	reviewNote: z.string().nullable().openapi({
		description: "Our note on the decision, for example why it was rejected.",
	}),
	createdAt: z.string(),
	reviewedAt: z.string().nullable(),
});

export type PublicFiling = z.infer<typeof publicFilingSchema>;

export function publicPriceFiling(
	filing: z.infer<typeof filingSchema>,
	listing: { providerId: string; modelName: string },
): PublicFiling {
	const details = filing.kind === "metadata";
	return {
		id: filing.id,
		type: FILING_TYPES[filing.kind],
		providerId: listing.providerId,
		listingId: filing.draftModelId,
		modelId: listing.modelName,
		status: filing.status,
		autoApproved: filing.autoApproved,
		pricing: details ? null : publicPricing(filing),
		changes: details ? filing.metadata : null,
		landingFee: null,
		trafficDiscount: null,
		note: filing.note,
		reviewNote: filing.reviewNote,
		createdAt: filing.createdAt,
		reviewedAt: filing.reviewedAt,
	};
}

export function publicRoutingFiling(
	filing: z.infer<typeof routingFilingSchema>,
): PublicFiling {
	return {
		id: filing.id,
		type: "landing_fee",
		providerId: filing.providerId,
		listingId: null,
		modelId: filing.modelId,
		status: filing.status,
		autoApproved: filing.autoApproved,
		pricing: null,
		changes: null,
		landingFee: filing.marginPercent,
		trafficDiscount: filing.discountPercent,
		note: null,
		reviewNote: filing.reviewNote,
		createdAt: filing.createdAt,
		reviewedAt: filing.reviewedAt,
	};
}

export const publicModelSchema = modelSchema
	.omit({
		providerCompanyId: true,
		modelName: true,
		currentPricing: true,
		pendingFiling: true,
		latestVerification: true,
		inferenceProof: true,
	})
	.extend({
		id: z.string().openapi({ description: "ID of the listing." }),
		modelId: z.string().openapi({
			description: "The public model ID developers send.",
		}),
		externalId: z.string().openapi({
			description: "The model ID we send to your API.",
		}),
		pausedAt: z.string().nullable().openapi({
			description: "Set while an active listing is paused.",
		}),
		pricing: pricingOutputSchema.nullable().openapi({
			description: "The live prices. Null until the first filing is approved.",
		}),
		pendingFiling: publicFilingSchema.nullable(),
		latestPreflight: modelVerificationSchema.nullable(),
	});

export function publicModel({
	providerCompanyId: _companyId,
	modelName,
	currentPricing,
	pendingFiling,
	latestVerification,
	inferenceProof: _proof,
	...model
}: z.infer<typeof modelSchema>): z.infer<typeof publicModelSchema> {
	return {
		...model,
		modelId: modelName,
		pricing: currentPricing ? publicPricing(currentPricing) : null,
		pendingFiling: pendingFiling
			? publicPriceFiling(pendingFiling, {
					providerId: model.providerId,
					modelName,
				})
			: null,
		latestPreflight: latestVerification,
	};
}

export const publicProviderSchema = z.object({
	id: z.string().openapi({ description: "The provider ID, as in model IDs." }),
	name: z.string(),
	kind: z.enum(["catalogue", "custom"]),
	status: z.enum(["pending", "active", "rejected"]),
	reviewNote: z.string().nullable(),
	baseUrl: z.string().nullable().openapi({
		description: "The API we call. Null for catalogue providers.",
	}),
	billingMode: z.enum(AIRSIDE_BILLING_MODES).openapi({
		description: "How we settle your traffic. Set by LLM Gateway.",
	}),
	autoApprovesPrices: z.boolean().openapi({
		description:
			"Whether price and landing fee changes apply without review. Set by LLM Gateway.",
	}),
	profile: carrierProfileSchema,
	missingProfileFields: z.array(z.string()),
	profileUpdatedAt: z.string().nullable(),
	createdAt: z.string(),
});

export function publicProvider(
	claim: typeof tables.providerClaim.$inferSelect,
	names: Map<string, string>,
): z.infer<typeof publicProviderSchema> {
	const { profile, profileMissing, profileUpdatedAt } =
		serializeClaimProfile(claim);
	return {
		id: claim.providerId,
		name: claim.customName ?? names.get(claim.providerId) ?? claim.providerId,
		kind: effectiveClaimKind(claim),
		status: claim.status === "revoked" ? "rejected" : claim.status,
		reviewNote: claim.reviewNote,
		baseUrl: claim.customBaseUrl,
		billingMode: claim.billingMode,
		autoApprovesPrices: claim.autoApproveFares,
		profile,
		missingProfileFields: profileMissing,
		profileUpdatedAt,
		createdAt: claim.createdAt.toISOString(),
	};
}

const landingFeeFields = {
	landingFee: z.number().openapi({
		description: "The share of billed traffic we keep: 0.2 is 20%.",
	}),
	trafficDiscount: z.number().openapi({
		description: "The discount you offer on routed traffic: 0.1 is 10%.",
	}),
	routingAdjustment: z.number().openapi({
		description:
			"What both do to your price in routing: negative ranks you as cheaper.",
	}),
	updatedAt: z.string().nullable(),
	pendingFiling: publicFilingSchema.nullable(),
};

export const landingFeesSchema = z.object({
	defaultLandingFee: z.number(),
	providers: z.array(
		z.object({
			providerId: z.string(),
			...landingFeeFields,
			models: z.array(
				z.object({
					modelId: z.string(),
					overridden: z.boolean().openapi({
						description: "False when the model follows the provider's values.",
					}),
					...landingFeeFields,
				}),
			),
		}),
	),
});

type RoutingSettings = Awaited<ReturnType<typeof queryRoutingSettings>>;

export function publicLandingFees({
	baselineMargin,
	settings,
}: RoutingSettings): z.infer<typeof landingFeesSchema> {
	const fees = (
		row: Pick<
			RoutingSettings["settings"][number],
			| "marginPercent"
			| "discountPercent"
			| "routingAdjustment"
			| "updatedAt"
			| "pendingFiling"
		>,
	) => ({
		landingFee: row.marginPercent,
		trafficDiscount: row.discountPercent,
		routingAdjustment: row.routingAdjustment,
		updatedAt: row.updatedAt,
		pendingFiling: row.pendingFiling
			? publicRoutingFiling(row.pendingFiling)
			: null,
	});
	return {
		defaultLandingFee: baselineMargin,
		providers: settings.map((provider) => ({
			providerId: provider.providerId,
			...fees(provider),
			models: provider.modelOverrides.map((model) => ({
				modelId: model.modelId,
				overridden: model.overridden,
				...fees(model),
			})),
		})),
	};
}

/** The wire reference is free text from our admins, so it stays in the console. */
export const publicPayoutSchema = payoutStatementSchema.omit({
	paymentReference: true,
});

export function publicPayout({
	paymentReference: _reference,
	...statement
}: PayoutStatement): z.infer<typeof publicPayoutSchema> {
	return statement;
}
