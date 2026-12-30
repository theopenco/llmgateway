import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import { approvalHistoryItem } from "@/lib/airside-approval-history.js";
import { payoutStatementSchema } from "@/lib/airside-payouts.js";
import {
	carrierProfileSchema,
	effectiveClaimKind,
	serializeClaimProfile,
} from "@/lib/airside-profile.js";

import {
	AIRSIDE_BILLING_MODES,
	perMillionToPerToken,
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

import type { FilingOutcome, routingFilingSchema } from "./airside-filings.js";
import type { PayoutStatement } from "@/lib/airside-payouts.js";
import type { queryRoutingSettings } from "@/lib/airside-routing.js";
import type { incidentErrorTypesSchema } from "@/lib/mapping-error-shapes.js";
import type { tables } from "@llmgateway/db";

/**
 * Shapes of the public Airside API. They are kept apart from the console's, so
 * a console change cannot alter the public contract, and they name no company,
 * member, upstream credential or bank detail.
 */

const PER_MILLION = "USD per 1 million tokens, as a decimal string.";

const perRequestInput = priceValue.openapi({
	description: "USD per request.",
	example: "0.5",
});

/** Stored per token, so the converted price has to keep to the rule too. */
const perMillionInput = priceValue
	.refine(
		(price) => priceValue.safeParse(perMillionToPerToken(price)).success,
		{
			message: "Price has too many digits or is too small",
		},
	)
	.openapi({ description: PER_MILLION, example: "0.5" });

const regionPriceInput = z.strictObject({
	region: regionPriceSchema.shape.region.openapi({ example: "eu" }),
	inputPerMillion: perMillionInput,
	outputPerMillion: perMillionInput,
	cachedInputPerMillion: perMillionInput.optional(),
	perRequest: perRequestInput.optional(),
});

export const pricingInputSchema = z.strictObject({
	inputPerMillion: perMillionInput,
	outputPerMillion: perMillionInput,
	cachedInputPerMillion: perMillionInput.optional(),
	perRequest: perRequestInput.optional(),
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

const TOKENS_PER_MILLION = 1_000_000;
const PRICE_DECIMALS = 20;
/** Longer than any price that can be filed; anything beyond loses precision. */
const EXACT_PRICE_LENGTH = 64;
const Price = Decimal.clone({ precision: EXACT_PRICE_LENGTH + 16 });

/**
 * Writes a stored price out in full. The column is text, and prices from before
 * today's input limits can be any length or have any exponent, which would take
 * megabytes to write out. A number has a limited size, so those go through one.
 */
function plainDecimal(price: string, scale = 1): string {
	const approximate = Number(price);
	const isExact =
		price.length <= EXACT_PRICE_LENGTH && Number.isFinite(approximate);
	return new Price(isExact ? price : Math.min(approximate, Number.MAX_VALUE))
		.times(scale)
		.toDecimalPlaces(PRICE_DECIMALS)
		.toFixed();
}

const perMillion = (price: string) => plainDecimal(price, TOKENS_PER_MILLION);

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
		perRequest: prices.requestPrice ? plainDecimal(prices.requestPrice) : null,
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
		description:
			"The listing it changes. Null for a landing fee, and for some filings replaced or withdrawn before this was recorded.",
	}),
	modelId: z.string().nullable().openapi({
		description:
			"The public model ID. Null for a landing fee that covers the whole provider.",
	}),
	status: z.enum(["pending", "approved", "rejected", "withdrawn"]).openapi({
		description:
			"`withdrawn`: your company took it back, replaced it or removed the model first.",
	}),
	filedBy: z.enum(["carrier", "llm_gateway"]).openapi({
		description: "`llm_gateway` is a landing fee that we set for you.",
	}),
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
		filedBy: "carrier",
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

/** The stored types of archived filings behind the public ones. */
export const ARCHIVED_FILING_TYPES = {
	new_model: "listing",
	prices: "price",
	model_details: "metadata",
} as const;

/** A filing that left its table: replaced, withdrawn, or of a deleted draft. */
export function publicArchivedFiling(
	row: typeof tables.providerApprovalHistory.$inferSelect,
): PublicFiling {
	const details = row.type === "metadata";
	const values = row.newValue;
	return {
		id: row.subjectId,
		type: details
			? "model_details"
			: row.type === "listing"
				? "new_model"
				: "prices",
		providerId: row.providerId ?? "",
		listingId: row.listingId,
		modelId: row.modelName,
		status: row.status as FilingOutcome,
		filedBy: "carrier",
		autoApproved: row.decisionMode === "automatic",
		pricing: details ? null : historyPricing(values),
		changes: details ? values : null,
		landingFee: null,
		trafficDiscount: null,
		note: row.requestNote,
		reviewNote: row.status === "withdrawn" ? null : row.note,
		createdAt: (row.requestedAt ?? row.createdAt).toISOString(),
		reviewedAt: row.decidedAt?.toISOString() ?? null,
	};
}

type HistoryValues = z.infer<typeof approvalHistoryItem>["newValue"];

function historyPricing(values: HistoryValues) {
	return typeof values?.inputPrice === "string" &&
		typeof values.outputPrice === "string"
		? publicPricing(values as Parameters<typeof publicPricing>[0])
		: null;
}

/** Recorded values with prices per million tokens and fees as numbers. */
function publicHistoryValues(values: HistoryValues): HistoryValues {
	if (!values) {
		return null;
	}
	const {
		inputPrice: _input,
		outputPrice: _output,
		cachedInputPrice: _cached,
		requestPrice: _request,
		regionPrices: _regions,
		landingFee,
		trafficDiscount,
		...rest
	} = values;
	const pricing = historyPricing(values);
	return {
		...(pricing ? { pricing } : {}),
		...(landingFee === undefined ? {} : { landingFee: Number(landingFee) }),
		...(trafficDiscount === undefined
			? {}
			: { trafficDiscount: Number(trafficDiscount) }),
		...rest,
	};
}

const recordedValues = approvalHistoryItem.shape.newValue;

export const publicApprovalSchema = approvalHistoryItem
	.pick({
		id: true,
		type: true,
		providerId: true,
		requestedAt: true,
	})
	.extend({
		status: approvalHistoryItem.shape.status.openapi({
			description: "`closed`: decided, but the outcome was not recorded.",
		}),
		modelId: z.string().nullable().openapi({
			description: "The public model ID, if it is about one model.",
		}),
		requestedBy: z.string().nullable().openapi({
			description:
				"The name of the member who asked, `LLM Gateway`, or `Carrier’s model endpoint` for prices synced from your `/v1/models`. Null if it was not recorded.",
		}),
		requestedApiKey: z.string().nullable().openapi({
			description:
				"The name of the API key it was asked with. Null for the console.",
		}),
		decidedAt: approvalHistoryItem.shape.decidedAt,
		decidedBy: z.string().nullable().openapi({
			description: "`LLM Gateway`, or the member who withdrew it.",
		}),
		decidedApiKey: z.string().nullable().openapi({
			description: "The name of the API key it was withdrawn with.",
		}),
		decisionMode: approvalHistoryItem.shape.decisionMode,
		oldValue: recordedValues.openapi({
			description:
				"The values before, as far as recorded. Prices are under `pricing`, in USD per 1 million tokens.",
		}),
		newValue: recordedValues.openapi({
			description: "The values asked for, in the same form.",
		}),
		requestNote: z.string().nullable().openapi({
			description: "Your message to our reviewers.",
		}),
		note: z.string().nullable().openapi({
			description: "Our note on the decision.",
		}),
	});

export function publicApproval(
	item: z.infer<typeof approvalHistoryItem>,
): z.infer<typeof publicApprovalSchema> {
	// Parsing drops every field that is not part of the public record.
	return publicApprovalSchema.parse({
		...item,
		modelId: item.modelName,
		oldValue: publicHistoryValues(item.oldValue),
		newValue: publicHistoryValues(item.newValue),
	});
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
		filedBy: filing.initiatedBy === "admin" ? "llm_gateway" : "carrier",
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
	.pick({
		id: true,
		providerId: true,
		externalId: true,
		apiFormat: true,
		decisions: true,
		displayName: true,
		description: true,
		quantization: true,
		family: true,
		contextSize: true,
		maxOutput: true,
		streaming: true,
		vision: true,
		audio: true,
		tools: true,
		supportedToolChoices: true,
		requiresBase64Images: true,
		jsonOutput: true,
		jsonOutputSchema: true,
		reasoning: true,
		reasoningMaxTokens: true,
		reasoningEfforts: true,
		webSearch: true,
		webSearchFormat: true,
		imageLimit: true,
		maxRpm: true,
		maxRpd: true,
		rateLimitScope: true,
		rateLimitMode: true,
		status: true,
		pausedAt: true,
		delistedAt: true,
		delistReason: true,
		relistRequestedAt: true,
		relistReviewedAt: true,
		relistReviewNote: true,
		createdAt: true,
		updatedAt: true,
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

export function publicModel(
	model: z.infer<typeof modelSchema>,
): z.infer<typeof publicModelSchema> {
	// Parsing drops every field that is not part of the public model.
	return publicModelSchema.parse({
		...model,
		modelId: model.modelName,
		pricing: model.currentPricing ? publicPricing(model.currentPricing) : null,
		pendingFiling: model.pendingFiling
			? publicPriceFiling(model.pendingFiling, model)
			: null,
		latestPreflight: model.latestVerification,
	});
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
		// Our note on a revocation is internal.
		reviewNote: claim.status === "revoked" ? null : claim.reviewNote,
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

/** Without the wire reference: it is free text from our admins. */
export const publicPayoutSchema = payoutStatementSchema.pick({
	id: true,
	providerId: true,
	providerName: true,
	periodStart: true,
	periodEnd: true,
	requestCount: true,
	grossAmount: true,
	gatewayFeeAmount: true,
	adjustmentAmount: true,
	adjustmentNote: true,
	payoutAmount: true,
	status: true,
	computedAt: true,
	approvedAt: true,
	paidAt: true,
});

export function publicPayout(
	statement: PayoutStatement,
): z.infer<typeof publicPayoutSchema> {
	return publicPayoutSchema.parse(statement);
}

const NAMES_CREDENTIAL =
	/api[\s_-]?key|credential|bearer|(invalid|expired) token|unauthori[sz]ed|authenticat/i;

/**
 * Error shapes without the text of an answer about a credential: providers
 * quote the key they refuse, and that key is ours or a customer's.
 */
export function publicIncidentErrors(
	report: z.infer<typeof incidentErrorTypesSchema>,
): z.infer<typeof incidentErrorTypesSchema> {
	return {
		...report,
		errors: report.errors.map((error) =>
			error.statusCode === 401 ||
			error.statusCode === 403 ||
			NAMES_CREDENTIAL.test(`${error.responseText} ${error.cause}`)
				? { ...error, responseText: null, cause: null }
				: error,
		),
	};
}
