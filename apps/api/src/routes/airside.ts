import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	isUniqueViolation,
	requireCompanyMembership,
	requireCompanyOwnership,
	requireUser,
	requireVerifiedUser,
} from "@/lib/airside-access.js";
import {
	approvalHistoryPage,
	approvalHistoryQuery,
	listAirsideApprovalHistory,
} from "@/lib/airside-approval-history.js";
import {
	recordAuditUpload,
	recordBrandingRequest,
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
	smokeTestListing,
	fileVerifiedProviderKey,
} from "@/lib/airside-carrier-keys.js";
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
	fileListingPrices,
	filingSchema,
	pricingSchema,
	routingFilingSchema,
} from "@/lib/airside-filings.js";
import { carrierImageLimitValue } from "@/lib/airside-image-limit.js";
import {
	queryCompanyIncidentErrors,
	queryCompanyIncidents,
	resolveIncidentProviderIds,
} from "@/lib/airside-incidents.js";
import {
	airsideModelMetadataSchema,
	listingMetadataSnapshot,
} from "@/lib/airside-metadata.js";
import {
	createListing,
	createListingSchema,
	findCompanyListings,
	findListing,
	modelSchema,
	proposedCapabilitiesSchema,
	queueListingPreflight,
	queueNewListingPreflight,
	removeListing,
	removeListingRegion,
	requestRelist,
	serializeModel,
	setListingPaused,
	updateListing,
	updateListingImageLimit,
	verificationMappingSchema,
	withdrawRelistRequest,
} from "@/lib/airside-models.js";
import {
	payoutStatementSchema,
	buildPayoutReport,
	findPayoutStatements,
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
import {
	fileRoutingChange,
	queryRoutingSettings,
	routingChangeSchema,
	routingSettingsSchema,
} from "@/lib/airside-routing.js";
import { companyStatsSchema, queryCompanyStats } from "@/lib/airside-stats.js";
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
	queryMappingErrorShapes,
	resolveMappingErrorWindow,
} from "@/lib/mapping-error-shapes.js";
import {
	buildVerificationTarget,
	modelVerificationSchema,
	serializeVerification,
	serializeVerificationHistoryEntry,
	verificationActors,
	verificationHistoryEntrySchema,
} from "@/lib/model-verification.js";
import { isAdminAllowlistedEmail } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";
import {
	notifyAirsideCrewInvite,
	notifyAirsideFiling,
} from "@/utils/discord.js";
import { sendTransactionalEmail } from "@/utils/email.js";

import { materializeAirsideModel } from "@llmgateway/actions";
import {
	and,
	catalogueMetadataFromMapping,
	cdb,
	db,
	drizzleCache,
	eq,
	getTableName,
	REMOVED_PROVIDER_KEY_STATUSES,
	sql,
	tables,
} from "@llmgateway/db";
import {
	getReferenceContextSize,
	models as catalogueModels,
	providers as catalogueProviders,
} from "@llmgateway/models";
import {
	PROVIDER_BASE_URL_ENDPOINT_PATH_MESSAGE,
	providerBaseUrlHasEndpointPath,
} from "@llmgateway/shared";
import { AIRSIDE_BILLING_MODES } from "@llmgateway/shared/airside-billing";
import { airsideBillingDetailsInputSchema } from "@llmgateway/shared/airside-billing-details";

import { assertProviderBaseUrlAllowed } from "./keys-provider.js";
import { getStripe } from "./payments.js";

import type { ServerTypes } from "@/vars.js";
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

const pendingBrandingSchema = z.object({
	name: z.string().optional(),
	logoUrl: z.string().nullable().optional(),
	iconUrl: z.string().nullable().optional(),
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

type ProviderClaimRow = typeof tables.providerClaim.$inferSelect;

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

async function findMemberListing(userId: string, id: string) {
	const model = await findListing(id);
	await requireCompanyMembership(userId, model.providerCompanyId);
	return model;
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
	const uploadedCount = await db.transaction(async (tx) => {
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
		const changes =
			effectiveClaimKind(claim) === "catalogue"
				? catalogueProfileColumns(effectiveCarrierProfile(claim), body)
				: profileColumns(body);
		const { removed, uploaded } = await syncAuditReports(tx, {
			claim,
			profile: effectiveCarrierProfile({ ...claim, ...changes }),
			stated: body,
			attached,
			uploadedBy: user.id,
		});
		for (const report of [...removed, ...uploaded]) {
			await recordAuditUpload(tx, claim, report);
		}
		if (edited) {
			await tx
				.update(tables.providerClaim)
				.set({
					...changes,
					profileUpdatedAt: sql`greatest(statement_timestamp() AT TIME ZONE 'UTC', ${tables.providerClaim.profileUpdatedAt} + interval '1 millisecond')`,
				})
				.where(eq(tables.providerClaim.id, id));
		}
		return uploaded.length;
	});
	if (edited) {
		// After the commit: until then compliance routing can cache the old
		// certifications again.
		await drizzleCache.onMutate({
			tables: [getTableName(tables.providerClaim)],
		});
	}
	if (uploadedCount > 0) {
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
	await requireCompanyMembership(user.id, body.providerCompanyId);
	return c.json(
		{ verification: await queueNewListingPreflight(user.id, body) },
		202,
	);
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
	const model = await findMemberListing(user.id, id);
	return c.json(
		{ verification: await queueListingPreflight(user.id, model, proposed) },
		202,
	);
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
	const rows = await findCompanyListings(providerCompanyId);
	return c.json({ models: rows.map(serializeModel) });
});

const createModel = createRoute({
	method: "post",
	path: "/models",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createListingSchema,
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
	await requireCompanyMembership(user.id, body.providerCompanyId);
	return c.json({ model: await createListing({ userId: user.id }, body) }, 201);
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
	const model = await findMemberListing(user.id, id);
	return c.json({
		model: await updateListing({ userId: user.id }, model, body),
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
	const model = await findMemberListing(user.id, id);
	return c.json({
		model: await updateListingImageLimit(user.id, model, maxChatInputImages),
	});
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
	const model = await findMemberListing(user.id, id);
	return c.json({ status: await removeListing({ userId: user.id }, model) });
});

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
	const model = await findMemberListing(user.id, id);
	return c.json({ model: await requestRelist({ userId: user.id }, model) });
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
	await findMemberListing(user.id, id);
	return c.json({
		model: await withdrawRelistRequest({ userId: user.id }, id),
	});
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

airside.openapi(modelServiceRoute("pause"), async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await findMemberListing(user.id, id);
	return c.json({ model: await setListingPaused(id, true) });
});

airside.openapi(modelServiceRoute("resume"), async (c) => {
	const user = requireVerifiedUser(c.get("user"));
	const { id } = c.req.valid("param");
	await findMemberListing(user.id, id);
	return c.json({ model: await setListingPaused(id, false) });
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
	const model = await findMemberListing(user.id, id);
	const removed = await removeListingRegion({ userId: user.id }, model, region);
	return c.json({ model: removed.model });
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
	const model = await findMemberListing(user.id, id);
	return c.json(
		{ filing: await fileListingPrices({ userId: user.id }, model, body) },
		201,
	);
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
					schema: companyStatsSchema,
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
	await requireCompanyMembership(user.id, query.providerCompanyId);
	return c.json(
		await queryCompanyStats(query.providerCompanyId, {
			days: query.days ?? 30,
			providerId: query.providerId,
		}),
	);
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

airside.openapi(listPayouts, async (c) => {
	const user = requireUser(c.get("user"));
	const { providerCompanyId } = c.req.valid("query");
	await requireCompanyMembership(user.id, providerCompanyId);
	return c.json({
		statements: await findPayoutStatements(providerCompanyId),
	});
});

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
	const { csv, filename } = await buildPayoutReport(providerCompanyId, id);
	return c.body(csv, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": `attachment; filename="${filename}"`,
	});
});

// ---------------------------------------------------------------------------
// Incidents (per-mapping errors)
// ---------------------------------------------------------------------------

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
	return c.json(await queryCompanyIncidents(query.providerCompanyId, query));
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
	return c.json(
		await queryCompanyIncidentErrors(query.providerCompanyId, query),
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
	return c.json(await queryRoutingSettings(providerCompanyId));
});

const updateRoutingSettings = createRoute({
	method: "put",
	path: "/routing-settings/{providerId}",
	request: {
		params: z.object({ providerId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: routingChangeSchema.extend({
						providerCompanyId: z.string(),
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

	return c.json(
		{ filing: await fileRoutingChange({ userId: user.id }, providerId, body) },
		201,
	);
});
