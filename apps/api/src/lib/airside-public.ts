import { z } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";

import {
	approvalHistoryStatus,
	type approvalHistoryItem,
	type approvalHistoryType,
} from "@/lib/airside-approval-history.js";
import {
	effectiveClaimKind,
	serializeClaimProfile,
} from "@/lib/airside-profile.js";

import {
	PROVIDER_API_FORMATS,
	REASONING_EFFORTS,
	TOOL_CHOICE_MODES,
	WEB_SEARCH_FORMATS,
} from "@llmgateway/models";
import {
	AIRSIDE_BILLING_MODES,
	perMillionToPerToken,
} from "@llmgateway/shared/airside-billing";

import {
	type pricingSchema,
	priceValue,
	regionPriceSchema,
	uniqueRegions,
} from "./airside-filings.js";

import type {
	FilingOutcome,
	filingSchema,
	routingFilingSchema,
} from "./airside-filings.js";
import type { modelSchema } from "./airside-models.js";
import type { modelVerificationSchema } from "./model-verification.js";
import type { AirsideModelMetadataInput } from "@/lib/airside-metadata.js";
import type { PayoutStatement } from "@/lib/airside-payouts.js";
import type { CarrierProfile } from "@/lib/airside-profile.js";
import type { queryRoutingSettings } from "@/lib/airside-routing.js";
import type { tables } from "@llmgateway/db";

/**
 * Shapes of the public Airside API. None is derived from a console schema, and
 * every answer names its fields, so a console change cannot alter the public
 * contract. `v1-airside.contract.spec.ts` holds the result in a snapshot. They
 * carry no member ID or address, upstream credential or bank detail.
 *
 * One convention: money is a decimal string in USD (`…PerMillion`,
 * `perRequest`, `…Amount`), `modelId` is the public model ID, `window` counts
 * back from now, and what we do is by `llm_gateway`.
 */

type Side = "carrier" | "admin";

const publicSide = (side: Side) =>
	side === "admin" ? ("llm_gateway" as const) : side;

function pick<T extends object, K extends keyof T>(source: T, keys: K[]) {
	return Object.fromEntries(
		keys.filter((key) => key in source).map((key) => [key, source[key]]),
	) as Pick<T, K>;
}

const keysOf = <T extends object>(shape: T) =>
	Object.keys(shape) as (keyof T)[];

/** What a listing declares, and what a change to its details may hold. */
const modelDetails = {
	displayName: z.string().nullable(),
	description: z.string().nullable(),
	quantization: z
		.enum(["int4", "int8", "fp4", "fp6", "fp8", "fp16", "bf16", "fp32"])
		.nullable(),
	family: z.string().nullable(),
	contextSize: z.number().nullable(),
	maxOutput: z.number().nullable(),
	streaming: z.boolean(),
	vision: z.boolean(),
	audio: z.boolean(),
	tools: z.boolean(),
	supportedToolChoices: z.array(z.enum(TOOL_CHOICE_MODES)).nullable(),
	requiresBase64Images: z.boolean(),
	jsonOutput: z.boolean(),
	jsonOutputSchema: z.boolean(),
	reasoning: z.boolean(),
	reasoningMaxTokens: z.boolean(),
	reasoningEfforts: z.array(z.enum(REASONING_EFFORTS)).nullable(),
	webSearch: z.boolean(),
	webSearchFormat: z.enum(WEB_SEARCH_FORMATS).nullable(),
	maxRpm: z.number().nullable(),
	maxRpd: z.number().nullable(),
	rateLimitScope: z.enum(["global", "per_org"]),
	rateLimitMode: z.enum(["strict", "soft"]),
};
const MODEL_DETAILS = keysOf(modelDetails);
const modelChangesSchema = z.object(modelDetails).partial();

const publicChanges = (
	metadata: AirsideModelMetadataInput,
): z.infer<typeof modelChangesSchema> => pick(metadata, MODEL_DETAILS);

const checkStatus = z.enum([
	"queued",
	"running",
	"passed",
	"failed",
	"skipped",
]);

const NAMES_CREDENTIAL = new RegExp(
	[
		"api[\\s_-]?key|credential|bearer|unauthori[sz]ed|authenticat",
		"\\b(?:access|auth|secret|security|private)[\\s_-](?:key|token)\\b(?!\\s+exchange)",
		// Alone or "provided", so an unknown JSON key is not taken for ours.
		"\\b(?:invalid|incorrect|wrong|unknown|expired)\\s+(?:key|token)(?=\\s*(?:[.,;!)]|$)|\\s+(?:provided|supplied|given)\\b)",
		"\\b(?:invalid|incorrect|wrong|expired)\\s+(?:(?!json|object|schema)[\\w-]+\\s+)?(?:key|token)\\s*:",
	].join("|"),
	"i",
);
/**
 * Common key prefixes, JWTs, keys masked with stars, and long random text. Some
 * prefixes also start model names, so those need a random part behind them.
 */
const KEY_SHAPED = new RegExp(
	[
		"\\b(?:sk|pk|rk|gsk|nvapi)[-_](?=[\\w.…*-]*\\d)[\\w.…*-]{6,}",
		"\\b(?:key|xai|hf)[-_](?=[a-z]*[A-Z\\d])[A-Za-z0-9]{24,}",
		"\\bAIza[\\w-]{8,}",
		"\\beyJ[\\w-]{4,}(?:\\.[\\w-]+){1,2}",
		"[\\w-]{2,}\\*{3,}[\\w-]*|\\*{3,}[\\w-]{2,}",
		"\\b(?=[a-z\\d]*[A-Z])(?=[A-Z\\d]*[a-z])(?=[A-Za-z]*\\d)[A-Za-z0-9]{24,}\\b",
		"\\b[0-9a-f]{32,}\\b",
	].join("|"),
	"g",
);
const CREDENTIAL_REFUSED =
	"Your API refused our credential. Your own logs hold its answer.";

/** Outcomes are shorter; the patterns are slow on very long text. */
const MAX_OUTCOME_LENGTH = 1000;

/**
 * The outcome of one of our test requests may quote the provider's answer. The
 * request is ours, so it holds no customer content, but an answer about a
 * credential can quote that.
 */
function testOutcome<T extends string | null | undefined>(text: T): T | string {
	if (!text) {
		return text;
	}
	const outcome = text.slice(0, MAX_OUTCOME_LENGTH);
	return NAMES_CREDENTIAL.test(outcome)
		? CREDENTIAL_REFUSED
		: outcome.replace(KEY_SHAPED, "[hidden]");
}

export const publicPreflightSchema = z.object({
	id: z.string(),
	status: z.enum(["queued", "running", "passed", "failed"]),
	checks: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
			status: checkStatus,
			feedback: z.string().optional(),
			warning: z.string().optional().openapi({
				description: "Set when it passed only after a retry.",
			}),
			optionalWarnings: z.array(z.string()).optional().openapi({
				description: "Optional parts it missed. They do not fail the check.",
			}),
			probes: z
				.array(
					z.object({
						label: z.string(),
						status: z.enum(["passed", "failed"]),
						feedback: z.string().optional(),
						inconclusive: z.boolean().optional(),
					}),
				)
				.optional()
				.openapi({ description: "The single requests, if it sent several." }),
		}),
	),
	summary: z.string().nullable(),
	demotedCapabilities: z.array(z.string()).nullable().openapi({
		description: "Capabilities we turned off on the model because they failed.",
	}),
	createdAt: z.string(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
});

export function publicPreflight(
	run: z.infer<typeof modelVerificationSchema>,
): z.infer<typeof publicPreflightSchema> {
	return {
		id: run.id,
		status: run.status,
		checks: run.checks.map((check) => ({
			...pick(check, ["id", "label", "status"]),
			...(check.optionalWarnings
				? { optionalWarnings: check.optionalWarnings.map(testOutcome) }
				: {}),
			...("feedback" in check ? { feedback: testOutcome(check.feedback) } : {}),
			...("warning" in check ? { warning: testOutcome(check.warning) } : {}),
			...(check.probes
				? {
						probes: check.probes.map((probe) => ({
							...pick(probe, ["label", "status", "inconclusive"]),
							...("feedback" in probe
								? { feedback: testOutcome(probe.feedback) }
								: {}),
						})),
					}
				: {}),
		})),
		summary: testOutcome(run.summary),
		demotedCapabilities: run.demotedCapabilities,
		createdAt: run.createdAt,
		startedAt: run.startedAt,
		completedAt: run.completedAt,
	};
}

/** A run of a listing's history also says who started it. */
export const publicPreflightRunSchema = publicPreflightSchema.extend({
	startedBy: z.enum(["carrier", "llm_gateway"]),
});

export const publicPreflightRun = (
	run: z.infer<typeof modelVerificationSchema>,
	startedBy: Side,
): z.infer<typeof publicPreflightRunSchema> => ({
	...publicPreflight(run),
	startedBy: publicSide(startedBy),
});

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
/** Longer than any price that can be filed; anything beyond loses precision. */
const EXACT_PRICE_LENGTH = 64;
/** As many as a filed price can have: its own digits and a two digit exponent. */
const PRICE_DECIMALS = EXACT_PRICE_LENGTH + 99;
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
	statusReason: z
		.enum(["review_required", "automatic_approval", "reviewed", "withdrawn"])
		.openapi({
			description:
				"Why it has this status. `review_required`: it waits for our approval. `automatic_approval`: it applied at once, as agreed with your provider or because it needs no approval. `reviewed`: we decided it.",
		}),
	pricing: pricingOutputSchema.nullable().openapi({
		description: "Set on `new_model` and `prices`.",
	}),
	changes: modelChangesSchema.nullable().openapi({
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

/** The status of a filing with its reason. */
export function filingStatus(
	status: FilingOutcome,
	automatic: boolean,
): Pick<PublicFiling, "status" | "statusReason"> {
	if (status === "pending") {
		return { status, statusReason: "review_required" };
	}
	if (status === "withdrawn") {
		return { status, statusReason: "withdrawn" };
	}
	return {
		status,
		statusReason: automatic ? "automatic_approval" : "reviewed",
	};
}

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
		...filingStatus(filing.status, filing.autoApproved),
		filedBy: "carrier",
		pricing: details ? null : publicPricing(filing),
		changes: details && filing.metadata ? publicChanges(filing.metadata) : null,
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
		...filingStatus(
			row.status as FilingOutcome,
			row.decisionMode === "automatic",
		),
		filedBy: "carrier",
		pricing: details ? null : historyPricing(values),
		changes: details && values ? publicChanges(values) : null,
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

/** Recorded fields beside the model's details, under their public names. */
const RECORDED_FIELDS: Record<string, string> = {
	status: "status",
	registration: "registration",
	name: "name",
	logo: "logo",
	icon: "icon",
	certificate: "certificate",
	reportType: "reportType",
	expiresAt: "expiresAt",
	key: "key",
	description: "description",
	billingMode: "billingMode",
	automaticFareApproval: "autoApprovesPrices",
	automaticApiFareApproval: "autoApprovesApiPrices",
	endpoint: "baseUrl",
	website: "website",
	maxChatInputImages: "maxChatInputImages",
	clearsOverride: "clearsOverride",
};
const NO_NAME = "Company member";

/** An account may carry its e-mail address as the name. */
const personName = (name: string) => (name.includes("@") ? NO_NAME : name);

/** Recorded values, prices per million tokens and fees as numbers. */
function publicHistoryValues(values: HistoryValues): HistoryValues {
	if (!values) {
		return null;
	}
	const pricing = historyPricing(values);
	const { landingFee, trafficDiscount, owners } = values;
	return {
		...(pricing ? { pricing } : {}),
		...(landingFee === undefined ? {} : { landingFee: Number(landingFee) }),
		...(trafficDiscount === undefined
			? {}
			: { trafficDiscount: Number(trafficDiscount) }),
		...(Array.isArray(owners)
			? { owners: owners.map((owner) => personName(String(owner))) }
			: {}),
		...pick(values, MODEL_DETAILS),
		...Object.fromEntries(
			Object.entries(RECORDED_FIELDS)
				.filter(([field]) => field in values)
				.map(([field, name]) => [name, values[field]]),
		),
	};
}

/** The public name of every stored type; the filing types match `/filings`. */
const APPROVAL_TYPES = {
	claim: "claim",
	claim_revocation: "claim_revocation",
	listing: "new_model",
	price: "prices",
	metadata: "model_details",
	landing_fee: "landing_fee",
	branding: "branding",
	delisting: "delisting",
	relisting: "relisting",
	certification: "certification",
	provider_key: "provider_key",
	carrier_settings: "provider_settings",
	company_settings: "company_settings",
	ownership: "ownership",
	audit_report: "audit_report",
} as const satisfies Record<z.infer<typeof approvalHistoryType>, string>;

type StoredApprovalType = keyof typeof APPROVAL_TYPES;
type PublicApprovalType = (typeof APPROVAL_TYPES)[StoredApprovalType];

export const publicApprovalTypeSchema = z.enum(
	Object.values(APPROVAL_TYPES) as [
		PublicApprovalType,
		...PublicApprovalType[],
	],
);

export const storedApprovalType = (type: PublicApprovalType) =>
	keysOf(APPROVAL_TYPES).find((stored) => APPROVAL_TYPES[stored] === type);

const recordedValues = z.record(z.string(), z.unknown()).nullable();

export const publicApprovalSchema = z.object({
	id: z.string().openapi({ description: "ID of this record." }),
	filingId: z.string().nullable().openapi({
		description:
			"The `id` of the filing in `/filings`. Null for a record that is not a model, price or landing fee filing.",
	}),
	type: publicApprovalTypeSchema,
	status: approvalHistoryStatus.openapi({
		description:
			"`uploaded`: an audit report was received. `superseded`: a new certificate replaced this one. `closed`: decided, but the outcome was not recorded.",
	}),
	providerId: z.string().nullable(),
	modelId: z.string().nullable().openapi({
		description: "The public model ID, if it is about one model.",
	}),
	requestedAt: z.string().nullable(),
	requestedBy: z.string().nullable().openapi({
		description:
			"The name of the member who asked, `LLM Gateway`, or `Carrier’s model endpoint` for prices synced from your `/v1/models`. Null if it was not recorded.",
	}),
	requestedApiKey: z.string().nullable().openapi({
		description:
			"The name of the API key it was asked with. Null for the console.",
	}),
	decidedAt: z.string().nullable(),
	decidedBy: z.string().nullable().openapi({
		description: "`LLM Gateway`, or the member who withdrew it.",
	}),
	decidedApiKey: z.string().nullable().openapi({
		description: "The name of the API key it was withdrawn with.",
	}),
	decisionMode: z.enum(["manual", "automatic", "withdrawn"]).nullable(),
	oldValue: recordedValues.openapi({
		description:
			"The values before, as far as recorded. Prices are under `pricing`, in USD per 1 million tokens.",
	}),
	newValue: recordedValues.openapi({
		description: "The values asked for, in the same form.",
	}),
	note: z.string().nullable().openapi({
		description: "Your message to our reviewers.",
	}),
	reviewNote: z.string().nullable().openapi({
		description: "Our note on the decision.",
	}),
});

export function publicApproval(
	item: z.infer<typeof approvalHistoryItem>,
): z.infer<typeof publicApprovalSchema> {
	return {
		id: item.id,
		filingId: /^(?:price|fare):(.+)$/.exec(item.id)?.[1] ?? null,
		type: Object.hasOwn(APPROVAL_TYPES, item.type)
			? APPROVAL_TYPES[item.type]
			: (item.type as PublicApprovalType),
		status: item.status,
		providerId: item.providerId,
		modelId: item.modelName,
		requestedAt: item.requestedAt,
		requestedBy: item.requestedBy && personName(item.requestedBy),
		requestedApiKey: item.requestedApiKey,
		decidedAt: item.decidedAt,
		decidedBy: item.decidedBy && personName(item.decidedBy),
		decidedApiKey: item.decidedApiKey,
		decisionMode: item.decisionMode,
		oldValue: publicHistoryValues(item.oldValue),
		newValue: publicHistoryValues(item.newValue),
		note: item.requestNote,
		reviewNote: item.note,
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
		...filingStatus(filing.status, filing.autoApproved),
		filedBy: publicSide(filing.initiatedBy),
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

const modelState = {
	providerId: z.string(),
	externalId: z.string().openapi({
		description: "The model ID we send to your API.",
	}),
	apiFormat: z.enum(PROVIDER_API_FORMATS),
	decisions: z.boolean(),
	...modelDetails,
	status: z.enum(["draft", "active", "rejected", "delisted"]),
	pausedAt: z.string().nullable().openapi({
		description: "Set while an active listing is paused.",
	}),
	delistedAt: z.string().nullable(),
	relistRequestedAt: z.string().nullable(),
	relistReviewedAt: z.string().nullable(),
	relistReviewNote: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
};
const MODEL_STATE = keysOf(modelState);

export const publicModelSchema = z.object({
	id: z.string().openapi({ description: "ID of the listing." }),
	modelId: z.string().openapi({
		description: "The public model ID developers send.",
	}),
	...modelState,
	delistReason: z
		.enum(["removed", "claim_revoked", "llm_gateway"])
		.nullable()
		.openapi({
			description: "`removed` is by your company, `llm_gateway` by us.",
		}),
	imageLimit: z.object({
		inForce: z.number().nullable().openapi({
			description: "Images one request may carry now.",
		}),
		source: z.enum(["catalogue", "llm_gateway", "carrier"]).nullable(),
		carrier: z.number().nullable().openapi({
			description: "Your own limit that last passed its test.",
		}),
		test: z
			.object({
				value: z.number(),
				status: z.enum(["pending", "verified", "failed"]),
				error: z.string().nullable(),
				completedAt: z.string().nullable(),
			})
			.nullable(),
	}),
	pricing: pricingOutputSchema.nullable().openapi({
		description: "The live prices. Null until the first filing is approved.",
	}),
	pendingFiling: publicFilingSchema.nullable(),
	latestPreflight: publicPreflightSchema.nullable(),
});

export function publicModel(
	model: z.infer<typeof modelSchema>,
): z.infer<typeof publicModelSchema> {
	const { imageLimit, delistReason, latestVerification } = model;
	return {
		id: model.id,
		modelId: model.modelName,
		...pick(model, MODEL_STATE),
		delistReason: delistReason === "admin" ? "llm_gateway" : delistReason,
		imageLimit: {
			inForce: imageLimit.inForce,
			source: imageLimit.source === "admin" ? "llm_gateway" : imageLimit.source,
			carrier: imageLimit.carrier,
			test: imageLimit.test && {
				...pick(imageLimit.test, ["value", "status", "completedAt"]),
				error: testOutcome(imageLimit.test.error),
			},
		},
		pricing: model.currentPricing ? publicPricing(model.currentPricing) : null,
		pendingFiling: model.pendingFiling
			? publicPriceFiling(model.pendingFiling, model)
			: null,
		latestPreflight: latestVerification && publicPreflight(latestVerification),
	};
}

const profileFields = {
	website: z.string().nullable(),
	privacyPolicyUrl: z.string().nullable(),
	termsUrl: z.string().nullable(),
	statusPageUrl: z.string().nullable(),
	legalEntity: z.string().nullable(),
	headquarters: z.string().nullable(),
	apiTraining: z.boolean().nullable(),
	promptLogging: z.boolean().nullable(),
	retentionPeriod: z.string().nullable(),
	gdpr: z.boolean().nullable(),
	soc2: z.union([z.literal(0), z.literal(1), z.literal(2)]).nullable(),
	iso27001: z.boolean().nullable(),
	hipaa: z.boolean().nullable(),
} satisfies Record<keyof CarrierProfile, z.ZodType>;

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
			"Whether price and landing fee changes filed in the console apply without review. Agreed with LLM Gateway.",
	}),
	autoApprovesApiPrices: z.boolean().openapi({
		description:
			"Whether they also apply without review when filed through this API. Agreed with LLM Gateway.",
	}),
	profile: z.object(profileFields),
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
		autoApprovesApiPrices: claim.autoApproveFares && claim.autoApproveApiFares,
		profile: pick(profile, keysOf(profileFields)),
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

const payoutFields = {
	id: z.string(),
	providerId: z.string(),
	providerName: z.string(),
	periodStart: z.string(),
	periodEnd: z.string(),
	requestCount: z.number(),
	grossAmount: z.string(),
	gatewayFeeAmount: z.string(),
	adjustmentAmount: z.string(),
	adjustmentNote: z.string().nullable(),
	payoutAmount: z.string(),
	status: z.enum(["draft", "approved", "paid"]),
	computedAt: z.string(),
	approvedAt: z.string().nullable(),
	paidAt: z.string().nullable(),
};

/** Without the wire reference: it is free text from our admins. */
export const publicPayoutSchema = z.object(payoutFields);

export const publicPayout = (
	statement: PayoutStatement,
): z.infer<typeof publicPayoutSchema> => pick(statement, keysOf(payoutFields));
