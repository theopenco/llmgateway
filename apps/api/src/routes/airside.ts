import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	approvalHistoryPage,
	approvalHistoryQuery,
	listAirsideApprovalHistory,
} from "@/lib/airside-approval-history.js";
import {
	archivePriceFiling,
	finishApproval,
	priceSnapshot,
	relistHistory,
	preserveListingHistory,
	archiveListingFilings,
	recordBrandingRequest,
	recordRelistRequest,
	syncInitialFilingMetadata,
	settleApprovalHistory,
} from "@/lib/airside-approval-records.js";
import {
	assertNoAuditedCertifications,
	AUDIT_REPORT_METADATA,
	AUDIT_REPORT_TOO_LARGE,
	auditReportKindSchema,
	type AuditReportMetadata,
	auditReportResponse,
	auditReportSchema,
	auditReportUploadsSchema,
	MAX_PROFILE_BODY_BYTES,
	missingAuditReports,
	readAuditReports,
	serializeAuditReport,
	syncAuditReports,
} from "@/lib/airside-audit-reports.js";
import {
	airsideBillingDetailsSchema,
	BILLING_DETAILS_OWNERS_ONLY,
	saveBillingDetails,
	serializeBillingDetails,
} from "@/lib/airside-billing-details.js";
import {
	ICON_MAX_BYTES,
	imageDataUrl,
	LOGO_MAX_BYTES,
} from "@/lib/airside-branding.js";
import {
	assertProviderKeyIsSeparate,
	discardPendingProviderKey,
	fileProviderKey,
	smokeTestListing,
	fileVerifiedProviderKey,
} from "@/lib/airside-carrier-keys.js";
import {
	assertListingContextSize,
	assertListingMaxOutput,
} from "@/lib/airside-context-size.js";
import {
	assertDecisionMetadataEdit,
	assertDecisionPricing,
	assertDecisionProvider,
	assertListingKind,
	DECISION_LISTING_CHAT_FIELDS,
} from "@/lib/airside-decisions.js";
import { delistAirsideListing } from "@/lib/airside-delist.js";
import { domainPublishesToken } from "@/lib/airside-dns.js";
import {
	claimableProvidersForDomains,
	emailRegistrableDomain,
	isFreemailDomain,
	parseRegistrableDomain,
	registrableDomain,
	WEBSITE_VERIFICATION_TXT_NAME,
	websiteVerificationRecord,
} from "@/lib/airside-domains.js";
import {
	applyRoutingFiling,
	carrierAutoApprovesFares,
	lockAirsideFares,
} from "@/lib/airside-fares.js";
import {
	assertNoCatalogueImageLimit,
	carrierImageLimitValue,
	imageLimitSchema,
	serializeImageLimit,
	setCarrierImageLimit,
} from "@/lib/airside-image-limit.js";
import {
	airsideModelMetadataSchema,
	type AirsideModelMetadataInput,
	diffMetadataChanges,
	pickMetadataChanges,
	quantizationValue,
	REASONING_EFFORT_VALUES,
	supportedToolChoicesValue,
	webSearchFormatValue,
	currentMetadataFor,
	listingMetadataSnapshot,
} from "@/lib/airside-metadata.js";
import {
	carrierNames,
	payoutStatementSchema,
	serializePayoutStatement,
} from "@/lib/airside-payouts.js";
import {
	assertNoRequiredCleared,
	effectiveClaimKind,
	assertEditableProfile,
	assertRequiredProfile,
	carrierProfileInputSchema,
	carrierProfilePatchSchema,
	carrierProfileRegistrationSchema,
	carrierProfileSchema,
	catalogueProfileColumns,
	effectiveCarrierProfile,
	profileColumns,
	profileDefaults,
	profileDefaultsSchema,
	serializeClaimProfile,
	staticCarrierProfile,
} from "@/lib/airside-profile.js";
import { lockRelistableListing } from "@/lib/airside-relist.js";
import {
	isConfirmedByPasswordReset,
	isEmailConfirmed,
} from "@/lib/email-confirmed.js";
import {
	incidentErrorTypesSchema,
	incidentsResponseSchema,
	incidentsWindowSchema,
	mappingErrorShapesSchema,
	notRetriedClause,
	incidentErrorsClause,
	byokClauseFor,
	INCIDENT_ERRORS_LOG_LIMIT,
	queryIncidentErrorTypes,
	queryIncidentMappings,
	queryMappingErrorShapes,
	resolveMappingErrorWindow,
} from "@/lib/mapping-error-shapes.js";
import {
	buildVerificationTarget,
	declaresPromptCaching,
	listingDeclaresPromptCaching,
	enqueueModelVerification,
	modelVerificationSchema,
	pendingFiledCapabilities,
	pickCapabilities,
	resolveVerificationCredential,
	serializeVerification,
	serializeVerificationHistoryEntry,
	verificationActors,
	verificationHistoryEntrySchema,
	verificationTargetCovers,
	verificationTargetsMatch,
	type CapabilityOverrides,
	type ModelVerificationRow,
	assertVerificationCredentialCurrent,
} from "@/lib/model-verification.js";
import { isAdminAllowlistedEmail } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";
import {
	notifyAirsideCrewInvite,
	notifyAirsideFiling,
} from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import {
	hasMessageContentVerification,
	hasPostQuantumTlsVerification,
	DAILY_MODEL_VERIFICATION_PREFIX,
	autoApprovedFilingFields,
	isFullVerification,
	materializeAirsideModel,
	requiresInlineImages,
	setAirsideModelServing,
	staticCatalogueHasActiveMapping,
	syncAirsideModelMetadata,
	updateAirsideMappingPrices,
} from "@llmgateway/actions";
import {
	AIRSIDE_BASELINE_MARGIN,
	AIRSIDE_DISCOUNT_MAX,
	AIRSIDE_MARGIN_MAX,
	AIRSIDE_MARGIN_MIN,
	airsideCarrierTrafficByModel,
	and,
	catalogueMetadataFromMapping,
	cdb,
	computeAirsideAdjustment,
	db,
	desc,
	drizzleCache,
	eq,
	getTableName,
	gte,
	inArray,
	isNull,
	REMOVED_PROVIDER_KEY_STATUSES,
	sql,
	tables,
	or,
} from "@llmgateway/db";
import {
	getReferenceContextSize,
	listingModelIdProblem,
	models as catalogueModels,
	PROVIDER_API_FORMATS,
	providers as catalogueProviders,
} from "@llmgateway/models";
import {
	buildCsv,
	PROVIDER_BASE_URL_ENDPOINT_PATH_MESSAGE,
	providerBaseUrlHasEndpointPath,
} from "@llmgateway/shared";
import { AIRSIDE_BILLING_MODES } from "@llmgateway/shared/airside-billing";
import { airsideBillingDetailsInputSchema } from "@llmgateway/shared/airside-billing-details";

import { assertProviderBaseUrlAllowed } from "./keys-provider.js";
import { getStripe } from "./payments.js";

import type { ServerTypes } from "@/vars.js";
import type {
	ProviderModelVerificationTarget,
	SQLWrapper,
} from "@llmgateway/db";
import type { ProviderModelMapping } from "@llmgateway/models";

/**
 * Airside — the self-serve provider portal. Provider companies ("carriers")
 * claim catalogue providers by verified email domain, list models whose
 * pricing only changes through admin-approved filings, watch usage of their
 * providers, and tune the routing knobs (traffic discount + accepted gateway
 * margin) that feed the routing election.
 */

export const airside = new OpenAPIHono<ServerTypes>();

// Listing-fee gate: only enforced when the Stripe price is configured, so
// self-hosted installs without billing keep a working portal.
export function airsideListingFeeRequired(): boolean {
	return Boolean(process.env.AIRSIDE_LISTING_PRICE_ID);
}

// The advertised fee comes straight from the configured Stripe price, so the
// portal can never display a number Stripe would not actually charge.
async function getListingFeeAmount(): Promise<number | null> {
	const priceId = process.env.AIRSIDE_LISTING_PRICE_ID;
	if (!priceId) {
		return null;
	}
	try {
		const price = await getStripe().prices.retrieve(priceId);
		return price.unit_amount !== null ? price.unit_amount / 100 : null;
	} catch {
		// An unconfigured or unreachable Stripe degrades to "amount unknown"
		// instead of breaking onboarding — checkout still enforces the price.
		return null;
	}
}

// Crew size cap: the owner plus invited teammates, pending invites included.
export const AIRSIDE_CREW_MAX = 10;
const INVITE_EMAIL_TIMEOUT_MS = 10_000;

// Plain decimal or scientific notation only — Number("") and Number("0x1F")
// would otherwise slip through as 0 / 31.
const PRICE_PATTERN = /^\d+(\.\d+)?([eE][+-]?\d{1,2})?$/;
const PRICE_MAX_LENGTH = 40;

const priceValue = z
	.string()
	.max(PRICE_MAX_LENGTH, `Price must be at most ${PRICE_MAX_LENGTH} characters`)
	.regex(
		PRICE_PATTERN,
		"Price must be a non-negative decimal number string with an exponent of at most two digits",
	);

const reasoningEffortsValue = z.array(z.enum(REASONING_EFFORT_VALUES)).max(7);
const providerApiFormatValue = z.enum(PROVIDER_API_FORMATS);

const pendingBrandingSchema = z.object({
	name: z.string().optional(),
	logoUrl: z.string().nullable().optional(),
	iconUrl: z.string().nullable().optional(),
});

// Region ids surface after ":" in "provider/model:region" requests and in the
// mapping's region column — lowercase slugs only, none of the parser's
// separators.
const REGION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AIRSIDE_REGION_PRICES_MAX = 10;

const regionPriceSchema = z.object({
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

const regionPricesValue = z
	.array(regionPriceSchema)
	.max(AIRSIDE_REGION_PRICES_MAX)
	.refine(
		(entries) => new Set(entries.map((e) => e.region)).size === entries.length,
		{ message: "Region ids must be unique" },
	);

const pricingSchema = z.object({
	inputPrice: priceValue,
	outputPrice: priceValue,
	cachedInputPrice: priceValue.optional(),
	requestPrice: priceValue.optional(),
	// Per-region overrides. Each filing's set fully replaces the listing's
	// regional pricing; omitted/empty keeps default-region pricing only.
	regionPrices: regionPricesValue.optional(),
});

const verificationMappingSchema = z.object({
	providerCompanyId: z.string(),
	providerId: z.string(),
	modelName: z.string().min(1).max(200),
	externalId: z.string().min(1).max(200).optional(),
	apiFormat: providerApiFormatValue.optional(),
	// Serves typed decisions on the carrier's `POST /v1/decisions` instead
	// of chat. Fixed once listed.
	decisions: z.boolean().optional(),
	streaming: z.boolean().optional(),
	vision: z.boolean().optional(),
	audio: z.boolean().optional(),
	tools: z.boolean().optional(),
	supportedToolChoices: supportedToolChoicesValue.nullish(),
	requiresBase64Images: z.boolean().optional(),
	jsonOutput: z.boolean().optional(),
	jsonOutputSchema: z.boolean().optional(),
	reasoning: z.boolean().optional(),
	reasoningMaxTokens: z.boolean().optional(),
	reasoningEfforts: reasoningEffortsValue.nullish(),
	webSearch: z.boolean().optional(),
	webSearchFormat: webSearchFormatValue.nullish(),
	contextSize: z.number().int().positive().nullish(),
	maxOutput: z.number().int().positive().nullish(),
	// Set when the listing declares a cached input price.
	promptCaching: z.boolean().optional(),
});

/** The capability subset a carrier can preflight before saving an edit. */
const proposedCapabilitiesSchema = z.object({
	streaming: z.boolean().optional(),
	vision: z.boolean().optional(),
	audio: z.boolean().optional(),
	tools: z.boolean().optional(),
	supportedToolChoices: supportedToolChoicesValue.nullish(),
	requiresBase64Images: z.boolean().optional(),
	jsonOutput: z.boolean().optional(),
	jsonOutputSchema: z.boolean().optional(),
	reasoning: z.boolean().optional(),
	reasoningMaxTokens: z.boolean().optional(),
	reasoningEfforts: reasoningEffortsValue.nullish(),
	webSearch: z.boolean().optional(),
	webSearchFormat: webSearchFormatValue.nullish(),
	contextSize: z.number().int().positive().nullish(),
	maxOutput: z.number().int().positive().nullish(),
});

const queueVerificationSchema = verificationMappingSchema
	.extend({
		providerApiKey: z.string().trim().min(1).max(20_000).optional(),
		pricing: pricingSchema,
	})
	.strict();

const carrierKeySchema = z.object({
	masked: z.string(),
	submittedAt: z.string(),
});

const claimSchema = z.object({
	id: z.string(),
	providerCompanyId: z.string(),
	providerId: z.string(),
	providerName: z.string(),
	kind: z.enum(["catalogue", "custom"]),
	matchedDomain: z.string(),
	// Custom carriers only: the registered OpenAI-compatible endpoint.
	customBaseUrl: z.string().nullable(),
	status: z.enum(["pending", "active", "rejected", "revoked"]),
	// Set when we rejected the claim — shown to the company.
	reviewNote: z.string().nullable(),
	logoUrl: z.string().nullable(),
	iconUrl: z.string().nullable(),
	// Branding edits on an active claim awaiting admin approval.
	pendingBranding: pendingBrandingSchema.nullable(),
	// Set by admins; read-only for the carrier.
	billingMode: z.enum(AIRSIDE_BILLING_MODES),
	// Set by admins: price updates and fare changes apply without review, and
	// prices published on the carrier's /v1/models are picked up hourly.
	autoApproveFares: z.boolean(),
	// Whether we hold a platform credential for this carrier. Without one the
	// gateway has nothing to authenticate with, so an approved listing still
	// serves no traffic — the portal says so instead of looking healthy.
	hasManagedCredential: z.boolean(),

	// Custom carriers only: the provider key we serve traffic with, and a
	// replacement awaiting admin approval. Resolved on the companies listing.
	providerKey: carrierKeySchema.nullable(),
	pendingProviderKey: carrierKeySchema.nullable(),
	// Self-declared public profile; catalogue claims fall back to the static
	// catalogue values for anything they have not set.
	profile: carrierProfileSchema,
	// Required profile fields still unset (website, privacyPolicyUrl, termsUrl).
	profileMissing: z.array(z.string()),
	profileRecommendedMissing: z.array(z.string()),
	profileUpdatedAt: z.string().nullable(),
	// The auditor's documents behind the stated certifications.
	auditReports: z.array(auditReportSchema),
	// Documents missing behind the ones the carrier states itself.
	auditReportsMissing: z.array(auditReportKindSchema),
	createdAt: z.string(),
});

const companySchema = z.object({
	id: z.string(),
	name: z.string(),
	website: z.string().nullable(),
	// Domains the company proved over DNS.
	verifiedDomains: z.array(z.string()),
	role: z.enum(["owner", "member"]),
	paymentStatus: z.enum(["unpaid", "paid"]),
	// Whether this deployment enforces the listing fee at all.
	paymentRequired: z.boolean(),
	// The fee in USD, read from the Stripe price. Null when no fee is
	// configured, when it is already settled, or when Stripe is unreachable.
	listingFeeAmount: z.number().nullable(),
	// True when the fee was waived with an invite code rather than paid.
	listingInviteCodeUsed: z.boolean(),
	// When the Airside Terms of Use and Privacy Notice were accepted.
	termsAcceptedAt: z.string().nullable(),
	// All a member learns about the billing details; owners read them on their
	// own endpoint.
	billingDetailsOnFile: z.boolean(),
	createdAt: z.string(),
	claims: z.array(claimSchema),
});

const crewMemberSchema = z.object({
	id: z.string(),
	role: z.enum(["owner", "member"]),
	email: z.string(),
	name: z.string().nullable(),
	createdAt: z.string(),
});

const crewInviteSchema = z.object({
	id: z.string(),
	email: z.string(),
	createdAt: z.string(),
});

const filingSchema = z.object({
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

const modelSchema = z.object({
	quantization: quantizationValue.nullable(),
	id: z.string(),
	providerCompanyId: z.string(),
	providerId: z.string(),
	modelName: z.string(),
	// The id sent to the provider's API; fixed at registration or import.
	externalId: z.string(),
	apiFormat: providerApiFormatValue,
	// A decision model, served on `/v1/decisions`; fixed at registration.
	decisions: z.boolean(),
	displayName: z.string().nullable(),
	description: z.string().nullable(),
	family: z.string().nullable(),
	contextSize: z.number().nullable(),
	maxOutput: z.number().nullable(),
	streaming: z.boolean(),
	vision: z.boolean(),
	audio: z.boolean(),
	tools: z.boolean(),
	// Accepted tool_choice modes; null = all of them.
	supportedToolChoices: supportedToolChoicesValue.nullable(),
	// Images go upstream as data URLs; the gateway inlines image URLs.
	requiresBase64Images: z.boolean(),
	jsonOutput: z.boolean(),
	jsonOutputSchema: z.boolean(),
	reasoning: z.boolean(),
	reasoningMaxTokens: z.boolean(),
	// Supported unified reasoning_effort tiers; null = unsupported.
	reasoningEfforts: z.array(z.enum(REASONING_EFFORT_VALUES)).nullable(),
	webSearch: z.boolean(),
	webSearchFormat: webSearchFormatValue.nullable(),
	// Carrier-managed request caps; admin rate limits take precedence.
	maxRpm: z.number().nullable(),
	maxRpd: z.number().nullable(),
	// "global" = one counter across all organizations, "per_org" = one each.
	rateLimitScope: z.enum(["global", "per_org"]),
	// "soft" lets a session already pinned to this listing keep it past the cap.
	rateLimitMode: z.enum(["strict", "soft"]),
	status: z.enum(["draft", "active", "rejected", "delisted"]),
	// Set while an active listing is paused by the carrier.
	pausedAt: z.string().nullable(),
	delistedAt: z.string().nullable(),
	delistReason: z.enum(["removed", "claim_revoked", "admin"]).nullable(),
	// Set while a relist request awaits LLM Gateway review.
	relistRequestedAt: z.string().nullable(),
	// The last rejected relist request's review.
	relistReviewedAt: z.string().nullable(),
	relistReviewNote: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
	currentPricing: filingSchema.nullable(),
	pendingFiling: filingSchema.nullable(),
	latestVerification: modelVerificationSchema.nullable(),
	// Images one chat request may carry.
	imageLimit: imageLimitSchema,
	inferenceProof: z
		.object({
			status: z.enum(tables.INFERENCE_PROOF_STATUSES),
			checkpoint: z.string(),
			commitment: z.string(),
			probeCount: z.number(),
			createdAt: z.string(),
			proofLatencyMs: z.number().nullable(),
			passed: z.number(),
			total: z.number(),
		})
		.nullable(),
});

const routingFilingSchema = z.object({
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

const routingSettingsSchema = z.object({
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

type RoutingFilingRow = typeof tables.providerRoutingFiling.$inferSelect;

function serializeRoutingFiling(row: RoutingFilingRow) {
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

type ProviderClaimRow = typeof tables.providerClaim.$inferSelect;
type PriceFilingRow = typeof tables.providerPriceFiling.$inferSelect;
type DraftModelRow = typeof tables.providerDraftModel.$inferSelect;

type CarrierKeySummary = z.infer<typeof carrierKeySchema>;

function serializeClaim(
	row: ProviderClaimRow & { auditReports: AuditReportMetadata[] },
	providerNames: Map<string, string>,
	credentialedProviders?: Set<string>,
	carrierKeys?: Map<string, CarrierKeySummary>,
) {
	return {
		id: row.id,
		providerCompanyId: row.providerCompanyId,
		providerId: row.providerId,
		providerName:
			row.customName ?? providerNames.get(row.providerId) ?? row.providerId,
		kind: effectiveClaimKind(row),
		matchedDomain: row.matchedDomain,
		customBaseUrl: row.customBaseUrl,
		status: row.status,
		reviewNote: row.status === "revoked" ? null : row.reviewNote,
		logoUrl: row.logoUrl,
		iconUrl: row.iconUrl,
		pendingBranding: row.pendingBranding ?? null,
		billingMode: row.billingMode,
		autoApproveFares: row.autoApproveFares,
		// Unknown on the single-claim responses (nothing renders the warning
		// off those); the companies listing the portal polls resolves it.
		hasManagedCredential: credentialedProviders?.has(row.providerId) ?? true,

		providerKey: row.providerKeyId
			? (carrierKeys?.get(row.providerKeyId) ?? null)
			: null,
		pendingProviderKey: row.pendingProviderKeyId
			? (carrierKeys?.get(row.pendingProviderKeyId) ?? null)
			: null,
		...serializeClaimProfile(row),
		auditReports: row.auditReports.map(serializeAuditReport),
		auditReportsMissing: missingAuditReports(row, row.auditReports),
		createdAt: row.createdAt.toISOString(),
	};
}

/** Masked summaries of the provider keys the given claims point at. */
async function carrierKeySummaries(
	claims: ProviderClaimRow[],
): Promise<Map<string, CarrierKeySummary>> {
	const ids = claims.flatMap((claim) =>
		[claim.providerKeyId, claim.pendingProviderKeyId].filter(
			(id): id is string => id !== null,
		),
	);
	if (ids.length === 0) {
		return new Map();
	}
	const keys = await db.query.providerKey.findMany({
		where: {
			id: { in: ids },
			status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
		},
		columns: { id: true, tokenMasked: true, createdAt: true },
	});
	return new Map(
		keys.map((key) => [
			key.id,
			{
				masked: key.tokenMasked ?? "",
				submittedAt: key.createdAt.toISOString(),
			},
		]),
	);
}

/**
 * Providers we hold a live platform credential for, out of the given ids.
 * Catalogue providers may also be keyed from the environment, which no DB row
 * records — so those count as credentialed and never raise the warning.
 */
async function credentialedProviderIds(
	providerIds: string[],
): Promise<Set<string>> {
	if (providerIds.length === 0) {
		return new Set();
	}
	const keys = await db.query.providerKey.findMany({
		where: {
			managed: { eq: true },
			status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
			provider: { in: providerIds },
			// The gateway's own checks only; serves no customer.
			trafficScope: { ne: "internal" },
		},
		columns: { provider: true },
	});
	const withKey = new Set(keys.map((key) => key.provider));
	for (const id of providerIds) {
		if (catalogueProviders.some((p) => p.id === id)) {
			withKey.add(id);
		}
	}
	return withKey;
}

function verificationTarget(
	body: z.infer<typeof verificationMappingSchema>,
): ProviderModelVerificationTarget {
	return buildVerificationTarget(body);
}

/**
 * The target for a listing's own row, optionally with the capabilities a
 * carrier is proposing but has not filed yet. The pair (provider, model,
 * upstream id, protocol) always comes from the row — only capabilities differ.
 */
function draftVerificationTarget(
	model: DraftModelRow,
	proposed: CapabilityOverrides = {},
	promptCaching = false,
): ProviderModelVerificationTarget {
	// `null` is a meaningful proposal for the list-valued fields ("no
	// restriction" / "parameter unsupported"), so they fall back on undefined
	// only, not on nullish.
	return verificationTarget({
		providerCompanyId: model.providerCompanyId,
		providerId: model.providerId,
		modelName: model.modelName,
		externalId: model.externalId,
		apiFormat: model.apiFormat,
		decisions: model.decisions,
		streaming: proposed.streaming ?? model.streaming,
		vision: proposed.vision ?? model.vision,
		audio: proposed.audio ?? model.audio,
		tools: proposed.tools ?? model.tools,
		supportedToolChoices:
			proposed.supportedToolChoices === undefined
				? model.supportedToolChoices
				: proposed.supportedToolChoices,
		requiresBase64Images:
			proposed.requiresBase64Images ?? model.requiresBase64Images,
		jsonOutput: proposed.jsonOutput ?? model.jsonOutput,
		jsonOutputSchema: proposed.jsonOutputSchema ?? model.jsonOutputSchema,
		reasoning: proposed.reasoning ?? model.reasoning,
		reasoningMaxTokens: proposed.reasoningMaxTokens ?? model.reasoningMaxTokens,
		reasoningEfforts: ((proposed.reasoningEfforts === undefined
			? model.reasoningEfforts
			: proposed.reasoningEfforts) ?? null) as
			(typeof REASONING_EFFORT_VALUES)[number][] | null,
		webSearch: proposed.webSearch ?? model.webSearch,
		webSearchFormat:
			proposed.webSearchFormat === undefined
				? model.webSearchFormat
				: proposed.webSearchFormat,
		contextSize:
			proposed.contextSize === undefined
				? model.contextSize
				: proposed.contextSize,
		maxOutput:
			proposed.maxOutput === undefined ? model.maxOutput : proposed.maxOutput,
		promptCaching,
	});
}

function serializeFiling(row: PriceFilingRow) {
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

function modelEvidence() {
	return {
		inferenceProofs: {
			where: {
				createdAt: { gte: new Date(Date.now() - 86_400_000) },
			},
			orderBy: { createdAt: "desc" },
			limit: 17,
		},
		modelVerifications: {
			where: {
				RAW: (run: { target: SQLWrapper }) => isFullVerification(run.target),
			},
			orderBy: { createdAt: "desc" },
			limit: 1,
		},
		imageLimitVerification: true,
	} as const;
}
function summarizeInferenceProofs(
	proofs: (typeof tables.providerInferenceProof.$inferSelect)[] = [],
) {
	const cutoff = Date.now() - 4_200_000;
	const latest = proofs[0];
	if (!latest) {
		return null;
	}
	const {
		status,
		checkpoint,
		commitment,
		probeCount,
		createdAt,
		proofLatencyMs,
	} = latest;
	const groups = proofs.filter(
		(p) =>
			p.commitment === commitment &&
			p.checkpoint === checkpoint &&
			p.status !== "pending" &&
			p.completedAt !== null,
	);
	return {
		status:
			status === "pending" && createdAt.getTime() < cutoff
				? ("unavailable" as const)
				: status,
		checkpoint,
		commitment,
		probeCount,
		createdAt: createdAt.toISOString(),
		proofLatencyMs,
		passed: groups.filter((p) => p.status === "passed").length,
		total: groups.length,
	};
}
function serializeModel(
	row: DraftModelRow & {
		priceFilings?: PriceFilingRow[];
		modelVerifications?: ModelVerificationRow[];
		imageLimitVerification?: ModelVerificationRow | null;
		inferenceProofs?: (typeof tables.providerInferenceProof.$inferSelect)[];
	},
) {
	const filings = [...(row.priceFilings ?? [])].sort(
		(a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
	);
	const approved = filings.find((f) => f.status === "approved");
	const pending = filings.find((f) => f.status === "pending");
	return {
		id: row.id,
		providerCompanyId: row.providerCompanyId,
		providerId: row.providerId,
		modelName: row.modelName,
		externalId: row.externalId,
		apiFormat: row.apiFormat,
		decisions: row.decisions,
		displayName: row.displayName,
		description: row.description,
		quantization: row.quantization,
		family: row.family,
		contextSize: row.contextSize,
		maxOutput: row.maxOutput,
		streaming: row.streaming,
		vision: row.vision,
		audio: row.audio,
		tools: row.tools,
		supportedToolChoices: row.supportedToolChoices ?? null,
		requiresBase64Images: row.requiresBase64Images,
		jsonOutput: row.jsonOutput,
		jsonOutputSchema: row.jsonOutputSchema,
		reasoning: row.reasoning,
		reasoningMaxTokens: row.reasoningMaxTokens,
		reasoningEfforts: (row.reasoningEfforts ?? null) as
			(typeof REASONING_EFFORT_VALUES)[number][] | null,
		webSearch: row.webSearch,
		webSearchFormat: row.webSearchFormat ?? null,
		maxRpm: row.maxRpm,
		maxRpd: row.maxRpd,
		rateLimitScope: row.rateLimitScope,
		rateLimitMode: row.rateLimitMode,
		status: row.status,
		pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
		delistedAt: row.delistedAt ? row.delistedAt.toISOString() : null,
		delistReason: row.delistReason,
		relistRequestedAt: row.relistRequestedAt
			? row.relistRequestedAt.toISOString()
			: null,
		relistReviewedAt: row.relistReviewedAt
			? row.relistReviewedAt.toISOString()
			: null,
		relistReviewNote: row.relistReviewNote,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		currentPricing: approved ? serializeFiling(approved) : null,
		pendingFiling: pending ? serializeFiling(pending) : null,
		imageLimit: serializeImageLimit(row),
		inferenceProof: summarizeInferenceProofs(row.inferenceProofs),
		latestVerification: (() => {
			const latest = [...(row.modelVerifications ?? [])].sort(
				(a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
			)[0];
			return latest ? serializeVerification(latest) : null;
		})(),
	};
}

interface SessionUserLike {
	id: string;
	email: string;
	emailVerified: boolean;
}

function requireUser(user: SessionUserLike | null): SessionUserLike {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user;
}

function requireVerifiedUser(user: SessionUserLike | null): SessionUserLike {
	const resolved = requireUser(user);
	if (!resolved.emailVerified) {
		throw new HTTPException(403, {
			message: "Verify your email address before performing this action.",
		});
	}
	return resolved;
}

/** New listings need a catalogue-style model id that is not a virtual alias. */
function assertModelId(modelName: string) {
	const problem = listingModelIdProblem(modelName);
	if (problem) {
		throw new HTTPException(400, { message: problem });
	}
}

/** Postgres unique-constraint violation (used to detect insert races). */
function isUniqueViolation(err: unknown): boolean {
	const code =
		(err as { code?: string; cause?: { code?: string } })?.code ??
		(err as { cause?: { code?: string } })?.cause?.code;
	return code === "23505";
}

async function requireCompanyMembership(
	userId: string,
	providerCompanyId: string,
) {
	const membership = await db.query.providerCompanyMember.findFirst({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			userId: { eq: userId },
		},
	});
	if (!membership) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	return membership;
}

/**
 * Every registrable domain this user may claim on: their verified email
 * domain plus any domain one of their companies proved over DNS.
 */
async function userClaimDomains(user: {
	id: string;
	email: string;
}): Promise<Set<string>> {
	const memberships = await db.query.providerCompanyMember.findMany({
		where: { userId: { eq: user.id } },
		with: { providerCompany: { with: { domains: true } } },
	});
	const domains = new Set<string>();
	const emailDomain = emailRegistrableDomain(user.email);
	// A freemail address proves nothing about a carrier, so it never
	// contributes — but a DNS-verified company domain still does.
	if (emailDomain && !isFreemailDomain(emailDomain)) {
		domains.add(emailDomain);
	}
	for (const membership of memberships) {
		for (const domain of verifiedCompanyDomains(
			membership.providerCompany?.domains ?? [],
		)) {
			domains.add(domain);
		}
	}
	return domains;
}

type CompanyDomainRow = typeof tables.providerCompanyDomain.$inferSelect;

/** Domains the company itself proved. Email rows are a record, not a grant. */
function verifiedCompanyDomains(domains: CompanyDomainRow[]): string[] {
	return domains
		.filter((d) => d.verificationMethod === "dns" && d.verifiedAt)
		.map((d) => d.domain);
}

/**
 * Records that a claim was matched on the claimer's email domain, so the
 * company's domain list documents every proof a listing rests on.
 */
async function recordEmailDomainProof(
	providerCompanyId: string,
	domain: string,
	email: string,
) {
	if (emailRegistrableDomain(email) !== domain) {
		return;
	}
	await db
		.insert(tables.providerCompanyDomain)
		.values({
			providerCompanyId,
			domain,
			verificationMethod: "email",
			verifiedAt: new Date(),
		})
		.onConflictDoNothing();
}

async function getActiveClaimedProviderIds(
	providerCompanyId: string,
): Promise<string[]> {
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			status: { eq: "active" },
		},
	});
	return claims.map((claim) => claim.providerId);
}

const providerNamesById = new Map(
	catalogueProviders.map((p) => [p.id, p.name]),
);

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------

const listCompanies = createRoute({
	method: "get",
	path: "/companies",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ companies: z.array(companySchema) }),
				},
			},
			description: "Provider companies the user belongs to.",
		},
	},
});

/**
 * Attach crew invites addressed to this confirmed email: the invitee just
 * signs up and opens the portal — no invite-email round trip. Safe to run on
 * every listing; the pending status and unique member index make it a no-op
 * after the first time.
 */
async function attachPendingCrewInvites(user: {
	id: string;
	email: string;
	emailVerified: boolean;
}) {
	if (!isEmailConfirmed(user)) {
		return;
	}
	const invites = await db.query.providerCompanyInvite.findMany({
		where: {
			email: { eq: user.email.toLowerCase() },
			status: { eq: "pending" },
		},
	});
	for (const invite of invites) {
		try {
			await db.transaction(async (tx) => {
				await tx.insert(tables.providerCompanyMember).values({
					providerCompanyId: invite.providerCompanyId,
					userId: user.id,
					role: "member",
				});
				await tx
					.update(tables.providerCompanyInvite)
					.set({ status: "accepted", acceptedAt: new Date() })
					.where(eq(tables.providerCompanyInvite.id, invite.id));
			});
		} catch (err) {
			if (!isUniqueViolation(err)) {
				throw err;
			}
			// Already a member — settle the invite anyway.
			await db
				.update(tables.providerCompanyInvite)
				.set({ status: "accepted", acceptedAt: new Date() })
				.where(eq(tables.providerCompanyInvite.id, invite.id));
		}
	}
}

airside.openapi(listCompanies, async (c) => {
	const user = requireUser(c.get("user"));
	await attachPendingCrewInvites(user);
	const memberships = await db.query.providerCompanyMember.findMany({
		where: { userId: { eq: user.id } },
		with: {
			providerCompany: {
				with: {
					claims: { with: { auditReports: AUDIT_REPORT_METADATA } },
					domains: true,
					billingDetails: { columns: { id: true } },
				},
			},
		},
		orderBy: { createdAt: "asc" },
	});
	const providerNames = providerNamesById;
	const allClaims = memberships.flatMap((m) => m.providerCompany?.claims ?? []);
	const [credentialed, carrierKeys] = await Promise.all([
		credentialedProviderIds([
			...new Set(allClaims.map((claim) => claim.providerId)),
		]),
		carrierKeySummaries(allClaims),
	]);
	// Only fetch the Stripe amount while someone still has the fee ahead of
	// them — the paid state never renders it.
	const feeAmount =
		airsideListingFeeRequired() &&
		memberships.some((m) => m.providerCompany?.paymentStatus === "unpaid")
			? await getListingFeeAmount()
			: null;
	return c.json({
		companies: memberships.flatMap((m) => {
			const company = m.providerCompany;
			if (!company) {
				return [];
			}
			return [
				{
					id: company.id,
					name: company.name,
					website: company.website,
					verifiedDomains: verifiedCompanyDomains(company.domains),
					role: m.role,
					paymentStatus: company.paymentStatus,
					paymentRequired: airsideListingFeeRequired(),
					listingFeeAmount:
						company.paymentStatus === "unpaid" ? feeAmount : null,
					listingInviteCodeUsed: Boolean(company.listingInviteCode),
					termsAcceptedAt: company.termsAcceptedAt?.toISOString() ?? null,
					billingDetailsOnFile: Boolean(company.billingDetails),
					createdAt: company.createdAt.toISOString(),
					claims: company.claims
						// Rejected claims stay visible so the carrier sees the
						// review note; only revoked ones disappear.
						.filter((claim) => claim.status !== "revoked")
						.map((claim) =>
							serializeClaim(claim, providerNames, credentialed, carrierKeys),
						),
				},
			];
		}),
	});
});

const createCompany = createRoute({
	method: "post",
	path: "/companies",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().min(2).max(100),
						website: z.string().url().optional(),
						// Accepts the Airside Terms of Use (/legal/terms) and Privacy
						// Notice (/legal/privacy).
						acceptTerms: z.literal(true, {
							error:
								"Accept the Airside Terms of Use and Privacy Notice to create a company.",
						}),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ company: companySchema }),
				},
			},
			description: "The created provider company.",
		},
	},
});

airside.openapi(createCompany, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { name, website } = c.req.valid("json");
	const company = await db.transaction(async (tx) => {
		const [created] = await tx
			.insert(tables.providerCompany)
			.values({
				name,
				website: website ?? null,
				termsAcceptedAt: new Date(),
				termsAcceptedBy: user.id,
			})
			.returning();
		await tx.insert(tables.providerCompanyMember).values({
			providerCompanyId: created.id,
			userId: user.id,
			role: "owner",
		});
		// The website's domain is the one most companies prove first.
		const domain = usableWebsiteDomain(created.website);
		if (domain) {
			await tx
				.insert(tables.providerCompanyDomain)
				.values({ providerCompanyId: created.id, domain });
		}
		return created;
	});
	return c.json(
		{
			company: {
				id: company.id,
				name: company.name,
				website: company.website,
				verifiedDomains: [],
				role: "owner" as const,
				paymentStatus: company.paymentStatus,
				paymentRequired: airsideListingFeeRequired(),
				listingFeeAmount: airsideListingFeeRequired()
					? await getListingFeeAmount()
					: null,
				listingInviteCodeUsed: false,
				termsAcceptedAt: company.termsAcceptedAt?.toISOString() ?? null,
				billingDetailsOnFile: false,
				createdAt: company.createdAt.toISOString(),
				claims: [],
			},
		},
		201,
	);
});

const acceptCompanyTerms = createRoute({
	method: "post",
	path: "/companies/{id}/accept-terms",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ termsAcceptedAt: z.string() }),
				},
			},
			description:
				"Records that the company accepted the Airside Terms of Use and Privacy Notice.",
		},
	},
});

airside.openapi(acceptCompanyTerms, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	// The first acceptance is the record: repeat calls keep its time and user.
	const [updated] = await db
		.update(tables.providerCompany)
		.set({ termsAcceptedAt: new Date(), termsAcceptedBy: user.id })
		.where(
			and(
				eq(tables.providerCompany.id, id),
				sql`${tables.providerCompany.termsAcceptedAt} IS NULL`,
			),
		)
		.returning({ termsAcceptedAt: tables.providerCompany.termsAcceptedAt });
	const termsAcceptedAt =
		updated?.termsAcceptedAt ?? (await requireCompany(id)).termsAcceptedAt;
	if (!termsAcceptedAt) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	return c.json({ termsAcceptedAt: termsAcceptedAt.toISOString() });
});

// ---------------------------------------------------------------------------
// Company domain verification (DNS TXT)
// ---------------------------------------------------------------------------

/**
 * Issues the company's verification token on first read and keeps it stable
 * afterwards, so the record a carrier already published stays valid.
 */
async function ensureVerificationToken(company: {
	id: string;
	websiteVerificationToken: string | null;
}): Promise<string> {
	if (company.websiteVerificationToken) {
		return company.websiteVerificationToken;
	}
	const token = randomBytes(16).toString("hex");
	await db
		.update(tables.providerCompany)
		.set({ websiteVerificationToken: token })
		.where(eq(tables.providerCompany.id, company.id));
	return token;
}

/** The website's registrable domain, when it is one a company could prove. */
function usableWebsiteDomain(website: string | null): string | undefined {
	const domain = website ? parseRegistrableDomain(website) : undefined;
	return domain && !isFreemailDomain(domain) ? domain : undefined;
}

const MAX_COMPANY_DOMAINS = 10;

const companyDomainSchema = z.object({
	id: z.string(),
	domain: z.string(),
	// `dns`: the company published our TXT record. `email`: a claim was
	// matched on the claimer's email domain; kept as a record only.
	method: z.enum(["dns", "email"]),
	verifiedAt: z.string().nullable(),
});

const companyDomainsSchema = z.object({
	recordName: z.string(),
	recordValue: z.string(),
	domains: z.array(companyDomainSchema),
	// The website's domain while it has not been added yet.
	suggestedDomain: z.string().nullable(),
});

function serializeCompanyDomain(row: CompanyDomainRow) {
	return {
		id: row.id,
		domain: row.domain,
		method: row.verificationMethod,
		verifiedAt: row.verifiedAt?.toISOString() ?? null,
	};
}

async function requireCompany(id: string) {
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	return company;
}

const listCompanyDomains = createRoute({
	method: "get",
	path: "/companies/{id}/domains",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: { "application/json": { schema: companyDomainsSchema } },
			description: "The company's domains and the TXT record that proves them.",
		},
	},
});

airside.openapi(listCompanyDomains, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const company = await requireCompany(id);
	const domains = await db.query.providerCompanyDomain.findMany({
		where: { providerCompanyId: { eq: id } },
		orderBy: { createdAt: "asc" },
	});
	const websiteDomain = usableWebsiteDomain(company.website);
	return c.json({
		recordName: WEBSITE_VERIFICATION_TXT_NAME,
		recordValue: websiteVerificationRecord(
			await ensureVerificationToken(company),
		),
		domains: domains.map(serializeCompanyDomain),
		suggestedDomain:
			websiteDomain &&
			!domains.some(
				(row) =>
					row.verificationMethod === "dns" && row.domain === websiteDomain,
			)
				? websiteDomain
				: null,
	});
});

const addCompanyDomain = createRoute({
	method: "post",
	path: "/companies/{id}/domains",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ domain: z.string().min(1).max(253) }),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ domain: companyDomainSchema }),
				},
			},
			description: "The domain was added and awaits DNS verification.",
		},
	},
});

airside.openapi(addCompanyDomain, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const domain = parseRegistrableDomain(c.req.valid("json").domain);
	if (!domain) {
		throw new HTTPException(400, {
			message: "Enter a valid domain, like example.com.",
		});
	}
	if (isFreemailDomain(domain)) {
		throw new HTTPException(400, {
			message: "Personal email domains can't host a carrier API.",
		});
	}
	const existing = await db.query.providerCompanyDomain.findMany({
		where: {
			providerCompanyId: { eq: id },
			verificationMethod: { eq: "dns" },
		},
	});
	if (existing.some((row) => row.domain === domain)) {
		throw new HTTPException(409, { message: `${domain} is already added.` });
	}
	if (existing.length >= MAX_COMPANY_DOMAINS) {
		throw new HTTPException(400, {
			message: `A company can add up to ${MAX_COMPANY_DOMAINS} domains.`,
		});
	}
	let created: typeof tables.providerCompanyDomain.$inferSelect;
	try {
		[created] = await db
			.insert(tables.providerCompanyDomain)
			.values({ providerCompanyId: id, domain })
			.returning();
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new HTTPException(409, { message: `${domain} is already added.` });
		}
		throw err;
	}
	return c.json({ domain: serializeCompanyDomain(created) }, 201);
});

const verifyCompanyDomain = createRoute({
	method: "post",
	path: "/companies/{id}/domains/{domainId}/verify",
	request: {
		params: z.object({ id: z.string(), domainId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ domain: companyDomainSchema }),
				},
			},
			description: "Re-resolves the TXT record and records the result.",
		},
	},
});

airside.openapi(verifyCompanyDomain, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id, domainId } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const company = await requireCompany(id);
	const row = await db.query.providerCompanyDomain.findFirst({
		where: {
			id: { eq: domainId },
			providerCompanyId: { eq: id },
			verificationMethod: { eq: "dns" },
		},
	});
	if (!row) {
		throw new HTTPException(404, { message: "Domain not found" });
	}
	const found = await domainPublishesToken(
		WEBSITE_VERIFICATION_TXT_NAME,
		row.domain,
		await ensureVerificationToken(company),
	);
	if (!found) {
		throw new HTTPException(400, {
			message: `No matching TXT record on ${WEBSITE_VERIFICATION_TXT_NAME}.${row.domain} yet. DNS changes can take a few minutes to propagate.`,
		});
	}
	const [updated] = await db
		.update(tables.providerCompanyDomain)
		.set({ verifiedAt: new Date() })
		.where(eq(tables.providerCompanyDomain.id, row.id))
		.returning();
	return c.json({ domain: serializeCompanyDomain(updated) });
});

const removeCompanyDomain = createRoute({
	method: "delete",
	path: "/companies/{id}/domains/{domainId}",
	request: {
		params: z.object({ id: z.string(), domainId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ removed: z.literal(true) }),
				},
			},
			description: "The domain was removed. Existing claims are unaffected.",
		},
	},
});

airside.openapi(removeCompanyDomain, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id, domainId } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const deleted = await db
		.delete(tables.providerCompanyDomain)
		.where(
			and(
				eq(tables.providerCompanyDomain.id, domainId),
				eq(tables.providerCompanyDomain.providerCompanyId, id),
				// Email rows are a record of past claims, not removable.
				eq(tables.providerCompanyDomain.verificationMethod, "dns"),
			),
		)
		.returning();
	if (deleted.length === 0) {
		throw new HTTPException(404, { message: "Domain not found" });
	}
	return c.json({ removed: true as const });
});

// ---------------------------------------------------------------------------
// Crew channel invite
// ---------------------------------------------------------------------------

const requestCrewInvite = createRoute({
	method: "post",
	path: "/companies/{id}/crew-invite",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ email: z.string() }),
				},
			},
			description:
				"Notifies our crew to invite the caller to the carrier channel.",
		},
	},
});

const DAY_MS = 24 * 60 * 60 * 1000;

// "2026-10-20 (21 days ago)", so an old event never reads as a fresh one.
function describeDay(date: Date, now: Date): string {
	const days = Math.floor((now.getTime() - date.getTime()) / DAY_MS);
	const ago =
		days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
	return `${date.toISOString().slice(0, 10)} (${ago})`;
}

function describeListingFee(
	company: {
		paymentStatus: "unpaid" | "paid";
		paidAt: Date | null;
		listingInviteCode: string | null;
	},
	now: Date,
): string {
	if (company.paymentStatus === "unpaid") {
		return airsideListingFeeRequired() ? "❌ Not paid" : "Not required";
	}
	const when = company.paidAt ? ` on ${describeDay(company.paidAt, now)}` : "";
	return company.listingInviteCode
		? `✅ Waived with invite code${when}`
		: `✅ Paid via Stripe${when}`;
}

function describeCarrier(
	claim: {
		providerId: string;
		kind: string;
		status: string;
		createdAt: Date;
		reviewedAt: Date | null;
	},
	now: Date,
): string {
	const since = claim.status === "pending" ? claim.createdAt : claim.reviewedAt;
	const label = `${claim.providerId} (${claim.kind}): ${claim.status}`;
	return since ? `${label} since ${describeDay(since, now)}` : label;
}

/**
 * Carriers get a shared channel with our team. There is no self-serve invite
 * API on our side yet, so the request lands in the same Discord channel as
 * provider listing requests and we invite the address by hand.
 */
airside.openapi(requestCrewInvite, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
		with: { claims: true },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	const now = new Date();
	await notifyAirsideCrewInvite({
		companyName: company.name,
		email: user.email,
		website: company.website,
		registered: describeDay(company.createdAt, now),
		carriers: company.claims
			.filter((claim) => claim.status !== "revoked")
			.map((claim) => describeCarrier(claim, now)),
		listingFee: describeListingFee(company, now),
	});
	return c.json({ email: user.email });
});

const createListingCheckout = createRoute({
	method: "post",
	path: "/companies/{id}/listing-checkout",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ checkoutUrl: z.string() }),
				},
			},
			description:
				"Stripe hosted-checkout URL for the one-time carrier listing fee.",
		},
	},
});

airside.openapi(createListingCheckout, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyMembership(user.id, id);
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	if (company.paymentStatus === "paid") {
		throw new HTTPException(409, {
			message: "The listing fee has already been paid.",
		});
	}
	const priceId = process.env.AIRSIDE_LISTING_PRICE_ID;
	if (!priceId) {
		throw new HTTPException(400, {
			message: "The listing fee is not configured on this deployment.",
		});
	}
	// A deployment that charges the fee must also say where Stripe should send
	// the customer back — a localhost fallback would strand a paid customer.
	const airsideUrl = process.env.AIRSIDE_URL;
	if (!airsideUrl && process.env.NODE_ENV === "production") {
		throw new HTTPException(500, {
			message: "AIRSIDE_URL must be configured to charge the listing fee.",
		});
	}
	const returnBase = airsideUrl ?? "http://localhost:3007";

	// Reuse a still-open session so repeat clicks (or two tabs) cannot buy the
	// one-time fee twice; expired/consumed sessions fall through to a new one.
	if (company.stripeCheckoutSessionId) {
		const existing = await getStripe()
			.checkout.sessions.retrieve(company.stripeCheckoutSessionId)
			.catch(() => null);
		if (existing?.status === "open" && existing.url) {
			return c.json({ checkoutUrl: existing.url });
		}
	}

	const session = await getStripe().checkout.sessions.create({
		mode: "payment",
		line_items: [{ price: priceId, quantity: 1 }],
		customer_email: user.email,
		success_url: `${returnBase}/onboarding?payment=success`,
		cancel_url: `${returnBase}/onboarding?payment=canceled`,
		metadata: {
			type: "airside_listing_fee",
			providerCompanyId: company.id,
		},
		payment_intent_data: {
			metadata: {
				type: "airside_listing_fee",
				providerCompanyId: company.id,
			},
		},
	});
	if (!session.url) {
		throw new HTTPException(500, {
			message: "Stripe did not return a checkout URL.",
		});
	}
	// Remember the open session for the reuse guard above.
	await db
		.update(tables.providerCompany)
		.set({ stripeCheckoutSessionId: session.id })
		.where(
			and(
				eq(tables.providerCompany.id, company.id),
				eq(tables.providerCompany.paymentStatus, "unpaid"),
			),
		);
	return c.json({ checkoutUrl: session.url });
});

const redeemInviteCode = createRoute({
	method: "post",
	path: "/companies/{id}/invite-code",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ code: z.string().min(1).max(100) }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ paymentStatus: z.literal("paid") }),
				},
			},
			description: "The listing fee was waived with a valid invite code.",
		},
	},
});

airside.openapi(redeemInviteCode, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { code } = c.req.valid("json");
	await requireCompanyMembership(user.id, id);
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	if (!airsideListingFeeRequired()) {
		throw new HTTPException(400, {
			message: "There is no listing fee on this deployment.",
		});
	}
	if (company.paymentStatus === "paid") {
		throw new HTTPException(409, {
			message: "The listing fee has already been settled.",
		});
	}
	// Codes are minted uppercase in the admin dashboard; accept any casing.
	const normalized = code.trim().toUpperCase();
	// One transaction: consuming a use and clearing the fee either both land
	// or neither does, and the guarded UPDATEs make concurrent redeems (or a
	// racing Stripe webhook) lose cleanly instead of double-spending.
	await db.transaction(async (tx) => {
		const consumed = await tx
			.update(tables.airsideInviteCode)
			.set({
				usedCount: sql`${tables.airsideInviteCode.usedCount} + 1`,
			})
			.where(
				and(
					eq(tables.airsideInviteCode.code, normalized),
					sql`${tables.airsideInviteCode.revokedAt} IS NULL`,
					sql`${tables.airsideInviteCode.usedCount} < ${tables.airsideInviteCode.maxUses}`,
				),
			)
			.returning({ id: tables.airsideInviteCode.id });
		if (consumed.length === 0) {
			throw new HTTPException(400, {
				message: "That invite code isn't valid.",
			});
		}
		const updated = await tx
			.update(tables.providerCompany)
			.set({
				paymentStatus: "paid",
				paidAt: new Date(),
				listingInviteCode: normalized,
			})
			.where(
				and(
					eq(tables.providerCompany.id, id),
					eq(tables.providerCompany.paymentStatus, "unpaid"),
				),
			)
			.returning({ id: tables.providerCompany.id });
		if (updated.length === 0) {
			throw new HTTPException(409, {
				message: "The listing fee has already been settled.",
			});
		}
	});
	return c.json({ paymentStatus: "paid" as const });
});

// ---------------------------------------------------------------------------
// Crew (company members)
// ---------------------------------------------------------------------------

async function requireCompanyOwnership(
	userId: string,
	companyId: string,
	message = "Only company owners can manage the crew.",
) {
	const membership = await requireCompanyMembership(userId, companyId);
	if (membership.role !== "owner") {
		throw new HTTPException(403, { message });
	}
	return membership;
}

const listCrew = createRoute({
	method: "get",
	path: "/companies/{id}/members",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						members: z.array(crewMemberSchema),
						// Pending invitee emails; owners only (they manage the crew).
						invites: z.array(crewInviteSchema),
						// Pending invites reserve seats; visible to every member.
						pendingInviteCount: z.number().int(),
						viewerRole: z.enum(["owner", "member"]),
						limit: z.number(),
					}),
				},
			},
			description: "Crew members and pending invites for the company.",
		},
	},
});

airside.openapi(listCrew, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const membership = await requireCompanyMembership(user.id, id);
	const [members, invites] = await Promise.all([
		db.query.providerCompanyMember.findMany({
			where: { providerCompanyId: { eq: id } },
			with: { user: true },
			orderBy: { createdAt: "asc" },
		}),
		db.query.providerCompanyInvite.findMany({
			where: { providerCompanyId: { eq: id }, status: { eq: "pending" } },
			orderBy: { createdAt: "asc" },
		}),
	]);
	return c.json({
		members: members.map((member) => ({
			id: member.id,
			role: member.role,
			email: member.user?.email ?? "",
			name: member.user?.name ?? null,
			createdAt: member.createdAt.toISOString(),
		})),
		invites:
			membership.role === "owner"
				? invites.map((invite) => ({
						id: invite.id,
						email: invite.email,
						createdAt: invite.createdAt.toISOString(),
					}))
				: [],
		pendingInviteCount: invites.length,
		viewerRole: membership.role,
		limit: AIRSIDE_CREW_MAX,
	});
});

const inviteCrewMember = createRoute({
	method: "post",
	path: "/companies/{id}/members",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ email: z.string().email().max(320) }),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						// Exactly one is set: `member` when an account with that
						// email exists and is confirmed, `invite` when it has to wait.
						member: crewMemberSchema.nullable(),
						invite: crewInviteSchema.nullable(),
					}),
				},
			},
			description: "The attached member, or the pending invite.",
		},
	},
});

airside.openapi(inviteCrewMember, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	await requireCompanyOwnership(user.id, id);
	const company = await db.query.providerCompany.findFirst({
		where: { id: { eq: id } },
		with: { claims: true, domains: true },
	});
	if (!company) {
		throw new HTTPException(404, { message: "Provider company not found" });
	}
	const email = body.email.trim().toLowerCase();
	// Crew stays on the team's own domains — the same domains that prove the
	// company's carrier claims. Anything else would let a claim verified on
	// one domain be operated from an unrelated mailbox.
	const emailDomain = emailRegistrableDomain(email);
	const allowedDomains = new Set<string>();
	const inviterDomain = emailRegistrableDomain(user.email);
	if (inviterDomain && !isFreemailDomain(inviterDomain)) {
		allowedDomains.add(inviterDomain);
	}
	for (const domain of verifiedCompanyDomains(company.domains)) {
		allowedDomains.add(domain);
	}
	for (const claim of company.claims) {
		if (claim.status !== "revoked") {
			allowedDomains.add(claim.matchedDomain);
		}
	}
	if (!emailDomain || !allowedDomains.has(emailDomain)) {
		throw new HTTPException(400, {
			message: `Crew invites are limited to your team's domains (${[...allowedDomains].sort().join(", ") || "none available"}).`,
		});
	}
	const [members, invites] = await Promise.all([
		db.query.providerCompanyMember.findMany({
			where: { providerCompanyId: { eq: id } },
			with: { user: true },
		}),
		db.query.providerCompanyInvite.findMany({
			where: { providerCompanyId: { eq: id }, status: { eq: "pending" } },
		}),
	]);
	if (members.length + invites.length >= AIRSIDE_CREW_MAX) {
		throw new HTTPException(400, {
			message: `A carrier crew is limited to ${AIRSIDE_CREW_MAX} members, pending invites included.`,
		});
	}
	if (members.some((m) => m.user?.email.toLowerCase() === email)) {
		throw new HTTPException(409, {
			message: "That person is already a crew member.",
		});
	}
	if (invites.some((invite) => invite.email === email)) {
		throw new HTTPException(409, {
			message: "That email has already been invited.",
		});
	}
	const existingUser = await db.query.user.findFirst({
		where: { email: { eq: email } },
	});
	const inviteUrl = new URL(
		existingUser ? "/login" : "/signup",
		process.env.AIRSIDE_URL ?? "https://airside.llmgateway.io",
	).toString();
	// Like a new signup, an unverified account joins once its email is verified.
	const verifiedUser =
		existingUser && isEmailConfirmed(existingUser) ? existingUser : null;
	let inviteAction = "Create an account and verify your email";
	let resetHint = "";
	if (verifiedUser) {
		inviteAction = "Sign in";
	} else if (existingUser) {
		inviteAction = "Sign in and verify your email";
		const resetEffect = isConfirmedByPasswordReset(existingUser)
			? ", which also verifies your email"
			: "";
		resetHint = `

Don't remember this account? Reset its password${resetEffect}, then sign in:
${process.env.UI_URL ?? "https://llmgateway.io"}/forgot-password`;
	}
	const sendInvite = async () => {
		try {
			await sendTransactionalEmail({
				to: email,
				subject: `You've been invited to ${company.name} on AirSide`,
				text: `You've been invited to join ${company.name} on AirSide.

${inviteAction} with ${email} to access the crew:
${inviteUrl}${resetHint}

If you weren't expecting this invitation, you can ignore this email.`,
				strict: true,
				timeoutMs: INVITE_EMAIL_TIMEOUT_MS,
			});
		} catch (err) {
			throw new HTTPException(503, {
				message: "The invitation email could not be sent. Please try again.",
				cause: err,
			});
		}
	};
	try {
		return await db.transaction(async (tx) => {
			if (verifiedUser) {
				const [member] = await tx
					.insert(tables.providerCompanyMember)
					.values({
						providerCompanyId: id,
						userId: verifiedUser.id,
						role: "member",
					})
					.returning();
				await sendInvite();
				return c.json(
					{
						member: {
							id: member.id,
							role: member.role,
							email: verifiedUser.email,
							name: verifiedUser.name ?? null,
							createdAt: member.createdAt.toISOString(),
						},
						invite: null,
					},
					201,
				);
			}
			const [invite] = await tx
				.insert(tables.providerCompanyInvite)
				.values({ providerCompanyId: id, email, invitedBy: user.id })
				.returning();
			await sendInvite();
			return c.json(
				{
					member: null,
					invite: {
						id: invite.id,
						email: invite.email,
						createdAt: invite.createdAt.toISOString(),
					},
				},
				201,
			);
		});
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new HTTPException(409, {
				message: verifiedUser
					? "That person is already a crew member."
					: "That email has already been invited.",
			});
		}
		throw err;
	}
});

const removeCrewMember = createRoute({
	method: "delete",
	path: "/companies/{id}/members/{memberId}",
	request: {
		params: z.object({ id: z.string(), memberId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ removed: z.literal(true) }),
				},
			},
			description: "The member was removed from the crew.",
		},
	},
});

airside.openapi(removeCrewMember, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id, memberId } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id);
	const member = await db.query.providerCompanyMember.findFirst({
		where: { id: { eq: memberId }, providerCompanyId: { eq: id } },
	});
	if (!member) {
		throw new HTTPException(404, { message: "Crew member not found" });
	}
	if (member.role === "owner") {
		throw new HTTPException(400, {
			message: "Owners cannot be removed from the crew.",
		});
	}
	await db
		.delete(tables.providerCompanyMember)
		.where(eq(tables.providerCompanyMember.id, memberId));
	return c.json({ removed: true as const });
});

const revokeCrewInvite = createRoute({
	method: "delete",
	path: "/companies/{id}/invites/{inviteId}",
	request: {
		params: z.object({ id: z.string(), inviteId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ revoked: z.literal(true) }),
				},
			},
			description: "The pending invite was revoked.",
		},
	},
});

airside.openapi(revokeCrewInvite, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id, inviteId } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id);
	const deleted = await db
		.delete(tables.providerCompanyInvite)
		.where(
			and(
				eq(tables.providerCompanyInvite.id, inviteId),
				eq(tables.providerCompanyInvite.providerCompanyId, id),
				eq(tables.providerCompanyInvite.status, "pending"),
			),
		)
		.returning({ id: tables.providerCompanyInvite.id });
	if (deleted.length === 0) {
		throw new HTTPException(404, { message: "Pending invite not found" });
	}
	return c.json({ revoked: true as const });
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

const listClaimable = createRoute({
	method: "get",
	path: "/claimable",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						emailDomain: z.string().nullable(),
						// Personal email provider (gmail, hotmail, …): the account can
						// neither claim nor register a carrier.
						emailDomainIsFreemail: z.boolean(),
						emailVerified: z.boolean(),
						providers: z.array(
							z.object({
								providerId: z.string(),
								name: z.string(),
								matchedDomain: z.string(),
								claimed: z.boolean(),
								claimedByMyCompany: z.boolean(),
								myClaimStatus: z
									.enum(["pending", "active", "rejected", "revoked"])
									.nullable(),
								// The catalogue's own links, to prefill the claim's profile.
								profileDefaults: profileDefaultsSchema,
							}),
						),
					}),
				},
			},
			description:
				"Catalogue providers whose endpoint domain matches the user's email domain.",
		},
	},
});

airside.openapi(listClaimable, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const claimDomains = await userClaimDomains(user);
	const matches = claimableProvidersForDomains(claimDomains);
	const claims = matches.length
		? await db.query.providerClaim.findMany({
				where: {
					providerId: { in: matches.map((m) => m.providerId) },
					status: { in: ["pending", "active"] },
				},
			})
		: [];
	const memberships = await db.query.providerCompanyMember.findMany({
		where: { userId: { eq: user.id } },
	});
	const myCompanyIds = new Set(memberships.map((m) => m.providerCompanyId));
	const claimByProvider = new Map(claims.map((cl) => [cl.providerId, cl]));
	const emailDomain = emailRegistrableDomain(user.email) ?? null;
	return c.json({
		// Always report the domain we matched against, so the onboarding view
		// can explain a miss ("no provider matches @example.com").
		emailDomain,
		emailDomainIsFreemail: isFreemailDomain(emailDomain ?? undefined),
		emailVerified: user.emailVerified,
		providers: matches.map((m) => {
			const existing = claimByProvider.get(m.providerId);
			const mine = existing
				? myCompanyIds.has(existing.providerCompanyId)
				: false;
			return {
				providerId: m.providerId,
				name: m.name,
				matchedDomain: m.matchedDomain,
				claimed: !!existing,
				claimedByMyCompany: mine,
				myClaimStatus: mine && existing ? existing.status : null,
				profileDefaults: profileDefaults(m.providerId),
			};
		}),
	});
});

const createClaim = createRoute({
	method: "post",
	path: "/claims",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						providerCompanyId: z.string(),
						providerId: z.string(),
						logoUrl: imageDataUrl(LOGO_MAX_BYTES).optional(),
						iconUrl: imageDataUrl(ICON_MAX_BYTES).optional(),
						// Overrides for the catalogue's public profile. The required
						// fields must be set here or in the catalogue.
						profile: carrierProfileInputSchema.optional(),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ claim: claimSchema }),
				},
			},
			description: "The created provider claim.",
		},
	},
});

airside.openapi(createClaim, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { providerCompanyId, providerId, logoUrl, iconUrl, profile } =
		c.req.valid("json");
	await requireCompanyMembership(user.id, providerCompanyId);
	assertEditableProfile("catalogue", profile);
	assertRequiredProfile(profile, staticCarrierProfile(providerId));
	assertNoAuditedCertifications(profile);

	if (airsideListingFeeRequired()) {
		const company = await db.query.providerCompany.findFirst({
			where: { id: { eq: providerCompanyId } },
		});
		if (company?.paymentStatus !== "paid") {
			throw new HTTPException(402, {
				message: "Pay the listing fee before claiming a carrier.",
			});
		}
	}

	const claimDomains = await userClaimDomains(user);
	const match = claimableProvidersForDomains(claimDomains).find(
		(m) => m.providerId === providerId,
	);
	if (!match) {
		throw new HTTPException(403, {
			message:
				"Neither your email domain nor a DNS-verified company domain matches this provider's API endpoint domain.",
		});
	}

	const existing = await db.query.providerClaim.findFirst({
		where: {
			providerId: { eq: providerId },
			status: { in: ["pending", "active"] },
		},
	});
	if (existing) {
		throw new HTTPException(409, {
			message:
				existing.status === "pending"
					? "A claim for this provider is already under review."
					: "This provider has already been claimed.",
		});
	}

	// Claims land as pending: a carrier only becomes operational once an
	// admin approves the claim in the review queue. The partial unique index
	// on live claims backstops the pre-check against concurrent claimers.
	let claim: ProviderClaimRow;
	try {
		[claim] = await db
			.insert(tables.providerClaim)
			.values({
				providerCompanyId,
				providerId,
				matchedDomain: match.matchedDomain,
				logoUrl: logoUrl ?? null,
				iconUrl: iconUrl ?? null,
				...(profile
					? catalogueProfileColumns(staticCarrierProfile(providerId), profile)
					: {}),
				profileUpdatedAt: profile ? new Date() : null,
				claimedBy: user.id,
				requestedByPlatform: isAdminAllowlistedEmail(user.email),
			})
			.returning();
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new HTTPException(409, {
				message: "A claim for this provider is already under review.",
			});
		}
		throw err;
	}
	await recordEmailDomainProof(
		providerCompanyId,
		match.matchedDomain,
		user.email,
	);
	await notifyAirsideFiling({ kind: "claim", id: claim.id, providerId });
	return c.json(
		{
			claim: serializeClaim({ ...claim, auditReports: [] }, providerNamesById),
		},
		201,
	);
});

// ---------------------------------------------------------------------------
// Custom carrier registration
// ---------------------------------------------------------------------------

// Carrier ids share a namespace with catalogue provider ids and the gateway's
// model-string prefixes, so reserve the prefixes the parser treats specially.
const RESERVED_CARRIER_IDS = new Set([
	"custom",
	"auto",
	"llmgateway",
	// "dynamic/<name>" invokes named dynamic routes in the gateway parser.
	"dynamic",
]);
const CARRIER_ID_PATTERN = /^[a-z][a-z0-9-]{2,31}$/;

const registerCarrier = createRoute({
	method: "post",
	path: "/carriers",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						providerCompanyId: z.string(),
						providerId: z
							.string()
							.regex(
								CARRIER_ID_PATTERN,
								"Carrier id must be 3-32 chars: lowercase letters, digits and hyphens, starting with a letter.",
							),
						name: z.string().min(2).max(100),
						baseUrl: z.string().url().max(500),
						description: z.string().max(2000).optional(),
						logoUrl: imageDataUrl(LOGO_MAX_BYTES).optional(),
						iconUrl: imageDataUrl(ICON_MAX_BYTES).optional(),
						// Public profile; website, privacyPolicyUrl and termsUrl are
						// required.
						profile: carrierProfileRegistrationSchema,
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ claim: claimSchema }),
				},
			},
			description: "The registration, filed as a pending custom-carrier claim.",
		},
	},
});

airside.openapi(registerCarrier, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const body = c.req.valid("json");
	await requireCompanyMembership(user.id, body.providerCompanyId);
	assertNoAuditedCertifications(body.profile);

	if (airsideListingFeeRequired()) {
		const company = await db.query.providerCompany.findFirst({
			where: { id: { eq: body.providerCompanyId } },
		});
		if (company?.paymentStatus !== "paid") {
			throw new HTTPException(402, {
				message: "Pay the listing fee before registering a carrier.",
			});
		}
	}

	const providerId = body.providerId;
	if (
		RESERVED_CARRIER_IDS.has(providerId) ||
		catalogueProviders.some((p) => p.id === providerId)
	) {
		throw new HTTPException(409, {
			message:
				"This carrier id is taken by an existing catalogue provider. Claim it instead if it is yours.",
		});
	}
	const providerRow = await db.query.provider.findFirst({
		where: { id: { eq: providerId } },
		columns: { id: true },
	});
	if (providerRow) {
		throw new HTTPException(409, { message: "This carrier id is taken." });
	}
	// Carrier ids share the request-prefix namespace with organizations' BYOK
	// custom providers. A collision would let the carrier silently capture
	// another tenant's "name/model" requests, so the namespaces stay disjoint
	// (the BYOK key routes enforce the mirror check).
	const byokCollision = await db.query.providerKey.findFirst({
		where: {
			provider: { eq: "custom" },
			name: { eq: providerId },
			status: { eq: "active" },
		},
		columns: { id: true },
	});
	if (byokCollision) {
		throw new HTTPException(409, { message: "This carrier id is taken." });
	}

	if (providerBaseUrlHasEndpointPath(body.baseUrl)) {
		throw new HTTPException(400, {
			message: PROVIDER_BASE_URL_ENDPOINT_PATH_MESSAGE,
		});
	}
	// The same anti-squatting rule as claiming: the registered endpoint must
	// live on a domain the registrant proved — their verified email's domain,
	// or one their company published our TXT token on. The SSRF guard keeps
	// the stored URL a safe outbound fetch target (https, public host).
	await assertProviderBaseUrlAllowed(body.baseUrl);
	const emailDomain = emailRegistrableDomain(user.email);
	const claimDomains = await userClaimDomains(user);
	if (claimDomains.size === 0) {
		throw new HTTPException(403, {
			message: isFreemailDomain(emailDomain)
				? "Personal email domains can't host a carrier API. Sign up with an address on your company's domain, or verify your company's domain over DNS, to register a carrier."
				: "Verify your email, or verify your company's domain over DNS, before registering a carrier.",
		});
	}
	const endpointDomain = registrableDomain(new URL(body.baseUrl).hostname);
	if (!claimDomains.has(endpointDomain)) {
		throw new HTTPException(403, {
			message: `The API endpoint must be on ${[...claimDomains]
				.map((d) => `@${d}`)
				.join(" or ")} — the domain you verified.`,
		});
	}
	const matchedDomain = endpointDomain;

	const existing = await db.query.providerClaim.findFirst({
		where: {
			providerId: { eq: providerId },
			status: { in: ["pending", "active"] },
		},
	});
	if (existing) {
		throw new HTTPException(409, {
			message:
				existing.status === "pending"
					? "A registration for this carrier id is already under review."
					: "This carrier id is taken.",
		});
	}

	let claim: ProviderClaimRow;
	try {
		[claim] = await db
			.insert(tables.providerClaim)
			.values({
				providerCompanyId: body.providerCompanyId,
				providerId,
				kind: "custom",
				matchedDomain,
				customName: body.name,
				customBaseUrl: body.baseUrl,
				customDescription: body.description ?? null,
				logoUrl: body.logoUrl ?? null,
				iconUrl: body.iconUrl ?? null,
				...profileColumns(body.profile),
				profileUpdatedAt: new Date(),
				claimedBy: user.id,
				requestedByPlatform: isAdminAllowlistedEmail(user.email),
			})
			.returning();
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new HTTPException(409, { message: "This carrier id is taken." });
		}
		throw err;
	}
	await recordEmailDomainProof(
		body.providerCompanyId,
		matchedDomain,
		user.email,
	);
	await notifyAirsideFiling({ kind: "claim", id: claim.id, providerId });
	return c.json(
		{
			claim: serializeClaim({ ...claim, auditReports: [] }, providerNamesById),
		},
		201,
	);
});

// Names and images on active claims only go public after admin approval.
const updateClaimBranding = createRoute({
	method: "patch",
	path: "/claims/{id}",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().trim().min(2).max(100).optional(),
						// null clears the image; omitted keeps the current one.
						logoUrl: imageDataUrl(LOGO_MAX_BYTES).nullish(),
						iconUrl: imageDataUrl(ICON_MAX_BYTES).nullish(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ claim: claimSchema }),
				},
			},
			description: "The claim with its updated branding.",
		},
	},
});

airside.openapi(updateClaimBranding, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const claim = await db.query.providerClaim.findFirst({
		where: { id: { eq: id } },
		with: { auditReports: AUDIT_REPORT_METADATA },
	});
	if (!claim) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	await requireCompanyMembership(user.id, claim.providerCompanyId);
	if (claim.status !== "pending" && claim.status !== "active") {
		throw new HTTPException(409, {
			message: "Only pending or active claims can change their branding.",
		});
	}
	const brandingUpdates = {
		...(body.name !== undefined ? { name: body.name } : {}),
		...(body.logoUrl !== undefined ? { logoUrl: body.logoUrl } : {}),
		...(body.iconUrl !== undefined ? { iconUrl: body.iconUrl } : {}),
	};
	// An empty diff is a no-op, not a drizzle "No values to set" 500.
	if (Object.keys(brandingUpdates).length === 0) {
		return c.json({ claim: serializeClaim(claim, providerNamesById) });
	}
	// A pending claim is still under review, so its branding is part of what
	// gets approved. Once live, the public pages only change after we approve.
	const { row: updated, notify } = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerClaim)
			.where(eq(tables.providerClaim.id, id))
			.for("update")
			.$withCache(false);
		if (
			!locked ||
			(locked.status !== "pending" && locked.status !== "active")
		) {
			throw new HTTPException(409, {
				message: "The claim is no longer pending or active.",
			});
		}
		const pendingBranding = { ...locked.pendingBranding, ...brandingUpdates };
		const changes =
			locked.status === "active"
				? { pendingBranding }
				: {
						...(body.name !== undefined ? { customName: body.name } : {}),
						...(body.logoUrl !== undefined ? { logoUrl: body.logoUrl } : {}),
						...(body.iconUrl !== undefined ? { iconUrl: body.iconUrl } : {}),
					};
		if (locked.status === "active") {
			if (isDeepStrictEqual(locked.pendingBranding, pendingBranding)) {
				return { row: locked, notify: false };
			}
			await recordBrandingRequest(tx, locked, pendingBranding, user.id);
		}
		const [row] = await tx
			.update(tables.providerClaim)
			.set(changes)
			.where(eq(tables.providerClaim.id, id))
			.returning();
		return { row, notify: true };
	});
	if (!updated) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	if (notify) {
		await notifyAirsideFiling({
			kind: "branding",
			id: claim.id,
			providerId: claim.providerId,
		});
	}
	return c.json({
		claim: serializeClaim(
			{ ...updated, auditReports: claim.auditReports },
			providerNamesById,
		),
	});
});

// Profile edits apply immediately, without review, on the provider page and in
// compliance routing. Stating SOC 2 or ISO 27001 takes the auditor's report.
const updateClaimProfile = createRoute({
	method: "patch",
	path: "/claims/{id}/profile",
	middleware: [
		bodyLimit({
			maxSize: MAX_PROFILE_BODY_BYTES,
			onError: () => {
				throw new HTTPException(413, { message: AUDIT_REPORT_TOO_LARGE });
			},
		}),
	] as const,
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: carrierProfilePatchSchema.extend({
						// Reports to store with this save. One replaces the report on
						// file; a certification no longer stated loses its report.
						auditReports: auditReportUploadsSchema.optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ claim: claimSchema }),
				},
			},
			description: "The claim with its updated public profile.",
		},
	},
});

airside.openapi(updateClaimProfile, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { auditReports: uploads, ...body } = c.req.valid("json");
	const existing = await db.query.providerClaim.findFirst({
		where: { id: { eq: id } },
	});
	if (!existing) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	await requireCompanyMembership(user.id, existing.providerCompanyId);
	assertNoRequiredCleared(body);
	const attached = await readAuditReports(uploads);
	const edited = Object.keys(profileColumns(body)).length > 0;
	await db.transaction(async (tx) => {
		// Saves take turns, so each sees the reports the other left on file.
		const [claim] = await tx
			.select()
			.from(tables.providerClaim)
			.where(eq(tables.providerClaim.id, id))
			.for("update");
		if (!claim) {
			throw new HTTPException(404, { message: "Claim not found" });
		}
		if (claim.status !== "pending" && claim.status !== "active") {
			throw new HTTPException(409, {
				message: "Only pending or active claims can change their profile.",
			});
		}
		assertEditableProfile(effectiveClaimKind(claim), body);
		const changes = edited
			? {
					...(effectiveClaimKind(claim) === "catalogue"
						? catalogueProfileColumns(effectiveCarrierProfile(claim), body)
						: profileColumns(body)),
					profileUpdatedAt: new Date(),
				}
			: {};
		await syncAuditReports(tx, {
			claimId: id,
			profile: effectiveCarrierProfile({ ...claim, ...changes }),
			stated: body,
			attached,
			uploadedBy: user.id,
		});
		if (edited) {
			await tx
				.update(tables.providerClaim)
				.set(changes)
				.where(eq(tables.providerClaim.id, id));
		}
	});
	if (edited) {
		// After the commit: until then compliance routing can cache the old
		// certifications again.
		await drizzleCache.onMutate({
			tables: [getTableName(tables.providerClaim)],
		});
	}
	if (attached.length > 0) {
		await notifyAirsideFiling({
			kind: "audit-report",
			id,
			providerId: existing.providerId,
			page:
				existing.status === "active"
					? "airside-certification"
					: "airside-filings",
		});
	}
	const updated = await db.query.providerClaim.findFirst({
		where: { id: { eq: id } },
		with: { auditReports: AUDIT_REPORT_METADATA },
	});
	if (!updated) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	return c.json({ claim: serializeClaim(updated, providerNamesById) });
});

const downloadAuditReport = createRoute({
	method: "get",
	path: "/claims/{id}/audit-reports/{reportId}",
	request: {
		params: z.object({ id: z.string(), reportId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/pdf": {
					schema: z.any().openapi({ type: "string", format: "binary" }),
				},
			},
			description: "The report on file, for the carrier's crew only.",
		},
	},
});

airside.openapi(downloadAuditReport, async (c) => {
	const user = requireUser(c.get("user"));
	const { id, reportId } = c.req.valid("param");
	const claim = await db.query.providerClaim.findFirst({
		where: { id: { eq: id } },
		columns: { providerCompanyId: true },
	});
	if (!claim) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	await requireCompanyMembership(user.id, claim.providerCompanyId);
	const report = await db.query.providerAuditReport.findFirst({
		where: { id: { eq: reportId }, providerClaimId: { eq: id } },
	});
	if (!report) {
		throw new HTTPException(404, { message: "Report not found" });
	}
	return auditReportResponse(c, report);
});

// A custom carrier's provider key serves live traffic, so a replacement only
// takes over once an admin approves it (admin-airside provider-key/approve).
const pendingProviderKeySchema = z.object({
	pendingProviderKey: carrierKeySchema.nullable(),
});

async function requireOwnedCustomClaim(userId: string, claimId: string) {
	const claim = await db.query.providerClaim.findFirst({
		where: { id: { eq: claimId } },
	});
	if (!claim) {
		throw new HTTPException(404, { message: "Claim not found" });
	}
	await requireCompanyMembership(userId, claim.providerCompanyId);
	if (effectiveClaimKind(claim) !== "custom") {
		throw new HTTPException(409, {
			message: "Only registered carriers supply their own provider key.",
		});
	}
	if (claim.status !== "active") {
		throw new HTTPException(409, {
			message: "Only an active carrier can replace its provider key.",
		});
	}
	return claim;
}

const submitProviderKey = createRoute({
	method: "put",
	path: "/claims/{id}/provider-key",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ apiKey: z.string().trim().min(1).max(20_000) }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: pendingProviderKeySchema },
			},
			description: "The replacement key, masked and awaiting approval.",
		},
	},
});

airside.openapi(submitProviderKey, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { apiKey } = c.req.valid("json");
	const claim = await requireOwnedCustomClaim(user.id, id);
	await assertProviderKeyIsSeparate(claim, apiKey);
	// Only a key smoke-tested against one of the carrier's listings reaches
	// review; before the first listing, the key is filed with that model.
	const listing = await smokeTestListing(claim);
	if (!listing) {
		throw new HTTPException(409, {
			message:
				"Submit your provider key with your first model — we smoke-test it against that model.",
		});
	}
	const pendingProviderKey = await fileVerifiedProviderKey(
		claim,
		apiKey,
		user.id,
		buildVerificationTarget({
			providerId: claim.providerId,
			modelName: listing.modelName,
			externalId: listing.externalId,
			apiFormat: listing.apiFormat,
			decisions: listing.decisions,
		}),
		c.req.raw.headers,
	);
	await notifyAirsideFiling({
		kind: "provider-key",
		id: claim.id,
		providerId: claim.providerId,
	});
	return c.json({ pendingProviderKey });
});

const withdrawProviderKey = createRoute({
	method: "delete",
	path: "/claims/{id}/provider-key",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": { schema: pendingProviderKeySchema },
			},
			description: "The replacement awaiting approval was withdrawn.",
		},
	},
});

airside.openapi(withdrawProviderKey, async (c) => {
	// Open before the email is verified: it only takes a filed key back.
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const claim = await requireOwnedCustomClaim(user.id, id);
	if (claim.pendingProviderKeyId) {
		await discardPendingProviderKey(
			claim,
			claim.pendingProviderKeyId,
			"withdrawn",
			user.id,
		);
	}
	return c.json({ pendingProviderKey: null });
});

// ---------------------------------------------------------------------------
// Models (fleet)
// ---------------------------------------------------------------------------

const getCatalogue = createRoute({
	method: "get",
	path: "/catalogue",
	responses: {
		200: {
			description:
				"Canonical model metadata and available flat catalogue prices.",
			content: {
				"application/json": {
					schema: z.object({
						models: z.array(
							z.object({
								id: z.string(),
								family: z.string(),
								// Largest context window among the model's catalogue
								// deployments. Listings more than 10% below it are left
								// out of routing for requests that don't name a provider.
								referenceContextSize: z.number().nullable(),
								prices: z.array(
									z.object({
										providerId: z.string(),
										inputPrice: z.string(),
										outputPrice: z.string(),
										cachedInputPrice: z.string().optional(),
										requestPrice: z.string().optional(),
									}),
								),
							}),
						),
					}),
				},
			},
		},
	},
});

airside.openapi(getCatalogue, (c) => {
	const now = new Date();
	return c.json({
		models: catalogueModels.map((model) => ({
			id: model.id,
			family: model.family,
			referenceContextSize: getReferenceContextSize(model.id, [], now) ?? null,
			prices: model.providers.flatMap((entry) => {
				const mapping: ProviderModelMapping = entry;
				if (
					(mapping.deactivatedAt && new Date(mapping.deactivatedAt) <= now) ||
					mapping.inputPrice === undefined ||
					mapping.outputPrice === undefined ||
					mapping.pricingTiers?.length ||
					mapping.regions?.length ||
					mapping.peakPricing ||
					mapping.perImagePrice ||
					mapping.perSecondPrice
				) {
					return [];
				}
				return [
					{
						providerId: mapping.providerId,
						inputPrice: mapping.inputPrice,
						outputPrice: mapping.outputPrice,
						cachedInputPrice: mapping.cachedInputPrice,
						requestPrice: mapping.requestPrice,
					},
				];
			}),
		})),
	});
});

const queueNewModelVerification = createRoute({
	method: "post",
	path: "/model-verifications",
	request: {
		body: {
			content: { "application/json": { schema: queueVerificationSchema } },
		},
	},
	responses: {
		202: {
			content: {
				"application/json": {
					schema: z.object({ verification: modelVerificationSchema }),
				},
			},
			description: "The queued model verification.",
		},
	},
});

airside.openapi(queueNewModelVerification, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const body = c.req.valid("json");
	assertModelId(body.modelName);
	await requireCompanyMembership(user.id, body.providerCompanyId);
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: body.providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new HTTPException(403, {
			message: "The provider must have an active claim before verification.",
		});
	}
	if (staticCatalogueHasActiveMapping(body.providerId, body.modelName)) {
		throw new HTTPException(409, {
			message: "This provider mapping is already in the catalogue.",
		});
	}
	const duplicate = await db.query.providerDraftModel.findFirst({
		where: {
			providerId: { eq: body.providerId },
			modelName: { eq: body.modelName },
			status: { ne: "delisted" },
		},
		columns: { id: true },
	});
	if (duplicate) {
		throw new HTTPException(409, {
			message: "A model with this name is already listed for the provider.",
		});
	}
	assertDecisionProvider(body.providerId, body.decisions ?? false);
	await assertListingKind(body.modelName, body.decisions ?? false);
	const target = { ...verificationTarget(body), pricing: body.pricing };
	if (body.providerApiKey) {
		if (effectiveClaimKind(claim) !== "custom" || claim.providerKeyId) {
			throw new HTTPException(400, {
				message:
					"A provider key is already configured — replace it under Settings.",
			});
		}
		await cdb.transaction(async (tx) => {
			await fileProviderKey(tx, claim, body.providerApiKey!, user.id);
		});
		const refreshed = await db.query.providerClaim.findFirst({
			where: { id: { eq: claim.id } },
		});
		claim.pendingProviderKeyId = refreshed!.pendingProviderKeyId;
	}
	await resolveVerificationCredential(target, claim);
	let verification: ModelVerificationRow;
	try {
		verification = await db.transaction(async (tx) => {
			await tx
				.select({ id: tables.providerCompany.id })
				.from(tables.providerCompany)
				.where(eq(tables.providerCompany.id, body.providerCompanyId))
				.for("update")
				// A cached read would skip the row lock entirely.
				.$withCache(false);
			const activeVerifications =
				await tx.query.providerModelVerification.findMany({
					where: {
						providerCompanyId: { eq: body.providerCompanyId },
						status: { in: ["queued", "running"] },
					},
					columns: { target: true },
				});
			if (
				activeVerifications.some((active) =>
					verificationTargetsMatch(active.target, target),
				)
			) {
				throw new HTTPException(409, {
					message: "This model verification is already in progress.",
				});
			}
			return await enqueueModelVerification(
				{
					providerCompanyId: body.providerCompanyId,
					target,

					requestedBy: user.id,
				},
				tx,
			);
		});
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new HTTPException(409, {
				message: "This model verification is already in progress.",
			});
		}
		throw error;
	}
	return c.json({ verification: serializeVerification(verification) }, 202);
});

const getModelVerification = createRoute({
	method: "get",
	path: "/model-verifications/{id}",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ verification: modelVerificationSchema }),
				},
			},
			description: "Verification status and per-check feedback.",
		},
	},
});

airside.openapi(getModelVerification, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const verification = await db.query.providerModelVerification.findFirst({
		where: { id: { eq: id } },
	});
	if (!verification) {
		throw new HTTPException(404, { message: "Verification not found" });
	}
	if (!verification.providerCompanyId) {
		throw new HTTPException(404, { message: "Verification not found" });
	}
	await requireCompanyMembership(user.id, verification.providerCompanyId);
	return c.json({ verification: serializeVerification(verification) });
});

const queueExistingModelVerification = createRoute({
	method: "post",
	path: "/models/{id}/verifications",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							// Capabilities to verify instead of the ones on the saved
							// row, so a carrier can preflight an edit before filing it.
							// The pair itself is immutable and always comes from the row.
							proposed: proposedCapabilitiesSchema.optional(),
						})
						.strict(),
				},
			},
		},
	},
	responses: {
		202: {
			content: {
				"application/json": {
					schema: z.object({ verification: modelVerificationSchema }),
				},
			},
			description: "The queued verification for an existing mapping.",
		},
	},
});

airside.openapi(queueExistingModelVerification, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { proposed } = c.req.valid("json");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	// Delisted models verify too: a passing run is what relisting requires.
	if (model.status === "delisted" && proposed) {
		throw new HTTPException(409, {
			message: "A delisted model is verified as it was listed.",
		});
	}
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: model.providerCompanyId },
			providerId: { eq: model.providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new HTTPException(403, {
			message: "The provider must have an active claim before verification.",
		});
	}
	// Without an explicit proposal, verify what the listing currently claims —
	// including a capability edit still awaiting review.
	const target = draftVerificationTarget(
		model,
		{
			...(await pendingFiledCapabilities(model.id)),
			...proposed,
		},
		await listingDeclaresPromptCaching(model.id),
	);
	await resolveVerificationCredential(target, claim);
	let verification: ModelVerificationRow;
	try {
		verification = await enqueueModelVerification({
			providerCompanyId: model.providerCompanyId,
			draftModelId: model.id,
			target,

			requestedBy: user.id,
		});
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new HTTPException(409, {
				message: "A verification for this mapping is already in progress.",
			});
		}
		throw error;
	}
	return c.json({ verification: serializeVerification(verification) }, 202);
});

const listModelVerifications = createRoute({
	method: "get",
	path: "/models/{id}/verifications",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({
			limit: z.coerce.number().int().min(1).max(100).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						verifications: z.array(verificationHistoryEntrySchema),
					}),
				},
			},
			description: "Past preflight runs for this listing, newest first.",
		},
	},
});

airside.openapi(listModelVerifications, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { limit } = c.req.valid("query");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
		columns: { providerCompanyId: true },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	const rows = await db.query.providerModelVerification.findMany({
		where: { draftModelId: { eq: id } },
		orderBy: { createdAt: "desc" },
		limit: limit ?? 20,
	});
	const actors = await verificationActors(rows);
	return c.json({
		// Carriers see which side ran a check, not who on ours did.
		verifications: rows.map((row) =>
			serializeVerificationHistoryEntry(row, actors, { audience: "carrier" }),
		),
	});
});

const listModels = createRoute({
	method: "get",
	path: "/models",
	request: {
		query: z.object({
			providerCompanyId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ models: z.array(modelSchema) }),
				},
			},
			description: "The company's listed models with pricing state.",
		},
	},
});

airside.openapi(listModels, async (c) => {
	const user = requireUser(c.get("user"));
	const { providerCompanyId } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
	const rows = await db.query.providerDraftModel.findMany({
		where: { providerCompanyId: { eq: providerCompanyId } },
		with: { priceFilings: true, ...modelEvidence() },
		orderBy: { createdAt: "desc" },
	});
	return c.json({ models: rows.map(serializeModel) });
});

const createModel = createRoute({
	method: "post",
	path: "/models",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							verificationId: z.string(),

							providerCompanyId: z.string(),
							providerId: z.string(),
							modelName: z.string().min(1).max(200),
							// Defaults to modelName. Immutable once listed.
							externalId: z.string().min(1).max(200).optional(),
							apiFormat: providerApiFormatValue.optional(),
							// Serves typed decisions on `POST /v1/decisions`.
							decisions: z.boolean().optional(),
							displayName: z.string().max(200).optional(),
							description: z.string().max(2000).optional(),
							quantization: quantizationValue.nullish(),
							family: z.string().min(1).max(100),
							contextSize: z.number().int().positive().optional(),
							maxOutput: z.number().int().positive().optional(),
							streaming: z.boolean().optional(),
							vision: z.boolean().optional(),
							audio: z.boolean().optional(),
							tools: z.boolean().optional(),
							supportedToolChoices: supportedToolChoicesValue.nullish(),
							requiresBase64Images: z.boolean().optional(),
							jsonOutput: z.boolean().optional(),
							jsonOutputSchema: z.boolean().optional(),
							reasoning: z.boolean().optional(),
							reasoningMaxTokens: z.boolean().optional(),
							reasoningEfforts: reasoningEffortsValue.nullish(),
							webSearch: z.boolean().optional(),
							webSearchFormat: webSearchFormatValue.nullish(),
							maxRpm: z.number().int().positive().optional(),
							maxRpd: z.number().int().positive().optional(),
							rateLimitScope: z.enum(["global", "per_org"]).optional(),
							rateLimitMode: z.enum(["strict", "soft"]).optional(),
							pricing: pricingSchema,
							note: z.string().max(1000).optional(),
						})
						.strict(),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description:
				"The drafted model. It activates once its initial price filing is approved.",
		},
	},
});

airside.openapi(createModel, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const body = c.req.valid("json");
	assertModelId(body.modelName);
	await requireCompanyMembership(user.id, body.providerCompanyId);

	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: body.providerId },
			status: { in: ["pending", "active"] },
		},
	});
	if (!claim) {
		throw new HTTPException(403, {
			message: "This provider is not claimed by the company.",
		});
	}
	if (claim.status !== "active") {
		throw new HTTPException(403, {
			message:
				"This carrier claim is still under review — models can be listed once it is approved.",
		});
	}

	if (staticCatalogueHasActiveMapping(body.providerId, body.modelName)) {
		throw new HTTPException(409, {
			message:
				"This model is already in the LLM Gateway catalogue for the provider — import your catalogue models instead of re-listing them.",
		});
	}

	const duplicate = await db.query.providerDraftModel.findFirst({
		where: {
			providerId: { eq: body.providerId },
			modelName: { eq: body.modelName },
			status: { ne: "delisted" },
		},
	});
	if (duplicate) {
		throw new HTTPException(409, {
			message: "A model with this name is already listed for the provider.",
		});
	}
	assertDecisionProvider(body.providerId, body.decisions ?? false);
	await assertListingKind(body.modelName, body.decisions ?? false);
	assertDecisionPricing(body.decisions ?? false, body.pricing);
	await assertListingContextSize(
		body.modelName,
		body.providerId,
		body.contextSize,
	);
	assertListingMaxOutput(body.modelName, body.maxOutput, body.contextSize);
	const verification = await db.query.providerModelVerification.findFirst({
		where: { id: { eq: body.verificationId } },
	});
	if (
		!verification ||
		verification.providerCompanyId !== body.providerCompanyId ||
		verification.draftModelId !== null
	) {
		throw new HTTPException(404, {
			message: "Verification not found for this new mapping.",
		});
	}
	if (verification.status !== "passed") {
		throw new HTTPException(409, {
			message: "The mapping must pass verification before it can be submitted.",
		});
	}
	if (verification.submittedAt) {
		throw new HTTPException(409, {
			message: "This verification has already been used.",
		});
	}
	// A cached input price is a claim the preflight has to prove.
	const target = verificationTarget({
		...body,
		promptCaching: declaresPromptCaching(body.pricing),
	});
	if (
		!verificationTargetsMatch(verification.target, target) ||
		!hasMessageContentVerification(target, verification.checks) ||
		!hasPostQuantumTlsVerification(verification.checks)
	) {
		throw new HTTPException(409, {
			message:
				"The mapping changed after verification. Run verification again.",
		});
	}
	await assertVerificationCredentialCurrent(verification.target);

	// cdb: the gateway caches airside model lookups; writes must invalidate.
	const created = await cdb
		.transaction(async (tx) => {
			const [model] = await tx
				.insert(tables.providerDraftModel)
				.values({
					providerCompanyId: body.providerCompanyId,
					providerId: body.providerId,
					modelName: body.modelName,
					externalId: body.externalId ?? body.modelName,
					apiFormat: body.apiFormat ?? "openai-chat-completions",
					displayName: body.displayName ?? null,
					description: body.description ?? null,
					quantization: body.quantization ?? null,
					family: body.family,
					contextSize: body.contextSize ?? null,
					maxOutput: body.maxOutput ?? null,
					streaming: body.streaming ?? true,
					vision: body.vision ?? false,
					audio: body.audio ?? false,
					tools: body.tools ?? false,
					supportedToolChoices: body.supportedToolChoices ?? null,
					// Also set when the preflight ran inline-only or its vision
					// check saw an image URL refused: neither proved URLs work.
					requiresBase64Images:
						!body.decisions &&
						(body.requiresBase64Images === true ||
							verification.target.requiresBase64Images === true ||
							requiresInlineImages(verification.checks)),
					jsonOutput: body.jsonOutput ?? false,
					jsonOutputSchema: body.jsonOutputSchema ?? false,
					reasoning: body.reasoning ?? false,
					reasoningMaxTokens: body.reasoningMaxTokens ?? false,
					reasoningEfforts: body.reasoningEfforts ?? null,
					webSearch: body.webSearch ?? false,
					webSearchFormat: body.webSearchFormat ?? null,
					maxRpm: body.maxRpm ?? null,
					maxRpd: body.maxRpd ?? null,
					rateLimitScope: body.rateLimitScope ?? "global",
					rateLimitMode: body.rateLimitMode ?? "strict",
					createdBy: user.id,
					...(body.decisions
						? {
								decisions: true,
								apiFormat: "openai-chat-completions" as const,
								...DECISION_LISTING_CHAT_FIELDS,
							}
						: {}),
				})
				.returning();
			const [filing] = await tx
				.insert(tables.providerPriceFiling)
				.values({
					draftModelId: model.id,
					providerCompanyId: body.providerCompanyId,
					kind: "initial",
					metadata: listingMetadataSnapshot(model),
					inputPrice: body.pricing.inputPrice,
					outputPrice: body.pricing.outputPrice,
					cachedInputPrice: body.pricing.cachedInputPrice ?? null,
					requestPrice: body.pricing.requestPrice ?? null,
					regionPrices: body.pricing.regionPrices?.length
						? body.pricing.regionPrices
						: null,
					requestedBy: user.id,
					requestedByPlatform: isAdminAllowlistedEmail(user.email),
					note: body.note ?? null,
				})
				.returning();
			const submittedAt = new Date();
			const consumed = await tx
				.update(tables.providerModelVerification)
				.set({ draftModelId: model.id, submittedAt })
				.where(
					and(
						eq(tables.providerModelVerification.id, verification.id),
						eq(tables.providerModelVerification.status, "passed"),
						sql`${tables.providerModelVerification.submittedAt} IS NULL`,
					),
				)
				.returning({ id: tables.providerModelVerification.id });
			if (consumed.length === 0) {
				throw new HTTPException(409, {
					message: "This verification has already been used.",
				});
			}
			return {
				...model,
				priceFilings: [filing],
				modelVerifications: [
					{ ...verification, draftModelId: model.id, submittedAt },
				],
			};
		})
		.catch((err: unknown) => {
			// The partial unique index on live (provider, model) rows backstops
			// the pre-check against a concurrent create.
			if (isUniqueViolation(err)) {
				throw new HTTPException(409, {
					message: "A model with this name is already listed for the provider.",
				});
			}
			throw err;
		});

	await Promise.all([
		notifyAirsideFiling({
			kind: "initial",
			id: created.priceFilings[0].id,
			providerId: created.providerId,
			modelName: created.modelName,
		}),
	]);
	return c.json({ model: serializeModel(created) }, 201);
});

// ---------------------------------------------------------------------------
// Catalogue → Airside ownership: a claimed carrier imports its static models
// as active listings with the current prices as an approved filing. The
// materialized mapping becomes the canonical row for every consumer.
// ---------------------------------------------------------------------------

const importCatalogueModels = createRoute({
	method: "post",
	path: "/models/import",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						providerCompanyId: z.string(),
						providerId: z.string(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						// Canonical model ids now managed in Airside.
						imported: z.array(z.string()),
						// Already listed, or unpriceable (tiered/priceless mappings).
						skipped: z.array(z.string()),
					}),
				},
			},
			description:
				"Imports the carrier's active catalogue models as managed listings.",
		},
	},
});

airside.openapi(importCatalogueModels, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const body = c.req.valid("json");
	await requireCompanyMembership(user.id, body.providerCompanyId);
	const claim = await db.query.providerClaim.findFirst({
		where: {
			providerCompanyId: { eq: body.providerCompanyId },
			providerId: { eq: body.providerId },
			status: { eq: "active" },
		},
	});
	if (!claim) {
		throw new HTTPException(403, {
			message: "Only an active carrier can import its catalogue models.",
		});
	}
	if (effectiveClaimKind(claim) !== "catalogue") {
		throw new HTTPException(400, {
			message: "Custom carriers have no catalogue models to import.",
		});
	}

	const now = new Date();
	const existing = await db.query.providerDraftModel.findMany({
		where: {
			providerId: { eq: body.providerId },
			status: { ne: "delisted" },
		},
		columns: { modelName: true },
	});
	const listed = new Set(existing.map((m) => m.modelName));
	const imported: string[] = [];
	const skipped: string[] = [];

	for (const model of catalogueModels) {
		const found = model.providers.find((p) => {
			if (p.providerId !== body.providerId) {
				return false;
			}
			const deactivatedAt =
				"deactivatedAt" in p
					? (p.deactivatedAt as Date | string | undefined)
					: undefined;
			return !(deactivatedAt && new Date(deactivatedAt) <= now);
		});
		if (!found) {
			continue;
		}
		// The literal-typed catalogue entries narrow away optional fields;
		// the interface view restores them.
		const mapping = found as ProviderModelMapping;
		// A listing carries one flat price pair. A catalogue mapping with
		// context-length bands, per-region rates or peak-hour rates cannot be
		// represented by one, and importing it anyway would bill every request
		// outside the base band at the wrong rate — so those stay on the
		// catalogue. Per-image and per-second prices carry over to listings.
		const apiFormat = mapping.apiFormat ?? "provider-native";
		if (
			listed.has(model.id) ||
			// Catalogue decision models speak each provider's own protocol;
			// listings are served on the OpenAI-compatible /v1/decisions.
			mapping.decisions ||
			// Airside listings cannot take AWS Bedrock's Messages API format.
			apiFormat === "anthropic-messages" ||
			!mapping.inputPrice ||
			!mapping.outputPrice ||
			(mapping.pricingTiers?.length ?? 0) > 0 ||
			(mapping.regions?.length ?? 0) > 0 ||
			mapping.peakPricing
		) {
			skipped.push(model.id);
			continue;
		}
		// cdb: the gateway caches these tables for listing resolution.
		await cdb.transaction(async (tx) => {
			const [row] = await tx
				.insert(tables.providerDraftModel)
				.values({
					providerCompanyId: body.providerCompanyId,
					providerId: body.providerId,
					modelName: model.id,
					externalId: mapping.externalId,
					apiFormat,
					displayName: model.name ?? null,
					quantization: mapping.quantization ?? null,
					family: model.family,
					contextSize: mapping.contextSize ?? null,
					maxOutput: mapping.maxOutput ?? null,
					// "only" means streaming-only upstream; either way it streams.
					streaming: mapping.streaming !== false,
					vision: mapping.vision ?? false,
					audio: Boolean(mapping.audio),
					tools: mapping.tools ?? false,
					supportedToolChoices: mapping.supportedToolChoices ?? null,
					requiresBase64Images: mapping.requiresBase64Images ?? false,
					jsonOutput: mapping.jsonOutput ?? false,
					jsonOutputSchema: mapping.jsonOutputSchema ?? false,
					reasoning: mapping.reasoning ?? false,
					reasoningMaxTokens: mapping.reasoningMaxTokens ?? false,
					reasoningEfforts: mapping.reasoningEfforts ?? null,
					webSearch: mapping.webSearch ?? false,
					webSearchFormat: mapping.webSearchFormat ?? null,
					catalogueMetadata: catalogueMetadataFromMapping(mapping),
					status: "active",
					createdBy: user.id,
				})
				.returning();
			const [filing] = await tx
				.insert(tables.providerPriceFiling)
				.values({
					draftModelId: row.id,
					providerCompanyId: body.providerCompanyId,
					kind: "initial",
					metadata: listingMetadataSnapshot(row),
					inputPrice: String(mapping.inputPrice),
					outputPrice: String(mapping.outputPrice),
					cachedInputPrice: mapping.cachedInputPrice
						? String(mapping.cachedInputPrice)
						: null,
					requestPrice: mapping.requestPrice
						? String(mapping.requestPrice)
						: null,
					requestedBy: user.id,
					requestedByPlatform: isAdminAllowlistedEmail(user.email),
					status: "approved",
					autoApproved: true,
					reviewNote: "Imported from the catalogue",
					reviewedAt: new Date(),
				})
				.returning();
			await materializeAirsideModel(row, filing, tx);
		});
		imported.push(model.id);
	}

	return c.json({ imported, skipped });
});

const updateModel = createRoute({
	method: "patch",
	path: "/models/{id}",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: airsideModelMetadataSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description:
				"The model. Drafts are edited in place; on an active listing the change is filed for admin approval and surfaces as `pendingFiling`. Filing again replaces a pending change, and saving the live values back withdraws it. Pricing is not editable here — file a price change instead.",
		},
	},
});

airside.openapi(updateModel, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
		with: modelEvidence(),
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	if (model.status === "delisted") {
		throw new HTTPException(409, {
			message: "Delisted models cannot be edited.",
		});
	}
	const changes = pickMetadataChanges(body);
	const updates = diffMetadataChanges(model, changes);
	assertDecisionMetadataEdit(model.decisions, updates);
	// Any edit must leave the listing with an acceptable window, so listings
	// filed before the check get fixed the next time they change.
	if (Object.keys(updates).length > 0) {
		const contextSize =
			"contextSize" in updates ? updates.contextSize : model.contextSize;
		await assertListingContextSize(
			model.modelName,
			model.providerId,
			contextSize,
		);
		assertListingMaxOutput(
			model.modelName,
			"maxOutput" in updates ? updates.maxOutput : model.maxOutput,
			contextSize,
		);
	}
	// Claiming more than the listing does — a new capability, a higher
	// limit, extra modes — needs a passing preflight of the edit. The review
	// can rerun it; narrowing and non-capability edits need none.
	const required = draftVerificationTarget(model, pickCapabilities(updates));
	if (!verificationTargetCovers(draftVerificationTarget(model), required)) {
		await requirePassingPreflight(model, required, null, "save");
	}
	if (model.status === "active") {
		// Live listings only change through review: file the diff alongside
		// the current prices so the filing row is self-describing.
		const filings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: id } },
			orderBy: { createdAt: "desc" },
		});
		const pending = filings.find((f) => f.status === "pending");
		if (pending && pending.kind !== "metadata") {
			throw new HTTPException(409, {
				message: "A fare filing for this model is already pending review.",
			});
		}
		// A new save replaces the pending change rather than queueing behind
		// it; saving the live values back withdraws it.
		if (Object.keys(updates).length === 0) {
			if (pending && Object.keys(changes).length > 0) {
				const withdrawn = await cdb.transaction(async (tx) => {
					const deleted = await tx
						.delete(tables.providerPriceFiling)
						.where(
							and(
								eq(tables.providerPriceFiling.id, pending.id),
								eq(tables.providerPriceFiling.status, "pending"),
							),
						)
						.returning();
					if (deleted[0]) {
						await archivePriceFiling(tx, model, deleted[0], user.id);
					}
					return deleted;
				});
				if (withdrawn.length === 0) {
					throw new HTTPException(409, {
						message:
							"The pending change was reviewed in the meantime — reload and edit again.",
					});
				}
				return c.json({
					model: serializeModel({
						...model,
						priceFilings: filings.filter((f) => f.id !== pending.id),
					}),
				});
			}
			return c.json({
				model: serializeModel({ ...model, priceFilings: filings }),
			});
		}
		const current = filings.find((f) => f.status === "approved");
		if (!current) {
			throw new HTTPException(409, {
				message: "This listing has no approved pricing to file against.",
			});
		}
		if (pending) {
			const [replaced] = await cdb.transaction(async (tx) => {
				const [prior] = await tx
					.select()
					.from(tables.providerPriceFiling)
					.where(
						and(
							eq(tables.providerPriceFiling.id, pending.id),
							eq(tables.providerPriceFiling.status, "pending"),
						),
					)
					.for("update")
					.$withCache(false);
				if (!prior) {
					return [];
				}
				if (isDeepStrictEqual(prior.metadata, updates)) {
					return [prior];
				}
				await tx
					.delete(tables.providerPriceFiling)
					.where(eq(tables.providerPriceFiling.id, prior.id));
				await archivePriceFiling(tx, model, prior, user.id);
				return await tx
					.insert(tables.providerPriceFiling)
					.values({
						...priceSnapshot(prior),
						draftModelId: id,
						providerCompanyId: model.providerCompanyId,
						kind: "metadata",
						metadata: updates,
						requestedBy: user.id,
						requestedByPlatform: isAdminAllowlistedEmail(user.email),
						historyOldValue: { ...currentMetadataFor(model, updates) },
					})
					.returning();
			});
			if (!replaced) {
				throw new HTTPException(409, {
					message:
						"The pending change was reviewed in the meantime — reload and edit again.",
				});
			}
			if (replaced.id !== pending.id) {
				await notifyAirsideFiling({
					kind: "metadata",
					id: replaced.id,
					providerId: model.providerId,
					modelName: model.modelName,
				});
			}
			return c.json({
				model: serializeModel({
					...model,
					priceFilings: filings.map((f) =>
						f.id === pending.id ? replaced : f,
					),
				}),
			});
		}
		const filing = await db
			.insert(tables.providerPriceFiling)
			.values({
				draftModelId: id,
				providerCompanyId: model.providerCompanyId,
				kind: "metadata",
				inputPrice: current.inputPrice,
				outputPrice: current.outputPrice,
				cachedInputPrice: current.cachedInputPrice,
				requestPrice: current.requestPrice,
				regionPrices: current.regionPrices,
				metadata: updates,
				historyOldValue: { ...currentMetadataFor(model, updates) },
				requestedBy: user.id,
				requestedByPlatform: isAdminAllowlistedEmail(user.email),
			})
			.returning()
			.catch((err: unknown) => {
				if (isUniqueViolation(err)) {
					throw new HTTPException(409, {
						message: "A filing for this model is already pending review.",
					});
				}
				throw err;
			});
		await notifyAirsideFiling({
			kind: "metadata",
			id: filing[0].id,
			providerId: model.providerId,
			modelName: model.modelName,
		});
		return c.json({
			model: serializeModel({
				...model,
				priceFilings: [...filings, ...filing],
			}),
		});
	}
	// An empty diff is a no-op, not a drizzle "No values to set" 500.
	if (Object.keys(updates).length === 0) {
		const unchangedFilings = await db.query.providerPriceFiling.findMany({
			where: { draftModelId: { eq: id } },
		});
		return c.json({
			model: serializeModel({ ...model, priceFilings: unchangedFilings }),
		});
	}
	const updated = await cdb.transaction(async (tx) => {
		const [row] = await tx
			.update(tables.providerDraftModel)
			.set(updates)
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		if (!row) {
			throw new HTTPException(404, { message: "Model not found" });
		}
		// Active listings mirror non-pricing edits straight into the catalogue.
		await syncInitialFilingMetadata(tx, row);
		await syncAirsideModelMetadata(row, tx);
		return row;
	});
	const filings = await db.query.providerPriceFiling.findMany({
		where: { draftModelId: { eq: id } },
	});
	return c.json({
		model: serializeModel({
			...model,
			...updated,
			priceFilings: filings,
		}),
	});
});

const updateImageLimit = createRoute({
	method: "put",
	path: "/models/{id}/image-limit",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z
						.object({ maxChatInputImages: carrierImageLimitValue.nullable() })
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description:
				"The model. A new limit is tested with one request carrying that many images and applies once it passes, without review; until then the previous limit stays. Null removes the carrier's limit at once.",
		},
	},
});

airside.openapi(updateImageLimit, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { maxChatInputImages } = c.req.valid("json");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	assertNoCatalogueImageLimit(model.providerId, model.modelName);
	const target = draftVerificationTarget(model);
	if (maxChatInputImages !== null) {
		if (!model.vision || model.decisions) {
			throw new HTTPException(400, {
				message: "Only chat listings with vision take an image limit.",
			});
		}
		const claim = await db.query.providerClaim.findFirst({
			where: {
				providerCompanyId: { eq: model.providerCompanyId },
				providerId: { eq: model.providerId },
				status: { eq: "active" },
			},
		});
		if (!claim) {
			throw new HTTPException(403, {
				message: "The provider must have an active claim before verification.",
			});
		}
		await resolveVerificationCredential(target, claim);
	}
	let updated: DraftModelRow;
	try {
		updated = await setCarrierImageLimit(
			model,
			maxChatInputImages,
			target,
			user.id,
		);
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new HTTPException(409, {
				message:
					"A verification for this mapping is already in progress. Set the limit once it finishes.",
			});
		}
		throw error;
	}
	return c.json({ model: await serializeModelById(updated) });
});

const deleteModel = createRoute({
	method: "delete",
	path: "/models/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						status: z.enum(["deleted", "delisted"]),
					}),
				},
			},
			description:
				"Drafts are removed outright; active models are delisted instead.",
		},
	},
});

airside.openapi(deleteModel, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	if (model.status === "draft" || model.status === "rejected") {
		await cdb.transaction(async (tx) => {
			const [locked] = await tx
				.select()
				.from(tables.providerDraftModel)
				.where(eq(tables.providerDraftModel.id, id))
				.for("update")
				.$withCache(false);
			if (
				!locked ||
				(locked.status !== "draft" && locked.status !== "rejected")
			) {
				throw new HTTPException(409, {
					message: "The listing changed in the meantime — reload.",
				});
			}
			await archiveListingFilings(tx, locked, user.id);
			await tx
				.delete(tables.providerDraftModel)
				.where(eq(tables.providerDraftModel.id, id));
		});
		return c.json({ status: "deleted" as const });
	}
	if (model.status !== "delisted") {
		await cdb.transaction(
			async (tx) => await delistAirsideListing(tx, model, "removed", user.id),
		);
	}
	return c.json({ status: "delisted" as const });
});

/**
 * Gate for anything that puts claims about a model in front of us: the
 * model's latest preflight must have passed and prove `required`. Only claims
 * beyond what the listing already proved need this; narrowing never does.
 * A daily re-check tests the live listing, so it only counts when it covers
 * `required`; otherwise it would shadow the carrier's preflight of an edit.
 */
async function requirePassingPreflight(
	model: DraftModelRow,
	required: ProviderModelVerificationTarget,
	since: Date | null,
	action: string,
) {
	const dailyIds = `${DAILY_MODEL_VERIFICATION_PREFIX}%`;
	const carrierRun = await db.query.providerModelVerification.findFirst({
		where: {
			draftModelId: { eq: model.id },
			id: { notLike: dailyIds },
			RAW: (run) => isFullVerification(run.target),
			...(since ? { createdAt: { gte: since } } : {}),
		},
		orderBy: { createdAt: "desc" },
	});
	const dailyRuns = await db.query.providerModelVerification.findMany({
		columns: { id: true, target: true },
		where: {
			draftModelId: { eq: model.id },
			id: { like: dailyIds },
			...(carrierRun
				? { createdAt: { gt: carrierRun.createdAt } }
				: since
					? { createdAt: { gte: since } }
					: {}),
		},
		orderBy: { createdAt: "desc" },
	});
	const coveringDaily = dailyRuns.find((run) =>
		verificationTargetCovers(run.target, required),
	);
	const latest = coveringDaily
		? await db.query.providerModelVerification.findFirst({
				where: { id: { eq: coveringDaily.id } },
			})
		: carrierRun;
	if (latest?.status === "queued" || latest?.status === "running") {
		throw new HTTPException(409, {
			message: `Preflight is still running — ${action} once it passes.`,
		});
	}
	if (
		latest?.status !== "passed" ||
		!verificationTargetCovers(latest.target, required) ||
		!hasMessageContentVerification(required, latest.checks) ||
		!hasPostQuantumTlsVerification(latest.checks)
	) {
		throw new HTTPException(409, {
			message: `Run preflight on this model as you are submitting it, and let it pass, before you ${action}.`,
		});
	}
	await assertVerificationCredentialCurrent(latest.target);
}

const relistModel = createRoute({
	method: "post",
	path: "/models/{id}/relist",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description:
				"Files a relist request. The model stays delisted until LLM Gateway approves the request, then returns to service at its last approved fares. Requires an active claim on the provider and a preflight that passed since delisting.",
		},
	},
});

airside.openapi(relistModel, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	const row = await cdb.transaction(async (tx) => {
		const { locked } = await lockRelistableListing(
			tx,
			model,
			async (locked) => {
				if (locked.relistRequestedAt) {
					throw new HTTPException(409, {
						message: "A relist request for this model is already under review.",
					});
				}
				// The endpoint may have changed while the model was off the board.
				await requirePassingPreflight(
					locked,
					draftVerificationTarget(locked),
					locked.delistedAt,
					"request a relist",
				);
			},
		);
		await settleApprovalHistory(tx, relistHistory(locked).subject);
		await preserveListingHistory(tx, locked, "relisting");
		const [requested] = await tx
			.update(tables.providerDraftModel)
			.set({
				relistRequestedAt: new Date(),
				relistRequestedBy: user.id,
				relistReviewedAt: null,
				relistReviewNote: null,
			})
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await recordRelistRequest(tx, requested);
		return requested;
	});
	await notifyAirsideFiling({
		kind: "relist",
		id: row.id,
		providerId: row.providerId,
		modelName: row.modelName,
	});
	return c.json({ model: await serializeModelById(row) });
});

const withdrawRelist = createRoute({
	method: "delete",
	path: "/models/{id}/relist",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description: "Withdraws a pending relist request.",
		},
	},
});

airside.openapi(withdrawRelist, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	const row = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			.$withCache(false);
		if (!locked?.relistRequestedAt || locked.status !== "delisted") {
			throw new HTTPException(409, {
				message: "This model has no relist request under review.",
			});
		}
		const { subject, prior } = relistHistory(locked);
		await settleApprovalHistory(tx, subject);
		const [updated] = await tx
			.update(tables.providerDraftModel)
			.set({ relistRequestedAt: null, relistRequestedBy: null })
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await finishApproval(
			tx,
			subject,
			{
				status: "withdrawn",
				decidedAt: new Date(),
				decisionMode: "withdrawn",
				withdrawnBy: user.id,
			},
			prior,
		);
		return updated;
	});
	return c.json({ model: await serializeModelById(row) });
});

const modelServiceRoute = (action: "pause" | "resume") =>
	createRoute({
		method: "post",
		path: `/models/{id}/${action}`,
		request: {
			params: z.object({ id: z.string() }),
		},
		responses: {
			200: {
				content: {
					"application/json": {
						schema: z.object({ model: modelSchema }),
					},
				},
				description:
					action === "pause"
						? "The paused model. Applies immediately without review: the listing stops receiving traffic until resumed. Filings stay open and apply to the paused listing."
						: "The resumed model, back in service immediately.",
			},
		},
	});

async function setModelPaused(
	userId: string,
	id: string,
	paused: boolean,
): Promise<DraftModelRow> {
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(userId, model.providerCompanyId);
	// cdb: the gateway caches listing resolution off the mapping table. The
	// row lock serializes against a concurrent approval re-materializing it.
	return await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			.$withCache(false);
		if (!locked || locked.status !== "active") {
			throw new HTTPException(409, {
				message: "Only models in service can be paused or resumed.",
			});
		}
		if (!!locked.pausedAt === paused) {
			throw new HTTPException(409, {
				message: paused
					? "This model is already paused."
					: "This model is not paused.",
			});
		}
		const [row] = await tx
			.update(tables.providerDraftModel)
			.set({ pausedAt: paused ? new Date() : null })
			.where(eq(tables.providerDraftModel.id, id))
			.returning();
		await setAirsideModelServing(row, !paused, tx);
		return row;
	});
}

async function serializeModelById(row: DraftModelRow) {
	const withRelations = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: row.id } },
		with: { priceFilings: true, ...modelEvidence() },
	});
	// The fresh row wins: the worker may have settled a test since the write.
	return serializeModel({ ...row, ...withRelations });
}

airside.openapi(modelServiceRoute("pause"), async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const row = await setModelPaused(user.id, id, true);
	return c.json({ model: await serializeModelById(row) });
});

airside.openapi(modelServiceRoute("resume"), async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const row = await setModelPaused(user.id, id, false);
	return c.json({ model: await serializeModelById(row) });
});

const deleteModelRegion = createRoute({
	method: "delete",
	path: "/models/{id}/regions/{region}",
	request: {
		params: z.object({ id: z.string(), region: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ model: modelSchema }),
				},
			},
			description:
				"The model with the region dropped. Removing an offered region changes no price, so — like delisting — it applies immediately: an auto-approved filing carrying the remaining regions becomes the effective pricing.",
		},
	},
});

airside.openapi(deleteModelRegion, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id, region } = c.req.valid("param");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	// cdb: the gateway caches these tables for listing resolution. The model
	// row is locked so a concurrent filing or second region removal serializes
	// behind this write instead of resurrecting the removed region from a
	// stale read of the approved filing.
	await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			// A cached read would skip the row lock entirely.
			.$withCache(false);
		if (!locked || locked.status !== "active") {
			throw new HTTPException(409, {
				message:
					"Only active listings can drop a region — edit the pending filing instead.",
			});
		}
		const filings = await tx
			.select()
			.from(tables.providerPriceFiling)
			.where(eq(tables.providerPriceFiling.draftModelId, id))
			.orderBy(desc(tables.providerPriceFiling.createdAt))
			.$withCache(false);
		if (filings.some((filing) => filing.status === "pending")) {
			throw new HTTPException(409, {
				message: "A filing for this model is already pending review.",
			});
		}
		const current = filings.find((filing) => filing.status === "approved");
		const remaining = (current?.regionPrices ?? []).filter(
			(entry) => entry.region !== region,
		);
		if (!current || remaining.length === (current.regionPrices ?? []).length) {
			throw new HTTPException(404, {
				message: "This region is not part of the listing's pricing.",
			});
		}
		const [filing] = await tx
			.insert(tables.providerPriceFiling)
			.values({
				draftModelId: id,
				providerCompanyId: locked.providerCompanyId,
				kind: "update",
				inputPrice: current.inputPrice,
				outputPrice: current.outputPrice,
				cachedInputPrice: current.cachedInputPrice,
				requestPrice: current.requestPrice,
				regionPrices: remaining.length > 0 ? remaining : null,
				historyOldValue: priceSnapshot(current),
				autoApproved: true,
				requestedBy: user.id,
				requestedByPlatform: isAdminAllowlistedEmail(user.email),
				status: "approved",
				reviewNote: `Auto-approved: region '${region}' removed by the carrier`,
				reviewedAt: new Date(),
			})
			.returning();
		await updateAirsideMappingPrices(locked, filing, tx);
	});
	return c.json({ model: await serializeModelById(model) });
});

const createPriceFiling = createRoute({
	method: "post",
	path: "/models/{id}/price-filings",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: pricingSchema.extend({
						note: z.string().max(1000).optional(),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ filing: filingSchema }),
				},
			},
			description: "The pending price filing awaiting admin approval.",
		},
	},
});

airside.openapi(createPriceFiling, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const model = await db.query.providerDraftModel.findFirst({
		where: { id: { eq: id } },
	});
	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}
	await requireCompanyMembership(user.id, model.providerCompanyId);
	// The model row lock serializes filing creation against a concurrent
	// region removal, whose auto-approved write must not interleave with a
	// new filing's pending check.
	const filing = await cdb.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(tables.providerDraftModel)
			.where(eq(tables.providerDraftModel.id, id))
			.for("update")
			// A cached read would skip the row lock entirely.
			.$withCache(false);
		if (!locked || locked.status === "delisted") {
			throw new HTTPException(409, {
				message: "Delisted models cannot receive price filings.",
			});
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
			throw new HTTPException(409, {
				message: "A filing for this model is already pending review.",
			});
		}
		const kind = locked.status === "active" ? "update" : "initial";
		const [current] =
			kind === "update"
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
			(await carrierAutoApprovesFares(
				tx,
				locked.providerCompanyId,
				locked.providerId,
			));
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
				historyOldValue: current ? priceSnapshot(current) : null,
				requestedBy: user.id,
				requestedByPlatform: isAdminAllowlistedEmail(user.email),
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
	return c.json({ filing: serializeFiling(filing) }, 201);
});

const listFilings = createRoute({
	method: "get",
	path: "/filings",
	request: {
		query: approvalHistoryQuery.extend({ providerCompanyId: z.string() }),
	},
	responses: {
		200: {
			content: { "application/json": { schema: approvalHistoryPage } },
			description: "Company approval history, newest first.",
		},
	},
});

airside.openapi(listFilings, async (c) => {
	const user = requireUser(c.get("user"));
	const { providerCompanyId, ...query } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
	return c.json(await listAirsideApprovalHistory(providerCompanyId, query));
});

// ---------------------------------------------------------------------------
// Stats (traffic)
// ---------------------------------------------------------------------------

const statsRoute = createRoute({
	method: "get",
	path: "/stats",
	request: {
		query: z.object({
			providerCompanyId: z.string(),
			providerId: z.string().optional(),
			days: z.coerce.number().min(1).max(90).default(30).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						days: z.number(),
						providerIds: z.array(z.string()),
						totals: z.object({
							requestCount: z.number(),
							errorCount: z.number(),
							cacheCount: z.number(),
							inputTokens: z.number(),
							outputTokens: z.number(),
							totalTokens: z.number(),
							cost: z.number(),
						}),
						byModel: z.array(
							z.object({
								providerId: z.string(),
								model: z.string(),
								requestCount: z.number(),
								errorCount: z.number(),
								inputTokens: z.number(),
								outputTokens: z.number(),
								cost: z.number(),
							}),
						),
						daily: z.array(
							z.object({
								day: z.string(),
								requestCount: z.number(),
								errorCount: z.number(),
								outputTokens: z.number(),
								cost: z.number(),
							}),
						),
					}),
				},
			},
			description:
				"Usage of the company's claimed providers, aggregated from hourly rollups.",
		},
	},
});

airside.openapi(statsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const query = c.req.valid("query");
	const days = query.days ?? 30;
	await requireCompanyMembership(user.id, query.providerCompanyId);
	let providerIds = await getActiveClaimedProviderIds(query.providerCompanyId);
	if (query.providerId) {
		providerIds = providerIds.filter((p) => p === query.providerId);
	}

	const emptyTotals = {
		requestCount: 0,
		errorCount: 0,
		cacheCount: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		cost: 0,
	};
	if (providerIds.length === 0) {
		return c.json({
			days,
			providerIds,
			totals: emptyTotals,
			byModel: [],
			daily: [],
		});
	}

	const mph = tables.projectHourlyModelStats;
	const windowMs = days * 86_400_000;
	const since = new Date(Date.now() - windowMs);
	since.setMinutes(0, 0, 0);
	const whereClause = and(
		inArray(mph.usedProvider, providerIds),
		gte(mph.hourTimestamp, since),
	);

	// Gateway + upstream errors only, as in deriveStabilityMetrics: a caller's
	// malformed request is not the provider's error.
	const errorSum = sql<number>`COALESCE(SUM(${mph.gatewayErrorCount} + ${mph.upstreamErrorCount}), 0)::int`;

	const dayExpr = sql<string>`date_trunc('day', ${mph.hourTimestamp})`;
	const [[totalsRow], byModelRows, dailyRows] = await Promise.all([
		db
			.select({
				requestCount: sql<number>`COALESCE(SUM(${mph.requestCount}), 0)::int`,
				errorCount: errorSum,
				cacheCount: sql<number>`COALESCE(SUM(${mph.cacheCount}), 0)::int`,
				inputTokens: sql<number>`COALESCE(SUM(${mph.inputTokens}), 0)::float8`,
				outputTokens: sql<number>`COALESCE(SUM(${mph.outputTokens}), 0)::float8`,
				totalTokens: sql<number>`COALESCE(SUM(${mph.totalTokens}), 0)::float8`,
				cost: sql<number>`COALESCE(SUM(${mph.cost}), 0)::float8`,
			})
			.from(mph)
			.where(whereClause),
		db
			.select({
				providerId: mph.usedProvider,
				model: mph.usedModel,
				requestCount: sql<number>`SUM(${mph.requestCount})::int`,
				errorCount: errorSum,
				inputTokens: sql<number>`SUM(${mph.inputTokens})::float8`,
				outputTokens: sql<number>`SUM(${mph.outputTokens})::float8`,
				cost: sql<number>`SUM(${mph.cost})::float8`,
			})
			.from(mph)
			.where(whereClause)
			.groupBy(mph.usedProvider, mph.usedModel)
			.orderBy(desc(sql`SUM(${mph.cost})`)),
		db
			.select({
				day: dayExpr,
				requestCount: sql<number>`SUM(${mph.requestCount})::int`,
				errorCount: errorSum,
				outputTokens: sql<number>`SUM(${mph.outputTokens})::float8`,
				cost: sql<number>`SUM(${mph.cost})::float8`,
			})
			.from(mph)
			.where(whereClause)
			.groupBy(dayExpr)
			.orderBy(dayExpr),
	]);

	return c.json({
		days,
		providerIds,
		totals: totalsRow
			? {
					requestCount: totalsRow.requestCount,
					errorCount: totalsRow.errorCount,
					cacheCount: totalsRow.cacheCount,
					inputTokens: totalsRow.inputTokens,
					outputTokens: totalsRow.outputTokens,
					totalTokens: totalsRow.totalTokens,
					cost: totalsRow.cost,
				}
			: emptyTotals,
		// The gateway logs used_model as "provider/model"; seeded rollups use
		// bare names. Normalize for display.
		byModel: byModelRows.map((row) => ({
			...row,
			model: row.model.startsWith(`${row.providerId}/`)
				? row.model.slice(row.providerId.length + 1)
				: row.model,
		})),
		daily: dailyRows.map((row) => ({
			...row,
			day: new Date(row.day).toISOString(),
		})),
	});
});

// ---------------------------------------------------------------------------
// Billing details (where we pay the company)
// ---------------------------------------------------------------------------

const getBillingDetails = createRoute({
	method: "get",
	path: "/companies/{id}/billing-details",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						billingDetails: airsideBillingDetailsSchema.nullable(),
					}),
				},
			},
			description:
				"The company's billing details, null until submitted. Owners only; the account number is reduced to its last 4 characters.",
		},
	},
});

airside.openapi(getBillingDetails, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id, BILLING_DETAILS_OWNERS_ONLY);
	const row = await db.query.providerCompanyBillingDetails.findFirst({
		where: { providerCompanyId: { eq: id } },
	});
	c.header("Cache-Control", "private, no-store");
	return c.json({ billingDetails: row ? serializeBillingDetails(row) : null });
});

const putBillingDetails = createRoute({
	method: "put",
	path: "/companies/{id}/billing-details",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": { schema: airsideBillingDetailsInputSchema },
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ billingDetails: airsideBillingDetailsSchema }),
				},
			},
			description:
				"The saved billing details. Omitting accountNumber and iban keeps the number on file.",
		},
	},
});

airside.openapi(putBillingDetails, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await requireCompanyOwnership(user.id, id, BILLING_DETAILS_OWNERS_ONLY);
	const row = await saveBillingDetails(id, user.id, c.req.valid("json"));
	c.header("Cache-Control", "private, no-store");
	return c.json({ billingDetails: serializeBillingDetails(row) });
});

// ---------------------------------------------------------------------------
// Payouts (monthly statements of payout-mode carriers)
// ---------------------------------------------------------------------------

const listPayouts = createRoute({
	method: "get",
	path: "/payouts",
	request: {
		query: z.object({ providerCompanyId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ statements: z.array(payoutStatementSchema) }),
				},
			},
			description:
				"The company's monthly payout statements, newest first. Drafts are previews subject to manual adjustment.",
		},
	},
});

/**
 * Carriers of the company on the payout mode. Postpaid carriers also get
 * statements, but those only track the carrier's invoice for our admins.
 */
async function payoutCarrierIds(providerCompanyId: string) {
	const claims = await db.query.providerClaim.findMany({
		where: {
			providerCompanyId: { eq: providerCompanyId },
			billingMode: { eq: "payout" },
			status: { in: ["active", "revoked"] },
		},
		columns: { providerId: true },
	});
	return new Set(claims.map((claim) => claim.providerId));
}

airside.openapi(listPayouts, async (c) => {
	const user = requireUser(c.get("user"));
	const { providerCompanyId } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
	const carrierIds = await payoutCarrierIds(providerCompanyId);
	const allRows = await db
		.select()
		.from(tables.airsidePayoutStatement)
		.where(
			eq(tables.airsidePayoutStatement.providerCompanyId, providerCompanyId),
		)
		.orderBy(
			desc(tables.airsidePayoutStatement.periodStart),
			tables.airsidePayoutStatement.providerId,
		);
	const rows = allRows.filter((row) => carrierIds.has(row.providerId));
	const names = await carrierNames(rows);
	return c.json({
		statements: rows.map((row) => serializePayoutStatement(row, names)),
	});
});

const PAYOUT_REPORT_CSV_HEADERS = [
	"period",
	"provider",
	"model",
	"requests",
	"cache_hits",
	"input_tokens",
	"cached_input_tokens",
	"cache_write_tokens",
	"output_tokens",
	"reasoning_tokens",
	"billed_usd",
	"gateway_fee_usd",
] as const;

const payoutReport = createRoute({
	method: "get",
	path: "/payouts/{id}/report",
	request: {
		params: z.object({ id: z.string() }),
		query: z.object({ providerCompanyId: z.string() }),
	},
	responses: {
		200: {
			content: { "text/csv": { schema: z.string() } },
			description:
				"Per-model breakdown of the statement's traffic as CSV: requests and tokens served on gateway credentials, with billed amount and gateway fee. Recomputed from the current rollups.",
		},
	},
});

airside.openapi(payoutReport, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { providerCompanyId } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
	const row = await db.query.airsidePayoutStatement.findFirst({
		where: { id: { eq: id }, providerCompanyId: { eq: providerCompanyId } },
	});
	if (
		!row ||
		!(await payoutCarrierIds(providerCompanyId)).has(row.providerId)
	) {
		throw new HTTPException(404, { message: "Statement not found" });
	}
	const models = await airsideCarrierTrafficByModel(
		row.providerId,
		row.periodStart,
		row.periodEnd,
	);
	const period = row.periodStart.toISOString().slice(0, 7);
	const body = buildCsv(
		PAYOUT_REPORT_CSV_HEADERS,
		models.map((model) => [
			period,
			row.providerId,
			model.model,
			model.requestCount,
			model.cacheHitCount,
			model.inputTokens,
			model.cachedInputTokens,
			model.cacheWriteTokens,
			model.outputTokens,
			model.reasoningTokens,
			model.grossAmount,
			model.gatewayFeeAmount,
		]),
	);
	return c.body(`${body}\n`, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": `attachment; filename="airside-payout-${row.providerId}-${period}.csv"`,
	});
});

// ---------------------------------------------------------------------------
// Incidents (per-mapping errors)
// ---------------------------------------------------------------------------

async function resolveIncidentProviderIds(
	providerCompanyId: string,
	providerId: string | undefined,
): Promise<string[]> {
	const providerIds = await getActiveClaimedProviderIds(providerCompanyId);
	if (providerId === undefined) {
		return providerIds;
	}
	if (!providerIds.includes(providerId)) {
		throw new HTTPException(404, { message: "Provider not found" });
	}
	return [providerId];
}

const incidentsRoute = createRoute({
	method: "get",
	path: "/incidents",
	request: {
		query: z.object({
			providerCompanyId: z.string(),
			providerId: z.string().optional(),
			/** Exact `used_model` (`provider/model[:region]`). */
			mapping: z.string().optional(),
			model: z.string().optional(),
			window: incidentsWindowSchema.default("24h").optional(),
			/** Include errors and requests served by customers' own keys. */
			includeByok: z.enum(["true", "false"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: incidentsResponseSchema.openapi({}),
				},
			},
			description:
				"Per-mapping upstream + gateway error counts of the company's claimed providers.",
		},
	},
});

airside.openapi(incidentsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const query = c.req.valid("query");
	await requireCompanyMembership(user.id, query.providerCompanyId);
	const providerIds = await resolveIncidentProviderIds(
		query.providerCompanyId,
		query.providerId,
	);
	const { hours: windowHours } = resolveMappingErrorWindow(query.window, "24h");
	const mapping = query.mapping ?? null;
	return c.json({
		windowHours,
		providerIds,
		mapping,
		mappings: await queryIncidentMappings({
			providerIds,
			windowHours,
			mapping,
			model: query.model,
			includeByok: query.includeByok === "true",
		}),
	});
});

const incidentErrorsRoute = createRoute({
	method: "get",
	path: "/incidents/errors",
	request: {
		query: z.object({
			providerCompanyId: z.string(),
			providerId: z.string(),
			/** Exact `used_model` (`provider/model[:region]`). */
			mapping: z.string(),
			window: incidentsWindowSchema.default("24h").optional(),
			/** Include errors and requests served by customers' own keys. */
			includeByok: z.enum(["true", "false"]).optional(),
			includeRetried: z.enum(["true", "false"]).default("true").optional(),
			/** Mask ids, hashes and long numbers so near-identical errors group (default). */
			groupSimilar: z.enum(["true", "false"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: mappingErrorShapesSchema.openapi({}),
				},
			},
			description:
				"Top 10 error shapes of one mapping over its error logs in the window.",
		},
	},
});

airside.openapi(incidentErrorsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const query = c.req.valid("query");
	await requireCompanyMembership(user.id, query.providerCompanyId);
	await resolveIncidentProviderIds(query.providerCompanyId, query.providerId);
	const { interval: windowInterval } = resolveMappingErrorWindow(
		query.window,
		"24h",
	);
	return c.json(
		await queryMappingErrorShapes({
			usedModel: query.mapping,
			provider: query.providerId,
			windowInterval,
			sampleLimit: INCIDENT_ERRORS_LOG_LIMIT,
			extraClauses: [
				incidentErrorsClause,
				byokClauseFor(query.includeByok),
				query.includeRetried === "false" ? notRetriedClause : sql``,
			],
			groupSimilar: query.groupSimilar !== "false",
		}),
	);
});

const incidentErrorTypesRoute = createRoute({
	method: "get",
	path: "/incidents/error-types",
	request: {
		query: z.object({
			providerCompanyId: z.string(),
			providerId: z.string().optional(),
			/** Exact `used_model` (`provider/model[:region]`). */
			mapping: z.string().optional(),
			window: incidentsWindowSchema.default("24h").optional(),
			/** Include errors and requests served by customers' own keys. */
			includeByok: z.enum(["true", "false"]).optional(),
			includeRetried: z.enum(["true", "false"]).default("true").optional(),
			/** Mask ids, hashes and long numbers so near-identical errors group (default). */
			groupSimilar: z.enum(["true", "false"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: incidentErrorTypesSchema.openapi({}),
				},
			},
			description:
				"Top error shapes across the company's mappings, each with its per-mapping and streaming counts.",
		},
	},
});

airside.openapi(incidentErrorTypesRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const query = c.req.valid("query");
	await requireCompanyMembership(user.id, query.providerCompanyId);
	const providerIds = await resolveIncidentProviderIds(
		query.providerCompanyId,
		query.providerId,
	);
	const { hours: windowHours, interval: windowInterval } =
		resolveMappingErrorWindow(query.window, "24h");
	return c.json(
		await queryIncidentErrorTypes({
			mappings: await queryIncidentMappings({
				providerIds,
				windowHours,
				mapping: query.mapping ?? null,
				includeByok: query.includeByok === "true",
			}),
			windowInterval,
			extraClauses: [
				incidentErrorsClause,
				byokClauseFor(query.includeByok),
				query.includeRetried === "false" ? notRetriedClause : sql``,
			],
			groupSimilar: query.groupSimilar !== "false",
		}),
	);
});

// ---------------------------------------------------------------------------
// Routing settings (fares & landing fees)
// ---------------------------------------------------------------------------

const listRoutingSettings = createRoute({
	method: "get",
	path: "/routing-settings",
	request: {
		query: z.object({ providerCompanyId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						baselineMargin: z.number(),
						settings: z.array(routingSettingsSchema),
					}),
				},
			},
			description: "Routing knobs for each claimed provider.",
		},
	},
});

airside.openapi(listRoutingSettings, async (c) => {
	const user = requireUser(c.get("user"));
	const { providerCompanyId } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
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
	return c.json({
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
	});
});

const updateRoutingSettings = createRoute({
	method: "put",
	path: "/routing-settings/{providerId}",
	request: {
		params: z.object({ providerId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						providerCompanyId: z.string(),
						modelId: z.string().min(1).max(200).nullable().optional(),
						discountPercent: z.number().min(0).max(AIRSIDE_DISCOUNT_MAX),
						marginPercent: z
							.number()
							.min(AIRSIDE_MARGIN_MIN)
							.max(AIRSIDE_MARGIN_MAX),
					}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({ filing: routingFilingSchema }),
				},
			},
			description:
				"The fare-change filing. Routing settings only change once an admin approves it.",
		},
	},
});

airside.openapi(updateRoutingSettings, async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { providerId } = c.req.valid("param");
	const body = c.req.valid("json");
	await requireCompanyMembership(user.id, body.providerCompanyId);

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

	try {
		const filing = await cdb.transaction(async (tx) => {
			await lockAirsideFares(tx, providerId);
			const [activeClaim] = await tx
				.select({ autoApproveFares: tables.providerClaim.autoApproveFares })
				.from(tables.providerClaim)
				.where(
					and(
						eq(tables.providerClaim.id, claim.id),
						eq(tables.providerClaim.status, "active"),
					),
				)
				.limit(1)
				.$withCache(false);
			if (!activeClaim) {
				throw new HTTPException(403, {
					message: "This provider is not claimed by the company.",
				});
			}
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
			if (
				body.discountPercent === Number(current?.discountPercent ?? 0) &&
				body.marginPercent === Number(currentMargin)
			) {
				throw new HTTPException(400, {
					message: "These are already your live fares.",
				});
			}
			if (activeClaim.autoApproveFares) {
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
					throw new HTTPException(409, {
						message: modelId
							? "A fare change for this model is already awaiting approval."
							: "A fare change for this carrier is already awaiting approval.",
					});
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
					requestedBy: user.id,
					requestedByPlatform: isAdminAllowlistedEmail(user.email),
					...(activeClaim.autoApproveFares ? autoApprovedFilingFields() : {}),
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
		return c.json({ filing: serializeRoutingFiling(filing) }, 201);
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
});
